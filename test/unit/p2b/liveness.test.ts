import assert from 'node:assert/strict';
import path from 'node:path';
import { afterEach, describe, it } from 'mocha';
import { Identity } from '../../../src/core/crypto';
import { FakeScheduler } from '../../../src/core/scheduler';
import { scanDiskPaths, sendTransfer } from '../../../src/core/transfer';
import {
  ALICE,
  RawPeer,
  RawServer,
  advanceSettling,
  cleanupTmp,
  makeTmp,
  makeTree,
  offerJson,
  sleep,
  startHarness,
  stopAll,
  tempDirsIn,
  waitFor,
  waitResults,
} from './helpers';

afterEach(async () => {
  await stopAll();
  await cleanupTmp();
});

const TWO = [{ path: 'a.bin', kind: 'file' as const, size: 10 }];
const keepalives = (p: RawPeer | RawServer): number => p.frames.filter((f) => f.type === 3).length;

describe('p2b liveness (keepalive 10 s, idle abort 30 s)', () => {
  it('receiver sends keepalives while a prompt is pending (and the connection survives 2 minutes)', async () => {
    const sched = new FakeScheduler();
    const h = await startHarness({ sched, decide: () => new Promise(() => undefined) });
    const p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
    p.control(offerJson(TWO));
    await waitFor(() => h.requests.length === 1, 'request');
    assert.equal(keepalives(p), 0);
    for (let t = 0; t < 120_000; t += 5000) {
      p.keepalive();
      await advanceSettling(sched, 5000, 5000, 12);
    }
    assert.equal(p.closed, false);
    const k = keepalives(p);
    assert.ok(k >= 11 && k <= 13, `about one keepalive per 10 s, saw ${k}`);
  });

  it('keepalive is rescheduled: a side that keeps sending data does not send keepalives', async () => {
    const sched = new FakeScheduler();
    const h = await startHarness({ sched });
    const p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
    p.control(offerJson([{ path: 'a.bin', kind: 'file', size: 100 }]));
    assert.equal(await p.controlOrClosed(), 'accept');
    // the peer sends something every 5 s; the receiver sends nothing, so it keepalives every 10 s
    for (let i = 0; i < 4; i++) {
      p.data(Buffer.alloc(1, 1));
      await advanceSettling(sched, 5000, 5000, 12);
    }
    const k = keepalives(p);
    assert.ok(k >= 1 && k <= 2, `receiver keepalives ${k}`);
  });

  it('receiver aborts after 30 s of silence while a prompt is pending; the request is withdrawn', async () => {
    const sched = new FakeScheduler();
    const h = await startHarness({ sched, decide: () => new Promise(() => undefined) });
    const p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
    p.control(offerJson(TWO));
    await waitFor(() => h.requests.length === 1, 'request');
    await advanceSettling(sched, 25_000);
    assert.equal(p.closed, false, 'still alive at 25 s');
    await advanceSettling(sched, 6000);
    await p.waitClosed();
    await waitFor(() => h.withdrawn.length === 1, 'withdrawn');
    assert.equal(h.withdrawn[0]!.reason, 'closed');
    assert.equal(h.requests[0]!.signal.aborted, true);
  });

  it('receiver aborts after 30 s of silence mid-transfer and removes the temp dir', async () => {
    const sched = new FakeScheduler();
    const h = await startHarness({ sched });
    const p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
    p.control(offerJson(TWO));
    assert.equal(await p.controlOrClosed(), 'accept');
    p.data(Buffer.alloc(3, 1));
    await sleep(30);
    assert.equal(tempDirsIn(h.dest).length, 1);
    await advanceSettling(sched, 31_000);
    await p.waitClosed();
    await waitResults(h);
    assert.equal(h.results[0]!.status, 'failed');
    assert.equal(h.results[0]!.code, 'timeout');
    assert.deepEqual(tempDirsIn(h.dest), []);
  });

  it('receiver aborts after 30 s of silence in `verifying` too (every post-auth state)', async () => {
    const sched = new FakeScheduler();
    const h = await startHarness({ sched });
    const p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
    p.control({ t: 'verifying' });
    await waitFor(() => h.connecting.length === 1, 'banner');
    await advanceSettling(sched, 31_000);
    await p.waitClosed();
    assert.equal(h.connectingEnded[0]!.reason, 'closed');
  });

  function sendAgainst(srv: { port: number }, id: Identity, sched: FakeScheduler, source: Awaited<ReturnType<typeof scanDiskPaths>>) {
    return sendTransfer({
      identity: Identity.generate(),
      self: ALICE,
      expectedDeviceId: id.deviceId,
      candidates: [{ host: '127.0.0.1', port: srv.port }],
      source,
      scheduler: sched,
      isPinned: () => true,
      isFlagged: () => false,
      confirmCode: async () => true,
    });
  }

  async function source() {
    const dir = makeTmp('src');
    makeTree(dir, { 'a.txt': 'hello' });
    return scanDiskPaths([path.join(dir, 'a.txt')]);
  }

  it('sender sends a keepalive after 10 s of not sending, then every 10 s', async () => {
    const id = Identity.generate();
    const srv = await RawServer.listen(id);
    const sched = new FakeScheduler();
    const handle = sendAgainst(srv, id, sched, await source());
    try {
      const raw = await srv.accepted;
      await raw.ready;
      await raw.nextControl('offer');
      await advanceSettling(sched, 9000, 3000);
      assert.equal(keepalives(raw), 0);
      for (let t = 0; t < 31_000; t += 5000) {
        raw.keepalive();
        await advanceSettling(sched, 5000, 5000);
      }
      const k = keepalives(raw);
      assert.ok(k >= 2 && k <= 4, `sender keepalives ${k}`);
    } finally {
      handle.cancel();
      await srv.close();
    }
  });

  it('sender aborts after 30 s without receiving anything: connection-lost', async () => {
    const id = Identity.generate();
    const srv = await RawServer.listen(id);
    const sched = new FakeScheduler();
    const handle = sendAgainst(srv, id, sched, await source());
    try {
      const raw = await srv.accepted;
      await raw.ready;
      await raw.nextControl('offer');
      await advanceSettling(sched, 29_000);
      const early = await Promise.race([handle.result, sleep(30).then(() => undefined)]);
      assert.equal(early, undefined);
      await advanceSettling(sched, 2000, 1000);
      const r = await handle.result;
      assert.equal(r.status, 'connection-lost');
    } finally {
      await srv.close();
    }
  });

  it('sender waits up to 5 min + 15 s for the reply (kept alive by receiver keepalives), then gives up', async () => {
    const id = Identity.generate();
    const srv = await RawServer.listen(id);
    const sched = new FakeScheduler();
    const handle = sendAgainst(srv, id, sched, await source());
    try {
      const raw = await srv.accepted;
      await raw.ready;
      await raw.nextControl('offer');
      let done = false;
      void handle.result.then(() => (done = true));
      for (let t = 0; t < 5 * 60_000 + 10_000; t += 5000) {
        raw.keepalive();
        await advanceSettling(sched, 5000, 5000, 6);
      }
      assert.equal(done, false, 'still waiting just before 5 min + 15 s');
      for (let t = 0; t < 10_000; t += 5000) {
        raw.keepalive();
        await advanceSettling(sched, 5000, 5000, 12);
      }
      const r = await handle.result;
      assert.equal(r.status, 'no-reply');
      await waitFor(() => raw.controls.includes('cancel'), 'cancel sent');
    } finally {
      await srv.close();
    }
  });
});
