// Phase 2c validation: the RPC server against hostile / many clients, using in-process IpcPeer pairs
// (real TCP loopback sockets, authenticated by construction) attached to a rig engine.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { afterEach, describe, it } from 'mocha';
import { IpcChannel, IpcError, IpcPeer } from '../../../src/hub/ipc';
import { RealScheduler } from '../../../src/core/scheduler';
import { RemoteEngine, RpcServer, sectionsOf } from '../../../src/core/rpc';
import type { EngineSnapshot } from '../../../src/core/engine';
import { cleanup, makeTmp, makeTree, sleep } from '../p2c/helpers';
import { makeRig, until, type Rig } from '../p2c/rig';

const rigs: Rig[] = [];
const closers: Array<() => void> = [];
afterEach(async () => {
  for (const c of closers.splice(0)) c();
  for (const r of rigs.splice(0)) await r.engine.stop().catch(() => undefined);
  await cleanup();
});

async function rig(o: Parameters<typeof makeRig>[0] = {}): Promise<Rig> {
  const r = await makeRig({ state: { name: 'Rig' }, ...o });
  rigs.push(r);
  return r;
}

async function pair(): Promise<{ a: net.Socket; b: net.Socket }> {
  const server = net.createServer();
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', res));
  const port = (server.address() as net.AddressInfo).port;
  const bp = new Promise<net.Socket>((res) => server.once('connection', res));
  const a = net.connect(port, '127.0.0.1');
  await new Promise<void>((res) => a.once('connect', res));
  const b = await bp;
  a.on('error', () => undefined);
  b.on('error', () => undefined);
  closers.push(() => {
    a.destroy();
    b.destroy();
    server.close();
  });
  return { a, b };
}

interface Client {
  link: IpcPeer;
  raw: net.Socket;
  events: Array<{ method: string; data: unknown }>;
  hello(id: string): Promise<{ rev: number; sections: Record<string, unknown> }>;
}

/** A client "window": the client end of an authenticated IPC pair whose server end is served by `server`. */
async function attach(server: RpcServer): Promise<Client> {
  const { a, b } = await pair();
  const limits = undefined;
  const sched = new RealScheduler();
  const chS = new IpcChannel(b, { scheduler: sched, limits });
  const chC = new IpcChannel(a, { scheduler: sched, limits });
  chS.markAuthenticated();
  chC.markAuthenticated();
  const ps = new IpcPeer(chS, 'cc', { scheduler: sched, limits });
  const pc = new IpcPeer(chC, 'ss', { scheduler: sched, limits });
  server.attach(ps);
  const events: Client['events'] = [];
  pc.onEvent((method, data) => events.push({ method, data }));
  pc.onRequest(() => {
    throw new Error('not a provider');
  });
  return {
    link: pc,
    raw: a,
    events,
    hello: async (id) => {
      const r = await pc.request<{ rev: number; sections: Record<string, unknown> }>('hello', { v: 1, windowId: id });
      return r.data!;
    },
  };
}

function frame(header: string | object): Buffer {
  const json = Buffer.from(typeof header === 'string' ? header : JSON.stringify(header), 'utf8');
  const head = Buffer.alloc(8);
  head.writeUInt32BE(json.length, 0);
  head.writeUInt32BE(0, 4);
  return Buffer.concat([head, json]);
}

describe('p2c validation: RPC server vs. many / hostile clients', function () {
  this.timeout(60_000);

  it('the windows registry is capped (maxWindows), refuses the next hello with a clear error, and frees a slot when one closes', async () => {
    const r = await rig();
    const server = new RpcServer({ engine: r.engine, limits: r.limits });
    const cap = r.limits.engine.maxWindows;
    const clients: Client[] = [];
    for (let i = 0; i < cap - 1; i++) {
      const c = await attach(server);
      await c.hello(`win-${String(i).padStart(6, '0')}`);
      clients.push(c);
    }
    assert.equal(r.engine.debug().windows, cap);
    const extra = await attach(server);
    await assert.rejects(extra.hello('one-too-many'), (e: unknown) => e instanceof IpcError && /too many windows/.test(e.message));
    assert.equal(r.engine.debug().windows, cap, 'the registry did not grow');
    // closing one frees a slot
    clients[0]!.raw.destroy();
    await until(() => r.engine.debug().windows === cap - 1, 'slot freed', 5000);
    const ok = await extra.hello('one-too-many');
    assert.ok(ok.sections);
    server.dispose();
  });

  it('a connection that never says hello gets no state, no notices and no progress, whatever happens', async () => {
    const r = await rig();
    const server = new RpcServer({ engine: r.engine, limits: r.limits });
    const silent = await attach(server);
    const real = await attach(server);
    await real.hello('real-window-1');
    await r.api.setName('Changed');
    await r.api.setDiscoverable(false);
    await r.api.setDiscoverable(true);
    await r.settle();
    await until(() => real.events.some((e) => e.method === 'state'), 'the real window got state', 3000);
    assert.deepEqual(silent.events, []);
    // events before hello are ignored, requests are refused
    await silent.link.notify('panel', { visible: true, focused: true });
    await silent.link.notify('focus');
    await assert.rejects(silent.link.request('setName', { name: 'x' }), /say hello first/);
    assert.equal(r.api.getSnapshot().self.name, 'Changed');
    server.dispose();
  });

  it('events cannot name another window: extra fields are refused and the other window\'s visibility is untouched', async () => {
    const r = await rig();
    const server = new RpcServer({ engine: r.engine, limits: r.limits });
    const a = await attach(server);
    const b = await attach(server);
    await a.hello('window-aaaa');
    await b.hello('window-bbbb');
    await b.link.notify('panel', { visible: true, focused: true });
    await until(() => r.engine.debug().online && r.api.getSnapshot().discovery.refreshActive, 'b visible+focused starts the refresh', 5000);
    // a tries to hide b by naming it, and to claim focus with garbage
    await a.link.notify('panel', { visible: false, focused: false, windowId: 'window-bbbb' });
    await a.link.notify('focus', { windowId: 'window-bbbb' });
    await a.link.notify('panel', 'nope');
    await sleep(100);
    assert.equal(r.api.getSnapshot().discovery.refreshActive, true, 'b is still the active window');
    // a hello with a window id that b owns cannot take it over, even after b has gone silent
    const c = await attach(server);
    await assert.rejects(c.hello('window-bbbb'), /already in use/);
    server.dispose();
  });

  it('deep JSON, huge fields, a flood of garbage and a flood of valid-looking requests do not hurt the leader', async () => {
    const r = await rig();
    const server = new RpcServer({ engine: r.engine, limits: r.limits });
    const good = await attach(server);
    await good.hello('good-window-1');
    const evil = await attach(server);
    await evil.hello('evil-window-1');
    const rss0 = process.memoryUsage().rss;
    // 1. 1M-deep nesting in a request body (the sender must send raw bytes: JSON.stringify would overflow)
    const depth = 1_000_000;
    const deep = `{"v":1,"k":"req","id":1,"m":"setName","d":${'['.repeat(depth)}${']'.repeat(depth)}}`;
    evil.raw.write(frame(deep));
    await sleep(200);
    // 2. a 5 MB string where a 256-char one is allowed (a fresh connection: the previous one may be closed)
    const evil2 = await attach(server);
    await evil2.hello('evil-window-2');
    await assert.rejects(evil2.link.request('setName', { name: 'x'.repeat(5_000_000) }), (e: unknown) => e instanceof IpcError && /bad_request/.test(e.message));
    // 3. 3000 concurrent requests (the per-connection cap answers busy), mixed shapes
    const evil3 = await attach(server);
    await evil3.hello('evil-window-3');
    const settled = await Promise.allSettled(
      Array.from({ length: 3000 }, (_, i) => {
        switch (i % 5) {
          case 0:
            return evil3.link.request('setName', { name: 5 });
          case 1:
            return evil3.link.request('send', { peerId: 'a'.repeat(32), source: { kind: 'paths', paths: ['/nope'] } });
          case 2:
            return evil3.link.request('resolveHistoryPath', { historyId: 'x'.repeat(8), action: 'reveal' });
          case 3:
            return evil3.link.request('connectByIp', { text: '999.1.1.1' });
          default:
            return evil3.link.request('resync');
        }
      }),
    );
    assert.equal(settled.length, 3000);
    // 4. the honest window still works and the engine is healthy
    const t0 = Date.now();
    const n = await good.link.request<{ ok: boolean }>('setName', { name: 'Still Fine' });
    assert.equal(n.data!.ok, true);
    assert.ok(Date.now() - t0 < 3000, 'leader responsive');
    assert.equal(r.api.getSnapshot().self.name, 'Still Fine');
    const grew = (process.memoryUsage().rss - rss0) / 1e6;
    assert.ok(grew < 250, `rss grew by ${grew.toFixed(0)} MB`);
    server.dispose();
  });

  it('hello flood from one connection: only one window per connection, no registry growth', async () => {
    const r = await rig();
    const server = new RpcServer({ engine: r.engine, limits: r.limits });
    const evil = await attach(server);
    await evil.hello('only-one-win');
    const before = r.engine.debug().windows;
    const rs = await Promise.allSettled(Array.from({ length: 100 }, (_, i) => evil.link.request('hello', { v: 1, windowId: `flood-${String(i).padStart(6, '0')}` })));
    assert.ok(rs.every((x) => x.status === 'rejected'));
    assert.equal(r.engine.debug().windows, before);
    server.dispose();
  });

  it('an RPC client can never make the leader read or reveal outside the history: traversal / absolute / symlink-swap', async () => {
    const r = await rig();
    const server = new RpcServer({ engine: r.engine, limits: r.limits });
    const c = await attach(server);
    await c.hello('window-hist-1');
    for (const id of ['../state', '/etc/passwd', 'a/b', '..', '', 'x'.repeat(65), '%2e%2e', 'abc def', 'ok\u0000id']) {
      await assert.rejects(c.link.request('resolveHistoryPath', { historyId: id, action: 'reveal' }), /bad_request/, JSON.stringify(id));
    }
    for (const index of [-1, 65, 1.5, '0', null, 2 ** 40]) {
      await assert.rejects(c.link.request('resolveHistoryPath', { historyId: 'abcdefgh', action: 'reveal', index }), /bad_request/, JSON.stringify(index));
    }
    server.dispose();
  });

  it('a received file replaced by a symlink after the fact is refused by Open (and Reveal says it is not a file)', async () => {
    // history written by a real receive through a raw sender
    const dir = makeTmp('ofhist');
    const dl = path.join(dir, 'recv');
    fs.mkdirSync(dl, { recursive: true });
    const secret = path.join(dir, 'secret.txt');
    fs.writeFileSync(secret, 'top secret');
    fs.writeFileSync(path.join(dl, 'doc.txt'), 'x');
    const hist = {
      id: 'hist0001',
      direction: 'received',
      at: Date.now(),
      peerId: 'a'.repeat(32),
      peerName: 'Rex',
      peerHost: 'rex',
      items: 1,
      bytes: 1,
      names: ['doc.txt'],
      status: 'completed',
      paths: [path.join(dl, 'doc.txt')],
    };
    const r = await rig({ state: { name: 'Rig', history: [hist] } as never });
    assert.equal((await r.api.resolveHistoryPath('hist0001', 'open')).ok, true);
    fs.rmSync(path.join(dl, 'doc.txt'));
    fs.symlinkSync(secret, path.join(dl, 'doc.txt'));
    const o = await r.api.resolveHistoryPath('hist0001', 'open');
    assert.equal(o.ok, false);
    const rv = await r.api.resolveHistoryPath('hist0001', 'reveal');
    assert.equal(rv.ok && rv.isFile, false);
    makeTree(dir, {});
  });
});

describe('p2c validation: snapshot diffs stay consistent under rapid change (RemoteEngine vs. the leader)', function () {
  this.timeout(60_000);

  it('after a burst of 200 changes (names, discoverable, windows joining/leaving) every client equals the leader, revs only grow, events are in order', async () => {
    const r = await rig();
    const server = new RpcServer({ engine: r.engine, limits: r.limits });
    const clients: Array<{ remote: RemoteEngine; revs: number[]; notices: string[]; states: EngineSnapshot[] }> = [];
    for (let i = 0; i < 3; i++) {
      const { a, b } = await pair();
      const sched = new RealScheduler();
      const chS = new IpcChannel(b, { scheduler: sched });
      const chC = new IpcChannel(a, { scheduler: sched });
      chS.markAuthenticated();
      chC.markAuthenticated();
      server.attach(new IpcPeer(chS, 'cc', { scheduler: sched }));
      const remote = new RemoteEngine({ link: new IpcPeer(chC, 'ss', { scheduler: sched }), windowId: `remote-win-${i}-0001`, hubId: 'righub', limits: r.limits });
      const rec = { remote, revs: [] as number[], notices: [] as string[], states: [] as EngineSnapshot[] };
      remote.onEvent((e) => {
        if (e.type === 'state') {
          rec.revs.push(e.snapshot.rev);
          rec.states.push(e.snapshot);
        } else if (e.type === 'notice') rec.notices.push(e.notice.kind + ':' + (e.notice.kind === 'warning' ? e.notice.code : ''));
      });
      await remote.connect();
      clients.push(rec);
    }
    // 200 changes, interleaved from the leader window and the clients, with no pause between most of them
    const names = Array.from({ length: 200 }, (_, i) => `Name ${i}`);
    const ops: Array<Promise<unknown>> = [];
    for (let i = 0; i < names.length; i++) {
      const who = i % 4;
      if (who === 0) ops.push(r.api.setName(names[i]!));
      else ops.push(clients[who - 1]!.remote.setName(names[i]!));
      if (i % 25 === 0) ops.push(r.api.setDiscoverable(i % 50 !== 0));
      if (i % 40 === 0) {
        const w = r.engine.window(`burst-win-${String(i).padStart(4, '0')}`);
        ops.push(Promise.resolve().then(() => w.dispose()));
      }
      if (i % 10 === 0) await sleep(1);
    }
    await Promise.all(ops);
    await r.api.setDiscoverable(true);
    for (let i = 0; i < 6; i++) {
      await sleep(30);
      r.sched.advance(150);
    }
    await sleep(100);
    const leader = sectionsOf(r.api.getSnapshot());
    for (const [i, c] of clients.entries()) {
      const mine = sectionsOf(c.remote.getSnapshot());
      assert.deepEqual(JSON.parse(JSON.stringify(mine)), JSON.parse(JSON.stringify(leader)), `client ${i} differs from the leader`);
      for (let k = 1; k < c.revs.length; k++) assert.ok(c.revs[k]! >= c.revs[k - 1]!, `client ${i}: revs went backwards ${c.revs[k - 1]} -> ${c.revs[k]}`);
    }
    assert.equal(leader.self && (leader.self as { name: string }).name, (clients[0]!.remote.getSnapshot().self.name));
    server.dispose();
  });

  it('progress events from the leader reach clients at no more than ~10 per second per transfer', async () => {
    const r = await rig();
    r.api.setPanelVisible(false, false);
    const server = new RpcServer({ engine: r.engine, limits: r.limits });
    const { a, b } = await pair();
    const sched = new RealScheduler();
    const chS = new IpcChannel(b, { scheduler: sched });
    const chC = new IpcChannel(a, { scheduler: sched });
    chS.markAuthenticated();
    chC.markAuthenticated();
    server.attach(new IpcPeer(chS, 'cc', { scheduler: sched }));
    const remote = new RemoteEngine({ link: new IpcPeer(chC, 'ss', { scheduler: sched }), windowId: 'progress-win-0001', hubId: 'righub', limits: r.limits });
    await remote.connect();
    const times: number[] = [];
    remote.onEvent((e) => e.type === 'progress' && times.push(Date.now()));
    // receive 40 MB through the leader engine from a raw sender (the engine emits receive progress)
    const { rawSend } = await import('../p2c/rig');
    const src = makeTmp('ofprog');
    makeTree(src, { 'big.bin': Buffer.alloc(40_000_000, 3) });
    const { handle } = await rawSend(r.engine, [path.join(src, 'big.bin')], { name: 'Rex' });
    const p = await until(() => r.api.getSnapshot().prompts[0], 'prompt', 5000);
    await r.api.answerPrompt(p.id, 'accept-verified');
    await handle.result;
    await until(() => r.api.getSnapshot().history.length > 0, 'done', 5000);
    await sleep(100);
    assert.ok(times.length >= 2, `got ${times.length} progress events`);
    let worst = 0;
    for (let i = 0; i < times.length; i++) {
      let n = 0;
      for (let j = i; j < times.length && times[j]! - times[i]! < 1000; j++) n++;
      worst = Math.max(worst, n);
    }
    assert.ok(worst <= 11, `${worst} progress events inside one second`);
    server.dispose();
  });
});

describe('p2c validation: focus reported before the proxy is ready is not lost', function () {
  this.timeout(30_000);

  it('[BUG][low] onFocus() called on a RemoteEngine before hello completes still makes that window the routing target', async () => {
    const r = await rig();
    const server = new RpcServer({ engine: r.engine, limits: r.limits });
    r.api.onFocus(); // the leader's own window was focused earlier
    assert.equal(r.engine.routeTarget(), 'window-0001');
    const { a, b } = await pair();
    const sched = new RealScheduler();
    const chS = new IpcChannel(b, { scheduler: sched });
    const chC = new IpcChannel(a, { scheduler: sched });
    chS.markAuthenticated();
    chC.markAuthenticated();
    server.attach(new IpcPeer(chS, 'cc', { scheduler: sched }));
    const remote = new RemoteEngine({ link: new IpcPeer(chC, 'ss', { scheduler: sched }), windowId: 'late-window-0001', hubId: 'righub', limits: r.limits });
    const connecting = remote.connect();
    remote.onFocus(); // the host reports "this window has focus" right at activation
    await connecting;
    await sleep(100);
    assert.equal(r.engine.routeTarget(), 'late-window-0001', 'the window the user is looking at must receive the prompts');
    server.dispose();
  });
});
