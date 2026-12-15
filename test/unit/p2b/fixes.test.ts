// Phase 2b fix round: behaviours added after the independent validation.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'mocha';
import { Identity } from '../../../src/core/crypto';
import { withLimits } from '../../../src/core/limits';
import type { OfferEntry, RawEntry } from '../../../src/core/paths';
import { FakeScheduler } from '../../../src/core/scheduler';
import {
  Placer,
  SourceError,
  createPulledSource,
  scanDiskPaths,
  type PlacerFs,
  type PullResponse,
} from '../../../src/core/transfer';
import {
  RawPeer,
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
} from './helpers';

afterEach(async () => {
  await stopAll();
  await cleanupTmp();
});

const IS_WIN = process.platform === 'win32';
const file = (p: string, size: number): OfferEntry => ({ path: p, kind: 'file', size });

async function oneFile(): Promise<Awaited<ReturnType<typeof scanDiskPaths>>> {
  const d = makeTmp('src');
  makeTree(d, { 'a.txt': 'hello' });
  return scanDiskPaths([path.join(d, 'a.txt')]);
}

function defer<T = void>(): { promise: Promise<T>; resolve(v: T): void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

describe('p2b fixes: symlink swaps inside the temp dir', () => {
  it('a directory swapped for a symlink is never written through (verified before every open/mkdir)', async function () {
    if (IS_WIN) this.skip();
    const root = makeTmp();
    const dest = path.join(root, 'd');
    const outside = path.join(root, 'outside');
    makeTree(outside, { 'victim.txt': 'V' });
    const p = new Placer({ destDir: dest, scheduler: new FakeScheduler(), hubId: 'h' });
    await p.begin([file('sub/a.txt', 1), file('sub/b.txt', 1), file('sub/deeper/c.txt', 1)]);
    await p.write(Buffer.from('a'));
    // after sub/a.txt exists, swap `sub` for a symlink
    const temp = p.tempDir!;
    fs.rmSync(path.join(temp, 'sub'), { recursive: true });
    fs.symlinkSync(outside, path.join(temp, 'sub'));
    await assert.rejects(p.write(Buffer.from('b')), /changed unexpectedly/);
    assert.deepEqual(fs.readdirSync(outside), ['victim.txt'], 'nothing was written through the symlink');
    await p.abort();
    assert.equal(fs.readFileSync(path.join(outside, 'victim.txt'), 'utf8'), 'V', 'abort removed the symlink, not its target');
  });

  it('a top-level item swapped for a symlink before placement is refused and reported as failed', async function () {
    if (IS_WIN) this.skip();
    const root = makeTmp();
    const dest = path.join(root, 'd');
    const secret = path.join(root, 'secret.txt');
    fs.writeFileSync(secret, 'SECRET');
    const p = new Placer({ destDir: dest, scheduler: new FakeScheduler(), hubId: 'h' });
    await p.begin([file('a.txt', 1), file('b.txt', 1)]);
    await p.write(Buffer.from('a'));
    await p.write(Buffer.from('b'));
    await p.finishData();
    fs.unlinkSync(path.join(p.tempDir!, 'a.txt'));
    fs.symlinkSync(secret, path.join(p.tempDir!, 'a.txt'));
    const r = await p.place();
    assert.deepEqual(r.delivered, ['b.txt']);
    assert.equal(r.failed.length, 1);
    assert.equal(r.failed[0]!.name, 'a.txt');
    assert.ok(!fs.existsSync(path.join(dest, 'a.txt')), 'the symlink target was not linked into the destination');
  });

  it('a symlink child inside a directory being placed is refused, the rest of the folder is saved', async function () {
    if (IS_WIN) this.skip();
    const root = makeTmp();
    const dest = path.join(root, 'd');
    const secret = path.join(root, 'secret.txt');
    fs.writeFileSync(secret, 'SECRET');
    const p = new Placer({ destDir: dest, scheduler: new FakeScheduler(), hubId: 'h' });
    await p.begin([file('f/ok.txt', 1), file('f/swap.txt', 1)]);
    await p.write(Buffer.from('1'));
    await p.write(Buffer.from('2'));
    await p.finishData();
    fs.unlinkSync(path.join(p.tempDir!, 'f/swap.txt'));
    fs.symlinkSync(secret, path.join(p.tempDir!, 'f/swap.txt'));
    const r = await p.place();
    assert.deepEqual(r.delivered, []);
    assert.equal(r.failed[0]!.name, 'f');
    assert.equal(fs.readFileSync(path.join(dest, 'f/ok.txt'), 'utf8'), '1');
    assert.ok(!fs.existsSync(path.join(dest, 'f/swap.txt')));
  });
});

describe('p2b fixes: close() and cancel during placing', () => {
  it('close() resolves only after a session that is placing has finalized: result reported, temp dir gone', async () => {
    const gate = defer();
    let linkCalled = false;
    const real = fs.promises.link;
    const h = await startHarness({
      fs: {
        link: (async (a: string, b: string) => {
          linkCalled = true;
          await gate.promise;
          return real(a, b);
        }) as never,
      },
    });
    const run = startSend(h, await oneFile(), { pinned: true });
    await waitFor(() => linkCalled, 'placing');
    let closed = false;
    const closing = h.server.close().then(() => (closed = true));
    await sleep(120);
    assert.equal(closed, false, 'close() waits for the placing session');
    gate.resolve();
    await closing;
    assert.equal(h.results.length, 1, 'onFinished fired before close() resolved');
    assert.equal(h.results[0]!.status, 'cancelled');
    assert.deepEqual(tempDirsIn(h.dest), []);
    assert.notEqual((await run.result).status, 'delivered');
  });

  it('a sender cancel during placing is a cancellation (not a protocol failure) and the rest is not placed', async () => {
    const gate = defer();
    let linkCalled = false;
    const real = fs.promises.link;
    const h = await startHarness({
      fs: {
        link: (async (a: string, b: string) => {
          linkCalled = true;
          await gate.promise;
          return real(a, b);
        }) as never,
      },
    });
    const d = makeTmp('src');
    makeTree(d, { '1.txt': '1', '2.txt': '2', '3.txt': '3' });
    const run = startSend(h, await scanDiskPaths([path.join(d, '1.txt'), path.join(d, '2.txt'), path.join(d, '3.txt')]), { pinned: true });
    await waitFor(() => linkCalled, 'placing');
    run.handle.cancel();
    assert.equal((await run.result).status, 'cancelled');
    await sleep(80);
    gate.resolve();
    await waitResults(h);
    const r = h.results[0]!;
    assert.equal(r.status, 'cancelled');
    assert.notEqual(r.code, 'protocol');
    assert.deepEqual(tempDirsIn(h.dest), []);
  });
});

describe('p2b fixes: host callbacks that throw', () => {
  it('event callbacks that throw (every one of them) are logged and ignored; the transfer completes', async () => {
    const h = await startHarness();
    const boom = (): never => {
      throw new Error('ui crashed');
    };
    // swap in throwing event handlers on a fresh server
    await h.stop();
    const { TransferServer } = await import('../../../src/core/transfer');
    const logs: string[] = [];
    const dest = path.join(makeTmp(), 'r');
    const id = Identity.generate();
    const server = new TransferServer({
      identity: id,
      self: { name: 'Bob', host: 'B', editor: 'Cursor' },
      scheduler: new FakeScheduler(),
      hubId: 'h',
      host: '127.0.0.1',
      isPinned: () => false,
      isFlagged: () => false,
      onRequest: async () => 'accept-verified',
      resolveDestination: async () => ({ dir: dest }),
      events: {
        onConnecting: boom,
        onConnectingEnded: boom,
        onQueueChanged: boom,
        onRequestWithdrawn: boom,
        onReceiveStarted: boom,
        onProgress: boom,
        onFinished: boom,
        onLog: (_l, m) => void logs.push(m),
      },
    });
    const { port } = await server.listen();
    try {
      const p = await RawPeer.connect(port, { expectedDeviceId: id.deviceId });
      p.control({ t: 'verifying' });
      p.control(offerJson([{ path: 'a', kind: 'file', size: 2 }]));
      assert.equal(await p.controlOrClosed(), 'accept');
      p.data(Buffer.from('ab'));
      p.control({ t: 'done' });
      assert.equal(await p.controlOrClosed(), 'complete');
      await waitFor(() => logs.some((l) => l.includes('onFinished')), 'failure logged');
    } finally {
      await server.close();
    }
  });

  it('onRequest throwing/rejecting: that request is answered `busy` (no cooldown) and the queue still advances', async () => {
    let n = 0;
    const h = await startHarness({
      decide: (req) => {
        n++;
        void req;
        if (n === 1) throw new Error('prompt failed to open');
        if (n === 2) return Promise.reject(new Error('rejected'));
        return Promise.resolve('accept-verified');
      },
    });
    const id = Identity.generate();
    const a = await RawPeer.connect(h.port, { identity: id, expectedDeviceId: h.identity.deviceId });
    a.control(offerJson([{ path: 'a', kind: 'file', size: 1 }]));
    assert.equal(await a.controlOrClosed(), 'busy');
    await waitResults(h);
    assert.equal(h.results[0]!.status, 'failed');
    assert.equal(h.results[0]!.code, 'callback');
    // same device again immediately: not on cooldown, reaches the (rejecting) prompt and gets busy again
    const b = await RawPeer.connect(h.port, { identity: id, expectedDeviceId: h.identity.deviceId });
    b.control(offerJson([{ path: 'a', kind: 'file', size: 1 }]));
    assert.equal(await b.controlOrClosed(), 'busy');
    // the third one works
    const c = await RawPeer.connect(h.port, { identity: id, expectedDeviceId: h.identity.deviceId });
    c.control(offerJson([{ path: 'a', kind: 'file', size: 1 }]));
    assert.equal(await c.controlOrClosed(), 'accept');
    assert.equal(h.server.queueSnapshot().length, 0);
  });

  it('the next queued request is still shown when the active one fails', async () => {
    let n = 0;
    let ip = 0;
    const next = { v: '10.5.0.1' };
    const gate = defer();
    const h = await startHarness({
      remoteAddressOf: () => next.v,
      decide: async () => {
        n++;
        if (n === 1) {
          await gate.promise;
          throw new Error('first prompt died');
        }
        return 'accept-verified';
      },
    });
    const a = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
    a.control(offerJson([{ path: 'a', kind: 'file', size: 1 }]));
    await waitRequests(h);
    next.v = `10.5.0.${++ip + 1}`;
    const b = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
    b.control(offerJson([{ path: 'b', kind: 'file', size: 1 }]));
    await waitFor(() => h.server.queueSnapshot().length === 2, 'both queued');
    gate.resolve();
    assert.equal(await a.controlOrClosed(), 'busy');
    assert.equal(await b.controlOrClosed(), 'accept');
  });

  it('resolveDestination throwing at accept time answers `invalid` (no crash, nothing written)', async () => {
    const h = await startHarness({
      resolveDestination: async () => {
        throw new Error('registry read failed');
      },
    });
    const p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
    p.control(offerJson([{ path: 'a', kind: 'file', size: 1 }]));
    assert.equal(await p.controlOrClosed(), 'invalid');
    await waitResults(h);
    assert.deepEqual(readTree(h.dest), {});
  });

  it('statfs / markDownloaded throwing are survivable (space unknown; marking is best effort)', async () => {
    const h = await startHarness({
      statfs: () => {
        throw new Error('statfs blew up synchronously');
      },
      markDownloaded: () => {
        throw new Error('xattr missing');
      },
    });
    const r = await startSend(h, await oneFile()).result;
    assert.equal(r.status, 'delivered');
  });

  it('sender callbacks that throw: onState / onProgress are ignored; the transfer still delivers', async () => {
    const h = await startHarness();
    const { sendTransfer } = await import('../../../src/core/transfer');
    const logs: string[] = [];
    const handle = sendTransfer({
      identity: Identity.generate(),
      self: { name: 'Alice', host: 'A', editor: 'VS Code' },
      expectedDeviceId: h.identity.deviceId,
      candidates: [{ host: '127.0.0.1', port: h.port }],
      source: await oneFile(),
      scheduler: h.sched,
      isPinned: () => false,
      isFlagged: () => false,
      confirmCode: async () => true,
      onState: () => {
        throw new Error('state listener crashed');
      },
      onProgress: () => {
        throw new Error('progress listener crashed');
      },
      onLog: (_l, m) => void logs.push(m),
    });
    assert.equal((await handle.result).status, 'delivered');
    assert.ok(logs.some((l) => l.includes('onState')));
  });

  it('confirmCode that rejects: the transfer is cancelled (not reported as a mismatch), the receiver banner clears', async () => {
    const h = await startHarness();
    const run = startSend(h, await oneFile(), {
      confirm: async () => {
        throw new Error('dialog failed');
      },
    });
    const r = await run.result;
    assert.equal(r.status, 'cancelled');
    await waitFor(() => h.connectingEnded.length === 1, 'banner cleared');
    assert.equal(h.requests.length, 0);
  });

  it('sender isPinned throwing: cancelled cleanly, the receiver sees a cancel', async () => {
    const h = await startHarness();
    const { sendTransfer } = await import('../../../src/core/transfer');
    const handle = sendTransfer({
      identity: Identity.generate(),
      self: { name: 'Alice', host: 'A', editor: 'VS Code' },
      expectedDeviceId: h.identity.deviceId,
      candidates: [{ host: '127.0.0.1', port: h.port }],
      source: await oneFile(),
      scheduler: h.sched,
      isPinned: () => {
        throw new Error('store unavailable');
      },
      isFlagged: () => false,
      confirmCode: async () => true,
    });
    assert.equal((await handle.result).status, 'cancelled');
    assert.equal(h.requests.length, 0);
  });
});

describe('p2b fixes: handshake rate limit counts free handshakes', () => {
  it('verifying + cancel, six times a minute per IP, then closed on accept; a fake-minute later it recovers', async () => {
    const sched = new FakeScheduler();
    const h = await startHarness({ sched });
    for (let i = 0; i < 6; i++) {
      const p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId, identity: Identity.generate() });
      p.control({ t: 'verifying' });
      await waitFor(() => h.connecting.length === i + 1, 'banner');
      p.control({ t: 'cancel' });
      await waitFor(() => h.connectingEnded.length === i + 1, 'banner cleared');
    }
    await assert.rejects(RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId }));
    sched.advance(60_001);
    const ok = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
    assert.equal(ok.closed, false);
  });

  it('verifying then an offer that reaches the prompt is free', async () => {
    const h = await startHarness({ decide: async () => 'decline' });
    for (let i = 0; i < 10; i++) {
      const p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId, identity: Identity.generate() });
      p.control({ t: 'verifying' });
      p.control(offerJson([{ path: 'a', kind: 'file', size: 1 }]));
      assert.equal(await p.controlOrClosed(), 'decline');
    }
    const p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
    assert.equal(p.closed, false);
  });

  it('the global budget (20/min) also counts busy answers and abandoned verifying handshakes', async () => {
    const next = { v: '10.4.0.1' };
    const h = await startHarness({ remoteAddressOf: () => next.v });
    for (let i = 0; i < 20; i++) {
      next.v = `10.4.${Math.floor(i / 4)}.${(i % 4) + 1}`;
      const p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId, identity: Identity.generate() });
      p.control({ t: 'verifying' });
      await waitFor(() => h.connecting.length === i + 1, 'banner');
      p.destroy();
      await waitFor(() => h.connectingEnded.length === i + 1, 'cleared');
    }
    next.v = '10.4.99.99';
    await assert.rejects(RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId }));
  });
});

describe('p2b fixes: pulled source timeouts, abort and shape', () => {
  const items: RawEntry[] = [
    { segments: ['a.bin'], kind: 'file', size: 100 },
    { segments: ['b.bin'], kind: 'file', size: 50 },
  ];

  it('pull() receives an AbortSignal (5th argument)', async () => {
    let got: AbortSignal | undefined;
    const src = createPulledSource({
      items,
      scheduler: new FakeScheduler(),
      pull: async (_s, _e, _o, _m, signal) => {
        got = signal;
        return { segments: [{ entryIndex: 0, offset: 0, length: 100 }, { entryIndex: 1, offset: 0, length: 50 }], payload: Buffer.alloc(150) };
      },
    });
    for await (const _ of src.chunks()) void _;
    assert.ok(got instanceof AbortSignal);
  });

  it('a pull that never answers fails after limits.transfer.pullTimeoutMs (30 s, Scheduler) with "<name> changed or was deleted", and its signal aborts', async () => {
    const sched = new FakeScheduler();
    let signal: AbortSignal | undefined;
    const src = createPulledSource({
      items,
      scheduler: sched,
      pull: (_s, _e, _o, _m, sig) => {
        signal = sig;
        return new Promise<PullResponse>(() => undefined);
      },
    });
    const done = (async () => {
      for await (const _ of src.chunks()) void _;
    })();
    const settled = done.then(
      () => 'ok',
      (e) => e,
    );
    await sleep(20);
    sched.advance(29_999);
    await sleep(20);
    assert.equal(signal?.aborted, false);
    sched.advance(2);
    const e = (await settled) as SourceError;
    assert.ok(e instanceof SourceError);
    assert.equal(e.code, 'changed');
    assert.match(e.message, /a\.bin changed or was deleted/);
    assert.equal(signal?.aborted, true);
    assert.equal(sched.pending().length, 0, 'no timers left behind');
  });

  it('the timeout is a limit (overridable), and it applies per pull, not to the whole transfer', async () => {
    const sched = new FakeScheduler();
    const limits = withLimits({ transfer: { pullTimeoutMs: 1000 } });
    let calls = 0;
    const src = createPulledSource({
      items,
      limits,
      scheduler: sched,
      pull: async () => {
        calls++;
        await sleep(5);
        return { segments: [{ entryIndex: 0, offset: 0, length: 100 }, { entryIndex: 1, offset: 0, length: 50 }], payload: Buffer.alloc(150) };
      },
    });
    sched.advance(900);
    for await (const _ of src.chunks()) void _;
    assert.equal(calls, 1);
    assert.equal(sched.pending().length, 0);
  });

  it('aborting the chunks() signal, or dispose(), aborts every outstanding pull and ends the iteration', async () => {
    for (const how of ['signal', 'dispose'] as const) {
      const big: RawEntry[] = [{ segments: ['x'], kind: 'file', size: 10 * 1024 * 1024 }];
      const signals: AbortSignal[] = [];
      const src = createPulledSource({
        items: big,
        scheduler: new FakeScheduler(),
        pull: (_s, _e, _o, _m, sig) => {
          signals.push(sig!);
          return new Promise<PullResponse>(() => undefined);
        },
      });
      const ac = new AbortController();
      const it = (async () => {
        for await (const _ of src.chunks(ac.signal)) void _;
      })();
      const settled = it.then(
        () => 'ok',
        (e) => (e as SourceError).code,
      );
      await sleep(30);
      assert.equal(signals.length, 4, 'four pulls outstanding');
      if (how === 'signal') ac.abort();
      else src.dispose();
      assert.equal(await settled, 'cancelled', how);
      assert.ok(signals.every((s) => s.aborted), `${how}: all outstanding pulls were aborted`);
    }
  });

  it('a failed pull aborts the other outstanding pulls', async () => {
    const big: RawEntry[] = [{ segments: ['x'], kind: 'file', size: 10 * 1024 * 1024 }];
    const signals: AbortSignal[] = [];
    const src = createPulledSource({
      items: big,
      scheduler: new FakeScheduler(),
      pull: (seq, _e, _o, _m, sig) => {
        signals.push(sig!);
        return seq === 0 ? Promise.reject(new Error('gone')) : new Promise<PullResponse>(() => undefined);
      },
    });
    await assert.rejects(
      (async () => {
        for await (const _ of src.chunks()) void _;
      })(),
      SourceError,
    );
    assert.ok(signals.slice(1).every((s) => s.aborted));
  });

  it('reply shape: object + segments array + Uint8Array payload, otherwise "<name> changed or was deleted"', async () => {
    for (const bad of [null, undefined, 5, 'x', [], { segments: [], payload: 'abc' }, { segments: {}, payload: Buffer.alloc(0) }, { payload: Buffer.alloc(150) }]) {
      const src = createPulledSource({ items, scheduler: new FakeScheduler(), pull: async () => bad as never });
      await assert.rejects(
        (async () => {
          for await (const _ of src.chunks()) void _;
        })(),
        (e: unknown) => e instanceof SourceError && e.code === 'changed' && /changed or was deleted/.test(e.message),
        String(bad),
      );
    }
    // a Buffer subarray and a plain Uint8Array are both fine
    for (const mk of [(n: number) => Buffer.alloc(n), (n: number) => new Uint8Array(n)]) {
      const src = createPulledSource({
        items,
        scheduler: new FakeScheduler(),
        pull: async () => ({ segments: [{ entryIndex: 0, offset: 0, length: 100 }, { entryIndex: 1, offset: 0, length: 50 }], payload: mk(150) }),
      });
      for await (const _ of src.chunks()) void _;
    }
  });
});

describe('p2b fixes: names in messages are sanitized', () => {
  const EVIL = 'a‮b\u0007c​d.txt'; // bidi override, BEL, zero-width space

  it('pulled source: the failure message carries no control / bidi / zero-width characters', async () => {
    const src = createPulledSource({
      items: [{ segments: ['dir‮', EVIL], kind: 'file', size: 10 }],
      scheduler: new FakeScheduler(),
      pull: async () => {
        throw new Error('gone');
      },
    });
    const e = await (async () => {
      try {
        for await (const _ of src.chunks()) void _;
      } catch (x) {
        return x as SourceError;
      }
      return undefined;
    })();
    assert.ok(e);
    assert.match(e!.message, /changed or was deleted$/);
    assert.ok(!/[\u0000-\u001f\u007f​‪-‮]/.test(e!.message), JSON.stringify(e!.message));
  });

  it('disk source: changed-file and not-found messages are sanitized too', async function () {
    if (IS_WIN) this.skip();
    const root = makeTmp();
    let name = EVIL;
    try {
      fs.writeFileSync(path.join(root, name), 'x');
    } catch {
      name = 'a‮b.txt';
      fs.writeFileSync(path.join(root, name), 'x');
    }
    const s = await scanDiskPaths([path.join(root, name)]);
    fs.appendFileSync(path.join(root, name), 'more');
    const e = await (async () => {
      try {
        for await (const _ of s.chunks()) void _;
      } catch (x) {
        return x as SourceError;
      }
      return undefined;
    })();
    assert.ok(e && e.code === 'changed');
    assert.ok(!/[\u0000-\u001f\u007f​‪-‮]/.test(e!.message), JSON.stringify(e!.message));
    assert.match(e!.message, /changed while sending$/);
    await assert.rejects(
      scanDiskPaths([path.join(root, 'missing‮file')]),
      (x: unknown) => x instanceof SourceError && x.code === 'not-found' && !/[\u0000-\u001f\u007f​‪-‮]/.test(x.message),
    );
  });
});

describe('p2b fixes: single-use server', () => {
  it('listen() twice while open, and after close(), both reject; close() is idempotent', async () => {
    const h = await startHarness();
    await assert.rejects(h.server.listen(), /already listening/);
    await h.server.close();
    await h.server.close();
    await assert.rejects(h.server.listen(), /cannot be restarted|new instance/);
  });
});

void ({} as PlacerFs);
