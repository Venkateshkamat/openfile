// Phase 3 validation: adversarial election tests (spec 3.2 / 3.3, SPEC-QUESTION 5).
// Tests whose title starts with [BUG][severity] document a defect found by the validator and are
// EXPECTED TO FAIL until the defect is fixed.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import { afterEach, describe, it } from 'mocha';
import { withLimits } from '../../../src/core/limits';
import { RealScheduler } from '../../../src/core/scheduler';
import { authenticateAsServer, newInstanceId } from '../../../src/hub/auth';
import { startHub, type HubHandle, type HubOptions, type HubWarning, type NetLike } from '../../../src/hub/election';
import { resolveEndpoint } from '../../../src/hub/endpoint';
import { IpcChannel } from '../../../src/hub/ipc';
import { FAST, IS_WIN, makeSandbox, sleepMs, waitFor, type Sandbox } from '../hub/util';

const APP = 'OpenFile P3 Validation';

describe('p3 validation: election edge cases', function () {
  this.timeout(30_000);

  let sb: Sandbox;
  let hubs: HubHandle[] = [];
  const servers: net.Server[] = [];

  const token = crypto.randomBytes(32);

  function opts(over: Partial<HubOptions> = {}): HubOptions {
    return { appName: APP, globalStoragePath: sb.storage, endpointEnv: sb.env, limits: FAST, token, ...over };
  }
  async function start(over: Partial<HubOptions> = {}): Promise<HubHandle> {
    const h = await startHub(opts(over));
    hubs.push(h);
    return h;
  }
  const endpoint = () => resolveEndpoint(APP, sb.storage, sb.env);

  /** A hand-rolled "other leader": real server that authenticates with the shared token. */
  function manualLeader(instance = newInstanceId()): net.Server {
    const s = net.createServer((sock) => {
      sock.on('error', () => undefined);
      const ch = new IpcChannel(sock, { scheduler: new RealScheduler(), limits: FAST });
      authenticateAsServer(ch, token, instance).catch(() => undefined);
    });
    servers.push(s);
    return s;
  }

  afterEach(async () => {
    await Promise.all(hubs.map((h) => h.dispose()));
    hubs = [];
    await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => (s.listening ? s.close(() => r()) : r()))));
    sb?.cleanup();
  });

  // ----------------------------------------------------------------------------------------
  // SPEC-QUESTION 5: libuv unlinks the path on close, whoever owns it by then.

  it('(premise) net.Server.close() unlinks the pathname even if it now belongs to a different socket', async function () {
    if (IS_WIN) return this.skip();
    sb = makeSandbox();
    const address = endpoint().addressFor(0);
    const a = net.createServer();
    await new Promise<void>((r) => a.listen(address, r));
    fs.unlinkSync(address);
    const b = net.createServer();
    servers.push(b);
    await new Promise<void>((r) => b.listen(address, r));
    assert.ok(fs.existsSync(address));
    await new Promise<void>((r) => a.close(() => r()));
    assert.equal(fs.existsSync(address), false, 'closing A removed B\'s path: B is now listening on an unreachable, orphaned socket');
  });

  it('[BUG][medium] a failed self-check must not destroy the path of the instance that now owns it', async function () {
    if (IS_WIN) return this.skip();
    sb = makeSandbox();
    const address = endpoint().addressFor(0);
    const other = manualLeader();
    let swapped = false;
    // Make the interleaving deterministic: right after A's bind/listen succeeded and before A's self-check
    // connect, another instance replaces the socket file (what a lock holder that saw A's brand-new, not yet
    // listening socket refuse a connection would do).
    const swapNet: NetLike = {
      createServer(cb) {
        const s = net.createServer(cb);
        const orig = s.listen.bind(s) as (a: string, cb?: () => void) => net.Server;
        (s as unknown as { listen: (a: string, cb?: () => void) => net.Server }).listen = (addr, listening) => {
          orig(addr, () => {
            if (!swapped) {
              swapped = true;
              fs.unlinkSync(addr);
              other.listen(addr); // synchronous bind+listen: the path is now the other instance's
            }
            listening?.();
          });
          return s;
        };
        return s;
      },
      createConnection: (addr) => net.createConnection(addr),
    };
    const a = await start({ net: swapNet });
    assert.ok(swapped);
    // Correct behaviour: A notices the endpoint is owned by somebody else, and joins it.
    // Actual: A closes its server (self-check failed) -> libuv unlinks the OTHER instance's path ->
    // A finds ENOENT, becomes leader #2 and the other instance is an orphan with a listening socket nobody can reach.
    assert.equal(a.role, 'client', `expected to join the instance that owns the path, got ${a.role}: two leaders now exist`);
  });

  it('[BUG][medium] socket path deleted under a live leader (tmp cleaner, rm): a new window becomes a SECOND leader and the old one never notices', async function () {
    if (IS_WIN) return this.skip();
    sb = makeSandbox();
    const address = endpoint().addressFor(0);
    const a = await start();
    assert.equal(a.role, 'leader');
    fs.unlinkSync(address); // e.g. macOS /var/folders cleaning, systemd-tmpfiles, a user's `rm /tmp/openfile-*`
    const b = await start();
    // Exactly one engine must exist (spec 9: "exactly one leader"). The old leader has no way to learn its
    // endpoint is gone (no polling, no hook), so both think they are the leader.
    assert.ok(!(a.role === 'leader' && b.role === 'leader'), `split brain: A=${a.role} B=${b.role}`);
  });

  it('[BUG][medium] an orphaned ex-leader that exits later unlinks the NEW leader\'s socket (cascade)', async function () {
    if (IS_WIN) return this.skip();
    sb = makeSandbox();
    const address = endpoint().addressFor(0);
    const a = await start();
    fs.unlinkSync(address);
    const b = await start();
    assert.equal(b.role, 'leader');
    await a.dispose(); // graceful exit of the orphan
    assert.ok(fs.existsSync(address), 'the new leader\'s socket path must survive the old leader\'s exit');
  });

  // ----------------------------------------------------------------------------------------
  // spec 3.3: "if a client fails to verify the server, it bumps the generation"

  it('[BUG][low] a squatter that answers with protocol garbage is a failed verification: bump generation and warn (not 20 rounds, then standalone)', async function () {
    if (IS_WIN) return this.skip();
    sb = makeSandbox();
    const address = endpoint().addressFor(0);
    const squat = net.createServer((sock) => {
      sock.on('error', () => undefined);
      sock.on('data', () => sock.write(Buffer.from('HTTP/1.1 400 Bad Request\r\n\r\n')));
    });
    servers.push(squat);
    await new Promise<void>((r) => squat.listen(address, r));
    const warnings: HubWarning[] = [];
    const h = await start({ listeners: { onWarning: (w) => warnings.push(w) } });
    assert.ok(warnings.some((w) => w.kind === 'squatting'), `warnings: ${warnings.map((w) => w.kind).join(',')}`);
    assert.equal(h.role, 'leader');
    assert.equal(h.generation, 1);
  });

  // ----------------------------------------------------------------------------------------
  // behaviours that should hold (regression guards)

  it('a stale socket file with a LIVE lock younger than lockStaleMs: waiters never unlink; they eventually give up cleanly', async function () {
    if (IS_WIN) return this.skip();
    sb = makeSandbox();
    const ep = endpoint();
    // a stale socket + a fresh lock of a live pid (this process)
    const r = spawnSync(process.execPath, ['-e', "const s=require('net').createServer();s.listen(process.argv[1],()=>process.kill(process.pid,'SIGKILL'))", ep.addressFor(0)]);
    assert.equal(r.signal, 'SIGKILL');
    const ino = fs.lstatSync(ep.addressFor(0)).ino;
    fs.writeFileSync(ep.lockPath, `${process.pid}\nlive\n`);
    const h = await start({ limits: withLimits({ ipc: { backoffMinMs: 5, backoffMaxMs: 25, electionRounds: 5, authTimeoutMs: 3000, connectTimeoutMs: 3000 } }) });
    assert.equal(h.role, 'standalone', 'a live fresh lock is respected; after the round bound the window runs standalone');
    // Nobody removed the stale socket file or the foreign lock while waiting.
    assert.ok(fs.existsSync(ep.lockPath));
    assert.equal(fs.lstatSync(ep.addressFor(0)).ino, ino);
  });

  it('election timing: after a leader loss every client is back to a role within 1 s on the same endpoint (no stuck electing)', async () => {
    sb = makeSandbox();
    const a = await start();
    const b = await start();
    const c = await start();
    assert.deepEqual([a.role, b.role, c.role], ['leader', 'client', 'client']);
    await a.dispose();
    await waitFor(() => [b, c].filter((h) => h.role === 'leader').length === 1 && [b, c].filter((h) => h.role === 'client').length === 1, 3000, 'one leader + one client');
    await sleepMs(50);
    assert.equal([b, c].filter((h) => h.role === 'leader').length, 1);
  });
});
