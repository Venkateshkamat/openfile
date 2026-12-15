// Phase 3 fix round: endpoint ownership, early messages, backpressure, squatting strikes, standalone identity.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { afterEach, describe, it } from 'mocha';
import { DEFAULT_LIMITS, withLimits } from '../../../src/core/limits';
import { FakeScheduler, RealScheduler } from '../../../src/core/scheduler';
import { startHub, type HubHandle, type HubOptions, type HubWarning, type NetLike, type RoleChange, type WatchFn } from '../../../src/hub/election';
import { resolveEndpoint } from '../../../src/hub/endpoint';
import { IpcChannel, IpcError, IpcParser, IpcPeer, type CloseReason } from '../../../src/hub/ipc';
import { FAST, IS_WIN, makeSandbox, sleepMs, socketPair, waitFor, type Sandbox } from './util';

const APP = 'OpenFile Fix Round';
const MiB = 1024 * 1024;

function frame(header: unknown, payload: Buffer = Buffer.alloc(0)): Buffer {
  const h = Buffer.from(JSON.stringify(header));
  const p = Buffer.alloc(8);
  p.writeUInt32BE(h.length, 0);
  p.writeUInt32BE(payload.length, 4);
  return Buffer.concat([p, h, payload]);
}

describe('hub fix round', function () {
  this.timeout(30_000);
  let sb: Sandbox;
  let hubs: HubHandle[] = [];
  const closers: Array<() => void> = [];
  const token = crypto.randomBytes(32);

  const opts = (over: Partial<HubOptions> = {}): HubOptions => ({ appName: APP, globalStoragePath: sb.storage, endpointEnv: sb.env, limits: FAST, token, ...over });
  async function start(over: Partial<HubOptions> = {}): Promise<HubHandle> {
    const h = await startHub(opts(over));
    hubs.push(h);
    return h;
  }
  const endpoint = () => resolveEndpoint(APP, sb.storage, sb.env);

  afterEach(async () => {
    for (const c of closers.splice(0)) c();
    await Promise.all(hubs.map((h) => h.dispose()));
    hubs = [];
    sb?.cleanup();
  });

  describe('endpoint ownership (spec 3.1)', () => {
    it('verify() re-creates a deleted socket path by re-listening, keeping the connected clients', async function () {
      if (IS_WIN) return this.skip();
      sb = makeSandbox();
      const a = await start();
      const b = await start();
      await waitFor(() => a.clients().length === 1);
      const address = endpoint().addressFor(0);
      const linkBefore = b.link!;
      fs.unlinkSync(address);
      assert.equal(await a.verify(), 'leader');
      assert.ok(fs.existsSync(address), 'path is back');
      assert.equal(a.clients().length, 1, 'the connected client was kept');
      assert.equal(linkBefore.closed, false);
      a.clients()[0]!.onRequest(() => ({ data: 'still here' }));
      assert.equal((await b.link!.request('x')).data, 'still here');
      // and newcomers can join through the new socket
      const c = await start();
      assert.equal(c.role, 'client');
      await waitFor(() => a.clients().length === 2);
    });

    it('a deleted path is repaired by the leader on its own (directory watch, no polling)', async function () {
      if (IS_WIN) return this.skip();
      sb = makeSandbox();
      const a = await start();
      const address = endpoint().addressFor(0);
      // FSEvents drops what happens before its stream has started (just after the watch is opened, see the next test): this test
      // is about the watch itself, so let it start first. A deletion inside that window is covered by the contester's poke.
      await waitForWatchStream(path.dirname(address));
      fs.unlinkSync(address);
      await waitFor(() => fs.existsSync(address), 5000, 'leader re-listened');
      const c = await start();
      assert.equal(c.role, 'client');
      assert.equal(a.role, 'leader');
    });

    it('a leader whose directory watch lost the change is told by the contesting window (no split brain)', async function () {
      if (IS_WIN) return this.skip();
      sb = makeSandbox();
      // The watch seam models FSEvents dropping what happens before its stream has started: every event is
      // lost until `open`, and the latch opens only after the contester's first notice has been dropped.
      let open = false;
      const dropping: WatchFn = (dir, listener) => fs.watch(dir, { persistent: false }, (ev, name) => open && listener(ev, name == null ? null : String(name)));
      const a = await start({ watch: dropping });
      assert.equal(a.role, 'leader');
      const address = endpoint().addressFor(0);
      fs.unlinkSync(address); // tmp cleaner / rm under a live leader
      let waited = false;
      const slow = withLimits({ ipc: { backoffMinMs: 5, backoffMaxMs: 25, reelectMaxMs: 25, authTimeoutMs: 3000, connectTimeoutMs: 3000, leaderYieldMs: 1500 } });
      const b = await start({
        limits: slow,
        log: (m) => {
          if (m.includes('contested') && !waited) {
            waited = true;
            setTimeout(() => (open = true), 60);
          }
        },
      });
      assert.ok(waited, 'B won the bind while the old leader was recorded: contested');
      assert.equal([a.role, b.role].filter((r) => r === 'leader').length, 1, `split brain: A=${a.role} B=${b.role}`);
      await waitFor(() => a.role === 'client', 3000, 'the old leader steps down and joins the new one');
      await waitFor(() => b.clients().length === 1, 3000, 'A is a client of B');
      assert.deepEqual(
        fs.readdirSync(endpoint().dir!).filter((n) => n.includes('.poke-')),
        [],
        'the notice files are removed again',
      );
    });

    it('verify() steps down when another instance owns the path, and the new owner survives our exit', async function () {
      if (IS_WIN) return this.skip();
      sb = makeSandbox();
      const a = await start();
      const roles: RoleChange[] = [];
      a.onRole((e) => roles.push(e));
      const address = endpoint().addressFor(0);
      // another process (manual server) takes the path after it was removed
      fs.unlinkSync(address);
      const other = net.createServer();
      closers.push(() => other.close());
      other.on('connection', (s) => s.on('error', () => undefined).destroy());
      await new Promise<void>((r) => other.listen(address, r));
      const ino = fs.lstatSync(address).ino;
      await a.verify();
      assert.ok(roles.some((r) => r.previous === 'leader' && r.role === 'electing'), roles.map((r) => r.role).join());
      await a.dispose();
      assert.equal(fs.lstatSync(address).ino, ino, 'the other owner\'s socket was not unlinked');
    });

    it('a failed self-check closes our server without destroying the other owner\'s socket (hard-link preserve)', async function () {
      if (IS_WIN) return this.skip();
      sb = makeSandbox();
      const a = await start();
      const address = endpoint().addressFor(0);
      const inoA = fs.lstatSync(address).ino;
      // B binds somewhere else but self-checks against A's endpoint: the answer is not B, so B closes its server
      const alt = `${sb.root}/alt.sock`;
      const netLike: NetLike = {
        createConnection: (p) => net.createConnection(p),
        createServer(cb) {
          const s = net.createServer(cb);
          const orig = s.listen.bind(s) as (a: string, cb?: () => void) => net.Server;
          (s as unknown as { listen: (a: string, cb?: () => void) => net.Server }).listen = (_addr, l) => orig(alt, l);
          return s;
        },
      };
      const b = await start({ net: netLike });
      assert.equal(b.role, 'client');
      assert.equal(fs.lstatSync(address).ino, inoA, 'A\'s socket file is the very same inode');
      assert.equal(fs.existsSync(alt), false);
      assert.equal(fs.readdirSync(endpoint().dir!).filter((f) => f.includes('.keep-')).length, 0, 'no temp links left behind');
    });

    it('closing a server whose path is another owner\'s preserves it (inode check), closing our own path removes it', async function () {
      if (IS_WIN) return this.skip();
      sb = makeSandbox();
      const a = await start();
      const address = endpoint().addressFor(0);
      assert.ok(fs.existsSync(address));
      await a.dispose();
      assert.equal(fs.existsSync(address), false, 'our own path is removed on dispose');
    });

    it('a transient accept() error (EMFILE) does not kill the leader; a fatal one steps down and re-elects', async () => {
      sb = makeSandbox();
      const roles: string[] = [];
      const a = await start({ listeners: { onRole: (e) => roles.push(e.role) } });
      const server = (a as unknown as { ctx: { server: net.Server } }).ctx.server;
      server.emit('error', Object.assign(new Error('too many open files'), { code: 'EMFILE' }));
      server.emit('error', Object.assign(new Error('aborted'), { code: 'ECONNABORTED' }));
      await sleepMs(50);
      assert.equal(a.role, 'leader');
      assert.deepEqual(roles, ['leader']);
      server.emit('error', Object.assign(new Error('bad'), { code: 'EBADF' }));
      await waitFor(() => roles.join() === 'leader,electing,leader', 5000, `roles ${roles}`);
      const b = await start();
      assert.equal(b.role, 'client');
    });

    it('never installs a leader whose server already closed: the election runs again', async () => {
      sb = makeSandbox();
      let n = 0;
      const netLike: NetLike = {
        createConnection: (p) => net.createConnection(p),
        createServer(cb) {
          const s = net.createServer(cb);
          // the first server dies right after the self-check probe connected to it
          if (++n === 1) s.once('connection', () => setImmediate(() => s.close()));
          return s;
        },
      };
      const a = await start({ net: netLike });
      assert.equal(a.role, 'leader');
      assert.ok(n >= 2, 'a second server was created');
      const b = await start();
      assert.equal(b.role, 'client');
      await waitFor(() => a.clients().length === 1);
    });
  });

  describe('early messages', () => {
    it('events/requests sent before any handler exists are delivered when the first handler attaches (late, after several awaits)', async () => {
      sb = makeSandbox();
      const a = await start({
        listeners: {
          onClient: (peer) => {
            void peer.notify('snapshot', { n: 1 });
            void peer.notify('snapshot', { n: 2 });
            void peer.request('hello').then((r) => (answered = r.data));
          },
        },
      });
      let answered: unknown;
      const b = await start();
      await sleepMs(150); // the messages have long arrived; nobody is listening yet
      await Promise.resolve();
      const got: unknown[] = [];
      b.link!.onRequest(() => ({ data: 'hi' }));
      b.link!.onEvent((_m, d) => got.push(d));
      await waitFor(() => got.length === 2 && answered === 'hi');
      assert.deepEqual(got, [{ n: 1 }, { n: 2 }], 'in order');
      assert.equal(a.role, 'leader');
    });

    it('onLink / onClient replay the current link and clients to a late registrant', async () => {
      sb = makeSandbox();
      const a = await start();
      const b = await start();
      await waitFor(() => a.clients().length === 1);
      const links: IpcPeer[] = [];
      const clients: IpcPeer[] = [];
      b.onLink((p) => links.push(p));
      a.onClient((p) => clients.push(p));
      await waitFor(() => links.length === 1 && clients.length === 1);
      assert.equal(links[0], b.link);
      assert.equal(clients[0], a.clients()[0]);
      // a disposed registration is not replayed
      let n = 0;
      const d = b.onLink(() => n++);
      d.dispose();
      await sleepMs(20);
      assert.equal(n, 0);
    });

    it('onLink fires before the client role event; onClient after the leader role event', async () => {
      sb = makeSandbox();
      const order: string[] = [];
      await start({ listeners: { onRole: (e) => order.push(`A:${e.role}`), onClient: () => order.push('A:client') } });
      await start({ listeners: { onLink: () => order.push('B:link'), onRole: (e) => order.push(`B:${e.role}`) } });
      await waitFor(() => order.includes('A:client'));
      const at = (x: string): number => order.indexOf(x);
      assert.ok(at('A:leader') < at('A:client'), order.join());
      assert.ok(at('B:link') >= 0 && at('B:link') < at('B:client'), order.join());
    });

    async function rawPeer(limits = DEFAULT_LIMITS, sched = new RealScheduler()) {
      const { a, b, close } = await socketPair();
      const chA = new IpcChannel(a, { scheduler: sched, limits });
      chA.markAuthenticated();
      const reasons: CloseReason[] = [];
      chA.closeListeners.add((r) => reasons.push(r));
      const peer = new IpcPeer(chA, 'x', { scheduler: sched, limits });
      closers.push(close);
      return { peer, raw: b, reasons, chA };
    }

    it('held messages are bounded by COUNT: overflow closes the connection', async () => {
      const x = await rawPeer(withLimits({ ipc: { maxQueuedMessages: 5 } }));
      const evt = frame({ v: 1, k: 'evt', m: 'x' });
      x.raw.write(Buffer.concat(Array.from({ length: 6 }, () => evt)));
      await waitFor(() => x.reasons.length > 0);
      assert.equal(x.reasons[0]!.code, 'protocol');
    });

    it('held messages are bounded by BYTES too (maxQueuedBytes)', async () => {
      const x = await rawPeer(withLimits({ ipc: { maxQueuedBytes: 100 * 1024 } }));
      const evt = frame({ v: 1, k: 'evt', m: 'x' }, Buffer.alloc(40 * 1024));
      x.raw.write(Buffer.concat([evt, evt, evt]));
      await waitFor(() => x.reasons.length > 0);
      assert.equal(x.reasons[0]!.code, 'protocol');
      assert.match(x.reasons[0]!.message, /queued/);
    });

    it('the channel-level queue (before a peer exists) is bounded by bytes as well', async () => {
      const limits = withLimits({ ipc: { maxQueuedBytes: 100 * 1024 } });
      const { a, b, close } = await socketPair();
      closers.push(close);
      const ch = new IpcChannel(a, { scheduler: new RealScheduler(), limits });
      ch.markAuthenticated();
      const reasons: CloseReason[] = [];
      ch.closeListeners.add((r) => reasons.push(r));
      const evt = frame({ v: 1, k: 'evt', m: 'x' }, Buffer.alloc(40 * 1024));
      b.write(Buffer.concat([evt, evt, evt]));
      await waitFor(() => reasons.length > 0);
      assert.equal(reasons[0]!.code, 'protocol');
    });

    it('a request nobody picks up is answered no_handler after handlerWaitMs (FakeScheduler); events keep waiting', async () => {
      const fake = new FakeScheduler();
      const { a, b, close } = await socketPair();
      closers.push(close);
      const chA = new IpcChannel(a, { scheduler: fake });
      const chB = new IpcChannel(b, { scheduler: new RealScheduler() });
      chA.markAuthenticated();
      chB.markAuthenticated();
      const pa = new IpcPeer(chA, 'a', { scheduler: fake });
      const pb = new IpcPeer(chB, 'b', { scheduler: new RealScheduler() });
      void pb.notify('early-event');
      const req = pb.request('who').catch((e: IpcError) => e);
      await sleepMs(60);
      assert.equal(fake.pending().length, 1, 'one timer for the held request');
      fake.advance(DEFAULT_LIMITS.ipc.handlerWaitMs);
      const e = (await req) as IpcError;
      assert.equal(e.remoteCode, 'no_handler');
      const got: string[] = [];
      pa.onEvent((m) => got.push(m));
      await waitFor(() => got.length === 1);
      assert.deepEqual(got, ['early-event']);
      assert.equal(fake.pending().length, 0);
    });

    it('after attaching, an unhandled request is answered no_handler immediately', async () => {
      const x = await rawPeer();
      x.peer.onEvent(() => undefined);
      x.raw.write(frame({ v: 1, k: 'req', id: 1, m: 'nope' }));
      const reply = await new Promise<Buffer>((res) => x.raw.once('data', res));
      assert.match(reply.toString('utf8'), /no_handler/);
    });
  });

  describe('request() backpressure and caps', () => {
    it('40 pipelined 1 MiB chunk requests to a paused receiver neither overflow nor lose anything', async () => {
      const { a, b, close } = await socketPair();
      closers.push(close);
      const chA = new IpcChannel(a, { scheduler: new RealScheduler() });
      const chB = new IpcChannel(b, { scheduler: new RealScheduler() });
      chA.markAuthenticated();
      chB.markAuthenticated();
      const pa = new IpcPeer(chA, 'b', { scheduler: new RealScheduler() });
      const pb = new IpcPeer(chB, 'a', { scheduler: new RealScheduler() });
      let seen = 0;
      pb.onRequest((_m, _d, p) => {
        seen += p.length;
        return { data: 'ok' };
      });
      const reasons: CloseReason[] = [];
      pa.onClose((r) => reasons.push(r));
      b.pause();
      const sock = a;
      const chunk = Buffer.alloc(MiB, 3);
      const all = Array.from({ length: 40 }, (_, i) => pa.request('chunk', { i }, { payload: chunk, chunk: true }));
      await sleepMs(100);
      assert.ok(sock.writableLength <= 4 * MiB, `socket buffer stays small: ${sock.writableLength}`);
      b.resume();
      await Promise.all(all);
      assert.deepEqual(reasons, []);
      assert.equal(seen, 40 * MiB);
    });

    it('a request that times out while still queued is removed from the queue and never sent', async () => {
      const fake = new FakeScheduler();
      const { a, b, close } = await socketPair();
      closers.push(close);
      const chA = new IpcChannel(a, { scheduler: fake });
      const chB = new IpcChannel(b, { scheduler: new RealScheduler() });
      chA.markAuthenticated();
      chB.markAuthenticated();
      const pa = new IpcPeer(chA, 'b', { scheduler: fake });
      const pb = new IpcPeer(chB, 'a', { scheduler: new RealScheduler() });
      const seen: unknown[] = [];
      pb.onRequest((_m, d) => {
        seen.push(d);
        return { data: 1 };
      });
      b.pause();
      const first = pa.request('c', { i: 0 }, { payload: Buffer.alloc(MiB), chunk: true });
      const second = pa.request('c', { i: 1 }, { payload: Buffer.alloc(MiB), chunk: true }).catch((e: IpcError) => e);
      first.catch(() => undefined);
      fake.advance(DEFAULT_LIMITS.ipc.chunkTimeoutMs);
      assert.equal(((await second) as IpcError).code, 'timeout');
      b.resume();
      await sleepMs(100);
      assert.ok(seen.length <= 1, `the queued request that timed out must not arrive (saw ${JSON.stringify(seen)})`);
    });

    it('legit chunk streaming (1 MiB chunks, 4 outstanding, 128 MiB total) over the hub never trips overflow', async () => {
      sb = makeSandbox();
      let got = 0;
      const a = await start({
        listeners: {
          onClient: (p) =>
            p.onRequest(async (_m, _d, payload) => {
              got += payload.length;
              if (got % (8 * MiB) === 0) await sleepMs(2); // a receiver that sometimes stalls
              return { data: 'ok' };
            }),
        },
      });
      const b = await start({ limits: DEFAULT_LIMITS });
      const closes: CloseReason[] = [];
      b.link!.onClose((r) => closes.push(r));
      const chunk = Buffer.alloc(MiB, 5);
      const inflight = new Set<Promise<unknown>>();
      for (let i = 0; i < 128; i++) {
        const p = b.link!.request('chunk', { i }, { payload: chunk, chunk: true }).finally(() => inflight.delete(p));
        inflight.add(p);
        if (inflight.size >= 4) await Promise.race(inflight);
      }
      await Promise.all(inflight);
      assert.equal(got, 128 * MiB);
      assert.deepEqual(closes, []);
      assert.equal(a.clients().length, 1);
    });

    it('the unsent queue is bounded: requests beyond maxUnsentBytes are refused as busy', async () => {
      const limits = withLimits({ ipc: { maxUnsentBytes: 3 * MiB } });
      const { a, b, close } = await socketPair();
      closers.push(close);
      const chA = new IpcChannel(a, { scheduler: new RealScheduler(), limits });
      chA.markAuthenticated();
      const pa = new IpcPeer(chA, 'b', { scheduler: new RealScheduler(), limits });
      b.pause();
      const outcomes: unknown[] = [];
      for (let i = 0; i < 8; i++) {
        pa.request('c', undefined, { payload: Buffer.alloc(MiB) }).then(
          () => outcomes.push('ok'),
          (e: IpcError) => outcomes.push(e.code),
        );
      }
      await sleepMs(100);
      assert.ok(outcomes.includes('busy'), `outcomes ${outcomes.join()}`);
      assert.ok(!outcomes.includes('timeout'));
      pa.close();
    });
  });

  describe('pre-auth payload', () => {
    it('before auth completes the parser accepts no payload at all', async () => {
      const { a, b, close } = await socketPair();
      closers.push(close);
      const ch = new IpcChannel(a, { scheduler: new RealScheduler() });
      const reasons: CloseReason[] = [];
      ch.closeListeners.add((r) => reasons.push(r));
      ch.beginAuth(() => undefined);
      const p = Buffer.alloc(8);
      p.writeUInt32BE(10, 0);
      p.writeUInt32BE(1, 4); // even ONE payload byte
      b.write(p);
      await waitFor(() => reasons.length > 0);
      assert.equal(reasons[0]!.code, 'protocol');
      assert.match(reasons[0]!.message, /payload length 1 exceeds 0/);
      void IpcParser;
    });
  });

  describe('squatting strikes (spec 3.3)', () => {
    it('a server that accepts and drops the connection twice in a row counts as squatting', async function () {
      if (IS_WIN) return this.skip();
      sb = makeSandbox();
      const address = endpoint().addressFor(0);
      let accepts = 0;
      const rude = net.createServer((s) => {
        accepts++;
        s.on('error', () => undefined);
        s.destroy();
      });
      closers.push(() => rude.close());
      await new Promise<void>((r) => rude.listen(address, r));
      const warnings: HubWarning[] = [];
      const h = await start({ listeners: { onWarning: (w) => warnings.push(w) } });
      assert.equal(h.role, 'leader');
      assert.equal(h.generation, 1);
      assert.deepEqual(warnings.map((w) => w.kind), ['squatting']);
      assert.ok(accepts >= 2);
    });

    it('a single odd answer is not squatting (the streak is consecutive)', async function () {
      if (IS_WIN) return this.skip();
      sb = makeSandbox();
      const address = endpoint().addressFor(0);
      const real = await start();
      void address;
      // one garbage answer, then the real leader: the join works and nothing warns
      let n = 0;
      const netLike: NetLike = {
        createServer: (cb) => net.createServer(cb),
        createConnection(p) {
          if (++n === 1) {
            const g = net.createServer((s) => {
              s.on('error', () => undefined);
              s.on('data', () => s.end('garbage'));
            });
            const alt = `${sb.root}/g.sock`;
            g.listen(alt);
            closers.push(() => g.close());
            return net.createConnection(alt);
          }
          return net.createConnection(p);
        },
      };
      const warnings: HubWarning[] = [];
      const b = await start({ net: netLike, listeners: { onWarning: (w) => warnings.push(w) } });
      assert.equal(b.role, 'client');
      assert.deepEqual(warnings, []);
      assert.equal(real.role, 'leader');
    });
  });

  describe('standalone identity', () => {
    const failAll = (): NetLike => ({
      createServer(cb) {
        const s = net.createServer(cb);
        (s as unknown as { listen: () => net.Server }).listen = () => {
          process.nextTick(() => s.emit('error', Object.assign(new Error('x'), { code: 'EADDRINUSE' })));
          return s;
        };
        return s;
      },
      createConnection() {
        const sock = new net.Socket();
        process.nextTick(() => sock.destroy(Object.assign(new Error('x'), { code: 'ENOENT' })));
        return sock;
      },
    });
    const quick = withLimits({ ipc: { electionRounds: 2, backoffMinMs: 1, backoffMaxMs: 2 } });

    it('the same standaloneSeed gives the same hub id across restarts; different seeds differ', async () => {
      sb = makeSandbox();
      const ids: string[] = [];
      for (const seed of ['ws-A', 'ws-A', 'ws-B']) {
        const h = await start({ net: failAll(), limits: quick, standaloneSeed: seed });
        assert.equal(h.role, 'standalone');
        ids.push(h.hubId);
        await h.dispose();
      }
      assert.equal(ids[0], ids[1]);
      assert.notEqual(ids[0], ids[2]);
      for (const id of ids) assert.match(id, /^[0-9a-f]{12}-s[0-9a-f]{8}$/);
    });

    it('without a seed every handle is distinct but stable across retry()', async () => {
      sb = makeSandbox();
      const a = await start({ net: failAll(), limits: quick });
      const b = await start({ net: failAll(), limits: quick });
      assert.notEqual(a.hubId, b.hubId);
      const id = a.hubId;
      assert.equal(await a.retry(), 'standalone');
      assert.equal(a.hubId, id);
    });
  });
});

/** Resolves once a fresh fs.watch on `dir` reports a probe file: the OS event stream for that folder is running. */
async function waitForWatchStream(dir: string): Promise<void> {
  const probe = path.join(dir, `.probe-${process.pid}-${Date.now()}`);
  await new Promise<void>((resolve) => {
    let done = false;
    const w = fs.watch(dir, { persistent: false }, (_e, name) => {
      if (!done && name != null && String(name).startsWith('.probe-')) {
        done = true;
        clearInterval(t);
        w.close();
        resolve();
      }
    });
    // Touch the probe until our own watch sees it (its first events can be dropped the same way); give up after 3 s.
    const t = setInterval(() => {
      try {
        fs.writeFileSync(probe, '');
        fs.unlinkSync(probe);
      } catch {
        /* ignore */
      }
    }, 50);
    setTimeout(() => {
      if (done) return;
      done = true;
      clearInterval(t);
      w.close();
      resolve();
    }, 3000);
  });
  await new Promise((r) => setTimeout(r, 100));
}
