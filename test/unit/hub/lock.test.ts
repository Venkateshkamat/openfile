import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'mocha';
import { DEFAULT_LIMITS } from '../../../src/core/limits';
import { FakeScheduler, RealScheduler } from '../../../src/core/scheduler';
import { acquireLock, defaultLockFs, defaultPidAlive, releaseLock } from '../../../src/hub/lock';
import { makeSandbox, waitFor, type Sandbox } from './util';

const ctxFor = (over: Partial<Parameters<typeof acquireLock>[1]> = {}): Parameters<typeof acquireLock>[1] => ({
  fs: defaultLockFs(),
  scheduler: new RealScheduler(),
  limits: DEFAULT_LIMITS,
  pidAlive: defaultPidAlive,
  ...over,
});

const deadPid = (): number => spawnSync(process.execPath, ['-e', '']).pid!;

class LockChild {
  readonly p: ChildProcessWithoutNullStreams;
  readonly events: Array<{ ev: string; kind?: string; why?: string; pid: number }> = [];
  exited = false;
  private buf = '';
  constructor(lockPath: string) {
    this.p = spawn(process.execPath, [path.join(__dirname, 'lock-child.js'), JSON.stringify({ lockPath })], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.p.stderr.resume();
    this.p.stdout.on('data', (c: Buffer) => {
      this.buf += c.toString();
      let i: number;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const l = this.buf.slice(0, i);
        this.buf = this.buf.slice(i + 1);
        if (l.trim()) this.events.push(JSON.parse(l));
      }
    });
    this.p.stdin.on('error', () => undefined);
    this.p.on('exit', () => (this.exited = true));
  }
  send(c: string): void {
    if (!this.exited) this.p.stdin.write(c + '\n');
  }
  wait(ev: string): Promise<{ ev: string; kind?: string; why?: string; pid: number }> {
    return waitFor(() => this.events.find((e) => e.ev === ev), 15_000, `${ev} from lock child`);
  }
}

describe('hub election lock (spec 3.2 step 3)', function () {
  this.timeout(60_000);
  let sb: Sandbox;
  let kids: LockChild[] = [];
  afterEach(() => {
    for (const k of kids) k.p.kill('SIGKILL');
    kids = [];
    sb?.cleanup();
  });

  it('create, busy while held, release only with our nonce', async () => {
    sb = makeSandbox();
    const lock = path.join(sb.root, 'x.lock');
    const a = await acquireLock(lock, ctxFor());
    assert.equal(a.kind, 'held');
    assert.equal((await acquireLock(lock, ctxFor())).kind, 'busy');
    await releaseLock(lock, 'not-our-nonce', defaultLockFs());
    assert.ok(fs.existsSync(lock), 'someone else\'s release does not remove it');
    await releaseLock(lock, (a as { nonce: string }).nonce, defaultLockFs());
    assert.equal(fs.existsSync(lock), false);
    assert.equal((await acquireLock(lock, ctxFor())).kind, 'held');
  });

  it('breaks a dead holder\'s lock and an over-age lock, never a young live one', async () => {
    sb = makeSandbox();
    const lock = path.join(sb.root, 'x.lock');
    fs.writeFileSync(lock, `${deadPid()}\nold\n`);
    assert.equal((await acquireLock(lock, ctxFor())).kind, 'held');
    fs.unlinkSync(lock);

    fs.writeFileSync(lock, `${process.pid}\nlive\n`);
    assert.equal((await acquireLock(lock, ctxFor())).kind, 'busy');
    assert.equal(fs.readFileSync(lock, 'utf8'), `${process.pid}\nlive\n`);
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lock, old, old);
    assert.equal((await acquireLock(lock, ctxFor())).kind, 'held');
    assert.equal(fs.existsSync(`${lock}.break`), false, 'the break gate is always cleaned up');
  });

  it('staleness uses the injected clock (FakeScheduler)', async () => {
    sb = makeSandbox();
    const lock = path.join(sb.root, 'x.lock');
    fs.writeFileSync(lock, `${process.pid}\nlive\n`);
    const fake = new FakeScheduler(Date.now());
    assert.equal((await acquireLock(lock, ctxFor({ scheduler: fake }))).kind, 'busy');
    // A margin, not +1 ms: on Windows a file's mtime can be a few ms ahead of Date.now() (different clock precision).
    fake.advance(DEFAULT_LIMITS.ipc.lockStaleMs + 1_000);
    assert.equal((await acquireLock(lock, ctxFor({ scheduler: fake }))).kind, 'held');
  });

  it('a lock that is replaced by a fresh one while a breaker is deciding is NOT deleted', async () => {
    sb = makeSandbox();
    const lock = path.join(sb.root, 'x.lock');
    fs.writeFileSync(lock, `${deadPid()}\nstale\n`);
    // After the breaker has inspected the stale lock (first stat), a live holder takes over: wrap fs to do it
    const real = defaultLockFs();
    let swapped = false;
    const racy = {
      ...real,
      open: real.open.bind(real),
      readFile: real.readFile.bind(real),
      lstat: real.lstat.bind(real),
      unlink: real.unlink.bind(real),
      stat: async (p: string) => {
        const r = await real.stat(p);
        if (!swapped && p === lock) {
          swapped = true;
          // the genuine race: the stale file is replaced by a live process's fresh lock
          fs.unlinkSync(lock);
          fs.writeFileSync(lock, `${process.pid}\nfresh\n`);
        }
        return r;
      },
    };
    const r = await acquireLock(lock, ctxFor({ fs: racy }));
    assert.equal(r.kind, 'busy');
    assert.equal(fs.readFileSync(lock, 'utf8'), `${process.pid}\nfresh\n`, 'the live holder\'s lock survived');
  });

  it('Windows: EPERM / EACCES / EBUSY from a contender\'s create, read or delete is "busy" (try again), not "failed"; elsewhere it is a failure', async () => {
    sb = makeSandbox();
    const lock = path.join(sb.root, 'w.lock');
    const real = defaultLockFs();
    for (const c of ['EPERM', 'EACCES', 'EBUSY']) {
      const err = Object.assign(new Error(c), { code: c });
      // 1. creating the lock fails (the file is delete-pending)
      const onOpen = { ...real, open: async () => Promise.reject(err) };
      assert.deepEqual(await acquireLock(lock, ctxFor({ fs: onOpen, platform: 'win32' })), { kind: 'busy' }, `open ${c}`);
      assert.equal((await acquireLock(lock, ctxFor({ fs: onOpen, platform: 'linux' }))).kind, 'failed', `open ${c} on linux`);
      // 2. the existing lock cannot be read
      fs.writeFileSync(lock, `${process.pid}\nlive\n`);
      const onStat = { ...real, stat: async () => Promise.reject(err) };
      assert.deepEqual(await acquireLock(lock, ctxFor({ fs: onStat, platform: 'win32' })), { kind: 'busy' }, `stat ${c}`);
      assert.equal((await acquireLock(lock, ctxFor({ fs: onStat, platform: 'linux' }))).kind, 'failed', `stat ${c} on linux`);
      // 3. removing a stale lock fails
      fs.writeFileSync(lock, `${deadPid()}\nstale\n`);
      const onUnlink = { ...real, unlink: async (p: string) => (p === lock ? Promise.reject(err) : real.unlink(p)), rename: async (p: string, to: string) => (p === lock ? Promise.reject(err) : fs.promises.rename(p, to)) };
      assert.deepEqual(await acquireLock(lock, ctxFor({ fs: onUnlink, platform: 'win32' })), { kind: 'busy' }, `unlink ${c}`);
      assert.equal(fs.existsSync(`${lock}.break`), false, 'the gate is cleaned up');
      assert.equal((await acquireLock(lock, ctxFor({ fs: onUnlink, platform: 'linux' }))).kind, 'failed', `unlink ${c} on linux`);
      fs.rmSync(lock, { force: true });
    }
  });

  it('Windows: a stale lock is renamed aside before it is deleted, so its name is free for the create that follows (a delete-pending file would refuse it with EPERM)', async () => {
    for (const platform of ['win32', 'linux'] as const) {
      sb = makeSandbox();
      const lock = path.join(sb.root, 'x.lock');
      fs.writeFileSync(lock, `${deadPid()}\nstale\n`);
      const real = defaultLockFs();
      const calls: string[] = [];
      // a file system where a deleted name stays taken until the "handle" is released, like a delete-pending file
      let pendingDelete = false;
      const winFs = {
        ...real,
        open: async (p: string, f: string, m?: number) => {
          if (pendingDelete && p === lock) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
          return real.open(p, f, m);
        },
        unlink: async (p: string) => {
          calls.push(`unlink ${path.basename(p)}`);
          if (p === lock) pendingDelete = true; // unlinking the lock name itself leaves the name unusable
          else await real.unlink(p);
        },
        rename: async (a: string, b: string) => {
          calls.push(`rename ${path.basename(a)}`);
          await fs.promises.rename(a, b);
        },
      };
      const r = await acquireLock(lock, ctxFor({ fs: winFs, platform }));
      if (platform === 'win32') {
        assert.equal(r.kind, 'held');
        assert.equal(calls[0], 'rename x.lock');
        assert.match(calls[1]!, /^unlink x\.lock\.stale-/);
        assert.deepEqual(fs.readdirSync(sb.root).filter((f) => f.includes('.stale-') || f.endsWith('.break')), [], 'no leftovers');
      } else {
        assert.equal(r.kind, 'failed', 'elsewhere the plain unlink is used (and this fake then refuses the name)');
        assert.ok(!calls.some((c) => c.startsWith('rename')));
      }
      sb.cleanup();
    }
  });

  it('several processes breaking the SAME stale lock at once: exactly one acquires (x25)', async () => {
    for (let round = 0; round < 25; round++) {
      sb = makeSandbox();
      const lock = path.join(sb.root, 'race.lock');
      const kind = round % 2 === 0 ? 'dead pid' : 'old age';
      if (kind === 'dead pid') fs.writeFileSync(lock, `${deadPid()}\nstale\n`);
      else {
        fs.writeFileSync(lock, `${process.pid}\nstale\n`);
        const old = new Date(Date.now() - 60_000);
        fs.utimesSync(lock, old, old);
      }
      kids = Array.from({ length: 6 }, () => new LockChild(lock));
      await Promise.all(kids.map((k) => k.wait('ready')));
      for (const k of kids) k.send('go');
      const results = await Promise.all(kids.map((k) => k.wait('result')));
      const held = results.filter((r) => r.kind === 'held');
      assert.equal(held.length, 1, `round ${round} (${kind}): ${results.map((r) => r.kind).join(',')}`);
      assert.deepEqual(results.filter((r) => r.kind !== 'held' && r.kind !== 'busy'), [], `round ${round} (${kind}): no contender fails outright`);
      assert.ok(fs.existsSync(lock), 'the winner\'s lock is in place');
      assert.equal(fs.existsSync(`${lock}.break`), false, 'no break gate left behind');
      for (const k of kids) k.send('exit');
      await waitFor(() => kids.every((k) => k.exited), 10_000, 'children exit');
      kids = [];
      sb.cleanup();
    }
  });

  it('a fresh live lock is never broken by a crowd', async () => {
    sb = makeSandbox();
    const lock = path.join(sb.root, 'live.lock');
    fs.writeFileSync(lock, `${process.pid}\nlive\n`);
    kids = Array.from({ length: 5 }, () => new LockChild(lock));
    await Promise.all(kids.map((k) => k.wait('ready')));
    for (const k of kids) k.send('go');
    const results = await Promise.all(kids.map((k) => k.wait('result')));
    assert.deepEqual(results.map((r) => r.kind), ['busy', 'busy', 'busy', 'busy', 'busy']);
    assert.equal(fs.readFileSync(lock, 'utf8'), `${process.pid}\nlive\n`);
  });

  it('a break gate left by a dead breaker is cleaned up after 5 s', async () => {
    sb = makeSandbox();
    const lock = path.join(sb.root, 'x.lock');
    fs.writeFileSync(lock, `${deadPid()}\nstale\n`);
    fs.writeFileSync(`${lock}.break`, '');
    assert.equal((await acquireLock(lock, ctxFor())).kind, 'busy', 'a live gate holder is respected');
    const old = new Date(Date.now() - 30_000);
    fs.utimesSync(`${lock}.break`, old, old);
    assert.equal((await acquireLock(lock, ctxFor())).kind, 'busy', 'this call removes the dead gate');
    assert.equal(fs.existsSync(`${lock}.break`), false);
    assert.equal((await acquireLock(lock, ctxFor())).kind, 'held');
  });
});
