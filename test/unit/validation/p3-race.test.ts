// Phase 3 validation: multi-process races with PRODUCTION limits (the shipped 50-250 ms backoff, 20 rounds,
// 5 s auth deadline), under CPU saturation, and with kill -9 churn.
import assert from 'node:assert/strict';
import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'mocha';
import type { LimitOverrides } from '../../../src/core/limits';
import { resolveEndpoint } from '../../../src/hub/endpoint';
import { makeSandbox, waitFor, type Sandbox } from '../hub/util';

const SCRIPT = path.join(__dirname, 'p3-child.js');
const APP = 'OpenFile P3 Race';

interface Ev {
  pid: number;
  t: number;
  ev: string;
  [k: string]: unknown;
}

class Proc {
  readonly p: ChildProcessWithoutNullStreams;
  readonly events: Ev[] = [];
  stderr = '';
  exited = false;
  private buf = '';
  constructor(sb: Sandbox, limits?: LimitOverrides) {
    this.p = spawn(process.execPath, [SCRIPT, JSON.stringify({ appName: APP, storage: sb.storage, run: sb.run, home: sb.home, limits })], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.p.stdout.on('data', (c: Buffer) => {
      this.buf += c.toString('utf8');
      let i: number;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i);
        this.buf = this.buf.slice(i + 1);
        if (line.trim()) this.events.push(JSON.parse(line) as Ev);
      }
    });
    this.p.stderr.on('data', (c: Buffer) => (this.stderr += c.toString('utf8')));
    this.p.stdin.on('error', () => undefined);
    this.p.on('exit', () => (this.exited = true));
  }
  get pid(): number {
    return this.p.pid!;
  }
  send(cmd: string): void {
    if (!this.exited) this.p.stdin.write(cmd + '\n');
  }
  find(pred: (e: Ev) => boolean, from = 0): Ev | undefined {
    return this.events.slice(from).find(pred);
  }
  wait(pred: (e: Ev) => boolean, ms = 30_000, what = 'event', from = 0): Promise<Ev> {
    return waitFor(() => this.find(pred, from), ms, `${what} pid ${this.pid} stderr=${this.stderr.slice(0, 300)}`);
  }
  async status(): Promise<Ev> {
    const from = this.events.length;
    this.send('status');
    return this.wait((e) => e.ev === 'status', 20_000, 'status', from);
  }
  kill(sig: NodeJS.Signals = 'SIGKILL'): void {
    if (!this.exited) this.p.kill(sig);
  }
}

describe('p3 validation: production-timing races, CPU stress and churn', function () {
  this.timeout(180_000);
  let sb: Sandbox;
  let procs: Proc[] = [];
  let burners: ChildProcess[] = [];

  afterEach(() => {
    for (const p of procs) p.kill();
    for (const b of burners) b.kill('SIGKILL');
    procs = [];
    burners = [];
    sb?.cleanup();
  });

  const mk = (n: number, limits?: LimitOverrides): Proc[] => {
    const made = Array.from({ length: n }, () => new Proc(sb, limits));
    procs.push(...made);
    return made;
  };
  const release = async (cs: Proc[]): Promise<Ev[]> => {
    await Promise.all(cs.map((c) => c.wait((e) => e.ev === 'ready', 30_000, 'ready')));
    for (const c of cs) c.send('go');
    return Promise.all(cs.map((c) => c.wait((e) => e.ev === 'started', 60_000, 'started')));
  };
  async function settle(cs: Proc[], ms = 60_000): Promise<{ leader: Proc; clients: Proc[] }> {
    const alive = cs.filter((c) => !c.exited);
    return waitFor(
      async () => {
        const st = await Promise.all(alive.map((c) => c.status()));
        const leaders = alive.filter((_, i) => st[i]!.role === 'leader');
        if (leaders.length > 1) throw new Error(`TWO LEADERS ${leaders.map((l) => l.pid)}`);
        const standalone = alive.filter((_, i) => st[i]!.role === 'standalone');
        if (standalone.length) throw new Error(`STANDALONE (coordination failed) in pids ${standalone.map((l) => l.pid)}`);
        const clients = alive.filter((_, i) => st[i]!.role === 'client');
        if (leaders.length === 1 && clients.length === alive.length - 1 && st[alive.indexOf(leaders[0]!)]!.clients === alive.length - 1) {
          return { leader: leaders[0]!, clients };
        }
        return undefined;
      },
      ms,
      'one leader and everyone else connected',
    );
  }
  const burn = (): void => {
    for (let i = 0; i < Math.max(2, os.cpus().length); i++) {
      burners.push(spawn(process.execPath, ['-e', 'for(;;){}'], { stdio: 'ignore' }));
    }
  };

  it('8 windows released at the same instant (production limits): one leader, 7 clients, nobody standalone, x3', async () => {
    for (let round = 0; round < 3; round++) {
      sb = makeSandbox('p3r');
      const cs = mk(8);
      const started = await release(cs);
      assert.equal(started.filter((e) => e.role === 'leader').length, 1, `round ${round}: ${started.map((e) => e.role)}`);
      assert.equal(started.filter((e) => e.role === 'standalone').length, 0);
      await settle(cs);
      for (const c of cs) c.send('exit');
      await waitFor(() => cs.every((c) => c.exited), 10_000, 'exit');
      assert.equal(fs.existsSync(resolveEndpoint(APP, sb.storage, sb.env).lockPath), false, 'lock released');
      sb.cleanup();
      procs = [];
    }
  });

  it('under full CPU saturation: 6 windows at once still elect exactly one leader and none falls back to standalone, x3', async () => {
    burn();
    for (let round = 0; round < 3; round++) {
      sb = makeSandbox('p3r');
      const cs = mk(6);
      const started = await release(cs);
      assert.equal(started.filter((e) => e.role === 'leader').length, 1, `round ${round}: ${started.map((e) => e.role)}`);
      const standalone = started.filter((e) => e.role === 'standalone');
      assert.equal(standalone.length, 0, `${standalone.length} windows fell back to standalone under load`);
      await settle(cs);
      for (const c of cs) c.kill();
      await waitFor(() => cs.every((c) => c.exited), 10_000, 'killed');
      sb.cleanup();
      procs = [];
    }
  });

  it('kill -9 churn: 5 rounds of (SIGKILL the leader, immediately start a new window): always exactly one leader, nobody standalone', async () => {
    sb = makeSandbox('p3r');
    let cs = mk(4);
    await release(cs);
    let cur = await settle(cs);
    for (let round = 0; round < 5; round++) {
      cur.leader.kill();
      await waitFor(() => cur.leader.exited, 10_000, 'leader dead');
      const fresh = mk(1)[0]!;
      await release([fresh]);
      cs = [...cs, fresh];
      cur = await settle(cs);
    }
    // nothing left a lock behind
    assert.equal(fs.existsSync(resolveEndpoint(APP, sb.storage, sb.env).lockPath), false);
  });

  it('leader killed while a crowd is still starting: one leader, nobody standalone, x4', async () => {
    for (let round = 0; round < 4; round++) {
      sb = makeSandbox('p3r');
      const first = mk(1)[0]!;
      await release([first]);
      assert.equal((await first.status()).role, 'leader');
      const crowd = mk(4);
      await Promise.all(crowd.map((c) => c.wait((e) => e.ev === 'ready', 30_000, 'ready')));
      for (const c of crowd) c.send('go');
      first.kill(); // dies in the middle of the crowd's elections
      await Promise.all(crowd.map((c) => c.wait((e) => e.ev === 'started', 60_000, 'started')));
      await settle(crowd);
      for (const c of crowd) c.kill();
      await waitFor(() => crowd.every((c) => c.exited), 10_000, 'killed');
      sb.cleanup();
      procs = [];
    }
  });

  it('[BUG][medium] a leader whose socket path was deleted: a new window must not become a second leader (process level)', async function () {
    if (process.platform === 'win32') return this.skip();
    sb = makeSandbox('p3r');
    const cs = mk(2);
    await release(cs);
    const { leader } = await settle(cs);
    fs.unlinkSync(resolveEndpoint(APP, sb.storage, sb.env).addressFor(0));
    const late = mk(1)[0]!;
    await release([late]);
    const st = await Promise.all([leader.status(), late.status()]);
    assert.ok(!(st[0]!.role === 'leader' && st[1]!.role === 'leader'), `two leaders: ${st.map((s) => s.role)}`);
  });
});
