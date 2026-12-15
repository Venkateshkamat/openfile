// Python <-> Node interop. Run with `npm run test:interop` (NOT part of `npm test`).
// The Python side (peer.py) is an independent implementation written from the spec; the two talk
// over the child's stdin/stdout, which carries the exact same byte stream a TCP socket would.
// If .venv/cryptography is missing the suite FAILS (run `npm run interop:setup`) unless
// OPENFILE_SKIP_INTEROP=1 is set, in which case it skips with a message.

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, before } from 'mocha';
import {
  ClientHandshake,
  CryptoError,
  FRAME_CONTROL,
  FRAME_DATA,
  FRAME_KEEPALIVE,
  Identity,
  ServerHandshake,
  formatSas,
  type HandshakeResult,
} from '../../src/core/crypto';
import { FrameReader } from '../../src/core/framing';
import { DEFAULT_LIMITS } from '../../src/core/limits';

const ROOT = path.resolve(__dirname, '../../..');
const SCRIPT = path.join(ROOT, 'test', 'interop', 'peer.py');
const PY =
  process.platform === 'win32' ? path.join(ROOT, '.venv', 'Scripts', 'python.exe') : path.join(ROOT, '.venv', 'bin', 'python');

const SELF = { name: 'NodeSide', host: 'node-host', editor: 'mocha' };

class PeerProcess {
  private readonly proc: ChildProcessWithoutNullStreams;
  // Permissive while buffering: the per-state limit is applied when a frame is requested (readFrame),
  // because this harness learns the protocol state asynchronously. The engine applies it at feed time.
  private readonly reader = new FrameReader(DEFAULT_LIMITS.frame.controlBody);
  private ended = false;
  private waiters: Array<() => void> = [];
  readonly events: string[] = [];
  readonly exited: Promise<number | null>;
  private stderrBuf = '';

  constructor(args: string[]) {
    this.proc = spawn(PY, ['-I', SCRIPT, ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc.stdout.on('data', (d: Buffer) => {
      this.reader.feed(d);
      this.wake();
    });
    this.proc.stdout.on('end', () => {
      this.ended = true;
      this.wake();
    });
    this.proc.stderr.on('data', (d: Buffer) => {
      this.stderrBuf += d.toString('utf8');
      let i: number;
      while ((i = this.stderrBuf.indexOf('\n')) >= 0) {
        this.events.push(this.stderrBuf.slice(0, i).replace(/\r$/, '')); // Python's text-mode stderr writes \r\n on Windows
        this.stderrBuf = this.stderrBuf.slice(i + 1);
      }
      this.wake();
    });
    this.proc.stdin.on('error', () => undefined); // child may exit first
    this.exited = new Promise((resolve) => this.proc.on('close', (code) => resolve(code)));
  }

  private wake(): void {
    const w = this.waiters;
    this.waiters = [];
    for (const f of w) f();
  }

  private async wait(): Promise<void> {
    await new Promise<void>((resolve) => this.waiters.push(resolve));
  }

  write(buf: Buffer): void {
    this.proc.stdin.write(buf);
  }

  closeInput(): void {
    this.proc.stdin.end();
  }

  /** Read the next full frame (header included) using the given max body limit. */
  async readFrame(maxBody: number): Promise<Buffer> {
    for (;;) {
      this.reader.setMaxBody(maxBody);
      let f: Buffer | undefined;
      try {
        f = this.reader.next();
      } finally {
        this.reader.setMaxBody(DEFAULT_LIMITS.frame.controlBody);
      }
      if (f) return f;
      if (this.ended) throw new Error('peer closed the stream');
      await this.wait();
    }
  }

  async event(prefix: string): Promise<string> {
    for (;;) {
      const e = this.events.find((l) => l.startsWith(prefix));
      if (e) return e;
      if (this.ended && this.events.length > 0 && (await Promise.race([this.exited, Promise.resolve('x')])) !== 'x') {
        throw new Error(`no ${prefix} event; saw ${JSON.stringify(this.events)}`);
      }
      await this.wait();
    }
  }

  kill(): void {
    this.proc.kill();
  }
}

async function nodeClient(peer: PeerProcess, identity: Identity, expectedDeviceId: string): Promise<HandshakeResult> {
  const hs = new ClientHandshake({ identity, self: SELF, expectedDeviceId });
  peer.write(hs.start());
  for (;;) {
    const step = hs.receive(await peer.readFrame(hs.maxFrameBody));
    for (const f of step.send) peer.write(f);
    if (step.done) return step.done;
  }
}

async function nodeServer(peer: PeerProcess, identity: Identity): Promise<HandshakeResult> {
  const hs = new ServerHandshake({ identity, self: SELF });
  for (;;) {
    const step = hs.receive(await peer.readFrame(hs.maxFrameBody));
    for (const f of step.send) peer.write(f);
    if (step.done) return step.done;
  }
}

const seedHex = () => randomBytes(32).toString('hex');

function pythonUsable(): string | undefined {
  if (!fs.existsSync(PY)) return `python venv not found at ${PY}`;
  const r = spawnSync(PY, ['-I', '-c', 'import cryptography'], { encoding: 'utf8' });
  if (r.status !== 0) return 'the venv has no `cryptography` package';
  return undefined;
}

describe('@interop Node <-> Python (independent implementation)', function () {
  this.timeout(30_000);
  const spawned: PeerProcess[] = [];
  const spawnPeer = (args: string[]) => {
    const p = new PeerProcess(args);
    spawned.push(p);
    return p;
  };

  before(function () {
    const problem = pythonUsable();
    if (problem) {
      const msg = `${problem}. Run \`npm run interop:setup\` first.`;
      // A silently skipped interop suite would hide a broken cross-implementation check, so by
      // default a missing environment is a FAILURE. Set OPENFILE_SKIP_INTEROP=1 to skip explicitly.
      if (process.env.OPENFILE_SKIP_INTEROP === '1') {
        console.log(`      SKIPPING interop tests (OPENFILE_SKIP_INTEROP=1): ${msg}`);
        this.skip();
      }
      throw new Error(`interop prerequisites missing: ${msg} (or set OPENFILE_SKIP_INTEROP=1 to skip)`);
    }
  });

  afterEach(() => {
    for (const p of spawned.splice(0)) p.kill();
  });

  async function exchange(node: HandshakeResult, peer: PeerProcess): Promise<void> {
    const limit = DEFAULT_LIMITS.frame.controlBody;
    // 1. Python speaks first after the handshake
    const hello = node.cipher.open(await peer.readFrame(limit));
    assert.equal(hello.type, FRAME_CONTROL);
    assert.equal(hello.payload.toString(), 'hello from python');
    // 2. control frame echo
    peer.write(node.cipher.seal(FRAME_CONTROL, Buffer.from('{"t":"offer","from":"node"}')));
    const e1 = node.cipher.open(await peer.readFrame(limit));
    assert.deepEqual(e1, { type: FRAME_CONTROL, payload: Buffer.from('echo:{"t":"offer","from":"node"}') });
    // 3. data frames at the size limit both ways: the echo adds 5 bytes ("echo:"), so send 64 KiB - 5
    // and the reply is exactly a maximum-size data frame (64 KiB payload => body of 64 KiB + 17).
    const blob = randomBytes(65536 - 5);
    peer.write(node.cipher.seal(FRAME_DATA, blob));
    const e2 = node.cipher.open(await peer.readFrame(DEFAULT_LIMITS.frame.dataBody));
    assert.equal(e2.type, FRAME_DATA);
    assert.deepEqual(e2.payload, Buffer.concat([Buffer.from('echo:'), blob]));
    assert.equal(e2.payload.length, 65536);
    // 4. keepalive consumes a counter on each side and is not echoed; the next frame still lines up
    peer.write(node.cipher.seal(FRAME_KEEPALIVE));
    peer.write(node.cipher.seal(FRAME_CONTROL, Buffer.from('after keepalive')));
    const e3 = node.cipher.open(await peer.readFrame(limit));
    assert.equal(e3.payload.toString(), 'echo:after keepalive');
  }

  it('Node client -> Python server: equal SAS, mutual identity, encrypted exchange both ways', async () => {
    const pySeed = seedHex();
    const pyId = Identity.fromSeed(Buffer.from(pySeed, 'hex'));
    const node = Identity.generate();
    const peer = spawnPeer(['server', '--seed', pySeed, '--name', 'PyServer', '--host', 'py-box', '--editor', 'CPython']);
    const res = await nodeClient(peer, node, pyId.deviceId);

    const pySas = (await peer.event('SAS ')).slice(4);
    assert.equal(res.sas, pySas, 'both sides must show the same verification code');
    assert.equal(formatSas(res.sas).length, 7);
    assert.equal(res.peer.deviceId, pyId.deviceId);
    assert.deepEqual({ n: res.peer.name, h: res.peer.host, e: res.peer.editor }, { n: 'PyServer', h: 'py-box', e: 'CPython' });
    const pyPeer = (await peer.event('PEER ')).split(' ');
    assert.equal(pyPeer[1], node.deviceId, 'python identified the node client');
    assert.equal(pyPeer[2], SELF.name);

    await exchange(res, peer);
    peer.closeInput();
    assert.equal(await peer.exited, 0);
  });

  it('Python client -> Node server: equal SAS, mutual identity, encrypted exchange both ways', async () => {
    const pySeed = seedHex();
    const pyId = Identity.fromSeed(Buffer.from(pySeed, 'hex'));
    const node = Identity.generate();
    const peer = spawnPeer(['client', '--seed', pySeed, '--peer-id', node.deviceId, '--name', 'PyClient', '--host', 'py-laptop', '--editor', 'CPython']);
    const res = await nodeServer(peer, node);

    const pySas = (await peer.event('SAS ')).slice(4);
    assert.equal(res.sas, pySas);
    assert.equal(res.peer.deviceId, pyId.deviceId);
    assert.equal(res.peer.name, 'PyClient');
    const pyPeer = (await peer.event('PEER ')).split(' ');
    assert.equal(pyPeer[1], node.deviceId);

    await exchange(res, peer);
    peer.closeInput();
    assert.equal(await peer.exited, 0);
  });

  it('many sessions in a row all agree (random ephemerals, nonces and identities)', async () => {
    for (let i = 0; i < 6; i++) {
      const pySeed = seedHex();
      const pyId = Identity.fromSeed(Buffer.from(pySeed, 'hex'));
      const peer = spawnPeer(['server', '--seed', pySeed]);
      const res = await nodeClient(peer, Identity.generate(), pyId.deviceId);
      assert.equal(res.sas, (await peer.event('SAS ')).slice(4));
      peer.closeInput();
      await peer.exited;
    }
  });

  it('Node client refuses a Python server that is not the intended device (Identity mismatch)', async () => {
    const peer = spawnPeer(['server', '--seed', seedHex()]);
    await assert.rejects(
      nodeClient(peer, Identity.generate(), Identity.generate().deviceId),
      (e: unknown) => e instanceof CryptoError && e.code === 'identity-mismatch',
    );
  });

  it('Python client refuses a Node server that is not the intended device', async () => {
    const node = Identity.generate();
    const peer = spawnPeer(['client', '--seed', seedHex(), '--peer-id', Identity.generate().deviceId]);
    await nodeServer(peer, node).catch(() => undefined); // node side completes before python decides
    assert.equal(await peer.exited, 4);
    assert.ok(peer.events.some((l) => l.startsWith('REJECT identity-mismatch')), JSON.stringify(peer.events));
  });

  it('tamper: a corrupted frame from Python is rejected by Node', async () => {
    const pySeed = seedHex();
    const pyId = Identity.fromSeed(Buffer.from(pySeed, 'hex'));
    const peer = spawnPeer(['server', '--seed', pySeed, '--tamper']);
    const res = await nodeClient(peer, Identity.generate(), pyId.deviceId);
    const hello = res.cipher.open(await peer.readFrame(DEFAULT_LIMITS.frame.controlBody));
    assert.equal(hello.payload.toString(), 'hello from python');
    const bad = await peer.readFrame(DEFAULT_LIMITS.frame.controlBody);
    assert.throws(() => res.cipher.open(bad), CryptoError);
    // and the cipher stays dead
    assert.throws(() => res.cipher.open(bad), CryptoError);
    peer.kill();
  });

  it('tamper: a corrupted frame from Node is rejected by Python (connection ends, no echo)', async () => {
    const pySeed = seedHex();
    const pyId = Identity.fromSeed(Buffer.from(pySeed, 'hex'));
    const peer = spawnPeer(['server', '--seed', pySeed]);
    const res = await nodeClient(peer, Identity.generate(), pyId.deviceId);
    res.cipher.open(await peer.readFrame(DEFAULT_LIMITS.frame.controlBody)); // hello
    const frame = res.cipher.seal(FRAME_CONTROL, Buffer.from('do not echo me'));
    frame[frame.length - 1]! ^= 1;
    peer.write(frame);
    assert.equal(await peer.exited, 3);
    assert.ok(peer.events.some((l) => l.startsWith('REJECT frame')), JSON.stringify(peer.events));
    assert.ok(!peer.events.some((l) => l.startsWith('RECV')), 'python must not have processed the tampered frame');
  });

  it('replayed frame from Node is rejected by Python', async () => {
    const pySeed = seedHex();
    const pyId = Identity.fromSeed(Buffer.from(pySeed, 'hex'));
    const peer = spawnPeer(['server', '--seed', pySeed]);
    const res = await nodeClient(peer, Identity.generate(), pyId.deviceId);
    res.cipher.open(await peer.readFrame(DEFAULT_LIMITS.frame.controlBody));
    const frame = res.cipher.seal(FRAME_CONTROL, Buffer.from('once'));
    peer.write(frame);
    res.cipher.open(await peer.readFrame(DEFAULT_LIMITS.frame.controlBody)); // echo of the first copy
    peer.write(frame); // replay
    assert.equal(await peer.exited, 3);
  });
});
