import assert from 'node:assert/strict';
import net from 'node:net';
import { afterEach, describe, it } from 'mocha';
import { Identity } from '../../../src/core/crypto';
import { FakeScheduler } from '../../../src/core/scheduler';
import {
  RawPeer,
  cleanupTmp,
  offerJson,
  readTree,
  sleep,
  startHarness,
  stopAll,
  tempDirsIn,
  waitFor,
  waitResults,
  type Harness,
} from './helpers';

afterEach(async () => {
  await stopAll();
  await cleanupTmp();
});

const TWO = [
  { path: 'a.bin', kind: 'file' as const, size: 10 },
  { path: 'b.bin', kind: 'file' as const, size: 5 },
];

/** Offer, wait for `accept`. */
async function accepted(h: Harness, entries = TWO): Promise<RawPeer> {
  const p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
  p.control(offerJson(entries));
  assert.equal(await p.controlOrClosed(), 'accept');
  return p;
}

async function expectAborted(h: Harness, p: RawPeer): Promise<void> {
  await p.waitClosed();
  assert.ok(!p.controls.includes('complete'), 'no `complete` after a violation');
  await waitResults(h);
  assert.notEqual(h.results[0]!.status, 'completed');
  assert.deepEqual(readTree(h.dest), {}, 'nothing placed');
  assert.deepEqual(tempDirsIn(h.dest), [], 'temp dir removed');
}

const u32 = (n: number): Buffer => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};

async function openRaw(port: number): Promise<{ s: net.Socket; closed: () => boolean }> {
  const s = net.connect(port, '127.0.0.1');
  let closed = false;
  s.on('close', () => (closed = true));
  s.on('error', () => undefined);
  s.resume();
  await new Promise((r) => s.once('connect', r));
  return { s, closed: () => closed };
}


describe('p2b hostile data', () => {
  it('extra bytes beyond a file\'s declared size abort the transfer', async () => {
    const h = await startHarness();
    const p = await accepted(h);
    p.data(Buffer.alloc(11, 1)); // a.bin declared 10
    await expectAborted(h, p);
  });

  it('extra bytes after every declared byte was received abort the transfer', async () => {
    const h = await startHarness();
    const p = await accepted(h);
    p.data(Buffer.alloc(10, 1));
    p.data(Buffer.alloc(5, 2));
    p.data(Buffer.alloc(1, 3));
    await expectAborted(h, p);
  });

  it('early `done` aborts the transfer', async () => {
    const h = await startHarness();
    const p = await accepted(h);
    p.data(Buffer.alloc(10, 1));
    p.control({ t: 'done' }); // b.bin missing
    await expectAborted(h, p);
  });

  it('`done` with no data at all aborts', async () => {
    const h = await startHarness();
    const p = await accepted(h);
    p.control({ t: 'done' });
    await expectAborted(h, p);
  });

  it('a data frame that spans two files is refused (each file\'s frames total exactly its size)', async () => {
    const h = await startHarness();
    const p = await accepted(h);
    p.data(Buffer.alloc(15, 1));
    await expectAborted(h, p);
  });

  it('an empty data frame is refused', async () => {
    const h = await startHarness();
    const p = await accepted(h);
    p.data(Buffer.alloc(0));
    await expectAborted(h, p);
  });

  it('a frame after `done` (in the same read) aborts BEFORE anything is placed', async () => {
    const h = await startHarness();
    const p = await accepted(h);
    p.data(Buffer.alloc(10, 1));
    p.data(Buffer.alloc(5, 2));
    p.raw(Buffer.concat([p.seal(1, Buffer.from('{"t":"done"}')), p.seal(2, Buffer.alloc(1, 9))]));
    await expectAborted(h, p);
  });

  it('a control frame after `done` aborts too', async () => {
    const h = await startHarness();
    const p = await accepted(h);
    p.data(Buffer.alloc(10, 1));
    p.data(Buffer.alloc(5, 2));
    p.raw(Buffer.concat([p.seal(1, Buffer.from('{"t":"done"}')), p.seal(1, Buffer.from('{"t":"done"}'))]));
    await expectAborted(h, p);
  });

  it('keepalives after `done` are fine (liveness while the receiver places)', async () => {
    const h = await startHarness();
    const p = await accepted(h);
    p.data(Buffer.alloc(10, 1));
    p.data(Buffer.alloc(5, 2));
    p.raw(Buffer.concat([p.seal(1, Buffer.from('{"t":"done"}')), p.seal(3)]));
    const c = await p.nextControl('complete');
    assert.equal(c.json?.t, 'complete');
    assert.deepEqual(c.json?.delivered, ['a.bin', 'b.bin']);
    assert.equal(Object.keys(readTree(h.dest)).length, 2);
  });

  it('data before Accept (while the prompt is up) closes the connection and writes nothing', async () => {
    const h = await startHarness({ decide: () => new Promise(() => undefined) });
    const p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
    p.control(offerJson(TWO));
    await waitFor(() => h.requests.length === 1, 'request');
    p.data(Buffer.alloc(10, 1));
    await p.waitClosed();
    assert.deepEqual(readTree(h.dest, true), {});
    assert.deepEqual(tempDirsIn(h.dest), []);
  });

  it('a tampered frame closes the connection and the temp dir is removed', async () => {
    const h = await startHarness();
    const p = await accepted(h);
    p.data(Buffer.alloc(4, 1));
    const bad = p.seal(2, Buffer.alloc(6, 1));
    bad[bad.length - 5] ^= 0x01;
    p.raw(bad);
    await expectAborted(h, p);
  });

  it('a replayed frame closes the connection', async () => {
    const h = await startHarness();
    const p = await accepted(h);
    const f = p.seal(2, Buffer.alloc(5, 1));
    p.raw(f);
    p.raw(f);
    await expectAborted(h, p);
  });

  it('reordered frames close the connection', async () => {
    const h = await startHarness();
    const p = await accepted(h);
    const f1 = p.seal(2, Buffer.alloc(5, 1));
    const f2 = p.seal(2, Buffer.alloc(5, 2));
    p.raw(f2);
    p.raw(f1);
    await expectAborted(h, p);
  });

  it('a truncated frame followed by a close discards the partial transfer', async () => {
    const h = await startHarness();
    const p = await accepted(h);
    const f = p.seal(2, Buffer.alloc(10, 1));
    p.raw(f.subarray(0, f.length - 3));
    await sleep(30);
    p.destroy();
    await waitResults(h);
    assert.equal(h.results[0]!.status, 'cancelled');
    assert.deepEqual(tempDirsIn(h.dest), []);
    assert.deepEqual(readTree(h.dest), {});
  });

  it('a peer that disconnects mid-transfer leaves nothing behind', async () => {
    const h = await startHarness();
    const p = await accepted(h);
    p.data(Buffer.alloc(10, 1));
    await sleep(30);
    assert.equal(tempDirsIn(h.dest).length, 1, 'temp dir exists while receiving');
    p.destroy();
    await waitResults(h);
    assert.deepEqual(tempDirsIn(h.dest), []);
    assert.deepEqual(readTree(h.dest), {});
  });

  it('keepalive frames in the middle of data are ignored', async () => {
    const h = await startHarness();
    const p = await accepted(h);
    p.data(Buffer.alloc(10, 1));
    p.keepalive();
    p.data(Buffer.alloc(5, 2));
    p.keepalive();
    p.control({ t: 'done' });
    assert.equal(await p.controlOrClosed(), 'complete');
  });
});

describe('p2b oversized frames per state (rejected on the header, before any allocation)', () => {
  it('handshake: a 97-byte frame header closes the connection', async () => {
    const h = await startHarness();
    const s = net.connect(h.port, '127.0.0.1');
    await new Promise((r) => s.once('connect', r));
    const closed = new Promise<void>((r) => s.once('close', () => r()));
    s.write(u32(97)); // only the header: no body needed
    await closed;
  });

  it('handshake: a zero-length frame closes the connection', async () => {
    const h = await startHarness();
    const s = net.connect(h.port, '127.0.0.1');
    await new Promise((r) => s.once('connect', r));
    const closed = new Promise<void>((r) => s.once('close', () => r()));
    s.write(u32(0));
    await closed;
  });

  it('after auth, before the offer: a header above 4 MiB closes the connection', async () => {
    const h = await startHarness();
    const p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
    p.raw(u32(4 * 1024 * 1024 + 1));
    await p.waitClosed();
  });

  it('after the offer (prompting): a header above 64 KiB + 17 closes the connection', async () => {
    const h = await startHarness({ decide: () => new Promise(() => undefined) });
    const p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
    p.control(offerJson(TWO));
    await waitFor(() => h.requests.length === 1, 'request');
    p.raw(u32(64 * 1024 + 18));
    await p.waitClosed();
  });

  it('while receiving data: a header above 64 KiB + 17 closes, but exactly 64 KiB + 17 is a legal data frame', async () => {
    const h = await startHarness();
    const big = [{ path: 'big.bin', kind: 'file' as const, size: 65536 }];
    const ok = await accepted(h, big);
    ok.data(Buffer.alloc(65536, 7));
    ok.control({ t: 'done' });
    assert.equal(await ok.controlOrClosed(), 'complete');
    const h2 = await startHarness();
    const bad = await accepted(h2, big);
    bad.raw(u32(64 * 1024 + 18));
    await bad.waitClosed();
  });

  it('0xFFFFFFFF is rejected without waiting for a body', async () => {
    const h = await startHarness();
    const p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
    p.raw(u32(0xffffffff));
    await p.waitClosed(2000);
  });
});

describe('p2b pre-auth DoS controls', () => {
  it('slowloris: no first frame within 3 s closes the connection', async () => {
    const sched = new FakeScheduler();
    const h = await startHarness({ sched });
    const s = net.connect(h.port, '127.0.0.1');
    await new Promise((r) => s.once('connect', r));
    let closed = false;
    s.on('close', () => (closed = true));
    s.on('error', () => undefined);
    await waitFor(() => h.server.stats().preAuth === 1, 'accepted');
    sched.advance(2900);
    await sleep(30);
    assert.equal(closed, false);
    s.write(Buffer.from([0, 0])); // a trickle of a partial header does not count as a first frame
    sched.advance(200);
    await waitFor(() => closed, 'close after 3 s');
    assert.equal(h.server.stats().preAuth, 0);
  });

  it('slowloris: a handshake that stalls after the commit is cut at 10 s total', async () => {
    const sched = new FakeScheduler();
    const h = await startHarness({ sched });
    const s = net.connect(h.port, '127.0.0.1');
    await new Promise((r) => s.once('connect', r));
    let closed = false;
    s.on('close', () => (closed = true));
    s.on('error', () => undefined);
    s.resume(); // drain the server's hello so the close is observed
    // a valid-looking commit frame (type 1, version 1, 32 bytes) then silence
    // Wait for the server's hello: that proves it has processed the commit (no wall-clock guessing,
    // so a loaded machine cannot make the 3 s timer fire first).
    const hello = new Promise<void>((r) => s.once('data', () => r()));
    s.write(Buffer.concat([u32(34), Buffer.from([1, 1]), Buffer.alloc(32, 5)]));
    await hello;
    sched.advance(3100); // the first frame arrived in time: the 3 s timer is gone
    await sleep(30);
    assert.equal(closed, false);
    sched.advance(7000);
    await waitFor(() => closed, 'close after 10 s');
  });

  it('a connection that authenticates but never sends verifying/offer is cut at 10 s', async () => {
    const sched = new FakeScheduler();
    const h = await startHarness({ sched });
    const p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
    sched.advance(5000);
    p.keepalive();
    await sleep(30);
    assert.equal(p.closed, false);
    sched.advance(5001);
    await p.waitClosed();
  });

  it('flood from one IP: the 5th connection evicts that IP\'s OLDEST pre-auth connection only', async () => {
    const next = { v: 'a' };
    const h = await startHarness({ remoteAddressOf: () => next.v });
    const others: Array<{ closed: () => boolean }> = [];
    next.v = '10.9.0.1';
    const honest = await openRaw(h.port);
    await waitFor(() => h.server.stats().preAuth === 1, 'honest accepted');
    next.v = '10.9.0.2';
    const flood: Array<{ closed: () => boolean }> = [];
    for (let i = 0; i < 4; i++) {
      flood.push(await openRaw(h.port));
      await waitFor(() => h.server.stats().preAuth === 2 + i, 'flood accepted');
    }
    assert.equal(h.server.stats().preAuthByIp['10.9.0.2'], 4);
    flood.push(await openRaw(h.port)); // 5th from the same IP
    await waitFor(() => flood[0]!.closed(), 'oldest flood connection evicted');
    assert.equal(h.server.stats().preAuthByIp['10.9.0.2'], 4);
    assert.equal(flood[1]!.closed(), false);
    assert.equal(honest.closed(), false, 'other IPs are untouched');
    others.push(honest);
  });

  it('global slots full (8 IPs x 4): a new IP evicts the oldest connection of the busiest IP and gets served', async () => {
    const next = { v: '10.8.0.1' };
    const h = await startHarness({ remoteAddressOf: () => next.v });
    const conns: Array<{ ip: string; closed: () => boolean }> = [];
    for (let i = 1; i <= 8; i++) {
      for (let j = 0; j < 4; j++) {
        next.v = `10.8.0.${i}`;
        const c = await openRaw(h.port);
        conns.push({ ip: next.v, closed: c.closed });
        await waitFor(() => h.server.stats().preAuth === conns.length, 'accepted');
      }
    }
    assert.equal(h.server.stats().preAuth, 32);
    next.v = '10.8.0.99';
    const honest = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
    assert.ok(conns[0]!.closed() || (await waitFor(() => conns[0]!.closed(), 'oldest evicted'), true));
    assert.equal(honest.closed, false);
    assert.equal(conns.filter((c) => c.closed()).length, 1, 'exactly one victim');
    assert.ok(h.server.stats().preAuth <= 32);
  });

  it('handshake rate limit: 6 failed handshakes per minute per IP, the 7th is closed on accept; recovers after a minute', async () => {
    const sched = new FakeScheduler();
    const next = { v: '10.7.0.1' };
    const h = await startHarness({ sched, remoteAddressOf: () => next.v });
    const garbage = Buffer.concat([u32(34), Buffer.alloc(34, 9)]);
    for (let i = 0; i < 6; i++) {
      const c = await openRaw(h.port);
      c.s.write(garbage);
      await waitFor(() => c.closed(), 'garbage handshake closed');
    }
    // 7th: closed immediately, even a perfectly valid handshake cannot start
    await assert.rejects(RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId }));
    // another IP is fine
    next.v = '10.7.0.2';
    const ok = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
    ok.destroy();
    next.v = '10.7.0.1';
    sched.advance(60_001);
    const again = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
    assert.equal(again.closed, false);
  });

  it('handshake rate limit: 20 per minute globally', async () => {
    const next = { v: '10.6.0.1' };
    const h = await startHarness({ remoteAddressOf: () => next.v });
    const garbage = Buffer.concat([u32(34), Buffer.alloc(34, 9)]);
    for (let i = 0; i < 20; i++) {
      next.v = `10.6.${Math.floor(i / 4)}.${(i % 4) + 1}`; // 5 IPs x 4: under the per-IP limit
      const c = await openRaw(h.port);
      c.s.write(garbage);
      await waitFor(() => c.closed(), 'closed');
    }
    next.v = '10.6.9.9';
    await assert.rejects(RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId }));
  });

  it('handshakes that reach a prompt (`offer`, or `verifying` followed by an offer) do not count against the limit', async () => {
    const h = await startHarness({ decide: async () => 'decline' });
    for (let i = 0; i < 10; i++) {
      const p = await RawPeer.connect(h.port, { identity: Identity.generate(), expectedDeviceId: h.identity.deviceId });
      if (i % 2) p.control({ t: 'verifying' });
      p.control(offerJson([{ path: 'a', kind: 'file', size: 1 }]));
      await p.controlOrClosed();
      await p.waitClosed();
    }
    const p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
    assert.equal(p.closed, false);
  });

  it('an invalid offer counts as a failed handshake (it never reached a valid offer)', async () => {
    const h = await startHarness();
    for (let i = 0; i < 6; i++) {
      const p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
      p.control(offerJson([{ path: '../x', kind: 'file', size: 1 }]));
      await p.waitClosed();
    }
    await assert.rejects(RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId }));
  });
});
