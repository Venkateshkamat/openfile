import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { afterEach, describe, it } from 'mocha';
import { Identity } from '../../../src/core/crypto';
import { FakeScheduler } from '../../../src/core/scheduler';
import {
  scanDiskPaths,
  sendTransfer,
  TransferServer,
  type ByteSource,
  type SendResult,
} from '../../../src/core/transfer';
import {
  ALICE,
  BOB,
  RawPeer,
  RawServer,
  cleanupTmp,
  deferred,
  expectNoLeak,
  idle,
  makeTmp,
  makeTree,
  offerJson,
  readTree,
  resourceCounts,
  sleep,
  slowWrites,
  startHarness,
  startSend,
  stopAll,
  tempDirsIn,
  tickFor,
  waitFor,
  waitRequests,
  waitResults,
  type Harness,
} from './p2b-helpers';

afterEach(async () => {
  await stopAll();
  await cleanupTmp();
});

const sparse = (file: string, bytes: number): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '');
  fs.truncateSync(file, bytes);
};

const MiB = 1024 * 1024;
const DAYMS = 24 * 60 * 60_000;

async function waitNoTimers(sched: FakeScheduler, ms = 3000): Promise<void> {
  await waitFor(() => sched.pending().length === 0, `no pending timers (have ${JSON.stringify(sched.pending().map((t) => t.ms))})`, ms);
}

describe('p2b-val dos: backpressure keeps memory bounded', () => {
  it('slow receiver disk: a client that floods data frames is stopped by TCP backpressure; in-flight bytes and heap stay bounded', async function () {
    this.timeout(30_000);
    const gate = { wait: undefined as Promise<void> | undefined };
    const slow = slowWrites(gate);
    const h = await startHarness({ fs: slow.fs });
    const p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
    p.control(offerJson([{ path: 'big.bin', kind: 'file', size: 200 * MiB }]));
    assert.equal(await p.controlOrClosed(), 'accept');
    const stall = deferred();
    gate.wait = stall.promise; // the disk stalls from the first data byte on (the .owner write already happened)
    const chunk = Buffer.alloc(64 * 1024, 7);
    let sent = 0;
    let stalled = false;
    const heap0 = process.memoryUsage();
    const pump = (async () => {
      while (sent < 200 * MiB && !p.closed) {
        const ok = p.socket.write(p.seal(2, chunk));
        sent += chunk.length;
        if (!ok) {
          stalled = true;
          await Promise.race([new Promise((r) => p.socket.once('drain', r)), new Promise((r) => p.socket.once('close', r))]);
        }
      }
    })();
    await sleep(1200);
    const sentWhileStalled = sent;
    const heap1 = process.memoryUsage();
    if (process.env.OF_VERBOSE) console.log(`stalled-disk: ${(sentWhileStalled / MiB).toFixed(1)} MiB in flight, rss +${((heap1.rss - heap0.rss) / MiB).toFixed(1)} MiB`);
    assert.ok(stalled, 'the sender-side socket hit backpressure');
    assert.ok(sentWhileStalled < 48 * MiB, `receiver let ${(sentWhileStalled / MiB).toFixed(1)} MiB through while the disk was stalled`);
    assert.ok(slow.writes() <= 2, `disk writes in flight: ${slow.writes()}`);
    const growth = heap1.rss - heap0.rss;
    assert.ok(growth < 120 * MiB, `rss grew ${(growth / MiB).toFixed(0)} MiB`);
    // Release, then let the sender die; the temp dir must disappear.
    gate.wait = undefined;
    stall.resolve();
    p.destroy();
    await pump.catch(() => undefined);
    await waitResults(h);
    await idle(h);
    assert.deepEqual(tempDirsIn(h.dest), []);
  });

  it('a stalled receiver disk does not trip the 30 s idle abort while the sender is alive (and the sender keeps sending keepalives)', async () => {
    const gate = { wait: undefined as Promise<void> | undefined };
    const slow = slowWrites(gate);
    const h = await startHarness({ fs: slow.fs });
    const p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
    p.control(offerJson([{ path: 'x.bin', kind: 'file', size: 10 }]));
    assert.equal(await p.controlOrClosed(), 'accept');
    const stall = deferred();
    gate.wait = stall.promise;
    p.data(Buffer.alloc(10, 1));
    await waitFor(() => slow.writes() === 1, 'write started');
    for (let i = 0; i < 8; i++) {
      (h.sched as FakeScheduler).advance(10_000);
      p.keepalive();
      await sleep(15);
    }
    assert.equal(p.closed, false, 'connection survived 80 s of a stalled disk');
    gate.wait = undefined;
    stall.resolve();
    p.destroy();
    await waitResults(h);
  });

  it('sender honours a slow socket: a receiver that stops reading holds the source to a few MiB of read-ahead', async function () {
    this.timeout(30_000);
    const root = makeTmp();
    sparse(path.join(root, 'huge.bin'), 300 * MiB);
    const real = await scanDiskPaths([path.join(root, 'huge.bin')]);
    let produced = 0;
    const counting: ByteSource = {
      entries: real.entries,
      totalBytes: real.totalBytes,
      skipped: real.skipped,
      renamed: real.renamed,
      dispose: () => real.dispose(),
      chunks: (signal) =>
        (async function* () {
          for await (const c of real.chunks(signal)) {
            produced += c.data.length;
            yield c;
          }
        })(),
    };
    const sched = new FakeScheduler();
    const rs2Id = Identity.generate();
    const rs2 = await RawServer.listen(rs2Id);
    const h2 = sendTransfer({
      identity: Identity.generate(),
      self: ALICE,
      expectedDeviceId: rs2Id.deviceId,
      candidates: [{ host: '127.0.0.1', port: rs2.port }],
      source: counting,
      scheduler: sched,
      isPinned: () => true,
      isFlagged: () => false,
      confirmCode: async () => true,
    });
    const srv = await rs2.accepted;
    await srv.ready;
    await srv.next((f) => f.json?.t === 'offer', 'offer');
    srv.control({ t: 'accept' });
    srv.socket.pause(); // stop reading: the receiver is "slow"
    // Wait until reading has stopped: Windows grows loopback socket buffers gradually (send-buffer autotuning), so the
    // read-ahead can still be climbing after 1.5 s. It must settle (and stay bounded, below) within a few seconds.
    await sleep(1500);
    let before = produced;
    for (let i = 0; i < 16; i++) {
      await sleep(500);
      if (produced === before) break;
      before = produced;
    }
    if (process.env.OF_VERBOSE) console.log(`slow-socket: sender read ${(produced / MiB).toFixed(1)} MiB ahead`);
    assert.equal(produced, before, 'source stopped being read once the socket buffers were full');
    assert.ok(produced < 40 * MiB, `sender read ${(produced / MiB).toFixed(1)} MiB ahead of a receiver that is not reading`);
    h2.cancel();
    await h2.result;
    await rs2.close();
  });
});

describe('p2b-val dos: pre-auth pool and rate limit end to end', () => {
  it('a single-IP flood cannot starve an honest IP: the honest handshake completes while the flooder keeps opening connections', async () => {
    let nextIp = '10.0.0.1';
    const h = await startHarness({ remoteAddressOf: () => nextIp });
    const sockets: net.Socket[] = [];
    nextIp = '10.9.9.9';
    for (let i = 0; i < 12; i++) {
      const s = net.connect(h.port, '127.0.0.1');
      s.on('error', () => undefined);
      s.resume();
      sockets.push(s);
      await new Promise((r) => s.once('connect', r));
      await sleep(5);
    }
    assert.ok(h.server.stats().preAuthByIp['10.9.9.9']! <= 4, 'per-IP slots capped at 4');
    nextIp = '10.1.1.1';
    const honest = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
    honest.control(offerJson([{ path: 'ok.txt', kind: 'file', size: 1 }]));
    assert.equal(await honest.controlOrClosed(), 'accept');
    honest.data(Buffer.from('k'));
    honest.control({ t: 'done' });
    assert.equal(await honest.controlOrClosed(), 'complete');
    for (const s of sockets) s.destroy();
  });

  it('`verifying`-then-cancel loops ARE rate limited (6/min/IP): a handshake that never reaches an offer is not free (changed in the Phase 2b fix round)', async () => {
    const h = await startHarness();
    for (let i = 0; i < 6; i++) {
      const p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId, identity: Identity.generate() });
      p.control({ t: 'verifying' });
      await waitFor(() => h.connecting.length === i + 1, `banner ${i + 1}`);
      p.control({ t: 'cancel' });
      p.destroy();
      await waitFor(() => h.connectingEnded.length === i + 1, `banner ${i + 1} cleared`);
    }
    // the 7th connection from this IP is closed on accept, before any handshake or banner
    await assert.rejects(RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId, identity: Identity.generate() }));
    assert.equal(h.connecting.length, 6);
  });

  it('an offer answered `busy` (bounds / cooldown) DOES count as a failed handshake (changed in the Phase 2b fix round): 6 busy answers per minute per IP, then closed on accept', async () => {
    const h = await startHarness({ decide: () => new Promise(() => undefined) });
    const holder = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId, identity: Identity.generate() });
    holder.control(offerJson([{ path: 'a', kind: 'file', size: 1 }]));
    await waitRequests(h);
    const second = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId, identity: Identity.generate() });
    second.control(offerJson([{ path: 'a', kind: 'file', size: 1 }]));
    await waitFor(() => h.server.stats().queued === 2, 'two pending from this IP');
    let busy = 0;
    let refused = 0;
    for (let i = 0; i < 12; i++) {
      let p;
      try {
        p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId, identity: Identity.generate() });
      } catch {
        refused++;
        continue;
      }
      p.control(offerJson([{ path: 'a', kind: 'file', size: 1 }]));
      if ((await p.controlOrClosed()) === 'busy') busy++;
    }
    assert.equal(busy, 6, 'the first six were answered busy');
    assert.equal(refused, 6, 'then the IP was over its handshake budget: closed on accept');
  });
});

describe('p2b-val liveness: wall-clock jumps and expiry', () => {
  it('a forward wall-clock jump of > 5 min expires the prompt on the next keepalive tick (no explicit recheck)', async () => {
    const h = await startHarness({ decide: () => new Promise(() => undefined) });
    const p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
    p.control(offerJson([{ path: 'a', kind: 'file', size: 1 }]));
    await waitRequests(h);
    (h.sched as FakeScheduler).jumpWall(5 * 60_000 + 5000);
    (h.sched as FakeScheduler).advance(10_000); // one keepalive period of monotonic time
    p.keepalive();
    assert.equal(await p.controlOrClosed(), 'expired');
    assert.equal(h.withdrawn[0]?.reason, 'expired');
    await waitResults(h);
    assert.equal(h.results[0]!.status, 'expired');
  });

  it('a BACKWARD wall-clock jump does not extend a request: monotonic time still expires it at 5 min', async () => {
    const h = await startHarness({ decide: () => new Promise(() => undefined) });
    const p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
    p.control(offerJson([{ path: 'a', kind: 'file', size: 1 }]));
    await waitRequests(h);
    (h.sched as FakeScheduler).jumpWall(-DAYMS);
    for (let i = 0; i < 30; i++) {
      (h.sched as FakeScheduler).advance(10_000);
      p.keepalive();
      await sleep(8);
    }
    (h.sched as FakeScheduler).advance(1000);
    assert.equal(await p.controlOrClosed(), 'expired');
  });

  it('a monotonic-only advance short of 5 min with an unchanged wall clock does NOT expire (no early expiry)', async () => {
    const h = await startHarness({ decide: () => new Promise(() => undefined) });
    const p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
    p.control(offerJson([{ path: 'a', kind: 'file', size: 1 }]));
    await waitRequests(h);
    for (let i = 0; i < 29; i++) {
      (h.sched as FakeScheduler).advance(10_000);
      p.keepalive();
      await sleep(8);
    }
    h.server.recheck();
    await sleep(30);
    assert.equal(h.results.length, 0);
    assert.equal(h.withdrawn.length, 0);
    p.destroy();
  });

  it('sender: a wall jump past 5 min while the code dialog is open ends it with confirm-timeout on the next tick', async () => {
    const h = await startHarness();
    const root = makeTmp();
    makeTree(root, { 'f.txt': 'x' });
    const source = await scanDiskPaths([path.join(root, 'f.txt')]);
    const gate = deferred<boolean>();
    let aborted = false;
    const run = startSend(h, source, {
      confirm: (_s, signal) => {
        signal.addEventListener('abort', () => (aborted = true));
        return gate.promise;
      },
    });
    await waitFor(() => run.confirms.length === 1, 'dialog');
    (h.sched as FakeScheduler).jumpWall(5 * 60_000 + 1000);
    (h.sched as FakeScheduler).advance(10_000);
    const r = await run.result;
    assert.equal(r.status, 'confirm-timeout');
    assert.ok(aborted, 'dialog told to close');
    assert.equal(h.requests.length, 0);
  });

  it('sender: a wall jump past 5 min 15 s while waiting for the receiver ends with no-reply', async () => {
    const h = await startHarness({ decide: () => new Promise(() => undefined) });
    const root = makeTmp();
    makeTree(root, { 'f.txt': 'x' });
    const source = await scanDiskPaths([path.join(root, 'f.txt')]);
    const run = startSend(h, source, { pinned: true });
    await waitRequests(h);
    (h.sched as FakeScheduler).jumpWall(5 * 60_000 + 16_000);
    // the receiver's own request expiry (5 min) also trips at this tick and answers `expired`; either way the sender ends
    (h.sched as FakeScheduler).advance(10_000);
    const r = await run.result;
    assert.ok(['no-reply', 'expired'].includes(r.status), r.status);
  });
});

describe('p2b-val liveness: connection drop / cancel at every stage', () => {
  it('raw client destroys the socket at each stage: the server returns to idle, nothing is left in the destination, no timers remain', async () => {
    const stages = ['after-commit', 'after-auth', 'verifying', 'prompting', 'accepting', 'receiving', 'queued-behind'] as const;
    for (const stage of stages) {
      const sched = new FakeScheduler();
      const before = resourceCounts();
      const gateDest = deferred<void>();
      const h = await startHarness({
        sched,
        decide: stage === 'prompting' || stage === 'queued-behind' ? () => new Promise(() => undefined) : async () => 'accept-verified',
        resolveDestination:
          stage === 'accepting'
            ? async () => {
                await gateDest.promise;
                return { dir: path.join(makeTmp(), 'recv') };
              }
            : undefined,
      });
      const dest = h.dest;
      if (stage === 'after-commit') {
        const s = net.connect(h.port, '127.0.0.1');
        s.on('error', () => undefined);
        await new Promise((r) => s.once('connect', r));
        s.write(Buffer.concat([Buffer.from([0, 0, 0, 34, 1, 1]), Buffer.alloc(32, 3)]));
        await sleep(30);
        s.destroy();
      } else {
        const p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
        let firstPeer: RawPeer | undefined;
        if (stage === 'verifying') {
          p.control({ t: 'verifying' });
          await waitFor(() => h.connecting.length === 1, 'banner');
        } else if (stage !== 'after-auth') {
          if (stage === 'queued-behind') {
            const first = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
            firstPeer = first;
            first.control(offerJson([{ path: 'a', kind: 'file', size: 1 }]));
            await waitRequests(h);
          }
          p.control(offerJson([{ path: 'a', kind: 'file', size: 1 }]));
          if (stage === 'receiving') {
            assert.equal(await p.controlOrClosed(), 'accept');
            p.data(Buffer.from('z'));
          } else if (stage === 'queued-behind') {
            await waitFor(() => h.server.stats().queued === 2, 'queued');
          } else if (stage === 'prompting') {
            await waitRequests(h);
          } else {
            await waitFor(() => h.server.stats().queued >= 0 && h.server.stats().reservations === 1, 'accepting');
            await sleep(30);
          }
        }
        p.destroy();
        if (firstPeer) firstPeer.destroy();
        gateDest.resolve();
      }
      await idle(h);
      assert.deepEqual(tempDirsIn(dest), [], `${stage}: temp dir`);
      assert.deepEqual(readTree(dest), {}, `${stage}: nothing placed`);
      for (const r of h.results) assert.notEqual(r.status, 'completed', stage);
      await h.stop();
      await waitNoTimers(sched);
      const leaked = await expectNoLeak(before);
      assert.deepEqual(leaked, {}, `${stage}: leaked handles`);
      await stopAll();
    }
  });

  it('a disconnect AFTER `done` (placement running) still delivers the files, and the temp dir goes away', async () => {
    const link = deferred<void>();
    let linkCalled = false;
    const real = fs.promises.link;
    const h = await startHarness({
      fs: {
        link: (async (a: string, b: string) => {
          linkCalled = true;
          await link.promise;
          return real(a, b);
        }) as never,
      },
    });
    const p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
    p.control(offerJson([{ path: 'late.txt', kind: 'file', size: 3 }]));
    assert.equal(await p.controlOrClosed(), 'accept');
    p.data(Buffer.from('abc'));
    p.control({ t: 'done' });
    await waitFor(() => linkCalled, 'placement started');
    p.destroy();
    await sleep(80);
    link.resolve();
    await waitResults(h);
    assert.equal(h.results[0]!.status, 'completed');
    assert.equal(fs.readFileSync(path.join(h.dest, 'late.txt'), 'utf8'), 'abc');
    assert.deepEqual(tempDirsIn(h.dest), []);
  });

  it('server.close() while a placement is stalled: close resolves, the temp dir is removed and nothing is delivered afterwards', async () => {
    const link = deferred<void>();
    let linkCalled = false;
    const real = fs.promises.link;
    const h = await startHarness({
      fs: {
        link: (async (a: string, b: string) => {
          linkCalled = true;
          await link.promise;
          return real(a, b);
        }) as never,
      },
    });
    const p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
    p.control(offerJson([{ path: 'late.txt', kind: 'file', size: 3 }, { path: 'later.txt', kind: 'file', size: 3 }]));
    assert.equal(await p.controlOrClosed(), 'accept');
    p.data(Buffer.from('abc'));
    p.data(Buffer.from('def'));
    p.control({ t: 'done' });
    await waitFor(() => linkCalled, 'placement started');
    const closing = h.server.close();
    await sleep(30);
    link.resolve();
    await closing;
    await sleep(100);
    assert.deepEqual(tempDirsIn(h.dest), [], 'temp dir removed after close');
    const stray = Object.keys(readTree(h.dest));
    assert.ok(stray.length <= 1, `after close() at most the entry already in flight may land: ${stray.join(',')}`);
  });
});

describe('p2b-val liveness: results, timers and handles', () => {
  it('after every kind of sender outcome, both sides leave no timers and no sockets behind', async function () {
    this.timeout(40_000);
    type Scn = (h: Harness, source: ByteSource) => Promise<SendResult>;
    const scenarios: Record<string, { opts?: Parameters<typeof startHarness>[0]; run: Scn }> = {
      delivered: { run: async (h, s) => startSend(h, s).result },
      declined: { opts: { decide: async () => 'decline' }, run: async (h, s) => startSend(h, s).result },
      'code-mismatch': { run: async (h, s) => startSend(h, s, { confirm: async () => false }).result },
      'cancel-while-confirming': {
        run: async (h, s) => {
          const r = startSend(h, s, { confirm: () => new Promise(() => undefined) });
          await waitFor(() => r.confirms.length === 1, 'dialog');
          r.handle.cancel();
          return r.result;
        },
      },
      'cancel-while-waiting': {
        opts: { decide: () => new Promise(() => undefined) },
        run: async (h, s) => {
          const r = startSend(h, s, { pinned: true });
          await waitRequests(h);
          r.handle.cancel();
          return r.result;
        },
      },
      'identity-mismatch': { run: async (h, s) => startSend(h, s, { expectedDeviceId: Identity.generate().deviceId }).result },
      unreachable: { run: async (h, s) => startSend(h, s, { candidates: [{ host: '127.0.0.1', port: 1 }] }).result },
      'receiver-closes-mid': {
        run: async (h, s) => {
          const r = startSend(h, s);
          await waitFor(() => h.started === 1, 'receiving');
          await h.server.close();
          return r.result;
        },
      },
    };
    for (const [name, scn] of Object.entries(scenarios)) {
      const sched = new FakeScheduler();
      const before = resourceCounts();
      const h = await startHarness({ sched, ...scn.opts });
      const root = makeTmp();
      const files: Record<string, string> = {};
      for (let i = 0; i < 6; i++) files[`t/f${i}.bin`] = 'abcdefghij'.repeat(10_000 * (i + 1));
      makeTree(root, files);
      const source = await scanDiskPaths([path.join(root, 't')]);
      const r = await scn.run(h, source);
      void r;
      await h.stop();
      await waitNoTimers(sched, 4000).catch((e) => {
        throw new Error(`${name}: ${(e as Error).message}`);
      });
      const leaked = await expectNoLeak(before, 4000);
      assert.deepEqual(leaked, {}, `${name}: leaked handles`);
      await stopAll();
    }
  });

  it('TransferServer is single-use (changed in the Phase 2b fix round): listen() after close() rejects clearly; a new instance serves normally', async () => {
    const sched = new FakeScheduler();
    const dest = path.join(makeTmp(), 'r');
    const id = Identity.generate();
    const make = (): TransferServer =>
      new TransferServer({
        identity: id,
        self: BOB,
        scheduler: sched,
        hubId: 'h',
        host: '127.0.0.1',
        isPinned: () => false,
        isFlagged: () => false,
        onRequest: async () => 'accept-verified',
        resolveDestination: async () => ({ dir: dest }),
      });
    const first = make();
    await first.listen();
    await first.close();
    // e.g. "Discoverable" turned off then on again: the engine creates a new instance for the new cycle
    await assert.rejects(first.listen(), /cannot be restarted|new instance/);
    const second = make();
    const { port } = await second.listen();
    try {
      const p = await RawPeer.connect(port, { expectedDeviceId: id.deviceId });
      p.control(offerJson([{ path: 'a', kind: 'file', size: 1 }]));
      assert.equal(await p.controlOrClosed(), 'accept');
    } finally {
      await second.close();
    }
  });

  it('[BUG][low] sender cancel after `done` is reported by the receiver as a protocol failure ("the sender broke the protocol"), not as a cancellation', async () => {
    const link = deferred<void>();
    let linkCalled = false;
    const real = fs.promises.link;
    const h = await startHarness({
      fs: {
        link: (async (a: string, b: string) => {
          linkCalled = true;
          await link.promise;
          return real(a, b);
        }) as never,
      },
    });
    const root = makeTmp();
    makeTree(root, { 'f.txt': 'hello' });
    const source = await scanDiskPaths([path.join(root, 'f.txt')]);
    const run = startSend(h, source, { pinned: true });
    await waitFor(() => linkCalled, 'receiver placing');
    run.handle.cancel();
    assert.equal((await run.result).status, 'cancelled');
    await sleep(100);
    link.resolve();
    await waitResults(h);
    const r = h.results[0]!;
    assert.notEqual(r.code, 'protocol', `receiver blames the sender's protocol (${r.status}/${r.code}: ${r.message})`);
  });

  it('[BUG][low] SendResult.status `protocol-error` is declared but unreachable: a receiver that speaks nonsense yields connection-lost', async () => {
    const id = Identity.generate();
    const rs = await RawServer.listen(id);
    const sched = new FakeScheduler();
    const root = makeTmp();
    makeTree(root, { 'f.txt': 'x' });
    const source = await scanDiskPaths([path.join(root, 'f.txt')]);
    const handle = sendTransfer({
      identity: Identity.generate(),
      self: ALICE,
      expectedDeviceId: id.deviceId,
      candidates: [{ host: '127.0.0.1', port: rs.port }],
      source,
      scheduler: sched,
      isPinned: () => true,
      isFlagged: () => false,
      confirmCode: async () => true,
    });
    const srv = await rs.accepted;
    await srv.ready;
    await srv.next((f) => f.json?.t === 'offer', 'offer');
    srv.control({ t: 'definitely-not-a-message' });
    const r = await handle.result;
    await rs.close();
    assert.equal(r.status, 'protocol-error', `a hostile reply surfaced as ${r.status}`);
  });
});


describe('p2b-val engine-integration hazards: host callbacks that throw', () => {
  async function rawServer(events: ConstructorParameters<typeof TransferServer>[0]['events'], decide: (n: number) => Promise<'accept-verified' | 'decline'>): Promise<{ server: TransferServer; port: number; id: Identity; dest: string; calls: number[] }> {
    const id = Identity.generate();
    const dest = path.join(makeTmp(), 'r');
    const calls: number[] = [];
    const server = new TransferServer({
      identity: id,
      self: BOB,
      scheduler: new FakeScheduler(),
      hubId: 'h',
      host: '127.0.0.1',
      isPinned: () => false,
      isFlagged: () => false,
      onRequest: (r) => {
        calls.push(calls.length);
        void r;
        return decide(calls.length);
      },
      resolveDestination: async () => ({ dir: dest }),
      events,
    });
    const { port } = await server.listen();
    return { server, port, id, dest, calls };
  }

  it('[BUG][low] an exception thrown by onQueueChanged leaves the NEXT request activated but never prompted (wedged until it expires)', async () => {
    let n = 0;
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown): void => void unhandled.push(e);
    process.on('unhandledRejection', onUnhandled);
    const gateA = deferred<'decline'>();
    const t = await rawServer({ onQueueChanged: () => { if (++n === 3) throw new Error('UI blew up'); } }, (k) => (k === 1 ? gateA.promise : Promise.resolve('accept-verified' as const)));
    try {
      const a = await RawPeer.connect(t.port, { expectedDeviceId: t.id.deviceId });
      a.control(offerJson([{ path: 'a', kind: 'file', size: 1 }]));
      await waitFor(() => t.calls.length === 1, 'A prompted');
      const b = await RawPeer.connect(t.port, { expectedDeviceId: t.id.deviceId });
      b.control(offerJson([{ path: 'b', kind: 'file', size: 1 }]));
      await waitFor(() => t.server.stats().queued === 2, 'B queued');
      // A is declined -> queue advances to B and calls onQueueChanged (3rd call, throws)
      gateA.resolve('decline');
      await sleep(300);
      assert.equal(t.calls.length, 2, `B was never shown to the user (calls=${t.calls.length}, unhandled rejections=${unhandled.length})`);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await t.server.close();
    }
  });

  it('[BUG][low] an exception thrown by onProgress aborts an otherwise healthy transfer', async () => {
    const t = await rawServer({ onProgress: () => { throw new Error('status bar crashed'); } }, async () => 'accept-verified');
    try {
      const p = await RawPeer.connect(t.port, { expectedDeviceId: t.id.deviceId });
      p.control(offerJson([{ path: 'a', kind: 'file', size: 4 }]));
      assert.equal(await p.controlOrClosed(), 'accept');
      p.data(Buffer.from('abcd'));
      p.control({ t: 'done' });
      assert.equal(await p.controlOrClosed(), 'complete');
    } finally {
      await t.server.close();
    }
  });

  it('[BUG][low] an exception thrown by isPinned/isFlagged becomes an unhandled promise rejection and leaves the connection to idle out', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown): void => void unhandled.push(e);
    process.on('unhandledRejection', onUnhandled);
    const id = Identity.generate();
    const server = new TransferServer({
      identity: id,
      self: BOB,
      scheduler: new FakeScheduler(),
      hubId: 'h',
      host: '127.0.0.1',
      isPinned: () => { throw new Error('store unavailable'); },
      isFlagged: () => false,
      onRequest: async () => 'decline',
      resolveDestination: async () => ({ dir: path.join(makeTmp(), 'r') }),
    });
    const { port } = await server.listen();
    try {
      const p = await RawPeer.connect(port, { expectedDeviceId: id.deviceId });
      p.control(offerJson([{ path: 'a', kind: 'file', size: 1 }]));
      await sleep(300);
      assert.equal(unhandled.length, 0, `unhandled rejections: ${unhandled.map(String).join('; ')}`);
      assert.equal(p.closed, true, 'connection closed promptly after the host callback failed');
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await server.close();
    }
  });
});

describe('p2b-val liveness: sender idle abort in every post-auth phase', () => {
  async function silentReceiver(phase: 'verifying' | 'waiting' | 'sending'): Promise<SendResult> {
    const id = Identity.generate();
    const rs = await RawServer.listen(id);
    const sched = new FakeScheduler();
    const root = makeTmp();
    sparse(path.join(root, 'f.bin'), 20 * MiB);
    const source = await scanDiskPaths([path.join(root, 'f.bin')]);
    const handle = sendTransfer({
      identity: Identity.generate(),
      self: ALICE,
      expectedDeviceId: id.deviceId,
      candidates: [{ host: '127.0.0.1', port: rs.port }],
      source,
      scheduler: sched,
      isPinned: () => phase !== 'verifying',
      isFlagged: () => false,
      confirmCode: () => new Promise(() => undefined),
    });
    const srv = await rs.accepted;
    await srv.ready;
    if (phase === 'verifying') await srv.next((f) => f.json?.t === 'verifying', 'verifying');
    else {
      await srv.next((f) => f.json?.t === 'offer', 'offer');
      if (phase === 'sending') {
        srv.control({ t: 'accept' });
        srv.socket.pause();
        await sleep(300);
      }
    }
    for (let i = 0; i < 4; i++) {
      sched.advance(8000); // 32 s of total silence from the receiver
      await sleep(15);
    }
    const r = await handle.result;
    await rs.close();
    return r;
  }
  for (const phase of ['verifying', 'waiting', 'sending'] as const) {
    it(`${phase}: 30 s without any frame from the receiver -> connection-lost (no hang, even with a full socket buffer)`, async () => {
      const r = await silentReceiver(phase);
      assert.equal(r.status, 'connection-lost');
    });
  }
});
