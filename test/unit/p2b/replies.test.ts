import assert from 'node:assert/strict';
import path from 'node:path';
import { afterEach, describe, it } from 'mocha';
import { Identity } from '../../../src/core/crypto';
import { withLimits } from '../../../src/core/limits';
import { FakeScheduler } from '../../../src/core/scheduler';
import { scanDiskPaths, type IncomingRequest, type RequestDecision } from '../../../src/core/transfer';
import {
  RawPeer,
  advanceSettling,
  cleanupTmp,
  makeTmp,
  makeTree,
  offerJson,
  readTree,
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

const ONE = [{ path: 'a.txt', kind: 'file' as const, size: 3 }];

async function oneFile() {
  const dir = makeTmp('src');
  makeTree(dir, { 'a.txt': 'hello' });
  return scanDiskPaths([path.join(dir, 'a.txt')]);
}

/** A request that stays pending until released. */
function holdRequests(h: Harness): { release(d: RequestDecision): void } {
  const waiters: Array<(d: RequestDecision) => void> = [];
  h.decide = () => new Promise<RequestDecision>((r) => waiters.push(r));
  return { release: (d) => waiters.splice(0).forEach((w) => w(d)) };
}

async function rawOffer(h: Harness, entries = ONE, id = Identity.generate()): Promise<RawPeer> {
  const p = await RawPeer.connect(h.port, { identity: id, expectedDeviceId: h.identity.deviceId });
  p.control(offerJson(entries));
  return p;
}

describe('p2b receiver replies', () => {
  it('decline: sender gets `declined`, nothing is written, cooldown starts', async () => {
    const h = await startHarness({ decide: async () => 'decline' });
    const r = await startSend(h, await oneFile()).result;
    assert.equal(r.status, 'declined');
    await waitResults(h);
    assert.equal(h.results[0]!.status, 'declined');
    assert.equal(h.requests[0]!.totalBytes, 5);
    assert.deepEqual(readTree(h.dest), {});
    assert.deepEqual(tempDirsIn(h.dest), []);
  });

  it('nothing is written to the destination before Accept (the folder is not even created)', async () => {
    const h = await startHarness();
    const hold = holdRequests(h);
    const p = await rawOffer(h);
    await waitRequests(h);
    await sleep(60);
    assert.deepEqual(readTree(h.dest), {});
    assert.deepEqual(tempDirsIn(h.dest), []);
    hold.release('decline');
    assert.equal(await p.controlOrClosed(), 'decline');
    assert.deepEqual(tempDirsIn(h.dest), []);
  });

  it('cooldown: after a decline the same device gets `busy` for 30 s, then can ask again', async () => {
    const sched = new FakeScheduler();
    const h = await startHarness({ sched, decide: async () => 'decline' });
    const id = Identity.generate();
    const a = await rawOffer(h, ONE, id);
    assert.equal(await a.controlOrClosed(), 'decline');
    await sleep(30);
    const b = await rawOffer(h, ONE, id);
    assert.equal(await b.controlOrClosed(), 'busy');
    assert.equal(h.requests.length, 1, 'busy requests never reach the UI');
    // another device is not affected
    const c = await rawOffer(h, ONE);
    assert.equal(await c.controlOrClosed(), 'decline');
    sched.advance(30_001);
    const d = await rawOffer(h, ONE, id);
    assert.equal(await d.controlOrClosed(), 'decline');
  });

  it('cooldown also answers `verifying` with busy', async () => {
    const h = await startHarness({ decide: async () => 'decline' });
    const id = Identity.generate();
    const a = await rawOffer(h, ONE, id);
    await a.controlOrClosed();
    const b = await RawPeer.connect(h.port, { identity: id, expectedDeviceId: h.identity.deviceId });
    b.control({ t: 'verifying' });
    assert.equal(await b.controlOrClosed(), 'busy');
  });

  it('bounds: 1 pending per device id', async () => {
    const h = await startHarness();
    holdRequests(h);
    const id = Identity.generate();
    await rawOffer(h, ONE, id);
    await waitRequests(h);
    const second = await rawOffer(h, ONE, id);
    assert.equal(await second.controlOrClosed(), 'busy');
    assert.equal(h.requests.length, 1);
  });

  it('bounds: 2 pending per source IP', async () => {
    const h = await startHarness();
    holdRequests(h);
    await rawOffer(h);
    await rawOffer(h);
    await waitRequests(h, 1);
    await waitFor(() => h.server.stats().reservations === 2, 'two reservations');
    const third = await rawOffer(h);
    assert.equal(await third.controlOrClosed(), 'busy');
  });

  it('bounds: 5 pending globally (different IPs)', async () => {
    let ip = 0;
    const next: { v: string } = { v: '10.0.0.1' };
    const h = await startHarness({ remoteAddressOf: () => next.v });
    holdRequests(h);
    const peers: RawPeer[] = [];
    for (let i = 0; i < 5; i++) {
      next.v = `10.0.0.${++ip}`;
      peers.push(await rawOffer(h));
    }
    await waitFor(() => h.server.stats().reservations === 5, 'five reservations');
    next.v = '10.0.0.99';
    const sixth = await rawOffer(h);
    assert.equal(await sixth.controlOrClosed(), 'busy');
  });

  it('a `verifying` connection holds a request slot too, and releases it when the sender cancels', async () => {
    const h = await startHarness();
    const id = Identity.generate();
    const a = await RawPeer.connect(h.port, { identity: id, expectedDeviceId: h.identity.deviceId });
    a.control({ t: 'verifying' });
    await waitFor(() => h.connecting.length === 1, 'banner');
    const b = await RawPeer.connect(h.port, { identity: id, expectedDeviceId: h.identity.deviceId });
    b.control({ t: 'verifying' });
    assert.equal(await b.controlOrClosed(), 'busy');
    a.control({ t: 'cancel' });
    await a.waitClosed();
    await waitFor(() => h.server.stats().reservations === 0, 'slot released');
    assert.equal(h.connectingEnded[0]!.reason, 'cancelled');
  });

  it('expired: after 5 min without an answer the sender gets `expired`, the prompt is withdrawn, cooldown applies', async () => {
    const sched = new FakeScheduler();
    const h = await startHarness({ sched });
    holdRequests(h);
    const id = Identity.generate();
    const run = startSend(h, await oneFile(), { identity: id });
    await waitRequests(h);
    await advanceSettling(sched, 5 * 60_000 + 500);
    const r = await run.result;
    assert.equal(r.status, 'expired');
    assert.equal(h.requests[0]!.signal.aborted, true);
    assert.equal(h.withdrawn[0]!.reason, 'expired');
    await waitResults(h);
    assert.equal(h.results[0]!.status, 'expired');
    assert.deepEqual(readTree(h.dest), {});
    const again = await rawOffer(h, ONE, id);
    assert.equal(await again.controlOrClosed(), 'busy');
  });

  it('expiry is also judged on the wall clock: a clock jump + recheck() expires the prompt', async () => {
    const sched = new FakeScheduler();
    const h = await startHarness({ sched });
    holdRequests(h);
    const p = await rawOffer(h);
    await waitRequests(h);
    sched.jumpWall(5 * 60_000 + 1);
    h.server.recheck();
    assert.equal(await p.controlOrClosed(), 'expired');
  });

  it('an Accept that arrives after the deadline is answered `expired`, not accepted', async () => {
    const sched = new FakeScheduler();
    const h = await startHarness({ sched });
    const hold = holdRequests(h);
    const p = await rawOffer(h);
    await waitRequests(h);
    sched.jumpWall(5 * 60_000 + 1);
    hold.release('accept-verified');
    assert.equal(await p.controlOrClosed(), 'expired');
    assert.deepEqual(tempDirsIn(h.dest), []);
  });

  it('nospace: statfs below total + 10 MB -> `nospace`; statfs failure -> proceeds', async () => {
    const h = await startHarness({ statfs: async () => ({ bavail: 1000, bsize: 4096 }) });
    const r = await startSend(h, await oneFile()).result;
    assert.equal(r.status, 'nospace');
    assert.equal(h.requests.length, 0);
    await waitResults(h);
    assert.equal(h.results[0]!.status, 'nospace');

    const h2 = await startHarness({
      statfs: async () => {
        throw new Error('statfs unsupported');
      },
    });
    assert.equal((await startSend(h2, await oneFile()).result).status, 'delivered');
  });

  it('nospace boundary: exactly total + 10 MB free is accepted, one byte less is not', async () => {
    const need = 3 + 10_000_000;
    const ok = await startHarness({ statfs: async () => ({ bavail: need, bsize: 1 }) });
    const a = await rawOffer(ok);
    await waitRequests(ok);
    assert.equal(ok.requests.length, 1);
    a.destroy();
    const no = await startHarness({ statfs: async () => ({ bavail: need - 1, bsize: 1 }) });
    const b = await rawOffer(no);
    assert.equal(await b.controlOrClosed(), 'nospace');
  });

  it('unusable destination at accept time -> `invalid`, result failed with a reason', async () => {
    const h = await startHarness({ resolveDestination: async () => ({ error: 'no folder' }) });
    const r = await startSend(h, await oneFile()).result;
    assert.equal(r.status, 'invalid');
    await waitResults(h);
    assert.equal(h.results[0]!.status, 'failed');
    assert.equal(h.results[0]!.code, 'destination');
  });

  it('Windows path length: too-long paths are refused before `accept` (injectable platform)', async () => {
    const limits = withLimits({ offer: { windowsMaxPath: 60 } });
    const h = await startHarness({ platform: 'win32', limits });
    const long = 'd'.repeat(30) + '/' + 'f'.repeat(30) + '.txt';
    const p = await rawOffer(h, [{ path: long, kind: 'file', size: 1 }]);
    await waitRequests(h);
    assert.equal(await p.controlOrClosed(), 'invalid');
    await waitResults(h);
    assert.equal(h.results[0]!.code, 'path-too-long');
    assert.deepEqual(tempDirsIn(h.dest), []);
  });

  it('request is withdrawn when the connection dies; the next queued request is shown', async () => {
    const h = await startHarness();
    holdRequests(h);
    const a = await rawOffer(h);
    await waitRequests(h);
    a.destroy();
    await waitFor(() => h.withdrawn.length === 1, 'withdrawal');
    assert.equal(h.withdrawn[0]!.reason, 'closed');
    assert.equal(h.requests[0]!.signal.aborted, true);
    assert.equal(h.server.queueSnapshot().length, 0);
  });

  it('sender `cancel` while the prompt is up withdraws it with reason cancelled', async () => {
    const h = await startHarness();
    holdRequests(h);
    const a = await rawOffer(h);
    await waitRequests(h);
    a.control({ t: 'cancel' });
    await waitFor(() => h.withdrawn.length === 1, 'withdrawal');
    assert.equal(h.withdrawn[0]!.reason, 'cancelled');
    await waitResults(h);
    assert.equal(h.results[0]!.status, 'cancelled');
  });

  it('queue: one prompt at a time, pinned first, order exposed via onQueueChanged', async () => {
    let ip = 0;
    const next = { v: '10.1.0.1' };
    const h = await startHarness({ remoteAddressOf: () => next.v });
    const shown: IncomingRequest[] = [];
    const waiters = new Map<string, (d: RequestDecision) => void>();
    h.decide = (req) => {
      shown.push(req);
      return new Promise<RequestDecision>((r) => waiters.set(req.id, r));
    };
    const ids = [Identity.generate(), Identity.generate(), Identity.generate(), Identity.generate()];
    h.pinned.add(ids[2]!.deviceId);
    h.pinned.add(ids[3]!.deviceId);
    const peers: RawPeer[] = [];
    for (const id of ids) {
      next.v = `10.1.0.${++ip}`;
      peers.push(await rawOffer(h, ONE, id));
      await waitFor(() => h.server.queueSnapshot().length === peers.length, 'queued');
    }
    // first arrival (unpinned) is the one shown; the rest wait, pinned first then arrival order
    assert.equal(shown.length, 1);
    const snap = h.server.queueSnapshot();
    assert.deepEqual(
      snap.map((q) => [q.peer.deviceId, q.state]),
      [
        [ids[0]!.deviceId, 'active'],
        [ids[2]!.deviceId, 'queued'],
        [ids[3]!.deviceId, 'queued'],
        [ids[1]!.deviceId, 'queued'],
      ],
    );
    waiters.get(shown[0]!.id)!('decline');
    await waitFor(() => shown.length === 2, 'next prompt');
    assert.equal(shown[1]!.peer.deviceId, ids[2]!.deviceId, 'pinned device is shown next');
    waiters.get(shown[1]!.id)!('decline');
    await waitFor(() => shown.length === 3, 'third prompt');
    assert.equal(shown[2]!.peer.deviceId, ids[3]!.deviceId);
    waiters.get(shown[2]!.id)!('decline');
    await waitFor(() => shown.length === 4, 'fourth prompt');
    assert.equal(shown[3]!.peer.deviceId, ids[1]!.deviceId);
    assert.ok(h.queues.length >= 4);
  });

  it('queued requests expire on their own clock, starting when the offer arrived', async () => {
    const sched = new FakeScheduler();
    let ip = 0;
    const next = { v: '10.2.0.1' };
    const h = await startHarness({ sched, remoteAddressOf: () => next.v });
    holdRequests(h);
    next.v = '10.2.0.1';
    const a = await rawOffer(h);
    await waitRequests(h);
    next.v = '10.2.0.2';
    const b = await rawOffer(h);
    await waitFor(() => h.server.queueSnapshot().length === 2, 'both queued');
    // raw peers must keepalive like a real sender, or the 30 s idle rule would drop them first
    for (let t = 0; t < 5 * 60_000 + 500; t += 5000) {
      a.keepalive();
      b.keepalive();
      await advanceSettling(sched, 5000, 5000, 15);
    }
    assert.equal(await a.controlOrClosed(), 'expired');
    assert.equal(await b.controlOrClosed(), 'expired');
    assert.equal(h.requests.length, 1, 'the second request was never shown');
    void ip;
  });
});

describe('p2b invalid offers (hostile, via a raw encrypted client)', () => {
  const cases: Array<[string, unknown]> = [
    ['traversal ../x', [{ path: '../x', kind: 'file', size: 1 }]],
    ['absolute /etc/x', [{ path: '/etc/x', kind: 'file', size: 1 }]],
    ['drive C:\\x', [{ path: 'C:\\x', kind: 'file', size: 1 }]],
    ['a/../../b', [{ path: 'a/../../b', kind: 'file', size: 1 }]],
    ['backslash a\\b', [{ path: 'a\\b', kind: 'file', size: 1 }]],
    ['empty segment a//b', [{ path: 'a//b', kind: 'file', size: 1 }]],
    ['dot segment', [{ path: './a', kind: 'file', size: 1 }]],
    ['NUL', [{ path: 'a\u0000b', kind: 'file', size: 1 }]],
    ['unsanitized segment', [{ path: 'a:b', kind: 'file', size: 1 }]],
    ['duplicate (case fold)', [{ path: 'A.txt', kind: 'file', size: 1 }, { path: 'a.TXT', kind: 'file', size: 1 }]],
    ['file/dir prefix conflict', [{ path: 'a', kind: 'file', size: 1 }, { path: 'a/b', kind: 'file', size: 1 }]],
    ['dir with size', [{ path: 'd', kind: 'dir', size: 5 }]],
    ['negative size', [{ path: 'a', kind: 'file', size: -1 }]],
    ['fractional size', [{ path: 'a', kind: 'file', size: 1.5 }]],
    ['bad kind', [{ path: 'a', kind: 'symlink', size: 1 }]],
    ['extra field', [{ path: 'a', kind: 'file', size: 1, mode: 7 }]],
    ['empty entries', []],
    ['too many segments', [{ path: Array.from({ length: 65 }, () => 'a').join('/'), kind: 'file', size: 1 }]],
    ['segment too long', [{ path: 'a'.repeat(241), kind: 'file', size: 1 }]],
  ];
  for (const [name, entries] of cases) {
    it(`replies \`invalid\` and closes: ${name}`, async () => {
      const h = await startHarness();
      const p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
      const sum = Array.isArray(entries) ? (entries as Array<{ size: unknown }>).reduce((a, e) => a + (typeof e.size === 'number' ? e.size : 0), 0) : 0;
      p.control({ t: 'offer', transferId: Buffer.alloc(16, 1).toString('base64'), entries, totalBytes: sum });
      assert.equal(await p.controlOrClosed(), 'invalid');
      await p.waitClosed();
      assert.equal(h.requests.length, 0);
      assert.deepEqual(readTree(h.dest), {});
    });
  }

  const totals: Array<[string, Record<string, unknown>]> = [
    ['totalBytes mismatch', { totalBytes: 99 }],
    ['over 2 GB', { entries: [{ path: 'a', kind: 'file', size: 2_000_000_001 }], totalBytes: 2_000_000_001 }],
    ['bad transferId', { transferId: 'AAAA' }],
    ['missing field', { totalBytes: undefined }],
    ['extra key', { extra: 1 }],
  ];
  for (const [name, patch] of totals) {
    it(`replies \`invalid\`: ${name}`, async () => {
      const h = await startHarness();
      const p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
      p.control({ ...offerJson(ONE), ...patch });
      assert.equal(await p.controlOrClosed(), 'invalid');
    });
  }

  it('more than 10,000 entries -> invalid', async () => {
    const h = await startHarness();
    const p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
    const entries = Array.from({ length: 10_001 }, (_, i) => ({ path: `f${i}`, kind: 'file' as const, size: 0 }));
    p.control(offerJson(entries));
    assert.equal(await p.controlOrClosed(), 'invalid');
  });

  it('malformed JSON / unknown type as first message is answered `invalid` or closed, never accepted', async () => {
    const h = await startHarness();
    const p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
    p.control({ t: 'weird' });
    const r = await p.controlOrClosed();
    assert.ok(r === 'invalid' || r === 'closed');
    assert.equal(h.requests.length, 0);
  });
});
