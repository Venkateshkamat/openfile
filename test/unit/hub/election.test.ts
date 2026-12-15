// In-process election tests with REAL sockets (Unix sockets; named pipes on Windows).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { afterEach, describe, it } from 'mocha';
import { DEFAULT_LIMITS, withLimits } from '../../../src/core/limits';
import { FakeScheduler, RealScheduler, type TimerHandle } from '../../../src/core/scheduler';
import { authenticateAsServer, newInstanceId } from '../../../src/hub/auth';
import {
  createHub,
  startHub,
  type HubHandle,
  type HubOptions,
  type HubWarning,
  type NetLike,
  type RoleChange,
} from '../../../src/hub/election';
import { computeHubId, resolveEndpoint } from '../../../src/hub/endpoint';
import { IpcChannel } from '../../../src/hub/ipc';
import { FAST, IS_WIN, makeSandbox, sleepMs, waitFor, type Sandbox } from './util';

const APP = 'OpenFile Election Test';

interface NetHooks {
  listenCalls: string[];
  connectCalls: string[];
  /** Return an errno code to make this listen() fail with it. */
  failListen?: (address: string, n: number) => string | undefined;
  failConnect?: (address: string, n: number) => string | undefined;
  /** Rewrite the address a successful listen() really binds. */
  listenAt?: (address: string) => string;
  onListening?: (address: string) => void;
}

function flakyNet(h: NetHooks): NetLike {
  return {
    createServer(cb) {
      const s = net.createServer(cb);
      const orig = s.listen.bind(s) as (a: string, cb?: () => void) => net.Server;
      (s as unknown as { listen: (a: string, cb?: () => void) => net.Server }).listen = (address, listening) => {
        h.listenCalls.push(address);
        const fail = h.failListen?.(address, h.listenCalls.length);
        if (fail) {
          process.nextTick(() => s.emit('error', Object.assign(new Error(fail), { code: fail })));
          return s;
        }
        orig(h.listenAt ? h.listenAt(address) : address, () => {
          h.onListening?.(address);
          listening?.();
        });
        return s;
      };
      return s;
    },
    createConnection(address) {
      h.connectCalls.push(address);
      const fail = h.failConnect?.(address, h.connectCalls.length);
      if (fail) {
        const sock = new net.Socket();
        process.nextTick(() => sock.destroy(Object.assign(new Error(fail), { code: fail })));
        return sock;
      }
      return net.createConnection(address);
    },
  };
}

class RecordingScheduler extends RealScheduler {
  readonly delays: number[] = [];
  override timeout(ms: number, fn: () => void): TimerHandle {
    this.delays.push(ms);
    return super.timeout(ms, fn);
  }
}

function deadPid(): number {
  return spawnSync(process.execPath, ['-e', '']).pid!;
}

/** A stale Unix socket file: a process listens and is SIGKILLed, so nobody unlinks it. */
function makeStaleSocket(address: string): void {
  const r = spawnSync(process.execPath, ['-e', "const s=require('net').createServer();s.listen(process.argv[1],()=>process.kill(process.pid,'SIGKILL'))", address]);
  assert.equal(r.signal, 'SIGKILL');
  assert.ok(fs.existsSync(address), 'stale socket file exists');
}

/** Resolves when a connection to `address` is accepted (and closes it); rejects with the connect error. */
function connectOnce(address: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const s = net.connect(address);
    s.once('connect', () => {
      s.destroy();
      resolve();
    });
    s.once('error', reject);
  });
}

describe('hub election in one process (spec 3.2)', function () {
  this.timeout(30_000);

  let sb: Sandbox;
  let hubs: HubHandle[] = [];
  const squatters: net.Server[] = [];
  const extraSockets: net.Socket[] = [];

  function opts(over: Partial<HubOptions> = {}): HubOptions {
    return { appName: APP, globalStoragePath: sb.storage, endpointEnv: sb.env, limits: FAST, ...over };
  }
  async function start(over: Partial<HubOptions> = {}): Promise<HubHandle> {
    const h = await startHub(opts(over));
    hubs.push(h);
    return h;
  }
  const endpoint = () => resolveEndpoint(APP, sb.storage, sb.env);

  /** A server that holds the endpoint but only knows a different token. */
  async function squat(address: string, received: Buffer[] = []): Promise<void> {
    const wrong = crypto.randomBytes(32);
    const server = net.createServer((sock) => {
      sock.on('error', () => undefined);
      sock.on('data', (c: Buffer) => received.push(c));
      const ch = new IpcChannel(sock, { scheduler: new RealScheduler(), limits: FAST });
      authenticateAsServer(ch, wrong, newInstanceId()).catch(() => undefined);
    });
    squatters.push(server);
    await new Promise<void>((res, rej) => {
      server.once('error', rej);
      server.listen(address, res);
    });
  }

  afterEach(async () => {
    for (const s of extraSockets.splice(0)) s.destroy();
    await Promise.all(hubs.map((h) => h.dispose()));
    hubs = [];
    await Promise.all(squatters.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
    sb?.cleanup();
  });

  function recordRoles(): { events: RoleChange[]; warnings: HubWarning[]; listeners: HubOptions['listeners'] } {
    const events: RoleChange[] = [];
    const warnings: HubWarning[] = [];
    return { events, warnings, listeners: { onRole: (e) => events.push(e), onWarning: (w) => warnings.push(w) } };
  }

  it('a lone instance becomes the leader and cleans up after itself', async () => {
    sb = makeSandbox();
    const rec = recordRoles();
    const a = await start({ listeners: rec.listeners });
    assert.equal(a.role, 'leader');
    assert.equal(a.baseHubId, computeHubId(APP, sb.storage));
    assert.equal(a.hubId, a.baseHubId);
    assert.equal(a.generation, 0);
    assert.deepEqual(rec.events.map((e) => [e.previous, e.role]), [['electing', 'leader']]);
    assert.deepEqual(a.clients(), []);
    const ep = endpoint();
    if (!IS_WIN) assert.ok(fs.existsSync(ep.addressFor(0)));
    assert.equal(fs.existsSync(ep.lockPath), false, 'no lock left behind');
    await a.dispose();
    await a.dispose(); // idempotent
    if (!IS_WIN) assert.equal(fs.existsSync(ep.addressFor(0)), false, 'socket file removed on dispose');
    await assert.rejects(new Promise((res, rej) => net.connect(ep.addressFor(0)).once('connect', res).once('error', rej)));
  });

  it('a second instance becomes a client; requests and events flow both ways', async () => {
    sb = makeSandbox();
    const seenByClient: string[] = [];
    const a = await start({
      listeners: {
        onClient: (peer) => {
          // registered synchronously, so even the very first messages are not lost
          peer.onRequest((m, d) => ({ data: { echoed: d, m } }));
          void peer.notify('welcome', { n: 1 });
          void peer.request('whoami').then((r) => seenByClient.push(`leader asked client: ${JSON.stringify(r.data)}`));
        },
      },
    });
    let clientEvents: unknown;
    const b = await start({
      listeners: {
        onLink: (peer) => {
          peer.onEvent((m, d) => {
            if (m === 'welcome') clientEvents = d;
          });
          peer.onRequest((m) => (m === 'whoami' ? { data: 'client-b' } : undefined));
        },
      },
    });
    assert.equal(b.role, 'client');
    assert.ok(b.link);
    assert.equal(b.link!.peerInstanceId, a.instanceId);
    await waitFor(() => a.clients().length === 1, 5000, 'client registered');
    assert.equal(a.clients()[0]!.peerInstanceId, b.instanceId);
    const r = await b.link!.request<{ echoed: unknown; m: string }>('hello', { x: 1 });
    assert.deepEqual(r.data, { echoed: { x: 1 }, m: 'hello' });
    await waitFor(() => clientEvents !== undefined);
    assert.deepEqual(clientEvents, { n: 1 });
    await waitFor(() => seenByClient.length === 1);
    assert.match(seenByClient[0]!, /client-b/);
    // the leader's self-check connection must not show up as a client
    assert.equal(a.clients().length, 1);
    // broadcast reaches clients
    const got: string[] = [];
    b.link!.onEvent((m) => got.push(m));
    a.broadcast('tick');
    await waitFor(() => got.includes('tick'));
    assert.equal(a.role, 'leader');
  });

  it('all windows of one profile share the hub id', async () => {
    sb = makeSandbox();
    const a = await start();
    const b = await start();
    assert.equal(b.hubId, a.hubId);
    assert.equal(b.role, 'client');
    assert.equal(b.link?.closed, false);
    assert.deepEqual(b.clients(), []);
  });

  it('recovers from a stale socket file (ECONNREFUSED): lock, unlink, listen, leader', async function () {
    if (IS_WIN) return this.skip(); // named pipes leave no stale file; the lock path is covered below on every platform
    sb = makeSandbox();
    const ep = endpoint();
    makeStaleSocket(ep.addressFor(0));
    // Not the inode number: a filesystem may hand the freed inode of the unlinked stale file straight to the new
    // socket (ext4 and overlayfs do, as on the Linux CI runners). The file is stale because nobody accepts on it.
    await assert.rejects(connectOnce(ep.addressFor(0)), { code: 'ECONNREFUSED' }, 'the file is stale before the election');
    const a = await start();
    assert.equal(a.role, 'leader');
    assert.ok(fs.lstatSync(ep.addressFor(0)).isSocket());
    await connectOnce(ep.addressFor(0)); // the stale file was replaced by a live socket
    const b = await start();
    assert.equal(b.role, 'client');
    assert.equal(fs.existsSync(ep.lockPath), false);
  });

  it('recovers from a stale lock whose pid is dead (any platform: forces the lock path)', async () => {
    sb = makeSandbox();
    const ep = endpoint();
    fs.writeFileSync(ep.lockPath, `${deadPid()}\nleftover\n`);
    const lockAtListen: string[] = [];
    const rec = recordRoles();
    const lockWhenLeader: boolean[] = [];
    const hooks: NetHooks = {
      listenCalls: [],
      connectCalls: [],
      failListen: (_a, n) => (n === 1 ? 'EADDRINUSE' : undefined),
      onListening: () => lockAtListen.push(fs.existsSync(ep.lockPath) ? fs.readFileSync(ep.lockPath, 'utf8') : ''),
    };
    const a = await start({
      net: flakyNet(hooks),
      listeners: {
        ...rec.listeners,
        onRole: (e) => {
          rec.events.push(e);
          if (e.role === 'leader') lockWhenLeader.push(fs.existsSync(ep.lockPath));
        },
      },
    });
    assert.equal(a.role, 'leader');
    assert.equal(hooks.listenCalls.length, 2, 'step 1 failed with EADDRINUSE, step 3 listened');
    assert.equal(hooks.connectCalls.length, 3, 'connect, connect again under the lock, then the self-check probe');
    // while listening (and self-checking) the lock was held by us...
    assert.equal(lockAtListen.length, 1);
    assert.ok(lockAtListen[0]!.startsWith(`${process.pid}\n`), `lock content ${JSON.stringify(lockAtListen[0])}`);
    // ...and it was only released AFTER becoming leader (gone by the time the role event fires, not before listen)
    assert.deepEqual(lockWhenLeader, [false]);
    assert.equal(fs.existsSync(ep.lockPath), false);
  });

  it('a stale lock older than 10 s is removed even if its pid is alive', async () => {
    sb = makeSandbox();
    const ep = endpoint();
    fs.writeFileSync(ep.lockPath, `${process.pid}\nold\n`);
    const old = new Date(Date.now() - 20_000);
    fs.utimesSync(ep.lockPath, old, old);
    const hooks: NetHooks = { listenCalls: [], connectCalls: [], failListen: (_a, n) => (n === 1 ? 'EADDRINUSE' : undefined) };
    const a = await start({ net: flakyNet(hooks) });
    assert.equal(a.role, 'leader');
    assert.equal(fs.existsSync(ep.lockPath), false);
  });

  it('a fresh lock held by a live process makes us wait (random backoff), then proceed when it is released', async () => {
    sb = makeSandbox();
    const ep = endpoint();
    fs.writeFileSync(ep.lockPath, `${process.pid}\nlive\n`);
    const hooks: NetHooks = { listenCalls: [], connectCalls: [], failListen: (_a, n) => (n === 1 ? 'EADDRINUSE' : undefined) };
    const limits = withLimits({ ipc: { backoffMinMs: 5, backoffMaxMs: 25, electionRounds: 5000, reelectMaxMs: 25 } });
    const { hub, ready } = createHub(opts({ net: flakyNet(hooks), limits }));
    hubs.push(hub);
    let done = false;
    void ready.then(() => (done = true));
    await sleepMs(250);
    assert.equal(done, false, 'still waiting for the lock holder');
    assert.equal(hub.role, 'electing');
    assert.equal(hooks.listenCalls.length, 1, 'does not take over while somebody else holds the lock');
    assert.ok(fs.existsSync(ep.lockPath), 'someone else\'s lock is never removed');
    fs.unlinkSync(ep.lockPath);
    await ready;
    assert.equal(hub.role, 'leader');
  });

  it('under the lock, a leader that appeared in the meantime is joined, and its socket is NOT unlinked', async () => {
    sb = makeSandbox();
    const a = await start();
    const ep = endpoint();
    const inoBefore = IS_WIN ? 0 : fs.lstatSync(ep.addressFor(0)).ino;
    // B's first connect is made to fail (the "leader was not up yet" moment); the re-connect under the lock succeeds
    const hooks: NetHooks = { listenCalls: [], connectCalls: [], failConnect: (_a, n) => (n === 1 ? 'ECONNREFUSED' : undefined) };
    const b = await start({ net: flakyNet(hooks) });
    assert.equal(b.role, 'client');
    assert.equal(hooks.listenCalls.length, 1, 'never tried to take over');
    assert.equal(hooks.connectCalls.length, 2);
    if (!IS_WIN) assert.equal(fs.lstatSync(ep.addressFor(0)).ino, inoBefore, 'the live socket was left alone');
    assert.equal(fs.existsSync(ep.lockPath), false, 'lock released');
    await waitFor(() => a.clients().length === 1);
  });

  it('a non-socket file squatting the socket path is never unlinked', async function () {
    if (IS_WIN) return this.skip();
    sb = makeSandbox();
    const ep = endpoint();
    fs.writeFileSync(ep.addressFor(0), 'precious');
    const lim = withLimits({ ipc: { electionRounds: 3, backoffMinMs: 1, backoffMaxMs: 2, reelectMaxMs: 5 } });
    const a = await start({ limits: lim });
    assert.equal(a.role, 'standalone');
    assert.equal(fs.readFileSync(ep.addressFor(0), 'utf8'), 'precious');
  });

  it('leader closes: a client takes over, the other client follows, hub id unchanged', async () => {
    sb = makeSandbox();
    const recB = recordRoles();
    const recC = recordRoles();
    const a = await start();
    const b = await start({ listeners: recB.listeners });
    const c = await start({ listeners: recC.listeners });
    assert.equal(b.role, 'client');
    assert.equal(c.role, 'client');
    await waitFor(() => a.clients().length === 2);
    await a.dispose();
    await waitFor(() => [b, c].filter((h) => h.role === 'leader').length === 1 && [b, c].filter((h) => h.role === 'client').length === 1, 10_000, 'one leader, one client');
    const leader = [b, c].find((h) => h.role === 'leader')!;
    const client = [b, c].find((h) => h.role === 'client')!;
    await waitFor(() => leader.clients().length === 1 && client.link !== undefined);
    assert.equal(client.link!.peerInstanceId, leader.instanceId);
    assert.equal(leader.hubId, a.hubId);
    leader.clients()[0]!.onRequest(() => ({ data: 'new leader here' }));
    assert.equal((await client.link!.request('who')).data, 'new leader here');
    for (const rec of [recB, recC]) {
      const seq = rec.events.map((e) => e.role);
      assert.ok(seq.includes('electing'), `re-election was reported: ${seq}`);
      assert.equal(rec.events.find((e) => e.role === 'electing')!.reason, 'leader connection lost');
    }
    assert.equal(leader.role, 'leader');
  });

  it('a client whose connection is cut by the leader re-elects and rejoins (onLink fires again)', async () => {
    sb = makeSandbox();
    const a = await start();
    let links = 0;
    const b = await start({ listeners: { onLink: () => links++ } });
    assert.equal(links, 1);
    await waitFor(() => a.clients().length === 1);
    for (const p of a.clients()) p.close(); // the leader hangs up on it
    await waitFor(() => links === 2, 10_000, 'second link');
    await waitFor(() => a.clients().length === 1, 10_000, 'registered again');
    assert.equal(b.role, 'client');
    assert.equal(a.role, 'leader');
  });

  describe('squatting (spec 3.3)', () => {
    it('a squatter that cannot prove the token: bump the generation, warn once, still elect', async () => {
      sb = makeSandbox();
      const ep = endpoint();
      const got: Buffer[] = [];
      await squat(ep.addressFor(0), got);
      const recA = recordRoles();
      const a = await start({ listeners: recA.listeners });
      assert.equal(a.role, 'leader');
      assert.equal(a.generation, 1);
      assert.deepEqual(recA.warnings.map((w) => w.kind), ['squatting']);
      assert.match(recA.warnings[0]!.message, /Another program is using OpenFile's local channel/);
      if (!IS_WIN) assert.ok(fs.existsSync(ep.addressFor(1)));

      const recB = recordRoles();
      const b = await start({ listeners: recB.listeners });
      assert.equal(b.role, 'client');
      assert.equal(b.generation, 1);
      assert.deepEqual(recB.warnings.map((w) => w.kind), ['squatting'], 'each window warns once');
      await waitFor(() => a.clients().length === 1);

      // the squatter saw only hello frames: never the token
      const token = fs.readFileSync(path.join(sb.storage, 'ipc.token'));
      const all = Buffer.concat(got);
      assert.ok(all.length > 0);
      for (const enc of [token, Buffer.from(token.toString('hex')), Buffer.from(token.toString('base64'))]) {
        assert.equal(all.includes(enc), false);
      }
    });

    it('squatters on generations 0..2 push to generation 3; all four squatted -> standalone with warnings', async () => {
      sb = makeSandbox();
      const ep = endpoint();
      for (const g of [0, 1, 2]) await squat(ep.addressFor(g));
      const a = await start();
      assert.equal(a.role, 'leader');
      assert.equal(a.generation, 3);
      await a.dispose();

      await squat(ep.addressFor(3));
      const rec = recordRoles();
      const b = await start({ listeners: rec.listeners });
      assert.equal(b.role, 'standalone');
      assert.deepEqual(rec.warnings.map((w) => w.kind), ['squatting', 'standalone']);
      assert.equal(b.generation, 3);
    });

    it('a process with a different token never joins the leader (and the leader never admits it)', async () => {
      sb = makeSandbox();
      const a = await start();
      const b = await start({ token: crypto.randomBytes(32) });
      assert.equal(b.role, 'leader', 'cannot trust the endpoint, so it leads on the next generation');
      assert.equal(b.generation, 1);
      assert.equal(a.clients().length, 0);
      assert.equal(a.role, 'leader');
    });

    it('a squatter that only accepts and never answers is NOT treated as squatting (auth timeout is transient)', async () => {
      sb = makeSandbox();
      const ep = endpoint();
      const mute = net.createServer((s) => {
        s.on('error', () => undefined);
        extraSockets.push(s);
      });
      squatters.push(mute);
      await new Promise<void>((r) => mute.listen(ep.addressFor(0), r));
      const lim = withLimits({ ipc: { authTimeoutMs: 80, electionRounds: 3, backoffMinMs: 1, backoffMaxMs: 2, reelectMaxMs: 5 } });
      const rec = recordRoles();
      const a = await start({ limits: lim, listeners: rec.listeners });
      assert.equal(a.role, 'standalone');
      assert.equal(a.generation, 0);
      assert.deepEqual(rec.warnings.map((w) => w.kind), ['standalone']);
    });
  });

  describe('standalone (spec 3.2 step 4)', () => {
    const fail = (hooks: NetHooks, on: { value: boolean }): NetHooks => {
      hooks.failListen = () => (on.value ? 'EADDRINUSE' : undefined);
      hooks.failConnect = () => (on.value ? 'ENOENT' : undefined);
      return hooks;
    };

    it('gives up after exactly 20 failed rounds (2 listens + 2 connects per round) and runs standalone', async () => {
      sb = makeSandbox();
      const hooks = fail({ listenCalls: [], connectCalls: [] }, { value: true });
      const rec = recordRoles();
      const rs = new RecordingScheduler();
      const a = await start({ net: flakyNet(hooks), listeners: rec.listeners, scheduler: rs, random: () => 0 });
      assert.equal(a.role, 'standalone');
      assert.equal(DEFAULT_LIMITS.ipc.electionRounds, 20);
      assert.equal(hooks.listenCalls.length, 40);
      assert.equal(hooks.connectCalls.length, 40);
      assert.deepEqual(rec.warnings.map((w) => w.kind), ['standalone']);
      assert.equal(fs.existsSync(endpoint().lockPath), false, 'no lock left behind');
      // random backoff between rounds, within the configured range (random()=0 -> the minimum)
      const backoffs = rs.delays.filter((d) => d <= FAST.ipc.backoffMaxMs);
      assert.equal(backoffs.length, 20);
      assert.ok(backoffs.every((d) => d === FAST.ipc.backoffMinMs));
      assert.deepEqual(a.clients(), []);
      assert.equal(a.link, undefined);
    });

    it('backoff stays inside [min, max] for any random value', async () => {
      sb = makeSandbox();
      for (const r of [0, 0.5, 0.999999]) {
        const hooks = fail({ listenCalls: [], connectCalls: [] }, { value: true });
        const rs = new RecordingScheduler();
        const lim = withLimits({ ipc: { electionRounds: 4, backoffMinMs: 50, backoffMaxMs: 250 } });
        const a = await start({ net: flakyNet(hooks), scheduler: rs, random: () => r, limits: lim });
        await a.dispose();
        const waits = rs.delays.filter((d) => d >= 50 && d <= 250);
        assert.ok(waits.length >= 4);
        for (const w of waits) assert.ok(w >= 50 && w < 250 + 1e-9, `${w}`);
        assert.ok(waits.some((w) => Math.abs(w - (50 + r * 200)) < 1e-6));
      }
    }).timeout(60_000);

    it('standalone windows get distinct hub ids derived from the base id (never a duplicate device id)', async () => {
      sb = makeSandbox();
      const on = { value: true };
      const hooks = fail({ listenCalls: [], connectCalls: [] }, on);
      const lim = withLimits({ ipc: { electionRounds: 3, backoffMinMs: 1, backoffMaxMs: 3 } });
      const hs = await Promise.all([1, 2, 3, 4].map(() => start({ net: flakyNet(hooks), limits: lim })));
      const ids = hs.map((h) => h.hubId);
      assert.equal(new Set(ids).size, 4, ids.join());
      for (const h of hs) {
        assert.equal(h.role, 'standalone');
        assert.notEqual(h.hubId, h.baseHubId);
        assert.ok(h.hubId.startsWith(h.baseHubId));
        assert.equal(h.baseHubId, computeHubId(APP, sb.storage));
      }
    });

    it('retry() re-runs the election and rejoins the shared hub under the base id', async () => {
      sb = makeSandbox();
      const on = { value: true };
      const hooks = fail({ listenCalls: [], connectCalls: [] }, on);
      const lim = withLimits({ ipc: { electionRounds: 2, backoffMinMs: 1, backoffMaxMs: 3 } });
      const rec = recordRoles();
      const a = await start({ net: flakyNet(hooks), limits: lim, listeners: rec.listeners });
      assert.equal(a.role, 'standalone');
      const standaloneId = a.hubId;
      on.value = false;
      assert.equal(await a.retry(), 'leader');
      assert.equal(a.hubId, a.baseHubId);
      assert.notEqual(a.hubId, standaloneId);
      assert.equal(await a.retry(), 'leader', 'a no-op unless standalone');
      assert.deepEqual(rec.events.map((e) => e.role), ['standalone', 'electing', 'leader']);
    });

    it('an unusable ipc.token (wrong size) ends in standalone with a token warning', async () => {
      sb = makeSandbox();
      fs.writeFileSync(path.join(sb.storage, 'ipc.token'), Buffer.alloc(33, 1), { mode: 0o600 });
      const rec = recordRoles();
      const a = await start({ listeners: rec.listeners });
      assert.equal(a.role, 'standalone');
      assert.deepEqual(rec.warnings.map((w) => w.kind), ['token', 'standalone']);
    });

    it('no safe socket directory ends in standalone with an endpoint warning', async () => {
      sb = makeSandbox();
      const rec = recordRoles();
      const a = await start({
        listeners: rec.listeners,
        endpointEnv: {
          platform: 'linux',
          env: {},
          tmpdir: () => '/t',
          homedir: () => '/h',
          getuid: () => 1,
          fs: {
            mkdirSync: () => {
              throw Object.assign(new Error('nope'), { code: 'EACCES' });
            },
            lstatSync: () => {
              throw Object.assign(new Error('nope'), { code: 'ENOENT' });
            },
          },
        },
      });
      assert.equal(a.role, 'standalone');
      assert.deepEqual(rec.warnings.map((w) => w.kind), ['endpoint', 'standalone']);
    });
  });

  it('self-check: if the endpoint is answered by another instance, the server is closed and we join as a client', async () => {
    sb = makeSandbox();
    const a = await start();
    const alt = IS_WIN ? `\\\\.\\pipe\\openfile-alt-${crypto.randomBytes(4).toString('hex')}` : path.join(sb.root, 'alt.sock');
    const hooks: NetHooks = {
      listenCalls: [],
      connectCalls: [],
      // pretend the bind to the real endpoint worked, but actually bind elsewhere: the endpoint is still A's
      failListen: undefined,
      listenAt: () => alt,
    };
    const b = await start({ net: flakyNet(hooks) });
    assert.equal(hooks.listenCalls.length, 1, 'it did listen once (step 1) and passed on the self-check connect to a different instance');
    assert.equal(b.role, 'client');
    assert.equal(b.link!.peerInstanceId, a.instanceId);
    if (!IS_WIN) assert.equal(fs.existsSync(alt), false, 'the doubtful server was closed');
    await waitFor(() => a.clients().length === 1);
  });

  describe('listener hardening', () => {
    it('unauthenticated connections are capped, time out, and garbage never disturbs the leader', async () => {
      sb = makeSandbox();
      const lim = withLimits({ ipc: { maxPreAuthConnections: 2, authTimeoutMs: 250, backoffMinMs: 5, backoffMaxMs: 20, reelectMaxMs: 20 } });
      const a = await start({ limits: lim });
      const address = endpoint().addressFor(0);
      const socks = await Promise.all(
        [1, 2, 3, 4].map(
          (i) =>
            new Promise<net.Socket>((res) => {
              const s = net.connect(address);
              s.on('error', () => undefined);
              s.once('connect', () => res(s));
              extraSockets.push(s);
              void i;
            }),
        ),
      );
      let closed = 0;
      for (const s of socks) s.on('close', () => closed++);
      await waitFor(() => closed >= 2, 3000, 'extra pre-auth connections dropped');
      // junk on the survivors
      for (const s of socks) s.write(crypto.randomBytes(64));
      await waitFor(() => closed === 4, 3000, 'all unauthenticated connections closed');
      assert.equal(a.role, 'leader');
      const b = await start({ limits: lim });
      assert.equal(b.role, 'client');
      await waitFor(() => a.clients().length === 1);
    });

    it('a client that connects and then goes silent after auth is not dropped (no heartbeats, spec 3.4)', async () => {
      sb = makeSandbox();
      const fake = new RecordingScheduler();
      const a = await start({ scheduler: fake });
      const b = await start({ scheduler: fake });
      await sleepMs(150);
      assert.equal(b.link?.closed, false);
      assert.equal(a.clients().length, 1);
      // and there is no repeating anything in the hub at all
      assert.equal(fake.delays.every((d) => d > 0), true);
    });
  });

  describe('timers and leaks', () => {
    it('idle hubs hold no timers, and nothing ever repeats (FakeScheduler)', async () => {
      sb = makeSandbox();
      class Counting extends FakeScheduler {
        repeats = 0;
        override repeating(ms: number, fn: () => void, tag: string): TimerHandle {
          this.repeats++;
          return super.repeating(ms, fn, tag);
        }
      }
      const fake = new Counting();
      const a = await start({ scheduler: fake });
      const b = await start({ scheduler: fake });
      await waitFor(() => a.clients().length === 1);
      b.link!.onClose(() => undefined);
      a.clients()[0]!.onRequest(() => ({ data: 1 }));
      await b.link!.request('x');
      assert.equal(a.role, 'leader');
      assert.equal(b.role, 'client');
      // A graceful close (the leader's self-check connection) arms a one-shot grace timer that its socket's 'close' cancels. On a
      // Windows named pipe that 'close' arrives a few event-loop turns later than on a Unix socket: let it, then require silence.
      // A polling loop could never pass this: its timer would still be there.
      await waitFor(() => fake.pending().length === 0, 2000, 'the close-grace timers of closed connections to be cancelled').catch(() => undefined);
      const left = fake.pending();
      assert.deepEqual(IS_WIN ? left.filter((t) => t.repeating || t.ms > FAST.ipc.closeGraceMs) : left, [], 'no timers while idle: no polling');
      assert.equal(fake.repeats, 0);
      await Promise.all([a.dispose(), b.dispose()]);
      await waitFor(() => fake.pending().length === 0, 3000, 'timers cleared on dispose');
    });

    it('dispose leaves no sockets or servers open', async () => {
      sb = makeSandbox();
      const count = (): number =>
        (process as unknown as { _getActiveHandles(): unknown[] })._getActiveHandles().filter((h) => h instanceof net.Server || h instanceof net.Socket).length;
      const before = count();
      const a = await start();
      const b = await start();
      const c = await start();
      await waitFor(() => a.clients().length === 2);
      assert.ok(count() > before);
      await Promise.all([a.dispose(), b.dispose(), c.dispose()]);
      await waitFor(() => count() <= before, 3000, `handles back to ${before} (now ${count()})`);
      const ep = endpoint();
      assert.equal(fs.existsSync(ep.lockPath), false);
      if (!IS_WIN) assert.equal(fs.existsSync(ep.addressFor(0)), false);
    });

    it('dispose() during a stuck election returns promptly and cleans up', async () => {
      sb = makeSandbox();
      const ep = endpoint();
      fs.writeFileSync(ep.lockPath, `${process.pid}\nlive\n`); // never released
      const hooks: NetHooks = { listenCalls: [], connectCalls: [], failListen: () => 'EADDRINUSE', failConnect: () => 'ENOENT' };
      const lim = withLimits({ ipc: { electionRounds: 100_000, backoffMinMs: 5, backoffMaxMs: 10 } });
      const { hub, ready } = createHub(opts({ net: flakyNet(hooks), limits: lim }));
      await sleepMs(60);
      assert.equal(hub.role, 'electing');
      const t = Date.now();
      await hub.dispose();
      await ready;
      assert.ok(Date.now() - t < 2000);
      assert.ok(fs.existsSync(ep.lockPath), "someone else's lock is untouched");
    });

    it('dispose() after the leader accepted clients closes their connections too', async () => {
      sb = makeSandbox();
      const a = await start();
      const b = await start({ limits: withLimits({ ipc: { electionRounds: 2, backoffMinMs: 1, backoffMaxMs: 2, reelectMaxMs: 2 } }) });
      await waitFor(() => a.clients().length === 1);
      const link = b.link!;
      await a.dispose();
      await waitFor(() => link.closed);
    });
  });

  describe('timing constants (spec 3.2)', () => {
    it('defaults are the spec numbers', () => {
      const l = DEFAULT_LIMITS.ipc;
      assert.deepEqual([l.electionRounds, l.backoffMinMs, l.backoffMaxMs, l.reelectMaxMs, l.lockStaleMs, l.maxGeneration], [20, 50, 250, 200, 10_000, 3]);
    });

    it('re-election after losing the leader waits a random 0..reelectMax ms first', async () => {
      sb = makeSandbox();
      const a = await start();
      const rs = new RecordingScheduler();
      const b = await start({ scheduler: rs, random: () => 0.5 });
      await waitFor(() => a.clients().length === 1);
      const before = rs.delays.length;
      await a.dispose();
      await waitFor(() => b.role === 'leader', 10_000, 'b leads');
      assert.ok(rs.delays.slice(before).includes(Math.floor(0.5 * FAST.ipc.reelectMaxMs)), `delays ${rs.delays.slice(before)}`);
    });
  });
});

