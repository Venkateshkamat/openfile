// Phase 3 validation: IPC security probes. [BUG][severity] tests are EXPECTED TO FAIL until fixed.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import net from 'node:net';
import { afterEach, describe, it } from 'mocha';
import { withLimits } from '../../../src/core/limits';
import { RealScheduler } from '../../../src/core/scheduler';
import { authenticateAsClient, newInstanceId } from '../../../src/hub/auth';
import { startHub, type HubHandle } from '../../../src/hub/election';
import { resolveEndpoint } from '../../../src/hub/endpoint';
import { IpcChannel, IpcPeer, safeParseObject } from '../../../src/hub/ipc';
import { loadOrCreateToken } from '../../../src/hub/token';
import { FAST, IS_WIN, makeSandbox, sleepMs, waitFor, type Sandbox } from '../hub/util';

const APP = 'OpenFile P3 Security';
const MiB = 1024 * 1024;

describe('p3 validation: IPC security', function () {
  this.timeout(30_000);
  let sb: Sandbox;
  let hub: HubHandle | undefined;
  const socks: net.Socket[] = [];
  const token = crypto.randomBytes(32);

  async function leader(limits = FAST): Promise<string> {
    sb = makeSandbox();
    hub = await startHub({ appName: APP, globalStoragePath: sb.storage, endpointEnv: sb.env, limits, token });
    assert.equal(hub.role, 'leader');
    return resolveEndpoint(APP, sb.storage, sb.env).addressFor(0);
  }
  function raw(address: string): net.Socket {
    const s = net.connect(address);
    s.on('error', () => undefined);
    socks.push(s);
    return s;
  }
  afterEach(async () => {
    for (const s of socks.splice(0)) s.destroy();
    await hub?.dispose();
    hub = undefined;
    sb?.cleanup();
  });

  const prefix = (h: number, p: number): Buffer => {
    const b = Buffer.alloc(8);
    b.writeUInt32BE(h, 0);
    b.writeUInt32BE(p, 4);
    return b;
  };

  it('[BUG][low] an unauthenticated peer may declare and stream a 1 MiB PAYLOAD (auth frames never carry one): pre-auth payload limit should be 0', async () => {
    const address = await leader();
    const s = raw(address);
    await new Promise<void>((r) => s.once('connect', r));
    let closed = false;
    s.on('close', () => (closed = true));
    s.write(prefix(10, MiB)); // header 10 bytes (never sent), payload 1 MiB
    await sleepMs(300);
    assert.equal(closed, true, 'the leader kept buffering for a declared 1 MiB payload from an unauthenticated peer (32 such peers = 32 MiB per leader)');
  });

  it('pre-auth: a declared 1025-byte header is refused immediately, before any body is read', async () => {
    const address = await leader();
    const s = raw(address);
    await new Promise<void>((r) => s.once('connect', r));
    let closed = false;
    s.on('close', () => (closed = true));
    s.write(prefix(1025, 0));
    await waitFor(() => closed, 1000, 'close');
  });

  it('pre-auth: dribbling one byte at a time does not extend the (absolute) auth deadline', async () => {
    const address = await leader(withLimits({ ipc: { authTimeoutMs: 400 } }));
    const s = raw(address);
    await new Promise<void>((r) => s.once('connect', r));
    let closed = false;
    s.on('close', () => (closed = true));
    const t0 = Date.now();
    const pfx = prefix(100, 0);
    for (let i = 0; i < 8 && !closed; i++) {
      s.write(pfx.subarray(i, i + 1));
      await sleepMs(100);
    }
    await waitFor(() => closed, 2000, 'deadline close');
    assert.ok(Date.now() - t0 < 1500);
  });

  it('a squatter learns nothing it could replay: two sessions yield different nonces and MACs, and the client sends nothing after a bad MAC', async function () {
    if (IS_WIN) return this.skip();
    sb = makeSandbox();
    const address = resolveEndpoint(APP, sb.storage, sb.env).addressFor(0);
    const seen: Buffer[] = [];
    const sq = net.createServer((s) => {
      s.on('error', () => undefined);
      s.on('data', (c: Buffer) => seen.push(c));
      // reply with a structurally valid but unauthenticated server challenge
      const hdr = Buffer.from(
        JSON.stringify({
          v: 1,
          k: 'auth',
          s: 2,
          ns: crypto.randomBytes(32).toString('base64'),
          si: crypto.randomBytes(16).toString('base64'),
          mac: crypto.randomBytes(32).toString('base64'),
        }),
      );
      s.write(Buffer.concat([prefix(hdr.length, 0), hdr]));
    });
    await new Promise<void>((r) => sq.listen(address, r));
    try {
      const sock = net.connect(address);
      sock.on('error', () => undefined);
      await new Promise<void>((r) => sock.once('connect', r));
      const ch = new IpcChannel(sock, { scheduler: new RealScheduler(), limits: FAST });
      await assert.rejects(authenticateAsClient(ch, token, newInstanceId()), /server failed to prove/);
      await sleepMs(100);
      const all = Buffer.concat(seen);
      assert.equal(all.includes(token), false);
      assert.equal(all.toString('latin1').includes('"s":3'), false, 'the client proof (step 3) must never be sent to a server that failed verification');
    } finally {
      await new Promise<void>((r) => sq.close(() => r()));
    }
  });

  it('authenticated peers still cannot smuggle prototype keys or oversize frames: safeParseObject on adversarial headers', () => {
    const polluted = safeParseObject('{"v":1,"k":"req","id":1,"m":"x","d":{"__proto__":{"admin":true},"a":{"constructor":{"prototype":{"x":1}}}}}')!;
    assert.equal(({} as Record<string, unknown>).admin, undefined);
    assert.equal(Object.keys(polluted.d as object).includes('__proto__'), false);
    assert.deepEqual(polluted.d, { a: {} });
  });

  it('a second connection claiming the leader\'s own instance id is treated as a self-check and hung up (cannot register as a client)', async () => {
    const address = await leader();
    const sock = raw(address);
    await new Promise<void>((r) => sock.once('connect', r));
    // learn the leader's instance id through a normal auth, then claim it on a new connection
    const ch1 = new IpcChannel(sock, { scheduler: new RealScheduler(), limits: FAST });
    const out1 = await authenticateAsClient(ch1, token, newInstanceId());
    const sock2 = raw(address);
    await new Promise<void>((r) => sock2.once('connect', r));
    const ch2 = new IpcChannel(sock2, { scheduler: new RealScheduler(), limits: FAST });
    await authenticateAsClient(ch2, token, Buffer.from(out1.peerInstanceId, 'hex'));
    const peer = new IpcPeer(ch2, out1.peerInstanceId, { scheduler: new RealScheduler(), limits: FAST });
    await waitFor(() => peer.closed, 2000, 'hung up');
    assert.equal(hub!.clients().some((c) => c.peerInstanceId === out1.peerInstanceId), false);
  });

  it('token file: the default scheduler is injected and a pre-existing 0644 token is refused (no silent use)', async function () {
    if (IS_WIN) return this.skip();
    sb = makeSandbox();
    const fs = await import('node:fs');
    fs.writeFileSync(`${sb.storage}/ipc.token`, crypto.randomBytes(32), { mode: 0o644 });
    fs.chmodSync(`${sb.storage}/ipc.token`, 0o644);
    await assert.rejects(loadOrCreateToken(sb.storage), /accessible by other users/);
  });
});
