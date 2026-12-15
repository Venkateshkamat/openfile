// Multi-process election tests: real processes, real sockets (Unix sockets, or named pipes on Windows).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { afterEach, describe, it } from 'mocha';
import { resolveEndpoint } from '../../../src/hub/endpoint';
import { Child, type ChildEvent } from './childutil';
import { IS_WIN, makeSandbox, sleepMs, waitFor, type Sandbox } from './util';

describe('hub election across processes (spec 3.2, 9 IPC)', function () {
  this.timeout(90_000);

  let sb: Sandbox;
  let children: Child[] = [];
  const appName = 'OpenFile Race Test';

  afterEach(() => {
    for (const c of children) c.kill();
    children = [];
    sb?.cleanup();
  });

  function spawnN(n: number): Child[] {
    const made = Array.from({ length: n }, () => new Child({ appName, storage: sb.storage, run: sb.run, home: sb.home }));
    children.push(...made);
    return made;
  }

  /** Boot n children, wait until all are ready, then release them all at the same instant. */
  async function startTogether(cs: Child[]): Promise<ChildEvent[]> {
    await Promise.all(cs.map((c) => c.waitEvent((e) => e.ev === 'ready', 15_000, 'ready')));
    for (const c of cs) c.send('go');
    return Promise.all(cs.map((c) => c.waitEvent((e) => e.ev === 'started', 20_000, 'started')));
  }

  /** Poll until exactly one leader exists that has all the others as clients; return it. */
  async function settle(cs: Child[]): Promise<{ leader: Child; clients: Child[] }> {
    const alive = cs.filter((c) => !c.exited);
    return waitFor(
      async () => {
        const st = await Promise.all(alive.map((c) => c.status()));
        const leaders = alive.filter((_, i) => st[i]!.role === 'leader');
        const clients = alive.filter((_, i) => st[i]!.role === 'client');
        if (leaders.length > 1) throw new Error(`TWO LEADERS: pids ${leaders.map((l) => l.pid).join(',')}`);
        if (leaders.length === 1 && clients.length === alive.length - 1) {
          const li = alive.indexOf(leaders[0]!);
          if (st[li]!.clients === alive.length - 1) return { leader: leaders[0]!, clients };
        }
        return undefined;
      },
      20_000,
      'one leader with all other processes connected as clients',
    );
  }

  async function assertMessaging(leader: Child, clients: Child[]): Promise<void> {
    for (const c of clients) {
      const from = c.events.length;
      c.send('ping');
      const pong = await c.waitEvent((e) => e.ev === 'pong', 5000, 'pong', from);
      assert.equal(pong.from, leader.pid, 'request routed to the leader');
      assert.ok(c.find((e) => e.ev === 'welcome' && e.leader === leader.pid), 'received the leader welcome event');
    }
  }

  it('3 processes starting simultaneously: exactly one leader (repeated)', async () => {
    for (let round = 0; round < 6; round++) {
      sb = makeSandbox();
      const cs = spawnN(3);
      const started = await startTogether(cs);
      const leadersAtStart = started.filter((e) => e.role === 'leader');
      assert.equal(leadersAtStart.length, 1, `round ${round}: roles ${started.map((e) => e.role).join(',')}`);
      assert.equal(started.filter((e) => e.role === 'client').length, 2);
      const { leader, clients } = await settle(cs);
      await assertMessaging(leader, clients);
      // stable: nothing changes afterwards
      await sleepMs(100);
      const again = await settle(cs);
      assert.equal(again.leader.pid, leader.pid);
      for (const c of cs) assert.equal(c.find((e) => e.ev === 'warning'), undefined, `unexpected warning: ${JSON.stringify(c.events)}`);
      for (const c of cs) await c.stop();
      for (const c of cs) assert.equal(c.exited?.code, 0, c.stderr);
      sb.cleanup();
      children = [];
    }
  });

  it('5 processes starting simultaneously: exactly one leader (repeated)', async () => {
    for (let round = 0; round < 3; round++) {
      sb = makeSandbox();
      const cs = spawnN(5);
      const started = await startTogether(cs);
      assert.equal(started.filter((e) => e.role === 'leader').length, 1, `round ${round}`);
      const { leader, clients } = await settle(cs);
      assert.equal(clients.length, 4);
      await assertMessaging(leader, clients);
      for (const c of cs) await c.stop();
      sb.cleanup();
      children = [];
    }
  });

  it('a stale socket file AND a stale lock left by dead processes: still exactly one leader', async () => {
    for (let round = 0; round < 3; round++) {
      sb = makeSandbox();
      // 1. a leader that dies without cleaning up leaves a stale socket file (POSIX)
      const dead = spawnN(1)[0]!;
      await startTogether([dead]);
      assert.equal((await dead.status()).role, 'leader');
      dead.send('crash');
      await waitFor(() => dead.exited, 5000, 'crash');
      const ep = resolveEndpoint(appName, sb.storage, sb.env);
      if (!IS_WIN) assert.ok(fs.existsSync(ep.addressFor(0)), 'the SIGKILLed leader left its socket file behind');
      // 2. a lock held by a pid that no longer exists
      const gone = spawnSync(process.execPath, ['-e', '']).pid!;
      fs.writeFileSync(ep.lockPath, `${gone}\nstale\n`);
      // 3. now a crowd arrives at once
      const cs = spawnN(4);
      const started = await startTogether(cs);
      assert.equal(started.filter((e) => e.role === 'leader').length, 1, `round ${round}: ${started.map((e) => e.role)}`);
      const { leader, clients } = await settle(cs);
      await assertMessaging(leader, clients);
      if (IS_WIN) {
        // A named pipe leaves no stale file, so the first contender listens at once and nobody ever has to take (or break) the
        // lock: the dead process's lock is simply never touched. What must not exist is a lock held by a live process.
        const text = fs.existsSync(ep.lockPath) ? fs.readFileSync(ep.lockPath, 'utf8') : undefined;
        assert.ok(text === undefined || text === `${gone}\nstale\n`, `no lock held by a live process once the dust settles: ${JSON.stringify(text)}`);
      } else assert.equal(fs.existsSync(ep.lockPath), false, 'the lock is released once the dust settles');
      for (const c of cs) await c.stop();
      sb.cleanup();
      children = [];
    }
  });

  it('a stale lock older than 10 s held by a LIVE pid is also broken', async () => {
    sb = makeSandbox();
    const ep = resolveEndpoint(appName, sb.storage, sb.env);
    const old = new Date(Date.now() - 60_000);
    fs.writeFileSync(ep.lockPath, `${process.pid}\nold\n`);
    fs.utimesSync(ep.lockPath, old, old);
    const cs = spawnN(3);
    await startTogether(cs);
    const { leader, clients } = await settle(cs);
    await assertMessaging(leader, clients);
    for (const c of cs) await c.stop();
  });

  it('SIGKILLed leader: exactly one new leader emerges and the other clients follow it', async () => {
    for (let round = 0; round < 3; round++) {
      sb = makeSandbox();
      const cs = spawnN(4);
      await startTogether(cs);
      const first = await settle(cs);
      first.leader.send('crash');
      await waitFor(() => first.leader.exited, 5000, 'leader dead');
      const second = await settle(cs);
      assert.notEqual(second.leader.pid, first.leader.pid);
      assert.equal(second.clients.length, 2);
      await assertMessaging(second.leader, second.clients);
      // each survivor saw the role cycle; nobody ended up with a warning or standalone
      for (const c of cs.filter((x) => !x.exited)) {
        assert.equal(c.find((e) => e.ev === 'role' && e.role === 'standalone'), undefined);
      }
      for (const c of cs) await c.stop();
      sb.cleanup();
      children = [];
    }
  });

  it('graceful leader exit: clients re-elect, again exactly one leader', async () => {
    sb = makeSandbox();
    const cs = spawnN(4);
    await startTogether(cs);
    const first = await settle(cs);
    await first.leader.stop();
    const second = await settle(cs);
    assert.notEqual(second.leader.pid, first.leader.pid);
    await assertMessaging(second.leader, second.clients);
    // and again: kill the second leader too
    await second.leader.stop();
    const third = await settle(cs);
    assert.equal(third.clients.length, 1);
    await assertMessaging(third.leader, third.clients);
    for (const c of cs) await c.stop();
  });

  it('a client leaving does not disturb the leader', async () => {
    sb = makeSandbox();
    const cs = spawnN(3);
    await startTogether(cs);
    const { leader, clients } = await settle(cs);
    await clients[0]!.stop();
    await waitFor(async () => (await leader.status()).clients === 1, 5000, 'leader notices the client left');
    assert.equal((await leader.status()).role, 'leader');
    assert.ok(leader.find((e) => e.ev === 'client-gone'));
    await assertMessaging(leader, [clients[1]!]);
    for (const c of cs) await c.stop();
  });
});
