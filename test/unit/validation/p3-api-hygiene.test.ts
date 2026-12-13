// Phase 3 validation: API usability for Phase 4 and resource hygiene.
// [BUG][severity] tests are EXPECTED TO FAIL until the defect is fixed.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import net from 'node:net';
import { afterEach, describe, it } from 'mocha';
import { DEFAULT_LIMITS, withLimits } from '../../../src/core/limits';
import { RealScheduler, type TimerHandle } from '../../../src/core/scheduler';
import { startHub, type HubHandle, type HubOptions, type LockFs, type NetLike } from '../../../src/hub/election';
import { IpcChannel, IpcPeer, IpcError, type CloseReason } from '../../../src/hub/ipc';
import { FAST, makeSandbox, sleepMs, socketPair, waitFor, type Sandbox } from '../hub/util';

const APP = 'OpenFile P3 API';
const MiB = 1024 * 1024;

class CountingScheduler extends RealScheduler {
  live = 0;
  repeatingCalls = 0;
  constructor() {
    super(true);
  }
  override timeout(ms: number, fn: () => void): TimerHandle {
    this.live++;
    let settled = false;
    const done = (): void => {
      if (!settled) {
        settled = true;
        this.live--;
      }
    };
    const h = super.timeout(ms, () => {
      done();
      fn();
    });
    return {
      cancel: () => {
        done();
        h.cancel();
      },
    };
  }
  override repeating(ms: number, fn: () => void, tag: string): TimerHandle {
    this.repeatingCalls++;
    return super.repeating(ms, fn, tag);
  }
}

describe('p3 validation: API for Phase 4', function () {
  this.timeout(30_000);
  let sb: Sandbox;
  let hubs: HubHandle[] = [];
  const token = crypto.randomBytes(32);

  function opts(over: Partial<HubOptions> = {}): HubOptions {
    return { appName: APP, globalStoragePath: sb.storage, endpointEnv: sb.env, limits: FAST, token, ...over };
  }
  async function start(over: Partial<HubOptions> = {}): Promise<HubHandle> {
    const h = await startHub(opts(over));
    hubs.push(h);
    return h;
  }
  afterEach(async () => {
    await Promise.all(hubs.map((h) => h.dispose()));
    hubs = [];
    sb?.cleanup();
  });

  /** A client whose first connect is "refused" (so it joins through the lock path) and whose lock release is slow. */
  function lockPathClientOpts(): Partial<HubOptions> {
    let first = true;
    const netLike: NetLike = {
      createServer: (cb) => net.createServer(cb),
      createConnection(address) {
        if (first) {
          first = false;
          const s = new net.Socket();
          process.nextTick(() => s.destroy(Object.assign(new Error('ENOENT'), { code: 'ENOENT' })));
          return s;
        }
        return net.createConnection(address);
      },
    };
    const slowFs: LockFs = {
      open: (p, f, m) => fsp.open(p, f, m) as unknown as ReturnType<LockFs['open']>,
      readFile: async (p, enc) => {
        await sleepMs(100); // only releaseLock reads (no EEXIST here): the slow part of "client joined, lock being released"
        return fsp.readFile(p, enc);
      },
      stat: (p) => fsp.stat(p),
      lstat: (p) => fsp.lstat(p),
      unlink: (p) => fsp.unlink(p),
    };
    return { net: netLike, fs: slowFs };
  }

  it('[BUG][medium] (common path) a snapshot sent in onClient is LOST when the client registers onEvent right after `await startHub()` (it arrives coalesced with the auth ack)', async () => {
    let lost = 0;
    const N = 20;
    for (let i = 0; i < N; i++) {
      sb = makeSandbox();
      const a = await start({ listeners: { onClient: (peer) => void peer.notify('snapshot', { n: 1 }) } });
      const b = await start();
      let got = 0;
      b.link!.onEvent(() => got++);
      await sleepMs(40);
      if (got === 0) lost++;
      await b.dispose();
      await a.dispose();
      hubs = [];
      sb.cleanup();
    }
    assert.equal(lost, 0, `snapshot lost in ${lost}/${N} joins`);
  });

  it('[BUG][medium] an event the leader sends in onClient is LOST when the client registers its onEvent after `await startHub()` (client joined under the lock)', async () => {
    sb = makeSandbox();
    await start({
      listeners: {
        onClient: (peer) => {
          // the obvious Phase 4 design: push the current state snapshot to every window that connects
          void peer.notify('snapshot', { n: 1 });
        },
      },
    });
    const c = await start(lockPathClientOpts());
    assert.equal(c.role, 'client');
    const got: string[] = [];
    c.link!.onEvent((m) => got.push(m)); // the natural place: right after startHub resolved
    await sleepMs(300);
    assert.deepEqual(got, ['snapshot'], 'the snapshot was delivered to nobody and silently dropped');
  });

  it('[BUG][medium] a request the leader sends in onClient is answered `no_handler` when the client registers onRequest after `await startHub()` (client joined under the lock)', async () => {
    sb = makeSandbox();
    let result: Promise<unknown> | undefined;
    await start({
      listeners: {
        onClient: (peer) => {
          result = peer.request('hello', { n: 1 }).then(
            (r) => r,
            (e: IpcError) => ({ error: e.remoteCode ?? e.code }),
          );
        },
      },
    });
    const c = await start(lockPathClientOpts());
    c.link!.onRequest(() => ({ data: 'hi' }));
    const res = (await result) as { data?: unknown; error?: string };
    assert.equal(res.error, undefined, `leader->client request failed with ${res.error}`);
  });

  it('client -> leader request works and survives a failover (new link after re-election)', async () => {
    sb = makeSandbox();
    const mk = (tag: string): Partial<HubOptions> => ({
      listeners: { onClient: (p) => p.onRequest(() => ({ data: tag })) },
    });
    const a = await start(mk('A'));
    const b = await start(mk('B'));
    const c = await start(mk('C'));
    assert.equal(((await b.link!.request('who')).data as string), 'A');
    const links: IpcPeer[] = [];
    c.onLink((p) => links.push(p));
    await a.dispose();
    await waitFor(() => [b, c].filter((h) => h.role === 'leader').length === 1 && [b, c].filter((h) => h.role === 'client').length === 1, 5000, 'one leader and one client');
    const leader = [b, c].find((h) => h.role === 'leader')!;
    const client = [b, c].find((h) => h.role === 'client')!;
    assert.ok(leader && client);
    const r = await client.link!.request('who');
    assert.equal(r.data, leader === b ? 'B' : 'C');
  });

  it('streaming 1 MiB chunks client -> leader with notify() awaiting drain: bounded buffering and no loss', async () => {
    sb = makeSandbox();
    let received = 0;
    await start({
      listeners: {
        onClient: (p) =>
          p.onEvent((m, _d, payload) => {
            if (m === 'chunk') received += payload.length;
          }),
      },
    });
    const c = await start();
    const chunk = Buffer.alloc(MiB, 7);
    let maxBuffered = 0;
    const sock = (c.link as unknown as { channel: IpcChannel }).channel.socket;
    for (let i = 0; i < 64; i++) {
      await c.link!.notify('chunk', { i }, chunk);
      maxBuffered = Math.max(maxBuffered, sock.writableLength);
    }
    await waitFor(() => received === 64 * MiB, 10_000, 'all bytes at the leader');
    assert.ok(maxBuffered <= 3 * MiB, `buffered ${maxBuffered}`);
  });

  it('[BUG][low] request() has no backpressure and the 256 in-flight cap is inconsistent with the 32 MiB write cap: 40 pipelined 1 MiB chunk requests kill the link', async () => {
    const { a, b, close } = await socketPair();
    try {
      const limits = DEFAULT_LIMITS;
      const chA = new IpcChannel(a, { scheduler: new RealScheduler(), limits });
      const chB = new IpcChannel(b, { scheduler: new RealScheduler(), limits });
      chA.markAuthenticated();
      chB.markAuthenticated();
      const pa = new IpcPeer(chA, 'b', { scheduler: new RealScheduler(), limits });
      const pb = new IpcPeer(chB, 'a', { scheduler: new RealScheduler(), limits });
      pb.onRequest(async () => {
        await sleepMs(50); // a busy receiver (disk write)
        return { data: 'ok' };
      });
      const reasons: CloseReason[] = [];
      pa.onClose((r) => reasons.push(r));
      b.pause(); // receiver momentarily not reading
      const chunk = Buffer.alloc(MiB, 1);
      const pending: Promise<unknown>[] = [];
      for (let i = 0; i < 40; i++) pending.push(pa.request('chunk', { i }, { payload: chunk, chunk: true }).catch((e: Error) => e));
      await sleepMs(200);
      b.resume();
      await Promise.all(pending);
      assert.deepEqual(reasons, [], `link closed: ${reasons[0]?.code} (40 in flight is far below maxInflightRequests=256)`);
    } finally {
      close();
    }
  });

  it('pending requests are rejected with code closed when the leader goes away (callers can retry) - guard', async () => {
    sb = makeSandbox();
    const a = await start({ listeners: { onClient: (p) => p.onRequest(() => new Promise(() => undefined)) } });
    const b = await start();
    const pending = b.link!.request('never').catch((e: IpcError) => e);
    await sleepMs(30);
    await a.dispose();
    const e = (await pending) as IpcError;
    assert.equal(e.code, 'closed');
  });
});

describe('p3 validation: resource hygiene', function () {
  this.timeout(30_000);
  let sb: Sandbox;
  const token = crypto.randomBytes(32);

  afterEach(() => sb?.cleanup());

  function resources(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const r of process.getActiveResourcesInfo()) out[r] = (out[r] ?? 0) + 1;
    return out;
  }

  it('idle leader + clients: zero live timers, zero repeating timers, ~zero CPU', async () => {
    sb = makeSandbox();
    const sched = new CountingScheduler();
    const mk = () => startHub({ appName: APP, globalStoragePath: sb.storage, endpointEnv: sb.env, limits: FAST, token, scheduler: sched });
    const hs = [await mk(), await mk(), await mk()];
    try {
      await sleepMs(100);
      assert.equal(sched.live, 0, 'a settled hub must hold no timer');
      assert.equal(sched.repeatingCalls, 0);
      const t0 = process.cpuUsage();
      await sleepMs(1500);
      const d = process.cpuUsage(t0);
      assert.ok((d.user + d.system) / 1000 < 40, `idle CPU ${(d.user + d.system) / 1000} ms in 1.5 s`);
      assert.equal(sched.live, 0);
    } finally {
      await Promise.all(hs.map((h) => h.dispose()));
    }
  });

  it('start / traffic / dispose x 10 leaves no handles behind (and no live timers)', async () => {
    sb = makeSandbox();
    const sched = new CountingScheduler();
    const before = resources();
    for (let i = 0; i < 10; i++) {
      const mk = () =>
        startHub({
          appName: APP,
          globalStoragePath: sb.storage,
          endpointEnv: sb.env,
          limits: withLimits({ ipc: { backoffMinMs: 2, backoffMaxMs: 10, reelectMaxMs: 10, authTimeoutMs: 2000, connectTimeoutMs: 2000 } }),
          token,
          scheduler: sched,
          listeners: { onClient: (p) => p.onRequest(() => ({ data: 1 })) },
        });
      const hs = [await mk(), await mk(), await mk()];
      await hs.find((h) => h.role === 'client')!.link!.request('x');
      hs[0]!.broadcast('s', { i });
      // dispose in an order that makes the clients start re-electing mid-dispose
      await hs[0]!.dispose();
      await hs[1]!.dispose();
      await hs[2]!.dispose();
    }
    await sleepMs(150);
    assert.equal(sched.live, 0, 'timers left behind');
    const after = resources();
    for (const k of Object.keys(after)) {
      if (k === 'Timeout' || k === 'Immediate') continue;
      assert.ok((after[k] ?? 0) <= (before[k] ?? 0), `leaked ${k}: before=${before[k] ?? 0} after=${after[k]}`);
    }
  });
});
