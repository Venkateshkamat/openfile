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
  readTree,
  sha,
  sleep,
  startHarness,
  startSend,
  stopAll,
  waitFor,
  waitRequests,
  waitResults,
} from './helpers';

afterEach(async () => {
  await stopAll();
  await cleanupTmp();
});

async function oneFile(): Promise<{ source: Awaited<ReturnType<typeof scanDiskPaths>>; dir: string }> {
  const dir = makeTmp('src');
  makeTree(dir, { 'a.txt': 'hello' });
  return { source: await scanDiskPaths([path.join(dir, 'a.txt')]), dir };
}

function deferred<T>(): { promise: Promise<T>; resolve(v: T): void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

describe('p2b verification flows', () => {
  it('sender, not pinned: sends `verifying` first and NOTHING else (no offer) until the user says Yes (frame level)', async () => {
    const id = Identity.generate();
    const srv = await RawServer.listen(id);
    const { source } = await oneFile();
    const answer = deferred<boolean>();
    const sched = new FakeScheduler();
    const handle = sendTransfer({
      identity: Identity.generate(),
      self: ALICE,
      expectedDeviceId: id.deviceId,
      candidates: [{ host: '127.0.0.1', port: srv.port }],
      source,
      scheduler: sched,
      isPinned: () => false,
      isFlagged: () => false,
      confirmCode: () => answer.promise,
    });
    try {
      const raw = await srv.accepted;
      await raw.ready;
      assert.equal((await raw.nextControl()).json?.t, 'verifying');
      await sleep(80);
      // advance time so keepalives would flow; still no offer
      sched.advance(10_000);
      await sleep(40);
      assert.deepEqual(raw.controls, ['verifying']);
      assert.ok(!raw.frames.some((f) => f.json?.t === 'offer'), 'no offer bytes before Yes');
      answer.resolve(true);
      const offer = await raw.nextControl('offer');
      assert.equal(offer.json?.t, 'offer');
      assert.deepEqual(raw.controls, ['verifying', 'offer']);
      raw.control({ t: 'decline' });
      assert.equal((await handle.result).status, 'declined');
    } finally {
      handle.cancel();
      await srv.close();
    }
  });

  it("sender answers \"Doesn't match\": `cancel` is sent, no offer ever, typed result", async () => {
    const id = Identity.generate();
    const srv = await RawServer.listen(id);
    const { source } = await oneFile();
    const handle = sendTransfer({
      identity: Identity.generate(),
      self: ALICE,
      expectedDeviceId: id.deviceId,
      candidates: [{ host: '127.0.0.1', port: srv.port }],
      source,
      scheduler: new FakeScheduler(),
      isPinned: () => false,
      isFlagged: () => false,
      confirmCode: async () => false,
    });
    try {
      const raw = await srv.accepted;
      await raw.ready;
      const r = await handle.result;
      assert.equal(r.status, 'code-mismatch');
      await waitFor(() => raw.controls.includes('cancel'), 'cancel');
      assert.ok(!raw.controls.includes('offer'));
    } finally {
      await srv.close();
    }
  });

  it('confirmation times out after 5 min: cancel, no offer, receiver never shows a request', async () => {
    const sched = new FakeScheduler();
    const h = await startHarness({ sched });
    const { source } = await oneFile();
    let aborted = false;
    const run = startSend(h, source, {
      confirm: (_sas, signal) =>
        new Promise<boolean>(() => {
          signal.addEventListener('abort', () => (aborted = true));
        }),
    });
    await waitFor(() => h.connecting.length === 1, 'connecting banner');
    await advanceSettling(sched, 5 * 60_000 + 1000);
    const r = await run.result;
    assert.equal(r.status, 'confirm-timeout');
    assert.ok(aborted, 'the confirmation dialog is told to close');
    await waitFor(() => h.connectingEnded.length === 1, 'banner cleared');
    assert.equal(h.connectingEnded[0]!.reason, 'cancelled');
    assert.equal(h.requests.length, 0);
    assert.deepEqual(readTree(h.dest), {});
  });

  it('receiver shows the connecting banner with the same code; accept-verified pins on both sides', async () => {
    const gate = deferred<boolean>();
    const h = await startHarness();
    const { source } = await oneFile();
    const run = startSend(h, source, { confirm: () => gate.promise });
    await waitFor(() => h.connecting.length === 1, 'banner');
    await waitFor(() => run.states.some((s) => s.kind === 'verifying'), 'sender verifying');
    const banner = h.connecting[0]!;
    const st = run.states.find((s) => s.kind === 'verifying')!;
    assert.equal(banner.sas, (st as { sas: string }).sas);
    assert.equal(banner.peer.name, 'Alice');
    await sleep(60);
    assert.equal(h.requests.length, 0, 'no request (and no file names) before the sender confirms');
    gate.resolve(true);
    const r = await run.result;
    assert.equal(r.status, 'delivered');
    if (r.status !== 'delivered') return;
    assert.equal(r.verified, true);
    assert.equal(r.pinnedBefore, false);
    assert.equal(r.shouldPin, true);
    assert.equal(h.connectingEnded[0]!.reason, 'offer');
    assert.equal(h.requests[0]!.needsVerification, true);
    await waitResults(h);
    const rr = h.results[0]!;
    assert.equal(rr.status, 'completed');
    assert.equal(rr.verified, true);
    assert.equal(rr.shouldPin, true);
  });

  it('receiver plain `accept` for an unverified sender completes but must NOT pin', async () => {
    const h = await startHarness({ decide: async () => 'accept' });
    const { source } = await oneFile();
    const r = await startSend(h, source).result;
    assert.equal(r.status, 'delivered');
    await waitResults(h);
    assert.equal(h.results[0]!.status, 'completed');
    assert.equal(h.results[0]!.verified, false);
    assert.equal(h.results[0]!.shouldPin, false);
  });

  it('pinned on both sides: no `verifying`, no confirmation, plain Accept, both pin', async () => {
    const h = await startHarness({ decide: async () => 'accept' });
    const sender = Identity.generate();
    h.pinned.add(sender.deviceId);
    const { source } = await oneFile();
    const run = startSend(h, source, { identity: sender, pinned: true });
    const r = await run.result;
    assert.equal(r.status, 'delivered');
    if (r.status !== 'delivered') return;
    assert.equal(run.confirms.length, 0);
    assert.equal(h.connecting.length, 0);
    assert.equal(h.requests[0]!.needsVerification, false);
    assert.equal(h.requests[0]!.pinned, true);
    assert.equal(r.shouldPin, true);
    assert.equal(r.verified, false);
    await waitResults(h);
    assert.equal(h.results[0]!.shouldPin, true);
  });

  it('pinned sender-side offers immediately: first control frame is `offer` (frame level)', async () => {
    const id = Identity.generate();
    const srv = await RawServer.listen(id);
    const { source } = await oneFile();
    const handle = sendTransfer({
      identity: Identity.generate(),
      self: ALICE,
      expectedDeviceId: id.deviceId,
      candidates: [{ host: '127.0.0.1', port: srv.port }],
      source,
      scheduler: new FakeScheduler(),
      isPinned: () => true,
      isFlagged: () => false,
      confirmCode: async () => {
        throw new Error('must not be asked');
      },
    });
    try {
      const raw = await srv.accepted;
      await raw.ready;
      assert.equal((await raw.nextControl()).json?.t, 'offer');
      raw.control({ t: 'busy' });
      assert.equal((await handle.result).status, 'busy');
    } finally {
      await srv.close();
    }
  });

  it('a flagged receiver forces verification on the sender even when pinned; a flagged sender forces "Accept · code matches"', async () => {
    const h = await startHarness({ decide: async () => 'accept-verified' });
    const sender = Identity.generate();
    h.pinned.add(sender.deviceId);
    h.flagged.add(sender.deviceId);
    const { source } = await oneFile();
    const run = startSend(h, source, { identity: sender, pinned: true, flagged: true });
    const r = await run.result;
    assert.equal(r.status, 'delivered');
    assert.equal(run.confirms.length, 1, 'flagged peers are verified again');
    assert.equal(h.requests[0]!.flagged, true);
    assert.equal(h.requests[0]!.needsVerification, true);
  });

  it('first message other than verifying/offer closes the connection silently', async () => {
    const h = await startHarness();
    const p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
    p.control({ t: 'done' });
    await p.waitClosed();
    assert.deepEqual(p.controls, []);
  });

  it('`verifying` then a valid offer works on a raw connection and the request carries the same code', async () => {
    const h = await startHarness({ decide: async () => 'decline' });
    const p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
    p.control({ t: 'verifying' });
    await waitFor(() => h.connecting.length === 1, 'banner');
    assert.equal(h.connecting[0]!.sas.replace(' ', ''), p.sas);
    p.control(offerJson([{ path: 'a.txt', kind: 'file', size: 3 }]));
    await waitRequests(h);
    assert.equal(h.requests[0]!.sas.replace(' ', ''), p.sas);
    assert.equal(await p.controlOrClosed(), 'decline');
  });
});
