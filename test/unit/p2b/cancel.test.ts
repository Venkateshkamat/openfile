import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { afterEach, describe, it } from 'mocha';
import { Identity } from '../../../src/core/crypto';
import { FakeScheduler } from '../../../src/core/scheduler';
import { scanDiskPaths, sendTransfer, type PlacerFs, type SendResult } from '../../../src/core/transfer';
import {
  ALICE,
  RawServer,
  cleanupTmp,
  makeTmp,
  makeTree,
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
} from './helpers';

afterEach(async () => {
  await stopAll();
  await cleanupTmp();
});

async function small() {
  const d = makeTmp('src');
  makeTree(d, { 'a.txt': 'hello' });
  return scanDiskPaths([path.join(d, 'a.txt')]);
}

async function big(mb = 30) {
  const d = makeTmp('src');
  const f = path.join(d, 'big.bin');
  const fd = fs.openSync(f, 'w');
  const block = rnd(1024 * 1024);
  for (let i = 0; i < mb; i++) fs.writeSync(fd, block);
  fs.closeSync(fd);
  return scanDiskPaths([f]);
}

/** A real sender against a RawServer that plays the receiver. */
async function againstRaw(o: { pinned?: boolean; confirm?: () => Promise<boolean>; source?: Awaited<ReturnType<typeof small>> } = {}) {
  const id = Identity.generate();
  const srv = await RawServer.listen(id);
  const sched = new FakeScheduler();
  const handle = sendTransfer({
    identity: Identity.generate(),
    self: ALICE,
    expectedDeviceId: id.deviceId,
    candidates: [{ host: '127.0.0.1', port: srv.port }],
    source: o.source ?? (await small()),
    scheduler: sched,
    isPinned: () => o.pinned ?? true,
    isFlagged: () => false,
    confirmCode: o.confirm ?? (async () => true),
  });
  const raw = await srv.accepted;
  await raw.ready;
  return { srv, raw, handle, sched };
}

describe('p2b sender cancel at every stage', () => {
  it('while connecting (a candidate that never answers)', async () => {
    const h = await startHarness();
    const run = startSend(h, await small(), { connect: () => new net.Socket() });
    await waitFor(() => run.states.length === 1, 'connecting');
    run.handle.cancel();
    const r = await run.result;
    assert.equal(r.status, 'cancelled');
    assert.equal(h.server.stats().preAuth, 0);
  });

  it('during the handshake (a server that accepts and stays silent)', async () => {
    const sockets: net.Socket[] = [];
    const srv = net.createServer((s) => {
      s.resume();
      sockets.push(s);
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    try {
      const h = await startHarness();
      const run = startSend(h, await small(), { candidates: [{ host: '127.0.0.1', port: (srv.address() as net.AddressInfo).port }] });
      await waitFor(() => sockets.length === 1, 'accepted');
      run.handle.cancel();
      assert.equal((await run.result).status, 'cancelled');
      await waitFor(() => sockets[0]!.destroyed, 'socket torn down');
    } finally {
      sockets.forEach((s) => s.destroy());
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it('while the user is confirming the code: dialog told to close, `cancel` sent, receiver banner cleared, no offer', async () => {
    const h = await startHarness();
    let aborted = false;
    const run = startSend(h, await small(), {
      confirm: (_s, signal) => new Promise<boolean>(() => signal.addEventListener('abort', () => (aborted = true))),
    });
    await waitFor(() => h.connecting.length === 1, 'banner');
    run.handle.cancel();
    assert.equal((await run.result).status, 'cancelled');
    assert.ok(aborted);
    await waitFor(() => h.connectingEnded.length === 1, 'banner cleared');
    assert.equal(h.connectingEnded[0]!.reason, 'cancelled');
    assert.equal(h.requests.length, 0);
  });

  it('while waiting for the receiver to accept: prompt withdrawn (cancelled), nothing written, no cooldown', async () => {
    const h = await startHarness({ decide: () => new Promise(() => undefined) });
    const run = startSend(h, await small(), { pinned: true });
    await waitRequests(h);
    run.handle.cancel();
    assert.equal((await run.result).status, 'cancelled');
    await waitFor(() => h.withdrawn.length === 1, 'withdrawn');
    assert.equal(h.withdrawn[0]!.reason, 'cancelled');
    assert.equal(h.requests[0]!.signal.aborted, true);
    await waitResults(h);
    assert.equal(h.results[0]!.status, 'cancelled');
    assert.deepEqual(readTree(h.dest), {});
    // a cancelled request is not a decline: no cooldown, the device can ask again at once
    h.decide = async () => 'accept-verified';
    assert.equal((await startSend(h, await small(), { identity: run.identity, pinned: true }).result).status, 'delivered');
  });

  it('mid-transfer: receiver removes the temp dir, nothing is placed, result is cancelled', async () => {
    const h = await startHarness();
    const run = startSend(h, await big(40));
    await waitFor(() => run.progress.length > 0 && h.progress.length > 0, 'data flowing');
    run.handle.cancel();
    const r = await run.result;
    assert.equal(r.status, 'cancelled');
    assert.ok(r.sentBytes < 40 * 1024 * 1024);
    await waitResults(h);
    assert.equal(h.results[0]!.status, 'cancelled');
    assert.deepEqual(tempDirsIn(h.dest), []);
    assert.deepEqual(readTree(h.dest), {});
  });

  it('after `done`, before `complete`: `cancel` is sent and the result is cancelled', async () => {
    const { srv, raw, handle } = await againstRaw();
    try {
      await raw.nextControl('offer');
      raw.control({ t: 'accept' });
      await raw.next((f) => f.json?.t === 'done', 'done');
      handle.cancel();
      assert.equal((await handle.result).status, 'cancelled');
      await waitFor(() => raw.controls.includes('cancel'), 'cancel sent');
    } finally {
      await srv.close();
    }
  });

  it('cancel is idempotent and a no-op after the transfer finished', async () => {
    const h = await startHarness();
    const run = startSend(h, await small());
    const r = await run.result;
    assert.equal(r.status, 'delivered');
    run.handle.cancel();
    run.handle.cancel();
    assert.equal((await run.handle.result).status, 'delivered');
  });
});

describe('p2b receiver-side outcomes seen by the sender (raw receiver)', () => {
  for (const [reply, status] of [
    ['decline', 'declined'],
    ['busy', 'busy'],
    ['expired', 'expired'],
    ['nospace', 'nospace'],
    ['invalid', 'invalid'],
    ['cancel', 'cancelled-by-peer'],
  ] as const) {
    it(`reply \`${reply}\` -> ${status}`, async () => {
      const { srv, raw, handle } = await againstRaw();
      try {
        await raw.nextControl('offer');
        raw.control({ t: reply });
        assert.equal((await handle.result).status, status);
        await raw.waitClosed();
      } finally {
        await srv.close();
      }
    });
  }

  it('`busy`, `invalid` and `cancel` are also understood while the code is being confirmed', async () => {
    for (const [reply, status] of [['busy', 'busy'], ['invalid', 'invalid'], ['cancel', 'cancelled-by-peer']] as const) {
      let aborted = false;
      const { srv, raw, handle } = await againstRaw({
        pinned: false,
        confirm: () => new Promise<boolean>(() => undefined),
      });
      try {
        await raw.nextControl('verifying');
        raw.control({ t: reply });
        assert.equal((await handle.result).status, status);
        void aborted;
      } finally {
        await srv.close();
      }
    }
  });

  it('receiver cancels mid-stream -> cancelled-by-peer, the source stops being read', async () => {
    const { srv, raw, handle } = await againstRaw({ source: await big(40) });
    try {
      await raw.nextControl('offer');
      raw.control({ t: 'accept' });
      await raw.next((f) => f.type === 2, 'first data frame');
      raw.control({ t: 'cancel' });
      const r = await handle.result;
      assert.equal(r.status, 'cancelled-by-peer');
      assert.ok(r.sentBytes < 40 * 1024 * 1024);
    } finally {
      await srv.close();
    }
  });

  it('receiver closes the connection -> connection-lost', async () => {
    const { srv, raw, handle } = await againstRaw();
    try {
      await raw.nextControl('offer');
      raw.destroy();
      assert.equal((await handle.result).status, 'connection-lost');
    } finally {
      await srv.close();
    }
  });

  it('a tampered frame from the receiver -> connection-lost', async () => {
    const { srv, raw, handle } = await againstRaw();
    try {
      await raw.nextControl('offer');
      const f = raw.seal(1, Buffer.from('{"t":"accept"}'));
      f[f.length - 2] ^= 1;
      raw.raw(f);
      assert.equal((await handle.result).status, 'connection-lost');
    } finally {
      await srv.close();
    }
  });

  it('protocol misuse by the receiver (`complete` before `done`, data frames, junk) -> protocol-error, never delivered', async () => {
    for (const act of [
      (raw: RawServer) => raw.control({ t: 'complete', delivered: ['a.txt'], failed: [] }),
      (raw: RawServer) => raw.data(Buffer.alloc(3)),
      (raw: RawServer) => raw.control({ t: 'bogus' }),
      (raw: RawServer) => raw.control({ t: 'offer' }),
    ]) {
      const { srv, raw, handle } = await againstRaw();
      try {
        await raw.nextControl('offer');
        act(raw);
        const r = await handle.result;
        assert.equal(r.status, 'protocol-error');
      } finally {
        await srv.close();
      }
    }
  });

  it('`complete` after `done` reports delivered / failed items verbatim', async () => {
    const { srv, raw, handle } = await againstRaw();
    try {
      await raw.nextControl('offer');
      raw.control({ t: 'accept' });
      await raw.next((f) => f.json?.t === 'done', 'done');
      raw.control({ t: 'complete', delivered: ['x'], failed: [{ name: 'y', reason: 'disk full' }] });
      const r = (await handle.result) as Extract<SendResult, { status: 'delivered' }>;
      assert.equal(r.status, 'delivered');
      assert.deepEqual(r.delivered, ['x']);
      assert.deepEqual(r.failed, [{ name: 'y', reason: 'disk full' }]);
      assert.equal(r.pinnedBefore, true);
      assert.equal(r.shouldPin, true);
    } finally {
      await srv.close();
    }
  });

  it('receiver disk failure mid-transfer: sender is told `cancel`, receiver reports failed/write and cleans up', async () => {
    let opens = 0;
    const fsHooks: Partial<PlacerFs> = {
      open: (async (p: fs.PathLike, flags?: unknown, mode?: unknown) => {
        if (String(p).endsWith('two.bin') && ++opens === 1) throw Object.assign(new Error('full'), { code: 'ENOSPC' });
        return fs.promises.open(p, flags as string, mode as number);
      }) as PlacerFs['open'],
    };
    const h = await startHarness({ fs: fsHooks });
    const d = makeTmp('src');
    makeTree(d, { 'one.bin': rnd(1000), 'two.bin': rnd(1000) });
    const r = await startSend(h, await scanDiskPaths([path.join(d, 'one.bin'), path.join(d, 'two.bin')])).result;
    assert.equal(r.status, 'cancelled-by-peer');
    await waitResults(h);
    assert.equal(h.results[0]!.status, 'failed');
    assert.equal(h.results[0]!.code, 'write');
    assert.deepEqual(tempDirsIn(h.dest), []);
    assert.deepEqual(readTree(h.dest), {});
  });

  it('server shutdown mid-transfer -> sender sees connection-lost, temp dir is removed', async () => {
    const h = await startHarness();
    const run = startSend(h, await big(40));
    await waitFor(() => h.progress.length > 0, 'data flowing');
    await h.server.close();
    const r = await run.result;
    assert.ok(r.status === 'connection-lost' || r.status === 'cancelled-by-peer', r.status);
    assert.deepEqual(tempDirsIn(h.dest), []);
  });
});

describe('p2b connecting: candidates, identity, timeouts', () => {
  it('unreachable: ECONNREFUSED on every candidate is reported with its error code', async () => {
    const dead = net.createServer();
    await new Promise<void>((r) => dead.listen(0, '127.0.0.1', r));
    const port = (dead.address() as net.AddressInfo).port;
    await new Promise<void>((r) => dead.close(() => r()));
    const h = await startHarness();
    const run = startSend(h, await small(), { candidates: [{ host: '127.0.0.1', port }, { host: '127.0.0.1', port }] });
    const r = await run.result;
    assert.equal(r.status, 'unreachable');
    if (r.status === 'unreachable') assert.equal(r.errorCode, 'ECONNREFUSED');
    assert.deepEqual(run.states.filter((s) => s.kind === 'connecting').map((s) => (s as { attempt: number }).attempt), [1, 2]);
  });

  it('tries candidates in order: a dead one, then a stalled one (5 s connect timeout), then the right one', async () => {
    const sched = new FakeScheduler();
    const dead = net.createServer();
    await new Promise<void>((r) => dead.listen(0, '127.0.0.1', r));
    const deadPort = (dead.address() as net.AddressInfo).port;
    await new Promise<void>((r) => dead.close(() => r()));
    const h = await startHarness({ sched });
    let n = 0;
    const run = startSend(h, await small(), {
      candidates: [{ host: '127.0.0.1', port: deadPort }, { host: 'stall', port: 1 }, { host: '127.0.0.1', port: h.port }],
      connect: (c) => (c.host === 'stall' ? new net.Socket() : net.connect({ host: c.host, port: c.port })),
      pinned: true,
    });
    await waitFor(() => run.states.some((s) => s.kind === 'connecting' && (s as { attempt: number }).attempt === 2), 'second attempt');
    sched.advance(4999);
    await sleep(40);
    assert.equal(run.states.filter((s) => s.kind === 'connecting').length, 2, 'still waiting at 4.999 s');
    sched.advance(2);
    const r = await run.result;
    assert.equal(r.status, 'delivered');
    void n;
  });

  it('identity mismatch is reported distinctly (a different device answered)', async () => {
    const h = await startHarness();
    const run = startSend(h, await small(), { expectedDeviceId: Identity.generate().deviceId });
    const r = await run.result;
    assert.equal(r.status, 'identity-mismatch');
    assert.equal(h.requests.length, 0);
    assert.equal(run.confirms.length, 0, 'nothing is shown or sent to a device that is not the one picked');
    assert.deepEqual(readTree(h.dest), {});
  });

  it('identity mismatch on one candidate does not stop a later correct candidate', async () => {
    const wrong = await startHarness();
    const right = await startHarness();
    const run = startSend(right, await small(), {
      candidates: [{ host: '127.0.0.1', port: wrong.port }, { host: '127.0.0.1', port: right.port }],
    });
    assert.equal((await run.result).status, 'delivered');
  });

  it('if every candidate fails and one was an identity mismatch, the mismatch wins', async () => {
    const wrong = await startHarness();
    const dead = net.createServer();
    await new Promise<void>((r) => dead.listen(0, '127.0.0.1', r));
    const deadPort = (dead.address() as net.AddressInfo).port;
    await new Promise<void>((r) => dead.close(() => r()));
    const run = startSend(wrong, await small(), {
      expectedDeviceId: Identity.generate().deviceId,
      candidates: [{ host: '127.0.0.1', port: deadPort }, { host: '127.0.0.1', port: wrong.port }],
    });
    assert.equal((await run.result).status, 'identity-mismatch');
  });

  it('a server that accepts but never speaks is abandoned after the 3 s first-frame deadline', async () => {
    const sched = new FakeScheduler();
    const sockets: net.Socket[] = [];
    const mute = net.createServer((s) => {
      s.resume();
      sockets.push(s);
    });
    await new Promise<void>((r) => mute.listen(0, '127.0.0.1', r));
    try {
      const h = await startHarness({ sched });
      const run = startSend(h, await small(), { candidates: [{ host: '127.0.0.1', port: (mute.address() as net.AddressInfo).port }] });
      await waitFor(() => sockets.length === 1, 'accepted');
      await sleep(30);
      sched.advance(3001);
      const r = await run.result;
      assert.equal(r.status, 'unreachable');
    } finally {
      sockets.forEach((s) => s.destroy());
      await new Promise<void>((r) => mute.close(() => r()));
    }
  });
});
