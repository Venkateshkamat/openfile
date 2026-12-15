// Receiver-side cancel: TransferServer.cancel(requestId) at every stage.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'mocha';
import { FakeScheduler } from '../../../src/core/scheduler';
import { scanDiskPaths, type RequestDecision } from '../../../src/core/transfer';
import {
  RawPeer,
  cleanupTmp,
  makeTmp,
  makeTree,
  offerJson,
  readTree,
  rnd,
  sleep,
  startHarness,
  startSend,
  stopAll,
  tempDirsIn,
  waitFor,
  waitRequests,
  waitResults,
  type Harness,
} from './helpers';

afterEach(async () => {
  await stopAll();
  await cleanupTmp();
});

function defer<T = void>(): { promise: Promise<T>; resolve(v: T): void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

async function small() {
  const d = makeTmp('src');
  makeTree(d, { 'a.txt': 'hello' });
  return scanDiskPaths([path.join(d, 'a.txt')]);
}

async function big(mb = 40) {
  const d = makeTmp('src');
  const f = path.join(d, 'big.bin');
  const fd = fs.openSync(f, 'w');
  const block = rnd(1024 * 1024);
  for (let i = 0; i < mb; i++) fs.writeSync(fd, block);
  fs.closeSync(fd);
  return scanDiskPaths([f]);
}

const KINDS = ['TCPSocketWrap', 'TCPServerWrap', 'TCPConnectWrap', 'FSReqCallback', 'FileHandle', 'Timeout', 'Immediate'];
function counts(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of process.getActiveResourcesInfo()) out[r] = (out[r] ?? 0) + 1;
  return out;
}

/** After everything closed: the server is idle, no fake-scheduler timers remain, and no handle leaked. */
async function expectClean(h: Harness, before: Record<string, number>): Promise<void> {
  await waitFor(() => {
    const s = h.server.stats();
    return s.preAuth === 0 && s.sessions === 0 && s.reservations === 0 && s.queued === 0;
  }, 'server idle');
  assert.deepEqual(h.sched instanceof FakeScheduler ? (h.sched as FakeScheduler).pending() : [], [], 'no timers left');
  const start = Date.now();
  let leaked: Record<string, number> = {};
  for (;;) {
    const now = counts();
    leaked = {};
    for (const k of KINDS) {
      // the harness's own listening socket and our RawPeer sockets are accounted for by `before` + the caller
      const d = (now[k] ?? 0) - (before[k] ?? 0);
      if (d > 0 && k !== 'Timeout' && k !== 'Immediate') leaked[k] = d;
    }
    if (Object.keys(leaked).length === 0 || Date.now() - start > 3000) break;
    await sleep(20);
  }
  assert.deepEqual(leaked, {}, 'no leaked sockets / fs handles');
  assert.deepEqual(tempDirsIn(h.dest), []);
}

describe('p2b receiver-side cancel (TransferServer.cancel)', () => {
  it('unknown ids and finished sessions return false', async () => {
    const h = await startHarness();
    assert.equal(h.server.cancel('nope'), false);
    const r = await startSend(h, await small()).result;
    assert.equal(r.status, 'delivered');
    await waitResults(h);
    assert.equal(h.server.cancel(h.results[0]!.requestId), false, 'already finished');
  });

  it('verifying: sender is told cancel (cancelled-by-peer), the dialog closes, banner cleared, second cancel is false', async () => {
    const h = await startHarness();
    const before = counts();
    let dialogAborted = false;
    const run = startSend(h, await small(), {
      confirm: (_s, signal) => new Promise<boolean>(() => signal.addEventListener('abort', () => (dialogAborted = true))),
    });
    await waitFor(() => h.connecting.length === 1, 'banner');
    const id = h.connecting[0]!.id;
    assert.equal(h.server.cancel(id), true);
    assert.equal(h.server.cancel(id), false);
    const r = await run.result;
    assert.equal(r.status, 'cancelled-by-peer');
    assert.ok(dialogAborted);
    await waitFor(() => h.connectingEnded.length === 1, 'banner cleared');
    assert.equal(h.connectingEnded[0]!.reason, 'cancelled');
    assert.equal(h.requests.length, 0, 'no request was ever shown');
    assert.deepEqual(readTree(h.dest), {});
    await expectClean(h, before);
  });

  it('verifying (raw peer): receives `cancel` then the close', async () => {
    const h = await startHarness();
    const p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
    p.control({ t: 'verifying' });
    await waitFor(() => h.connecting.length === 1, 'banner');
    assert.equal(h.server.cancel(h.connecting[0]!.id), true);
    assert.equal(await p.controlOrClosed(), 'cancel');
    await p.waitClosed();
  });

  it('prompting: behaves as a decline with cooldown; prompt withdrawn; sender sees declined', async () => {
    const h = await startHarness({ decide: () => new Promise<RequestDecision>(() => undefined) });
    const before = counts();
    const run = startSend(h, await small(), { pinned: true });
    await waitRequests(h);
    const req = h.requests[0]!;
    assert.equal(h.server.cancel(req.id), true);
    assert.equal(h.server.cancel(req.id), false);
    assert.equal((await run.result).status, 'declined');
    assert.equal(req.signal.aborted, true);
    await waitFor(() => h.withdrawn.length === 1, 'withdrawn');
    assert.equal(h.withdrawn[0]!.reason, 'cancelled');
    await waitResults(h);
    assert.equal(h.results.length, 1);
    assert.equal(h.results[0]!.status, 'declined');
    assert.deepEqual(readTree(h.dest), {});
    // cooldown applies to the same device
    const again = await RawPeer.connect(h.port, { identity: run.identity, expectedDeviceId: h.identity.deviceId });
    again.control(offerJson([{ path: 'a', kind: 'file', size: 1 }]));
    assert.equal(await again.controlOrClosed(), 'busy');
    again.destroy();
    await expectClean(h, before);
  });

  it('queued: only that request is declined; the shown one is untouched and the queue is consistent', async () => {
    const next = { v: '10.20.0.1' };
    const h = await startHarness({ remoteAddressOf: () => next.v });
    const waiters = new Map<string, (d: RequestDecision) => void>();
    h.decide = (req) => new Promise<RequestDecision>((r) => waiters.set(req.id, r));
    const a = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
    a.control(offerJson([{ path: 'a', kind: 'file', size: 1 }]));
    await waitRequests(h);
    next.v = '10.20.0.2';
    const b = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
    b.control(offerJson([{ path: 'b', kind: 'file', size: 1 }]));
    await waitFor(() => h.server.queueSnapshot().length === 2, 'two in the queue');
    const queued = h.server.queueSnapshot().find((q) => q.state === 'queued')!;
    assert.equal(h.server.cancel(queued.id), true);
    assert.equal(h.server.cancel(queued.id), false);
    assert.equal(await b.controlOrClosed(), 'decline');
    assert.equal(h.requests.length, 1, 'the queued request was never shown');
    assert.equal(h.server.queueSnapshot().length, 1);
    assert.equal(h.server.queueSnapshot()[0]!.state, 'active');
    await waitResults(h);
    assert.equal(h.results[0]!.status, 'declined');
    // the shown request still works
    waiters.get(h.requests[0]!.id)!('accept-verified');
    assert.equal(await a.controlOrClosed(), 'accept');
  });

  it('receiving, mid-stream (big file): sender cancelled-by-peer, temp removed, one onFinished (cancelled/local), second cancel false', async () => {
    const h = await startHarness();
    const before = counts();
    const run = startSend(h, await big(40));
    await waitFor(() => run.progress.length > 0 && h.progress.length > 0, 'data flowing');
    const id = h.requests[0]!.id;
    assert.equal(tempDirsIn(h.dest).length, 1);
    assert.equal(h.server.cancel(id), true);
    assert.equal(h.server.cancel(id), false);
    const r = await run.result;
    assert.equal(r.status, 'cancelled-by-peer');
    assert.ok(r.sentBytes < 40 * 1024 * 1024);
    await waitResults(h);
    await sleep(50);
    assert.equal(h.results.length, 1, 'onFinished fired exactly once');
    const res = h.results[0]!;
    assert.equal(res.status, 'cancelled');
    assert.equal(res.code, 'local');
    assert.equal(res.requestId, id);
    assert.ok(res.receivedBytes < 40 * 1024 * 1024);
    assert.deepEqual(readTree(h.dest), {});
    assert.equal(h.server.cancel(id), false);
    await expectClean(h, before);
  });

  it('receiving, right after accept (before any data): cancel works', async () => {
    const h = await startHarness();
    const p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
    p.control(offerJson([{ path: 'a.bin', kind: 'file', size: 10 }]));
    assert.equal(await p.controlOrClosed(), 'accept');
    assert.equal(h.server.cancel(h.requests[0]!.id), true);
    assert.equal(await p.controlOrClosed(), 'cancel');
    await waitResults(h);
    assert.equal(h.results[0]!.status, 'cancelled');
    assert.deepEqual(tempDirsIn(h.dest), []);
  });

  it('placing: sender cancelled-by-peer; items already placed stay, the rest are reported cancelled; no temp left', async () => {
    const gate = defer();
    let blocked = false;
    const real = fs.promises.link;
    const h = await startHarness({
      fs: {
        link: (async (a: string, b: string) => {
          if (b.endsWith('2.txt')) {
            blocked = true;
            await gate.promise;
          }
          return real(a, b);
        }) as never,
      },
    });
    const before = counts();
    const d = makeTmp('src');
    makeTree(d, { '1.txt': '1', '2.txt': '2', '3.txt': '3' });
    const run = startSend(h, await scanDiskPaths(['1.txt', '2.txt', '3.txt'].map((n) => path.join(d, n))), { pinned: true });
    await waitFor(() => blocked, 'placing (second item in flight)');
    const id = h.requests[0]!.id;
    assert.equal(h.server.cancel(id), true);
    assert.equal(h.server.cancel(id), false);
    assert.equal((await run.result).status, 'cancelled-by-peer');
    await sleep(60);
    assert.equal(h.results.length, 0, 'not finished while a placement step is still running');
    gate.resolve();
    await waitResults(h);
    await sleep(50);
    assert.equal(h.results.length, 1);
    const res = h.results[0]!;
    assert.equal(res.status, 'cancelled');
    assert.equal(res.code, 'local');
    assert.deepEqual(res.delivered, ['1.txt']);
    assert.deepEqual(res.failed.map((f) => f.name).sort(), ['2.txt', '3.txt']);
    assert.deepEqual(res.placed.map((p) => p.name), ['1.txt']);
    assert.equal(fs.readFileSync(path.join(h.dest, '1.txt'), 'utf8'), '1');
    assert.deepEqual(Object.keys(readTree(h.dest)), ['1.txt']);
    await expectClean(h, before);
  });

  it('placing, before placement began: sender cancelled-by-peer, nothing placed', async () => {
    const gate = defer();
    let started = false;
    const h = await startHarness({
      // block the very first fs step of placement so cancel lands while `placing`
      markDownloaded: async () => {
        started = true;
        await gate.promise;
      },
    });
    const run = startSend(h, await small(), { pinned: true });
    await waitFor(() => started, 'placing');
    assert.equal(h.server.cancel(h.requests[0]!.id), true);
    assert.equal((await run.result).status, 'cancelled-by-peer');
    gate.resolve();
    await waitResults(h);
    assert.equal(h.results[0]!.status, 'cancelled');
    assert.deepEqual(readTree(h.dest), {});
    assert.deepEqual(tempDirsIn(h.dest), []);
  });

  it('the server keeps working after a local cancel: the next transfer from the same device is delivered (no cooldown after a receive cancel)', async () => {
    const h = await startHarness();
    const run = startSend(h, await big(30));
    await waitFor(() => h.progress.length > 0, 'data flowing');
    assert.equal(h.server.cancel(h.requests[0]!.id), true);
    assert.equal((await run.result).status, 'cancelled-by-peer');
    await waitResults(h);
    const again = await startSend(h, await small(), { identity: run.identity }).result;
    assert.equal(again.status, 'delivered');
  });
});
