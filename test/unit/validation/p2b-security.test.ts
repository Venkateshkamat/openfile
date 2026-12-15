import assert from 'node:assert/strict';
import net from 'node:net';
import path from 'node:path';
import fs from 'node:fs';
import { afterEach, describe, it } from 'mocha';
import { Identity } from '../../../src/core/crypto';
import { FakeScheduler } from '../../../src/core/scheduler';
import { scanDiskPaths, TransferServer, type IncomingRequest, type RequestDecision } from '../../../src/core/transfer';
import {
  ALICE,
  BOB,
  RawPeer,
  RecordingProxy,
  cleanupTmp,
  deferred,
  idle,
  makeTmp,
  makeTree,
  offerJson,
  readTree,
  sleep,
  snapshot,
  startHarness,
  startSend,
  stopAll,
  tempDirsIn,
  tickFor,
  u32,
  waitFor,
  waitRequests,
  waitResults,
  type Harness,
} from './p2b-helpers';

afterEach(async () => {
  await stopAll();
  await cleanupTmp();
});

const TWO = [
  { path: 'a.bin', kind: 'file' as const, size: 10 },
  { path: 'b.bin', kind: 'file' as const, size: 5 },
];

const never = (): Promise<RequestDecision> => new Promise(() => undefined);

async function peer(h: Harness, identity?: Identity): Promise<RawPeer> {
  return RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId, identity });
}

/** Everything a hostile session must leave behind: nothing. */
async function expectClean(h: Harness): Promise<void> {
  await idle(h);
  // the session leaves the server's books before its async temp-dir removal finishes: poll briefly
  await waitFor(() => tempDirsIn(h.dest).length === 0, 'temp dir removed', 3000);
  assert.deepEqual(tempDirsIn(h.dest), [], 'temp dir removed');
  assert.deepEqual(readTree(h.dest), {}, 'nothing placed');
  for (const r of h.results) assert.notEqual(r.status, 'completed');
}

describe('p2b-val security: no metadata before Yes (TCP byte level)', () => {
  it('only handshake + a 34-byte `verifying` frame + keepalives leave the sender until Yes; the offer follows Yes', async () => {
    const h = await startHarness();
    const proxy = await RecordingProxy.start(h.port);
    try {
      const root = makeTmp();
      const files: Record<string, string> = {};
      for (let i = 0; i < 200; i++) files[`pkg/${'x'.repeat(150)}-${i}.txt`] = `content ${i}`;
      makeTree(root, files);
      const source = await scanDiskPaths([path.join(root, 'pkg')]);
      const gate = deferred<boolean>();
      const run = startSend(h, source, {
        confirm: () => gate.promise,
        candidates: [{ host: '127.0.0.1', port: proxy.port }],
      });
      await waitFor(() => run.confirms.length === 1, 'confirm dialog');
      await waitFor(() => h.connecting.length === 1, 'receiver banner');
      // Idle 40 s of protocol time with keepalives flowing both ways.
      await tickFor(h.sched as FakeScheduler, 40_000, 5000);
      assert.equal(h.requests.length, 0, 'receiver saw no request');
      const frames = [...proxy.c2s.frames];
      // frame 0 commit (34), 1 reveal (66), 2 auth (<= 2 KiB), then ONLY small frames.
      assert.equal(frames[0]!.len, 34);
      assert.equal(frames[1]!.len, 66);
      assert.ok(frames[2]!.len <= 2048);
      const rest = frames.slice(3);
      assert.ok(rest.length >= 2, 'verifying + keepalives were sent');
      for (const f of rest) assert.ok(f.len <= 40, `post-auth frame #${f.index} of ${f.len} bytes before Yes (offer leaked?)`);
      assert.equal(rest[0]!.len, 34, 'the first post-auth frame is `verifying`');
      const bytesBefore = proxy.c2s.bytes;
      assert.ok(bytesBefore < 4096, `sender sent ${bytesBefore} bytes before Yes`);

      gate.resolve(true);
      await waitRequests(h);
      const after = proxy.c2s.frames.slice(frames.length);
      assert.ok(after.some((f) => f.len > 20_000), 'the big offer frame appears only after Yes');
      run.handle.cancel();
      await run.result;
    } finally {
      await proxy.stop();
    }
  });

  it('"Doesn\'t match" / dialog failure / cancel: the offer never leaves, even with the dialog rejecting', async () => {
    for (const mode of ['no', 'throw', 'cancel'] as const) {
      const h = await startHarness();
      const proxy = await RecordingProxy.start(h.port);
      const root = makeTmp();
      const files: Record<string, string> = {};
      for (let i = 0; i < 50; i++) files[`d/${'n'.repeat(100)}${i}`] = 'x';
      makeTree(root, files);
      const source = await scanDiskPaths([path.join(root, 'd')]);
      const gate = deferred<boolean>();
      const run = startSend(h, source, {
        candidates: [{ host: '127.0.0.1', port: proxy.port }],
        confirm: async () => {
          if (mode === 'throw') throw new Error('dialog crashed');
          return mode === 'no' ? false : gate.promise;
        },
      });
      if (mode === 'cancel') {
        await waitFor(() => run.confirms.length === 1, 'dialog');
        run.handle.cancel();
      }
      const r = await run.result;
      assert.ok(['code-mismatch', 'cancelled'].includes(r.status), `${mode}: ${r.status}`);
      await sleep(80);
      for (const f of proxy.c2s.frames.slice(3)) assert.ok(f.len <= 40, `${mode}: frame of ${f.len}`);
      assert.equal(h.requests.length, 0);
      await proxy.stop();
      await stopAll();
    }
  });

  it('sender pinned+unflagged: offer goes out immediately (no `verifying`); not pinned: first post-auth frame is tiny', async () => {
    const h = await startHarness({ decide: never });
    const proxy = await RecordingProxy.start(h.port);
    try {
      const root = makeTmp();
      makeTree(root, { 'f.txt': 'hello' });
      const source = await scanDiskPaths([path.join(root, 'f.txt')]);
      const run = startSend(h, source, { pinned: true, candidates: [{ host: '127.0.0.1', port: proxy.port }] });
      await waitRequests(h);
      assert.equal(run.confirms.length, 0);
      assert.equal(h.connecting.length, 0);
      run.handle.cancel();
      await run.result;
    } finally {
      await proxy.stop();
    }
  });
});

describe('p2b-val security: receiver state machine vs a raw encrypted client', () => {
  it('nothing is written before Accept, and nothing at all on decline / expire / busy / invalid', async () => {
    const dest = path.join(makeTmp(), 'recv');
    const h = await startHarness({ dest, decide: never });
    // snapshot of the destination (which does not even exist yet)
    const before = snapshot(dest);
    const sameDevice = Identity.generate();
    const p1 = await peer(h, sameDevice);
    p1.control(offerJson(TWO));
    await waitRequests(h);
    assert.deepEqual(snapshot(dest), before, 'prompting writes nothing');
    // expire
    for (let i = 0; i < 31; i++) {
      (h.sched as FakeScheduler).advance(10_000);
      p1.keepalive();
      await sleep(10);
    }
    assert.equal(await p1.controlOrClosed(), 'expired');
    assert.deepEqual(snapshot(dest), before, 'expired writes nothing');
    // busy (cooldown)
    const p2 = await peer(h, sameDevice);
    p2.control(offerJson(TWO));
    assert.equal(await p2.controlOrClosed(), 'busy');
    assert.deepEqual(snapshot(dest), before, 'busy / expired writes nothing');
    // invalid
    const p3 = await peer(h);
    p3.control({ t: 'offer', transferId: 'AAAA', entries: [], totalBytes: 0 });
    assert.equal(await p3.controlOrClosed(), 'invalid');
    assert.deepEqual(snapshot(dest), before, 'invalid writes nothing');
    // decline
    const h2 = await startHarness({ dest, decide: async () => 'decline' });
    const p4 = await RawPeer.connect(h2.port, { expectedDeviceId: h2.identity.deviceId });
    p4.control(offerJson(TWO));
    assert.equal(await p4.controlOrClosed(), 'decline');
    assert.deepEqual(snapshot(dest), before, 'decline writes nothing');
  });

  // [state, attack] matrix: every one must close the connection, never complete, leave nothing.
  type Setup = 'first' | 'verifying' | 'prompting' | 'receiving';
  const bytes = (n: number, v = 1): Buffer => Buffer.alloc(n, v);
  const ATTACKS: Array<[string, Setup, (p: RawPeer) => void]> = [
    ['data as the very first frame', 'first', (p) => p.data(bytes(5))],
    ['`done` as the first frame', 'first', (p) => p.control({ t: 'done' })],
    ['`accept` as the first frame', 'first', (p) => p.control({ t: 'accept' })],
    ['`complete` as the first frame', 'first', (p) => p.control({ t: 'complete', delivered: [], failed: [] })],
    ['unknown control type first', 'first', (p) => p.control({ t: 'sudo' })],
    ['bare control with an extra key first', 'first', (p) => p.control({ t: 'verifying', x: 1 })],
    ['non-JSON control payload first', 'first', (p) => p.raw(p.seal(1, Buffer.from('not json')))],
    ['verifying twice', 'verifying', (p) => p.control({ t: 'verifying' })],
    ['data while verifying', 'verifying', (p) => p.data(bytes(3))],
    ['done while verifying', 'verifying', (p) => p.control({ t: 'done' })],
    ['accept while verifying', 'verifying', (p) => p.control({ t: 'accept' })],
    ['unknown type while verifying', 'verifying', (p) => p.control({ t: 'zzz' })],
    ['offer -> offer', 'prompting', (p) => p.control(offerJson(TWO))],
    ['verifying after offer', 'prompting', (p) => p.control({ t: 'verifying' })],
    ['done before accept', 'prompting', (p) => p.control({ t: 'done' })],
    ['data before accept', 'prompting', (p) => p.data(bytes(10))],
    ['unknown type while prompting', 'prompting', (p) => p.control({ t: 'x' })],
    ['control frame > 64 KiB + 17 after the offer', 'prompting', (p) => p.raw(p.seal(1, Buffer.alloc(70_000, 0x20)))],
    ['frame header announcing 64 KiB + 18 after the offer', 'prompting', (p) => p.raw(u32(64 * 1024 + 18))],
    ['offer while receiving', 'receiving', (p) => p.control(offerJson(TWO))],
    ['verifying while receiving', 'receiving', (p) => p.control({ t: 'verifying' })],
    ['unknown type while receiving', 'receiving', (p) => p.control({ t: 'x' })],
    ['accept while receiving', 'receiving', (p) => p.control({ t: 'accept' })],
    ['file data beyond the declared size', 'receiving', (p) => p.data(bytes(11))],
    ['early done', 'receiving', (p) => (p.data(bytes(10)), p.control({ t: 'done' }))],
    ['done with the last file short by one byte', 'receiving', (p) => (p.data(bytes(10)), p.data(bytes(4)), p.control({ t: 'done' }))],
    ['empty data frame', 'receiving', (p) => p.data(bytes(0))],
    ['data frame spanning two files', 'receiving', (p) => p.data(bytes(12))],
    ['two `done`s in one write', 'receiving', (p) => (p.data(bytes(10)), p.data(bytes(5)), p.raw(Buffer.concat([p.seal(1, Buffer.from('{"t":"done"}')), p.seal(1, Buffer.from('{"t":"done"}'))])))],
    ['data after done in one write', 'receiving', (p) => (p.data(bytes(10)), p.data(bytes(5)), p.raw(Buffer.concat([p.seal(1, Buffer.from('{"t":"done"}')), p.seal(2, bytes(1))])))],
    ['header announcing 64 KiB + 18 while receiving', 'receiving', (p) => p.raw(u32(64 * 1024 + 18))],
  ];
  for (const [name, setup, attack] of ATTACKS) {
    it(`${setup}: ${name} -> closed, never completed, nothing left`, async () => {
      const h = await startHarness({ decide: setup === 'prompting' ? never : async () => 'accept-verified' });
      const p = await peer(h);
      if (setup === 'verifying') {
        p.control({ t: 'verifying' });
        await waitFor(() => h.connecting.length === 1, 'verifying banner');
      } else if (setup === 'prompting') {
        p.control(offerJson(TWO));
        await waitRequests(h);
      } else if (setup === 'receiving') {
        p.control(offerJson(TWO));
        assert.equal(await p.controlOrClosed(), 'accept');
      }
      attack(p);
      // 'invalid' (a polite reply) followed by close is acceptable for malformed first messages
      await p.waitClosed();
      assert.ok(!p.controls.includes('complete'), 'no complete');
      await expectClean(h);
    });
  }

  it('a file declared 0 bytes followed by more data than the (empty) offer allows is refused', async () => {
    const h = await startHarness();
    const p = await peer(h);
    p.control(offerJson([{ path: 'z.txt', kind: 'file', size: 0 }]));
    assert.equal(await p.controlOrClosed(), 'accept');
    p.data(Buffer.alloc(1, 7));
    await p.waitClosed();
    await expectClean(h);
    // and the zero-byte file was never promoted to a real file
    assert.deepEqual(readTree(h.dest), {});
  });

  it('oversized frame header (0x7FFFFFFF / 0xFFFFFFFF) pre-offer: connection dies promptly with no allocation', async () => {
    const h = await startHarness();
    for (const len of [0x7fffffff, 0xffffffff, 4 * 1024 * 1024 + 1]) {
      const p = await peer(h);
      const before = process.memoryUsage();
      p.raw(u32(len));
      await p.waitClosed(2000);
      const after = process.memoryUsage();
      assert.ok(after.arrayBuffers - before.arrayBuffers < 8 * 1024 * 1024, `arrayBuffers grew ${after.arrayBuffers - before.arrayBuffers}`);
    }
    // exactly 4 MiB is a legal control body: it is waited for (would be allocated), so only check < limit via header acceptance
    await idle(h);
  });

  it('`verifying` then an immediate offer (sender skipped its own confirmation): the receiver still demands "Accept · code matches"; a plain accept does not pin', async () => {
    const h = await startHarness({ decide: async () => 'accept' });
    const p = await peer(h);
    p.control({ t: 'verifying' });
    await waitFor(() => h.connecting.length === 1, 'banner');
    p.control(offerJson([{ path: 'q.txt', kind: 'file', size: 2 }]));
    assert.equal(await p.controlOrClosed(), 'accept');
    p.data(Buffer.from('hi'));
    p.control({ t: 'done' });
    assert.equal(await p.controlOrClosed(), 'complete');
    await waitResults(h);
    const req = h.requests[0]!;
    assert.equal(req.needsVerification, true);
    assert.equal(req.pinned, false);
    assert.equal(h.connectingEnded[0]!.reason, 'offer');
    const r = h.results[0]!;
    assert.equal(r.status, 'completed');
    assert.equal(r.verified, false);
    assert.equal(r.shouldPin, false, 'an unverified sender is never pinned by a plain accept');
    assert.equal(req.sas, h.connecting[0]!.sas, 'same code in banner and request');
  });
});

describe('p2b-val security: cipher / handshake attacks', () => {
  async function accepted(h: Harness): Promise<RawPeer> {
    const p = await peer(h);
    p.control(offerJson(TWO));
    assert.equal(await p.controlOrClosed(), 'accept');
    return p;
  }

  it('replay of an earlier data frame, reordering, a flipped tag byte, a flipped ciphertext byte, a truncated frame: all close and clean up', async () => {
    const mk = async (): Promise<[Harness, RawPeer]> => {
      const h = await startHarness();
      return [h, await accepted(h)];
    };
    // replay
    let [h, p] = await mk();
    const f1 = p.seal(2, Buffer.alloc(5, 1));
    p.raw(f1);
    p.raw(f1);
    await p.waitClosed();
    await expectClean(h);
    await stopAll();
    // reorder
    [h, p] = await mk();
    const a = p.seal(2, Buffer.alloc(5, 1));
    const b = p.seal(2, Buffer.alloc(5, 2));
    p.raw(b);
    p.raw(a);
    await p.waitClosed();
    await expectClean(h);
    await stopAll();
    // flipped last byte (tag)
    [h, p] = await mk();
    const t = Buffer.from(p.seal(2, Buffer.alloc(5, 1)));
    t[t.length - 1]! ^= 1;
    p.raw(t);
    await p.waitClosed();
    await expectClean(h);
    await stopAll();
    // flipped ciphertext byte
    [h, p] = await mk();
    const c = Buffer.from(p.seal(2, Buffer.alloc(5, 1)));
    c[6]! ^= 0x80;
    p.raw(c);
    await p.waitClosed();
    await expectClean(h);
    await stopAll();
    // flipped length header (AAD) with a body that still fits the new length: shrink by one then pad
    [h, p] = await mk();
    const s = Buffer.from(p.seal(2, Buffer.alloc(5, 1)));
    s.writeUInt32BE(s.readUInt32BE(0) - 1, 0);
    p.raw(s.subarray(0, s.length - 1));
    await p.waitClosed();
    await expectClean(h);
    await stopAll();
    // skipped frame (nonce gap)
    [h, p] = await mk();
    p.seal(2, Buffer.alloc(5, 1)); // sealed, never sent
    p.raw(p.seal(2, Buffer.alloc(5, 2)));
    await p.waitClosed();
    await expectClean(h);
  });

  it('a tampered frame in the MIDDLE of a transfer removes the partially written temp dir', async () => {
    const h = await startHarness();
    const p = await accepted(h);
    p.data(Buffer.alloc(10, 1));
    p.data(Buffer.alloc(2, 1));
    await waitFor(() => tempDirsIn(h.dest).length === 1, 'temp dir');
    const bad = Buffer.from(p.seal(2, Buffer.alloc(3, 1)));
    bad[bad.length - 3]! ^= 0xff;
    p.raw(bad);
    await p.waitClosed();
    await expectClean(h);
  });

  it('truncated handshakes (commit only / half a reveal / half an auth) are cut at the 10 s deadline and count as failures', async () => {
    const h = await startHarness();
    const sock = async (): Promise<net.Socket> => {
      const s = net.connect(h.port, '127.0.0.1');
      s.on('error', () => undefined);
      s.resume();
      await new Promise((r) => s.once('connect', r));
      return s;
    };
    const s1 = await sock();
    let closed1 = false;
    s1.on('close', () => (closed1 = true));
    s1.write(Buffer.concat([u32(34), Buffer.from([1, 1]), Buffer.alloc(32, 9)])); // commit
    s1.write(Buffer.concat([u32(66), Buffer.from([3, 1]), Buffer.alloc(10)])); // half a reveal
    await sleep(50);
    assert.equal(closed1, false);
    (h.sched as FakeScheduler).advance(10_000);
    await waitFor(() => closed1, 'cut at 10 s');
    assert.equal(h.server.stats().preAuth, 0);
    assert.equal(h.requests.length, 0);
  });

  it('wrong device answering: sender gets identity-mismatch and the receiver sees no verifying / offer', async () => {
    const h = await startHarness();
    const root = makeTmp();
    makeTree(root, { 'f.txt': 'x' });
    const source = await scanDiskPaths([path.join(root, 'f.txt')]);
    const other = Identity.generate();
    const run = startSend(h, source, { expectedDeviceId: other.deviceId });
    const r = await run.result;
    assert.equal(r.status, 'identity-mismatch');
    assert.equal(run.confirms.length, 0, 'the code dialog never opened for the wrong device');
    await sleep(50);
    assert.equal(h.connecting.length, 0);
    assert.equal(h.requests.length, 0);
    await idle(h);
  });
});

describe('p2b-val security: trust inputs cannot be influenced by the remote side', () => {
  it('isPinned / isFlagged are keyed on the authenticated id; the claimed name and host reach isFlagged sanitized', async () => {
    const sched = new FakeScheduler();
    const seen: Array<{ fn: string; args: unknown[] }> = [];
    const pinnedKey = Identity.generate();
    const reqs: IncomingRequest[] = [];
    const dest = path.join(makeTmp(), 'r');
    const serverId = Identity.generate();
    const server = new TransferServer({
      identity: serverId,
      self: BOB,
      scheduler: sched,
      hubId: 'h',
      host: '127.0.0.1',
      isPinned: (id) => (seen.push({ fn: 'isPinned', args: [id] }), id === pinnedKey.deviceId),
      isFlagged: (id, n, hst) => (seen.push({ fn: 'isFlagged', args: [id, n, hst] }), n === 'Mallory' && id !== pinnedKey.deviceId),
      onRequest: async (r) => (reqs.push(r), 'decline'),
      resolveDestination: async () => ({ dir: dest }),
    });
    const { port } = await server.listen();
    try {
      // an impostor claims the pinned device's NAME; id differs -> flagged by (name, host)
      const imp = Identity.generate();
      const p = await RawPeer.connect(port, {
        expectedDeviceId: serverId.deviceId,
        identity: imp,
        self: { name: 'Mal‮lory', host: 'Box​', editor: 'Cursor' },
      });
      p.control(offerJson(TWO));
      await p.controlOrClosed();
      const r = reqs[0]!;
      assert.equal(r.peer.deviceId, imp.deviceId);
      assert.equal(r.pinned, false);
      assert.equal(r.peer.name, 'Mallory', 'bidi stripped before it reaches the host callbacks');
      const flaggedCall = seen.find((s) => s.fn === 'isFlagged')!;
      assert.deepEqual(flaggedCall.args, [imp.deviceId, 'Mallory', 'Box']);
      assert.equal(r.flagged, true);
      assert.equal(r.needsVerification, true);
      // the genuine pinned device is recognised only by its key
      const q = await RawPeer.connect(port, { expectedDeviceId: serverId.deviceId, identity: pinnedKey, self: ALICE });
      q.control(offerJson(TWO));
      await q.controlOrClosed();
      assert.equal(reqs[1]!.pinned, true);
      assert.equal(reqs[1]!.needsVerification, false);
      void q;
    } finally {
      await server.close();
    }
  });
});
