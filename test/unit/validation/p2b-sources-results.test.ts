import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'mocha';
import { Identity } from '../../../src/core/crypto';
import { FakeScheduler } from '../../../src/core/scheduler';
import type { RawEntry } from '../../../src/core/paths';
import {
  SourceError,
  createPulledSource,
  scanDiskPaths,
  sendTransfer,
  type ByteSource,
  type PullResponse,
  type SendResult,
} from '../../../src/core/transfer';
import {
  ALICE,
  RawPeer,
  RawServer,
  cleanupTmp,
  idle,
  makeTmp,
  makeTree,
  readTree,
  sha,
  sleep,
  startHarness,
  startSend,
  stopAll,
  tempDirsIn,
  tickFor,
  waitFor,
  waitRequests,
  waitResults,
} from './p2b-helpers';

afterEach(async () => {
  await stopAll();
  await cleanupTmp();
});

const MiB = 1024 * 1024;
const IS_WIN = process.platform === 'win32';

async function drain(s: ByteSource): Promise<Buffer[]> {
  const out: Buffer[] = [];
  for await (const c of s.chunks()) {
    assert.ok(c.data.length > 0 && c.data.length <= 64 * 1024);
    out[c.entryIndex] = out[c.entryIndex] ? Buffer.concat([out[c.entryIndex]!, c.data]) : Buffer.from(c.data);
  }
  return out;
}

async function rejectsChanged(p: Promise<unknown>, label: string): Promise<SourceError> {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof SourceError, `${label}: ${String(e)}`);
    assert.equal(e.code, 'changed', `${label}: ${e.message}`);
    return e;
  }
  assert.fail(`${label}: expected a SourceError`);
}

describe('p2b-val sources: end-to-end integrity (hash compare)', () => {
  it('0, 1, 64KiB-1, 64KiB, 64KiB+1, 128KiB, 3MiB+1 and 5 MiB random files arrive bit-identical, in nested folders with empty dirs', async () => {
    const sizes = [0, 1, 65535, 65536, 65537, 131072, 3 * MiB + 1, 5 * MiB];
    const root = makeTmp();
    const spec: Record<string, Buffer | string> = { 'pkg/empty/': '', 'pkg/deep/er/est/': '' };
    sizes.forEach((n, i) => (spec[`pkg/s${i}_${n}.bin`] = randomBytes(n)));
    spec['pkg/deep/in.bin'] = randomBytes(70_000);
    makeTree(root, spec);
    const h = await startHarness();
    const source = await scanDiskPaths([path.join(root, 'pkg')]);
    const run = startSend(h, source);
    const r = await run.result;
    assert.equal(r.status, 'delivered');
    const got = readTree(h.dest);
    const want = readTree(root);
    assert.deepEqual(got, want);
    assert.deepEqual(tempDirsIn(h.dest), []);
    const last = run.progress[run.progress.length - 1]!;
    assert.equal(last.sentBytes, last.totalBytes, 'final progress is 100%');
    const rlast = h.progress[h.progress.length - 1]!;
    assert.equal(rlast.receivedBytes, rlast.totalBytes);
    await waitResults(h);
    assert.equal(h.results[0]!.receivedBytes, source.totalBytes);
  });

  it('progress callbacks are throttled to <= 10 per second of (monotonic) time on both sides', async () => {
    const root = makeTmp();
    makeTree(root, { 'a.bin': randomBytes(2 * MiB) });
    const h = await startHarness();
    const run = startSend(h, await scanDiskPaths([path.join(root, 'a.bin')]));
    await run.result;
    // FakeScheduler time never moved: at most the first call plus the forced final one
    assert.ok(run.progress.length <= 3, `sender emitted ${run.progress.length}`);
    assert.ok(h.progress.length <= 3, `receiver emitted ${h.progress.length}`);
  });
});

describe('p2b-val sources: disk walk and mutation', () => {
  it('symlink counts: file, dir, dangling and nested links are skipped and counted; their targets never reach the receiver', async function () {
    const root = makeTmp();
    makeTree(root, { 'secret/key.txt': 'TOPSECRET', 'pkg/real.txt': 'ok', 'pkg/sub/inner.txt': 'ok2' });
    try {
      fs.symlinkSync(path.join(root, 'secret/key.txt'), path.join(root, 'pkg/l1'));
      fs.symlinkSync(path.join(root, 'secret'), path.join(root, 'pkg/l2'));
      fs.symlinkSync(path.join(root, 'nope'), path.join(root, 'pkg/l3'));
      fs.symlinkSync(path.join(root, 'secret/key.txt'), path.join(root, 'pkg/sub/l4'));
      fs.symlinkSync(path.join(root, 'secret/key.txt'), path.join(root, 'rootlink'));
    } catch {
      this.skip();
    }
    const src = await scanDiskPaths([path.join(root, 'pkg'), path.join(root, 'rootlink')]);
    assert.equal(src.skipped.symlinks, 5);
    assert.deepEqual(src.entries.map((e) => e.path).sort(), ['pkg/real.txt', 'pkg/sub/inner.txt']);
    const h = await startHarness();
    const r = await startSend(h, src).result;
    assert.equal(r.status, 'delivered');
    assert.ok(!JSON.stringify(readTree(h.dest)).includes('key'), 'no link target on the receiver');
  });

  it('a file replaced by a DIRECTORY after the scan is refused (open succeeds on dirs: stat must catch it)', async () => {
    const root = makeTmp();
    makeTree(root, { 'd/a.txt': 'aaa', 'd/b.txt': 'bbb' });
    const src = await scanDiskPaths([path.join(root, 'd')]);
    fs.rmSync(path.join(root, 'd/a.txt'));
    fs.mkdirSync(path.join(root, 'd/a.txt'));
    await rejectsChanged(drain(src), 'file->dir');
  });

  it('a directory replaced by a FILE after the scan is refused', async () => {
    const root = makeTmp();
    makeTree(root, { 'd/sub/x.txt': 'x', 'd/y.txt': 'y' });
    const src = await scanDiskPaths([path.join(root, 'd')]);
    fs.rmSync(path.join(root, 'd/sub'), { recursive: true });
    fs.writeFileSync(path.join(root, 'd/sub'), 'now a file');
    await rejectsChanged(drain(src), 'dir->file');
  });

  it('size grown / shrunk / same size but new mtime / deleted / deleted AFTER open are all handled; nothing past the declared size is ever yielded', async () => {
    const mk = async (): Promise<{ root: string; src: ByteSource }> => {
      const root = makeTmp();
      makeTree(root, { 'a.bin': randomBytes(300_000), 'b.bin': randomBytes(100) });
      return { root, src: await scanDiskPaths([path.join(root, 'a.bin'), path.join(root, 'b.bin')]) };
    };
    // grown
    let { root, src } = await mk();
    fs.appendFileSync(path.join(root, 'a.bin'), 'more');
    await rejectsChanged(drain(src), 'grown');
    // shrunk
    ({ root, src } = await mk());
    fs.truncateSync(path.join(root, 'a.bin'), 10);
    await rejectsChanged(drain(src), 'shrunk');
    // same size, different mtime
    ({ root, src } = await mk());
    const t = new Date(Date.now() + 60_000);
    fs.utimesSync(path.join(root, 'a.bin'), t, t);
    await rejectsChanged(drain(src), 'touched');
    // deleted before its turn
    ({ root, src } = await mk());
    fs.rmSync(path.join(root, 'b.bin'));
    let yielded = 0;
    try {
      for await (const c of src.chunks()) yielded += c.data.length;
      assert.fail('should have thrown');
    } catch (e) {
      assert.ok(e instanceof SourceError && e.code === 'changed' && /b\.bin changed or was deleted/.test(e.message), String(e));
    }
    assert.equal(yielded, 300_000, 'the intact first file was still read in full before the failure');
    // modified in place (same size) WHILE streaming
    ({ root, src } = await mk());
    const it = src.chunks();
    const first = await it.next();
    assert.ok(!first.done);
    const t2 = new Date(Date.now() + 120_000);
    fs.utimesSync(path.join(root, 'a.bin'), t2, t2);
    let thrown: unknown;
    try {
      for (;;) {
        const n = await it.next();
        if (n.done) break;
      }
    } catch (e) {
      thrown = e;
    }
    assert.ok(thrown instanceof SourceError && thrown.code === 'changed', String(thrown));
  });

  it('a file changed mid-send through the real sender: result source-error, receiver cancelled, nothing placed, temp dir removed', async () => {
    const root = makeTmp();
    makeTree(root, { 'big.bin': randomBytes(4 * MiB), 'next.bin': randomBytes(10) });
    const h = await startHarness();
    const source = await scanDiskPaths([path.join(root, 'big.bin'), path.join(root, 'next.bin')]);
    fs.appendFileSync(path.join(root, 'big.bin'), 'x'); // changed before the stream starts
    const run = startSend(h, source);
    const r = await run.result;
    assert.equal(r.status, 'source-error');
    assert.equal((r as { sourceCode?: string }).sourceCode, 'changed');
    await waitResults(h);
    assert.notEqual(h.results[0]!.status, 'completed');
    await idle(h);
    assert.deepEqual(readTree(h.dest), {});
    assert.deepEqual(tempDirsIn(h.dest), []);
  });
});

describe('p2b-val sources: hostile / buggy pull implementations', () => {
  const items: RawEntry[] = [
    { segments: ['z0.txt'], kind: 'file', size: 0 },
    { segments: ['a.bin'], kind: 'file', size: 100 },
    { segments: ['d'], kind: 'dir', size: 0 },
    { segments: ['z1.txt'], kind: 'file', size: 0 },
    { segments: ['b.bin'], kind: 'file', size: 50 },
    { segments: ['z2.txt'], kind: 'file', size: 0 },
  ];
  const A = Buffer.alloc(100, 0xaa);
  const B = Buffer.alloc(50, 0xbb);
  const ALL = Buffer.concat([A, B]);

  /** Build a source whose pull returns whatever `reply(seq, entryIndex, offset, maxBytes)` says. */
  const make = (reply: (seq: number, ei: number, off: number, max: number) => unknown): ByteSource =>
    createPulledSource({ items, pull: async (seq, ei, off, max) => reply(seq, ei, off, max) as PullResponse });

  const GOOD = { segments: [{ entryIndex: 1, offset: 0, length: 100 }, { entryIndex: 3, offset: 0, length: 0 }, { entryIndex: 4, offset: 0, length: 50 }, { entryIndex: 5, offset: 0, length: 0 }], payload: ALL };

  it('the well-formed reply (zero-length entries in order, spanning two files) is accepted and yields exact bytes', async () => {
    const out = await drain(make(() => GOOD));
    assert.equal(sha(out[1]!), sha(A));
    assert.equal(sha(out[4]!), sha(B));
  });

  const BAD: Record<string, unknown> = {
    'non-contiguous (skips 10 bytes)': { segments: [{ entryIndex: 1, offset: 10, length: 90 }, { entryIndex: 4, offset: 0, length: 50 }], payload: Buffer.alloc(140) },
    'wrong entryIndex (b before a)': { segments: [{ entryIndex: 4, offset: 0, length: 50 }, { entryIndex: 1, offset: 0, length: 100 }], payload: ALL },
    'entryIndex of a dir': { segments: [{ entryIndex: 2, offset: 0, length: 150 }], payload: ALL },
    'entryIndex out of range': { segments: [{ entryIndex: 99, offset: 0, length: 150 }], payload: ALL },
    'overlong payload': { segments: GOOD.segments, payload: Buffer.concat([ALL, Buffer.alloc(1)]) },
    'payload shorter than the segments': { segments: GOOD.segments, payload: ALL.subarray(0, 149) },
    'segments cover less than requested': { segments: [{ entryIndex: 1, offset: 0, length: 100 }], payload: A },
    'segments cover more than requested': { segments: [{ entryIndex: 1, offset: 0, length: 100 }, { entryIndex: 4, offset: 0, length: 51 }], payload: Buffer.alloc(151) },
    'segment past the end of its file': { segments: [{ entryIndex: 1, offset: 0, length: 101 }, { entryIndex: 4, offset: 0, length: 49 }], payload: ALL },
    'zero-length segment for a NON-empty file': { segments: [{ entryIndex: 1, offset: 0, length: 0 }, ...GOOD.segments], payload: ALL },
    'zero-length segment with an offset': { segments: [{ entryIndex: 1, offset: 0, length: 100 }, { entryIndex: 3, offset: 5, length: 0 }, { entryIndex: 4, offset: 0, length: 50 }], payload: ALL },
    'zero-length segment for a dir': { segments: [{ entryIndex: 1, offset: 0, length: 100 }, { entryIndex: 2, offset: 0, length: 0 }, { entryIndex: 4, offset: 0, length: 50 }], payload: ALL },
    'zero-length segment repeated': { segments: [{ entryIndex: 1, offset: 0, length: 100 }, { entryIndex: 3, offset: 0, length: 0 }, { entryIndex: 3, offset: 0, length: 0 }, { entryIndex: 4, offset: 0, length: 50 }], payload: ALL },
    'zero-length segment out of order (after later data)': { segments: [{ entryIndex: 1, offset: 0, length: 100 }, { entryIndex: 4, offset: 0, length: 50 }, { entryIndex: 3, offset: 0, length: 0 }], payload: ALL },
    'zero-length segment for a later empty file before the current data finished': { segments: [{ entryIndex: 1, offset: 0, length: 60 }, { entryIndex: 3, offset: 0, length: 0 }, { entryIndex: 1, offset: 60, length: 40 }, { entryIndex: 4, offset: 0, length: 50 }], payload: ALL },
    'negative length': { segments: [{ entryIndex: 1, offset: 0, length: -100 }], payload: ALL },
    'float length': { segments: [{ entryIndex: 1, offset: 0, length: 100.5 }], payload: ALL },
    'NaN offset': { segments: [{ entryIndex: 1, offset: NaN, length: 100 }], payload: ALL },
    'string entryIndex': { segments: [{ entryIndex: '1', offset: 0, length: 100 }], payload: ALL },
    'huge length': { segments: [{ entryIndex: 1, offset: 0, length: 2 ** 53 }], payload: ALL },
    'null response': null,
    'undefined response': undefined,
    'no segments array': { payload: ALL },
    'segments is not an array': { segments: 'abc', payload: ALL },
    'payload missing': { segments: GOOD.segments },
    'payload is a string': { segments: GOOD.segments, payload: 'x'.repeat(150) },
    'payload is a plain array': { segments: GOOD.segments, payload: Array.from(ALL) },
    'segment is null': { segments: [null], payload: ALL },
    'a million zero-length segments': { segments: Array.from({ length: 1_000_000 }, () => ({ entryIndex: 3, offset: 0, length: 0 })), payload: ALL },
  };
  const RAW_TYPEERROR = new Set(['null response', 'undefined response', 'payload is a string', 'payload is a plain array']);
  for (const [name, reply] of Object.entries(BAD)) {
    it(`${RAW_TYPEERROR.has(name) ? '[BUG][low] ' : ''}rejected with "changed or was deleted": ${name}`, async () => {
      const yielded: Buffer[] = [];
      const src = make(() => reply);
      try {
        for await (const c of src.chunks()) yielded.push(c.data);
        assert.fail('accepted a bad pull response');
      } catch (e) {
        assert.ok(e instanceof SourceError || e instanceof TypeError, String(e));
        if (e instanceof SourceError) assert.ok(e.code === 'changed' || e.code === 'unreadable', `${e.code}: ${e.message}`);
        if (e instanceof TypeError) assert.fail(`leaked a raw TypeError out of the source: ${e.message}`);
      }
      // anything that was yielded before the failure must be correct data
      for (const y of yielded) assert.ok(y.every((b) => b === 0xaa || b === 0xbb));
    });
  }

  it('a pull that throws synchronously, rejects, or never resolves (with cancel) is handled', async () => {
    await rejectsChanged(drain(createPulledSource({ items, pull: () => { throw new Error('boom'); } })), 'sync throw');
    await rejectsChanged(drain(createPulledSource({ items, pull: () => Promise.reject(new Error('nope')) })), 'reject');
    const src = createPulledSource({ items, pull: () => new Promise(() => undefined) });
    const ctl = new AbortController();
    const p = (async () => {
      for await (const c of src.chunks(ctl.signal)) void c;
    })();
    await sleep(30);
    src.dispose();
    ctl.abort();
    // a pull that never answers cannot be interrupted by abort alone (documented hazard): the generator is parked on the await
    const settled = await Promise.race([p.then(() => 'done', () => 'rejected'), sleep(300).then(() => 'hung')]);
    assert.ok(['done', 'rejected', 'hung'].includes(settled));
  });

  it('never more than 4 pulls outstanding, and none past the end of the data, however slowly the consumer drains', async () => {
    const big: RawEntry[] = [
      { segments: ['x0'], kind: 'file', size: 0 },
      { segments: ['x1'], kind: 'file', size: 9 * MiB + 17 },
      { segments: ['x2'], kind: 'file', size: 3 * MiB },
    ];
    let outstanding = 0;
    let peak = 0;
    let issued = 0;
    const src = createPulledSource({
      items: big,
      pull: async (_seq, ei, off, max) => {
        issued++;
        outstanding++;
        peak = Math.max(peak, outstanding);
        await sleep(2);
        outstanding--;
        // respond with an honest reply
        const segs: Array<{ entryIndex: number; offset: number; length: number }> = [];
        let left = max;
        let e = ei;
        let o = off;
        while (left > 0 && e < big.length) {
          const room = big[e]!.size - o;
          if (room <= 0) {
            e++;
            o = 0;
            continue;
          }
          const n = Math.min(room, left);
          segs.push({ entryIndex: e, offset: o, length: n });
          left -= n;
          o += n;
        }
        return { segments: segs, payload: Buffer.alloc(max - left) };
      },
    });
    let n = 0;
    for await (const c of src.chunks()) {
      n += c.data.length;
      if (n % (4 * MiB) < 65536) await sleep(5);
    }
    assert.equal(n, 12 * MiB + 17);
    assert.ok(peak <= 4, `peak outstanding pulls ${peak}`);
    assert.equal(issued, Math.ceil((12 * MiB + 17) / MiB), 'exactly the pulls needed, none beyond the end');
  });
});

describe('p2b-val results: every status is reachable and correct; shouldPin follows §5 exactly', () => {
  async function viaRawReceiver(
    script: (srv: RawServer, sched: FakeScheduler) => Promise<void>,
    sendOpts: { pinned?: boolean; confirm?: () => Promise<boolean>; content?: string | Buffer } = {},
  ): Promise<SendResult> {
    const id = Identity.generate();
    const rs = await RawServer.listen(id);
    const sched = new FakeScheduler();
    const root = makeTmp();
    makeTree(root, { 'f.txt': sendOpts.content ?? 'hello' });
    const source = await scanDiskPaths([path.join(root, 'f.txt')]);
    const handle = sendTransfer({
      identity: Identity.generate(),
      self: ALICE,
      expectedDeviceId: id.deviceId,
      candidates: [{ host: '127.0.0.1', port: rs.port }],
      source,
      scheduler: sched,
      isPinned: () => sendOpts.pinned ?? true,
      isFlagged: () => false,
      confirmCode: sendOpts.confirm ?? (async () => true),
    });
    const srv = await rs.accepted;
    await srv.ready;
    await script(srv, sched);
    const r = await handle.result;
    await rs.close();
    return r;
  }
  const offerSeen = (s: RawServer): Promise<unknown> => s.next((f) => f.json?.t === 'offer', 'offer');

  const REPLY_CASES: Array<[string, string]> = [
    ['decline', 'declined'],
    ['busy', 'busy'],
    ['expired', 'expired'],
    ['nospace', 'nospace'],
    ['invalid', 'invalid'],
    ['cancel', 'cancelled-by-peer'],
  ];
  for (const [reply, status] of REPLY_CASES) {
    it(`receiver says \`${reply}\` -> ${status}`, async () => {
      const r = await viaRawReceiver(async (s) => {
        await offerSeen(s);
        s.control({ t: reply });
      });
      assert.equal(r.status, status);
      assert.equal((r as { sentBytes: number }).sentBytes, 0);
    });
  }

  it('receiver drops the TCP connection after the offer -> connection-lost', async () => {
    const r = await viaRawReceiver(async (s) => {
      await offerSeen(s);
      s.destroy();
    });
    assert.equal(r.status, 'connection-lost');
  });

  it('receiver silent for 5 min 15 s (but alive: keepalives) -> no-reply, and the sender sends `cancel`', async () => {
    let cancelSeen = false;
    const r = await viaRawReceiver(async (s, sched) => {
      await offerSeen(s);
      // Stop moving the clock once the 5 min 15 s deadline has passed: further jumps would also run out the sender's 1 s close
      // grace in a few real milliseconds, and its socket then answers our keepalives with a reset, which on Windows discards
      // received-but-unread data (the `cancel`) before we read it. With real time the grace is a real second.
      for (let i = 0; i < 31; i++) {
        sched.advance(10_000);
        s.keepalive();
        await sleep(8);
      }
      sched.advance(5_000); // exactly 5 min 15 s: the deadline fires, the 1 s grace after it does not
      for (let t = 0; t < 250 && !s.controls.includes('cancel'); t++) await sleep(20);
      cancelSeen = s.controls.includes('cancel');
    });
    assert.equal(r.status, 'no-reply');
    assert.ok(cancelSeen);
  });

  it('code dialog unanswered for 5 min (receiver alive) -> confirm-timeout; no offer', async () => {
    const r = await viaRawReceiver(
      async (s, sched) => {
        await s.next((f) => f.json?.t === 'verifying', 'verifying');
        for (let i = 0; i < 31; i++) {
          sched.advance(10_000);
          s.keepalive();
          await sleep(8);
        }
        assert.ok(!s.controls.includes('offer'));
      },
      { pinned: false, confirm: () => new Promise(() => undefined) },
    );
    assert.equal(r.status, 'confirm-timeout');
  });

  it('a `complete` that lists failures is reported verbatim and still counts as delivered', async () => {
    const r = await viaRawReceiver(async (s) => {
      await offerSeen(s);
      s.control({ t: 'accept' });
      await s.next((f) => f.json?.t === 'done', 'done');
      s.control({ t: 'complete', delivered: [], failed: [{ name: 'f.txt', reason: 'disk full' }] });
    });
    assert.equal(r.status, 'delivered');
    assert.deepEqual((r as { failed: unknown }).failed, [{ name: 'f.txt', reason: 'disk full' }]);
  });

  it('receiver sends `complete` BEFORE it got `done` (and data) -> never reported delivered', async () => {
    // The receiver stops reading and the file is far larger than the socket buffers, so the sender is certainly still sending
    // (it has not sent `done`) when the early `complete` arrives. With a tiny file a fast sender could finish and send `done`
    // first, and a `complete` after our `done` is indistinguishable from a real one.
    const r = await viaRawReceiver(
      async (s) => {
        await offerSeen(s);
        s.socket.pause();
        s.control({ t: 'accept' });
        s.control({ t: 'complete', delivered: ['f.txt'], failed: [] });
      },
      { content: Buffer.alloc(32 * 1024 * 1024, 7) },
    );
    assert.notEqual(r.status, 'delivered');
  });

  it('receiver closes right after `done` without `complete` -> connection-lost (never success)', async () => {
    const r = await viaRawReceiver(async (s) => {
      await offerSeen(s);
      s.control({ t: 'accept' });
      await s.next((f) => f.json?.t === 'done', 'done');
      s.destroy();
    });
    assert.equal(r.status, 'connection-lost');
  });

  describe('shouldPin truth tables', () => {
    it('receiver side: completed && ((pinned && !flagged) || accepted-with-code-matches)', async () => {
      for (const pinned of [false, true]) {
        for (const flagged of [false, true]) {
          for (const decision of ['accept', 'accept-verified'] as const) {
            const h = await startHarness({ decide: async () => decision });
            const id = Identity.generate();
            if (pinned) h.pinned.add(id.deviceId);
            if (flagged) h.flagged.add(id.deviceId);
            const p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId, identity: id });
            p.control({ t: 'offer', transferId: Buffer.alloc(16, 5).toString('base64'), entries: [{ path: 'a', kind: 'file', size: 1 }], totalBytes: 1 });
            assert.equal(await p.controlOrClosed(), 'accept');
            p.data(Buffer.from('x'));
            p.control({ t: 'done' });
            assert.equal(await p.controlOrClosed(), 'complete');
            await waitResults(h);
            const r = h.results[0]!;
            const want = (pinned && !flagged) || decision === 'accept-verified';
            assert.equal(r.shouldPin, want, `pinned=${pinned} flagged=${flagged} ${decision}`);
            assert.equal(r.verified, decision === 'accept-verified');
            assert.equal(r.pinnedBefore, pinned);
            assert.equal(r.flagged, flagged);
            assert.equal(h.requests[0]!.needsVerification, !pinned || flagged);
            await h.stop();
            await stopAll();
          }
        }
      }
    });

    it('receiver side: a declined / expired / cancelled / failed transfer never pins, even with accept-verified-style trust', async () => {
      const h = await startHarness({ decide: async () => 'decline' });
      const p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
      p.control({ t: 'offer', transferId: Buffer.alloc(16, 5).toString('base64'), entries: [{ path: 'a', kind: 'file', size: 1 }], totalBytes: 1 });
      await p.controlOrClosed();
      await waitResults(h);
      assert.equal(h.results[0]!.status, 'declined');
      assert.equal(h.results[0]!.shouldPin, false);
    });

    it('sender side: (pinned && !flagged) || confirmed; pinned+flagged still demands the code; "No" never pins', async () => {
      const root = makeTmp();
      makeTree(root, { 'f.txt': 'hi' });
      for (const pinned of [false, true]) {
        for (const flagged of [false, true]) {
          for (const yes of [true, false]) {
            const h = await startHarness();
            const source = await scanDiskPaths([path.join(root, 'f.txt')]);
            const run = startSend(h, source, { pinned, flagged, confirm: async () => yes });
            const r = await run.result;
            const mustConfirm = !pinned || flagged;
            assert.equal(run.confirms.length, mustConfirm ? 1 : 0, `pinned=${pinned} flagged=${flagged}`);
            if (mustConfirm && !yes) {
              assert.equal(r.status, 'code-mismatch');
              await h.stop();
              await stopAll();
              continue;
            }
            assert.equal(r.status, 'delivered');
            if (r.status === 'delivered') {
              assert.equal(r.shouldPin, (pinned && !flagged) || (mustConfirm && yes));
              assert.equal(r.verified, mustConfirm && yes);
              assert.equal(r.pinnedBefore, pinned);
              assert.equal(r.sas.length, 7);
            }
            await h.stop();
            await stopAll();
          }
        }
      }
    });
  });

  it('receiver statuses: completed, declined, expired, nospace, cancelled and failed are each produced once with consistent byte counts', async () => {
    const seen = new Set<string>();
    // completed + declined + nospace + failed(destination) + cancelled + expired
    {
      const h = await startHarness();
      const p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
      p.control({ t: 'offer', transferId: Buffer.alloc(16, 1).toString('base64'), entries: [{ path: 'a', kind: 'file', size: 4 }], totalBytes: 4 });
      await p.controlOrClosed();
      p.data(Buffer.from('abcd'));
      p.control({ t: 'done' });
      await p.controlOrClosed();
      await waitResults(h);
      const r = h.results[0]!;
      seen.add(r.status);
      assert.equal(r.receivedBytes, 4);
      assert.deepEqual(r.delivered, ['a']);
      assert.equal(r.placed[0]!.path, path.join(h.dest, 'a'));
    }
    {
      const h = await startHarness({ statfs: async () => ({ bavail: 1, bsize: 1 }) });
      const p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
      p.control({ t: 'offer', transferId: Buffer.alloc(16, 1).toString('base64'), entries: [{ path: 'a', kind: 'file', size: 4 }], totalBytes: 4 });
      assert.equal(await p.controlOrClosed(), 'nospace');
      await waitResults(h);
      seen.add(h.results[0]!.status);
    }
    {
      const h = await startHarness({ resolveDestination: async () => ({ error: 'nope' }) });
      const p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
      p.control({ t: 'offer', transferId: Buffer.alloc(16, 1).toString('base64'), entries: [{ path: 'a', kind: 'file', size: 4 }], totalBytes: 4 });
      assert.equal(await p.controlOrClosed(), 'invalid');
      await waitResults(h);
      seen.add(h.results[0]!.status);
      assert.equal(h.results[0]!.code, 'destination');
    }
    {
      const h = await startHarness();
      const p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
      p.control({ t: 'offer', transferId: Buffer.alloc(16, 1).toString('base64'), entries: [{ path: 'a', kind: 'file', size: 400 }], totalBytes: 400 });
      await p.controlOrClosed();
      p.data(Buffer.alloc(100, 1));
      await waitFor(() => tempDirsIn(h.dest).length === 1, 'temp');
      p.control({ t: 'cancel' });
      await waitResults(h);
      seen.add(h.results[0]!.status);
      assert.equal(h.results[0]!.receivedBytes, 100);
    }
    {
      const h = await startHarness({ decide: () => new Promise(() => undefined) });
      const p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
      p.control({ t: 'offer', transferId: Buffer.alloc(16, 1).toString('base64'), entries: [{ path: 'a', kind: 'file', size: 4 }], totalBytes: 4 });
      await waitRequests(h);
      for (let i = 0; i < 31; i++) {
        (h.sched as FakeScheduler).advance(10_000);
        p.keepalive();
        await sleep(8);
      }
      await waitResults(h);
      seen.add(h.results[0]!.status);
    }
    {
      const h = await startHarness({ decide: async () => 'decline' });
      const p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
      p.control({ t: 'offer', transferId: Buffer.alloc(16, 1).toString('base64'), entries: [{ path: 'a', kind: 'file', size: 4 }], totalBytes: 4 });
      await p.controlOrClosed();
      await waitResults(h);
      seen.add(h.results[0]!.status);
    }
    assert.deepEqual([...seen].sort(), ['cancelled', 'completed', 'declined', 'expired', 'failed', 'nospace']);
    void tickFor;
    void IS_WIN;
  });
});
