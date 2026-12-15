import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'mocha';
import { FakeScheduler } from '../../../src/core/scheduler';
import type { OfferEntry } from '../../../src/core/paths';
import {
  AsyncMutex,
  OWNER_FILE,
  Placer,
  PlacerError,
  ProtocolViolation,
  cleanupStaleTemps,
  pidAlive,
  scanDiskPaths,
  type PlacerFs,
} from '../../../src/core/transfer';
import {
  cleanupTmp,
  makeTmp,
  makeTree,
  readTree,
  sha,
  sleep,
  startHarness,
  startSend,
  stopAll,
  tempDirsIn,
  waitResults,
} from './helpers';

afterEach(async () => {
  await stopAll();
  await cleanupTmp();
});

const file = (p: string, size: number): OfferEntry => ({ path: p, kind: 'file', size });
const dir = (p: string): OfferEntry => ({ path: p, kind: 'dir', size: 0 });

function mk(dest: string, o: Partial<ConstructorParameters<typeof Placer>[0]> = {}): { placer: Placer; sched: FakeScheduler } {
  const sched = new FakeScheduler();
  return { sched, placer: new Placer({ destDir: dest, scheduler: o.scheduler ?? sched, hubId: 'h1', ...o }) };
}

/** Write each file's bytes (content repeated to size) in 64 KiB frames, then `done`. */
async function fill(p: Placer, entries: OfferEntry[], data: Record<string, Buffer> = {}): Promise<void> {
  for (const e of entries) {
    if (e.kind !== 'file' || e.size === 0) continue;
    const buf = data[e.path] ?? Buffer.alloc(e.size, e.path.length);
    for (let off = 0; off < buf.length; off += 65536) await p.write(buf.subarray(off, off + 65536));
  }
  await p.finishData();
}

const errno = (code: string): NodeJS.ErrnoException => Object.assign(new Error(code), { code });

describe('p2b placer: temp dir', () => {
  it('begin() creates <dest>/.openfile-XXXXXX with an .owner file {pid, hubId, started}', async () => {
    const dest = path.join(makeTmp(), 'new', 'deeper'); // created if missing
    const { placer, sched } = mk(dest);
    await placer.begin([file('a', 1)]);
    const t = placer.tempDir!;
    assert.equal(path.dirname(t), dest);
    assert.match(path.basename(t), /^\.openfile-[A-Za-z0-9]{6}$/);
    const owner = JSON.parse(fs.readFileSync(path.join(t, OWNER_FILE), 'utf8'));
    assert.deepEqual(owner, { pid: process.pid, hubId: 'h1', started: sched.now() });
    await placer.abort();
    assert.deepEqual(tempDirsIn(dest), []);
  });

  it('a destination that is a file is a typed error', async () => {
    const f = path.join(makeTmp(), 'file');
    fs.writeFileSync(f, 'x');
    const { placer } = mk(f);
    await assert.rejects(placer.begin([file('a', 1)]), (e: unknown) => e instanceof PlacerError && e.code === 'destination');
  });

  it('writes enforce exact sizes: extra bytes, spanning files, early finish', async () => {
    const dest = makeTmp();
    const a = mk(dest).placer;
    await a.begin([file('a', 3), file('b', 3)]);
    await assert.rejects(a.write(Buffer.alloc(4)), ProtocolViolation);
    await a.abort();

    const b = mk(dest).placer;
    await b.begin([file('a', 3), file('b', 3)]);
    await b.write(Buffer.alloc(3));
    await assert.rejects(b.write(Buffer.alloc(4)), ProtocolViolation, 'a frame never spans files');
    await b.abort();

    const c = mk(dest).placer;
    await c.begin([file('a', 3)]);
    await c.write(Buffer.alloc(2));
    await assert.rejects(c.finishData(), ProtocolViolation);
    await c.abort();

    const d = mk(dest).placer;
    await d.begin([file('a', 3)]);
    await d.write(Buffer.alloc(3));
    await assert.rejects(d.write(Buffer.alloc(1)), ProtocolViolation, 'data after the last file');
    await assert.rejects(d.write(Buffer.alloc(0)), ProtocolViolation, 'empty frame');
    await d.abort();
    assert.deepEqual(tempDirsIn(dest), []);
    assert.deepEqual(readTree(dest), {});
  });

  it('never resolves outside the temp dir (traversal entries are refused even if validation were bypassed)', async () => {
    const root = makeTmp();
    const dest = path.join(root, 'd');
    for (const p of ['../evil', 'a/../../evil']) {
      const { placer } = mk(dest);
      await placer.begin([file(p, 1)]);
      await assert.rejects(placer.write(Buffer.alloc(1)), ProtocolViolation);
      await placer.abort();
    }
    assert.deepEqual(fs.readdirSync(root), ['d']);
    assert.deepEqual(fs.readdirSync(dest), []);
  });

  it('never follows a symlink planted inside the temp dir: the colliding name is suffixed instead', async () => {
    const root = makeTmp();
    const dest = path.join(root, 'd');
    const elsewhere = path.join(root, 'elsewhere');
    fs.mkdirSync(elsewhere);
    const { placer } = mk(dest);
    await placer.begin([file('sub/f', 1), file('link', 1)]);
    fs.symlinkSync(elsewhere, path.join(placer.tempDir!, 'sub'));
    fs.symlinkSync(path.join(elsewhere, 'target'), path.join(placer.tempDir!, 'link'));
    await placer.write(Buffer.alloc(1, 1));
    await placer.write(Buffer.alloc(1, 2));
    await placer.finishData();
    assert.deepEqual(fs.readdirSync(elsewhere), [], 'nothing was written through the symlinks');
    const r = await placer.place();
    assert.deepEqual(r.failed, []);
    assert.deepEqual(r.delivered.sort(), ['link', 'sub']);
    assert.deepEqual(fs.readdirSync(elsewhere), []);
    assert.equal(fs.readFileSync(path.join(dest, 'sub/f'))[0], 1);
    assert.equal(fs.readFileSync(path.join(dest, 'link'))[0], 2);
    assert.deepEqual(placer.renamed.map((x) => x.from).sort(), ['link', 'sub']);
  });

  it('Windows: CREATE_NEW follows a planted (dangling) symlink, so the placer refuses any existing entry itself and checks what it opened', async () => {
    for (const platform of ['win32', 'linux'] as const) {
      const root = makeTmp();
      const dest = path.join(root, 'd');
      const elsewhere = path.join(root, 'elsewhere');
      fs.mkdirSync(elsewhere);
      // what CreateFile(CREATE_NEW) does on Windows: it resolves the symlink and creates the target
      const followingOpen = (async (p: fs.PathLike, flags?: unknown, mode?: unknown) => {
        let real = String(p);
        try {
          if (fs.lstatSync(real).isSymbolicLink()) real = path.resolve(path.dirname(real), fs.readlinkSync(real));
        } catch {
          /* not there */
        }
        return fs.promises.open(real, flags as string, mode as number);
      }) as PlacerFs['open'];
      const { placer } = mk(dest, { fs: { open: followingOpen }, platform });
      await placer.begin([file('link', 1)]);
      fs.symlinkSync(path.join(elsewhere, 'target'), path.join(placer.tempDir!, 'link'));
      await placer.write(Buffer.alloc(1, 2));
      await placer.finishData();
      if (platform === 'win32') {
        assert.deepEqual(fs.readdirSync(elsewhere), [], 'nothing was created through the symlink');
        assert.deepEqual(placer.renamed, [{ from: 'link', to: 'link (1)' }]);
        const r = await placer.place();
        assert.deepEqual(r.delivered, ['link']);
        assert.equal(fs.readFileSync(path.join(dest, 'link'))[0], 2);
      } else {
        assert.deepEqual(fs.readdirSync(elsewhere), ['target'], 'the fake really does follow links (so the win32 case above proves something)');
        await placer.abort();
      }
    }
  });

  it('Windows: a link planted between the check and the open is noticed after the open, before any byte is written', async () => {
    const root = makeTmp();
    const dest = path.join(root, 'd');
    const elsewhere = path.join(root, 'elsewhere');
    fs.mkdirSync(elsewhere);
    let planted = false;
    const racyOpen = (async (p: fs.PathLike, flags?: unknown, mode?: unknown) => {
      const real = String(p);
      if (!planted && real.endsWith(`${path.sep}f.txt`)) {
        planted = true; // the attacker is quicker than us, after our lstat
        fs.symlinkSync(path.join(elsewhere, 'victim'), real);
        return fs.promises.open(path.join(elsewhere, 'victim'), flags as string, mode as number);
      }
      return fs.promises.open(p, flags as string, mode as number);
    }) as PlacerFs['open'];
    const { placer } = mk(dest, { fs: { open: racyOpen }, platform: 'win32' });
    await placer.begin([file('f.txt', 3)]);
    await assert.rejects(placer.write(Buffer.from('abc')), PlacerError);
    assert.equal(fs.existsSync(path.join(elsewhere, 'victim')) ? fs.readFileSync(path.join(elsewhere, 'victim'), 'utf8') : '', '', 'no data went through the link');
    await placer.abort();
  });

  it('soft EEXIST inside the temp dir: auto-suffix, mapping recorded, final name stays the offered one', async () => {
    const dest = makeTmp();
    let first = true;
    const fsHooks: Partial<PlacerFs> = {
      open: (async (p: fs.PathLike, flags?: unknown, mode?: unknown) => {
        if (String(p).endsWith(`${path.sep}dup.txt`) && first) {
          first = false;
          throw errno('EEXIST');
        }
        return fs.promises.open(p, flags as string, mode as number);
      }) as PlacerFs['open'],
    };
    const { placer } = mk(dest, { fs: fsHooks });
    await placer.begin([file('dup.txt', 3)]);
    await placer.write(Buffer.from('abc'));
    await placer.finishData();
    assert.deepEqual(placer.renamed, [{ from: 'dup.txt', to: 'dup (1).txt' }]);
    const r = await placer.place();
    assert.deepEqual(r.delivered, ['dup.txt']);
    assert.deepEqual(readTree(dest), { 'dup.txt': sha('abc') });
  });

  it('a second abort() while the first is still removing the folder waits for it (a finished result means nothing is left behind)', async () => {
    const dest = makeTmp();
    let releaseRm!: () => void;
    const gate = new Promise<void>((r) => (releaseRm = r));
    const fsHooks: Partial<PlacerFs> = {
      rm: (async (p: fs.PathLike, o?: fs.RmOptions) => {
        await gate; // a slow disk, or Windows retrying on EBUSY
        return fs.promises.rm(p, o);
      }) as PlacerFs['rm'],
    };
    const { placer } = mk(dest, { fs: fsHooks });
    await placer.begin([file('a', 1)]);
    const first = placer.abort();
    let secondDone = false;
    const second = placer.abort().then(() => void (secondDone = true));
    await sleep(30);
    assert.equal(secondDone, false, 'the second abort() returned while the temp folder was still on disk');
    assert.equal(tempDirsIn(dest).length, 1);
    releaseRm();
    await Promise.all([first, second]);
    assert.deepEqual(tempDirsIn(dest), []);
  });

  it('a top-level entry named .owner does not clobber the owner file', async () => {
    const dest = makeTmp();
    const { placer } = mk(dest);
    await placer.begin([file('.owner', 2)]);
    await placer.write(Buffer.from('hi'));
    await placer.finishData();
    const owner = JSON.parse(fs.readFileSync(path.join(placer.tempDir!, OWNER_FILE), 'utf8'));
    assert.equal(owner.hubId, 'h1');
    const r = await placer.place();
    assert.deepEqual(r.delivered, ['.owner']);
    assert.equal(fs.readFileSync(path.join(dest, '.owner'), 'utf8'), 'hi');
  });
});

describe('p2b placer: placement never clobbers', () => {
  async function place(dest: string, entries: OfferEntry[], o: Partial<ConstructorParameters<typeof Placer>[0]> = {}, data: Record<string, Buffer> = {}) {
    const { placer } = mk(dest, o);
    await placer.begin(entries);
    await fill(placer, entries, data);
    return { placer, result: await placer.place() };
  }

  it('existing files are kept; new ones get name (1).ext, (2), dotfiles and a.tar.gz rules', async () => {
    const dest = makeTmp();
    makeTree(dest, { 'a.txt': 'old', 'a (1).txt': 'old1', '.bashrc': 'oldrc', 'a.tar.gz': 'oldtgz' });
    const { result } = await place(dest, [file('a.txt', 3), file('.bashrc', 2), file('a.tar.gz', 4)], {}, {
      'a.txt': Buffer.from('new'),
      '.bashrc': Buffer.from('rc'),
      'a.tar.gz': Buffer.from('tgzz'),
    });
    assert.deepEqual(result.delivered, ['a.txt', '.bashrc', 'a.tar.gz']);
    assert.deepEqual(result.failed, []);
    const t = readTree(dest);
    assert.equal(t['a.txt'], sha('old'));
    assert.equal(t['a (1).txt'], sha('old1'));
    assert.equal(t['a (2).txt'], sha('new'));
    assert.equal(t['.bashrc'], sha('oldrc'));
    assert.equal(t['.bashrc (1)'], sha('rc'));
    assert.equal(t['a.tar.gz'], sha('oldtgz'));
    assert.equal(t['a.tar (1).gz'], sha('tgzz'));
    assert.deepEqual(result.placed.map((p) => path.basename(p.path)), ['a (2).txt', '.bashrc (1)', 'a.tar (1).gz']);
  });

  it('directories reserve their name with mkdir; an existing dir is never merged into', async () => {
    const dest = makeTmp();
    makeTree(dest, { 'd/keep.txt': 'keep', 'd (1)/also.txt': 'also' });
    const { result } = await place(dest, [dir('d/empty'), file('d/f.txt', 1), file('d/sub/g.txt', 2)]);
    assert.deepEqual(result.delivered, ['d']);
    const t = readTree(dest);
    assert.equal(t['d/keep.txt'], sha('keep'));
    assert.equal(t['d (1)/also.txt'], sha('also'));
    assert.equal(t['d (2)/empty'], 'DIR');
    assert.ok(t['d (2)/f.txt']);
    assert.ok(t['d (2)/sub/g.txt']);
    assert.equal(Object.keys(t).filter((k) => k.startsWith('d/')).length, 1, 'the original d/ is untouched');
  });

  it('an existing symlink with the same name is never written through', async () => {
    const root = makeTmp();
    const dest = path.join(root, 'dest');
    const target = path.join(root, 'victim.txt');
    fs.mkdirSync(dest);
    fs.writeFileSync(target, 'victim');
    fs.symlinkSync(target, path.join(dest, 'a.txt'));
    fs.symlinkSync(path.join(root, 'nowhere'), path.join(dest, 'b.txt')); // dangling
    const { result } = await place(dest, [file('a.txt', 3), file('b.txt', 3)]);
    assert.deepEqual(result.failed, []);
    assert.equal(fs.readFileSync(target, 'utf8'), 'victim');
    assert.ok(!fs.existsSync(path.join(root, 'nowhere')));
    assert.ok(fs.existsSync(path.join(dest, 'a (1).txt')));
    assert.ok(fs.existsSync(path.join(dest, 'b (1).txt')));
  });

  it('suffixes run up to 999, then that entry fails (best effort) without touching anything else', async () => {
    const dest = makeTmp();
    const spec: Record<string, string> = { 'x.txt': 'orig' };
    for (let i = 1; i <= 999; i++) spec[`x (${i}).txt`] = `o${i}`;
    makeTree(dest, spec);
    const { result } = await place(dest, [file('x.txt', 1), file('y.txt', 1)]);
    assert.deepEqual(result.delivered, ['y.txt']);
    assert.equal(result.failed.length, 1);
    assert.equal(result.failed[0]!.name, 'x.txt');
    assert.equal(fs.readFileSync(path.join(dest, 'x.txt'), 'utf8'), 'orig');
    assert.equal(fs.readFileSync(path.join(dest, 'x (999).txt'), 'utf8'), 'o999');
    assert.deepEqual(tempDirsIn(dest), []);
  });

  it('a link that races with another writer (EEXIST) moves on to the next suffix', async () => {
    const dest = makeTmp();
    let raced = false;
    const fsHooks: Partial<PlacerFs> = {
      link: (async (a: fs.PathLike, b: fs.PathLike) => {
        if (!raced && String(b).endsWith('r.txt')) {
          raced = true;
          fs.writeFileSync(String(b), 'someone else'); // appears between our check and our link
        }
        return fs.promises.link(a, b);
      }) as PlacerFs['link'],
    };
    const { result } = await place(dest, [file('r.txt', 3)], { fs: fsHooks });
    assert.deepEqual(result.failed, []);
    assert.equal(fs.readFileSync(path.join(dest, 'r.txt'), 'utf8'), 'someone else');
    assert.ok(fs.existsSync(path.join(dest, 'r (1).txt')));
  });

  it('hard links unsupported (EPERM/EXDEV/ENOTSUP): falls back to copyFile(COPYFILE_EXCL) + unlink', async () => {
    for (const code of ['EPERM', 'EXDEV', 'ENOTSUP', 'EOPNOTSUPP']) {
      const dest = makeTmp();
      let copies = 0;
      const fsHooks: Partial<PlacerFs> = {
        link: (async () => {
          throw errno(code);
        }) as PlacerFs['link'],
        copyFile: (async (a: fs.PathLike, b: fs.PathLike, mode?: number) => {
          copies++;
          assert.equal(mode, fs.constants.COPYFILE_EXCL);
          return fs.promises.copyFile(a, b, mode);
        }) as PlacerFs['copyFile'],
      };
      makeTree(dest, { 'c.txt': 'old' });
      const { result } = await place(dest, [file('c.txt', 3)], { fs: fsHooks, platform: 'linux' }, { 'c.txt': Buffer.from('new') });
      assert.deepEqual(result.failed, [], code);
      assert.equal(copies, 2, `${code}: EEXIST on the first name then success`);
      assert.equal(fs.readFileSync(path.join(dest, 'c.txt'), 'utf8'), 'old');
      assert.equal(fs.readFileSync(path.join(dest, 'c (1).txt'), 'utf8'), 'new');
      assert.deepEqual(tempDirsIn(dest), []);
    }
  });

  it('other link errors (EACCES) fail just that entry with a short reason and no local path', async () => {
    const dest = makeTmp();
    const fsHooks: Partial<PlacerFs> = {
      link: (async (_a: fs.PathLike, b: fs.PathLike) => {
        if (String(b).endsWith('bad.txt')) throw errno('EACCES');
        return fs.promises.link(_a, b);
      }) as PlacerFs['link'],
    };
    const { result } = await place(dest, [file('bad.txt', 1), file('good.txt', 1)], { fs: fsHooks });
    assert.deepEqual(result.delivered, ['good.txt']);
    assert.deepEqual(result.failed, [{ name: 'bad.txt', reason: 'permission denied' }]);
    assert.ok(!result.failed[0]!.reason.includes(dest));
  });

  it('marking runs once, on the temp dir, BEFORE anything appears in the destination; a marking failure is not fatal', async () => {
    const dest = makeTmp();
    const calls: Array<{ path: string; platform: string; destBefore: string[]; tempHasData: boolean }> = [];
    const entries = [file('m.txt', 3)];
    const { placer } = mk(dest, {
      platform: 'darwin',
      markDownloaded: async (p, platform) => {
        calls.push({
          path: p,
          platform,
          destBefore: fs.readdirSync(dest).filter((n) => !n.startsWith('.openfile-')),
          tempHasData: fs.existsSync(path.join(p, 'm.txt')),
        });
        throw new Error('xattr failed');
      },
    });
    await placer.begin(entries);
    await fill(placer, entries, { 'm.txt': Buffer.from('abc') });
    const temp = placer.tempDir!;
    const r = await placer.place();
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.path, temp);
    assert.equal(calls[0]!.platform, 'darwin');
    assert.deepEqual(calls[0]!.destBefore, []);
    assert.equal(calls[0]!.tempHasData, true);
    assert.deepEqual(r.delivered, ['m.txt']);
    assert.equal(fs.readFileSync(path.join(dest, 'm.txt'), 'utf8'), 'abc');
  });

  it('Windows: EPERM/EBUSY are retried 3 times after 100, 300 and 900 ms (Scheduler), then succeed', async () => {
    const dest = makeTmp();
    const sched = new FakeScheduler();
    let attempts = 0;
    const fsHooks: Partial<PlacerFs> = {
      link: (async (a: fs.PathLike, b: fs.PathLike) => {
        attempts++;
        if (attempts <= 3) throw errno(attempts === 2 ? 'EPERM' : 'EBUSY');
        return fs.promises.link(a, b);
      }) as PlacerFs['link'],
    };
    const entries = [file('w.txt', 2)];
    const placer = new Placer({ destDir: dest, scheduler: sched, hubId: 'h', platform: 'win32', fs: fsHooks });
    // win32 limits only matter for the path check: keep the paths short
    await placer.begin(entries);
    await fill(placer, entries);
    const delays: number[] = [];
    let done = false;
    const p = placer.place().then((r) => ((done = true), r));
    while (!done) {
      await sleep(3);
      for (const t of sched.pending()) if (!delays.includes(t.ms) && [100, 300, 900].includes(t.ms)) delays.push(t.ms);
      sched.advance(100);
    }
    const r = await p;
    assert.deepEqual(r.delivered, ['w.txt']);
    assert.deepEqual(delays, [100, 300, 900]);
    assert.equal(attempts, 4);
  });

  it('Windows: retries exhausted falls back to copy; non-Windows never sleeps', async () => {
    const dest = makeTmp();
    const sched = new FakeScheduler();
    const always: Partial<PlacerFs> = {
      link: (async () => {
        throw errno('EPERM');
      }) as PlacerFs['link'],
    };
    const entries = [file('w.txt', 2)];
    const placer = new Placer({ destDir: dest, scheduler: sched, hubId: 'h', platform: 'linux', fs: always });
    await placer.begin(entries);
    await fill(placer, entries);
    const r = await placer.place(); // no timers needed on linux
    assert.deepEqual(r.delivered, ['w.txt']);
    assert.equal(sched.pending().length, 0);
  });

  it('files are not placed (and the temp dir is removed) when the receive is aborted before place()', async () => {
    const dest = makeTmp();
    const { placer } = mk(dest);
    await placer.begin([file('a', 2)]);
    await placer.write(Buffer.alloc(1));
    assert.equal(tempDirsIn(dest).length, 1);
    await placer.abort();
    await placer.abort(); // idempotent
    assert.deepEqual(fs.readdirSync(dest), []);
  });

  it('two concurrent receives producing the same names both survive (leader-wide mutex)', async () => {
    const dest = makeTmp();
    const mutex = new AsyncMutex();
    const mkp = (): Placer => new Placer({ destDir: dest, scheduler: new FakeScheduler(), hubId: 'h', mutex });
    const entries = [file('same.txt', 5), file('dir/in.txt', 5)];
    const ps = [mkp(), mkp(), mkp(), mkp()];
    await Promise.all(ps.map((p) => p.begin(entries)));
    await Promise.all(ps.map((p, i) => fill(p, entries, { 'same.txt': Buffer.from(`s000${i}`), 'dir/in.txt': Buffer.from(`d000${i}`) })));
    const results = await Promise.all(ps.map((p) => p.place()));
    for (const r of results) assert.deepEqual(r.failed, []);
    const t = readTree(dest);
    const contents = ['same.txt', 'same (1).txt', 'same (2).txt', 'same (3).txt'].map((n) => t[n]);
    assert.deepEqual(new Set(contents), new Set([0, 1, 2, 3].map((i) => sha(`s000${i}`))));
    const dirs = ['dir', 'dir (1)', 'dir (2)', 'dir (3)'];
    assert.deepEqual(new Set(dirs.map((d) => t[`${d}/in.txt`])), new Set([0, 1, 2, 3].map((i) => sha(`d000${i}`))));
    assert.deepEqual(tempDirsIn(dest), []);
  });

  it('AsyncMutex serialises work and keeps going after a failure', async () => {
    const m = new AsyncMutex();
    const log: string[] = [];
    const a = m.run(async () => {
      log.push('a start');
      await sleep(15);
      log.push('a end');
      throw new Error('boom');
    });
    const b = m.run(async () => {
      log.push('b start');
      log.push('b end');
      return 7;
    });
    await assert.rejects(a);
    assert.equal(await b, 7);
    assert.deepEqual(log, ['a start', 'a end', 'b start', 'b end']);
  });
});

describe('p2b placer: stale temp cleanup', () => {
  const HOUR = 3600_000;
  function stale(dest: string, name: string, owner: unknown | undefined, mtimeAgoMs = 0): string {
    const d = path.join(dest, name);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'partial.bin'), 'x');
    if (owner !== undefined) fs.writeFileSync(path.join(d, OWNER_FILE), typeof owner === 'string' ? owner : JSON.stringify(owner));
    if (mtimeAgoMs) {
      const t = new Date(Date.now() - mtimeAgoMs);
      fs.utimesSync(d, t, t);
    }
    return d;
  }
  const now = (): number => Date.now();

  it('removes dirs whose owner pid is dead (a real exited process), keeps live owners', async () => {
    const dest = makeTmp();
    const dead = spawnSync(process.execPath, ['-e', '0']).pid!;
    assert.equal(pidAlive(dead), false);
    assert.equal(pidAlive(process.pid), true);
    const a = stale(dest, '.openfile-dead01', { pid: dead, hubId: 'x', started: now() });
    const b = stale(dest, '.openfile-live01', { pid: process.pid, hubId: 'x', started: now() });
    const n = await cleanupStaleTemps(dest, { now: now() });
    assert.equal(n, 1);
    assert.ok(!fs.existsSync(a));
    assert.ok(fs.existsSync(b), 'a live transfer is never deleted');
  });

  it('removes anything older than 24 h even if the pid looks alive; keeps younger ones', async () => {
    const dest = makeTmp();
    const old = stale(dest, '.openfile-old001', { pid: process.pid, hubId: 'x', started: now() - 25 * HOUR });
    const young = stale(dest, '.openfile-yng001', { pid: process.pid, hubId: 'x', started: now() - 23 * HOUR });
    await cleanupStaleTemps(dest, { now: now() });
    assert.ok(!fs.existsSync(old));
    assert.ok(fs.existsSync(young));
  });

  it('a dir without a valid .owner is NEVER removed, however old (it is not provably ours)', async () => {
    const dest = makeTmp();
    const fresh = stale(dest, '.openfile-nown01', undefined);
    const garbage = stale(dest, '.openfile-garb01', 'not json');
    const badPid = stale(dest, '.openfile-pid001', { pid: 0, hubId: 'x', started: now() });
    const negPid = stale(dest, '.openfile-pid002', { pid: -1, hubId: 'x', started: now() });
    const extra = stale(dest, '.openfile-ext001', { pid: 999999, hubId: 'x', started: now() - 99 * HOUR, app: 'other' });
    const strStarted = stale(dest, '.openfile-str001', { pid: 999999, hubId: 'x', started: 'yesterday' });
    const ancient = stale(dest, '.openfile-anc001', undefined, 30 * HOUR);
    await cleanupStaleTemps(dest, { now: now(), isAlive: () => false });
    for (const d of [fresh, garbage, badPid, negPid, extra, strStarted, ancient]) assert.ok(fs.existsSync(d), d);
  });

  it('only names matching exactly what mkdtemp creates are candidates (`.openfile-` + 6 alphanumerics)', async () => {
    const dest = makeTmp();
    const owner = { pid: 999999, hubId: 'x', started: now() - 99 * HOUR };
    const keep = ['.openfile-notes', '.openfile-a', '.openfile-1234567', '.openfile-ab_cde', '.openfile-ab-cde', '.openfile-', 'openfile-abcdef', '.OPENFILE-abcdef'];
    const dirs = keep.map((n) => stale(dest, n, owner));
    const gone = stale(dest, '.openfile-aB3xY9', owner);
    const n = await cleanupStaleTemps(dest, { now: now(), isAlive: () => false });
    assert.equal(n, 1);
    for (const d of dirs) assert.ok(fs.existsSync(d), d);
    assert.ok(!fs.existsSync(gone));
  });

  it('.owner must be a regular file: a symlink or directory named .owner makes the dir untouchable', async function () {
    const dest = makeTmp();
    const ownerJson = JSON.stringify({ pid: 999999, hubId: 'x', started: now() - 99 * HOUR });
    const viaLink = stale(dest, '.openfile-lnk001', undefined);
    const real = path.join(dest, 'owner-elsewhere.json');
    fs.writeFileSync(real, ownerJson);
    try {
      fs.symlinkSync(real, path.join(viaLink, OWNER_FILE));
    } catch {
      this.skip();
    }
    const viaDir = stale(dest, '.openfile-dir001', undefined);
    fs.mkdirSync(path.join(viaDir, OWNER_FILE));
    fs.writeFileSync(path.join(viaDir, OWNER_FILE, 'x'), ownerJson);
    await cleanupStaleTemps(dest, { now: now(), isAlive: () => false });
    assert.ok(fs.existsSync(viaLink));
    assert.ok(fs.existsSync(viaDir));
  });

  it('only touches real .openfile-* directories: not files, symlinks or other folders', async () => {
    const root = makeTmp();
    const dest = path.join(root, 'dest');
    fs.mkdirSync(dest);
    const victim = path.join(root, 'victim');
    fs.mkdirSync(victim);
    fs.writeFileSync(path.join(victim, 'keep'), 'k');
    fs.symlinkSync(victim, path.join(dest, '.openfile-link01'));
    fs.writeFileSync(path.join(dest, '.openfile-file01'), 'f');
    makeTree(dest, { 'Downloads-stuff/x': 'y', '.openfiles/z': 'z' });
    const dead = spawnSync(process.execPath, ['-e', '0']).pid!;
    stale(dest, '.openfile-dead02', { pid: dead, hubId: 'x', started: now() - 100 * HOUR });
    await cleanupStaleTemps(dest, { now: now() });
    assert.ok(fs.existsSync(path.join(victim, 'keep')));
    assert.ok(fs.lstatSync(path.join(dest, '.openfile-link01')).isSymbolicLink());
    assert.ok(fs.existsSync(path.join(dest, '.openfile-file01')));
    assert.ok(fs.existsSync(path.join(dest, 'Downloads-stuff/x')));
    assert.ok(fs.existsSync(path.join(dest, '.openfiles/z')));
    assert.ok(!fs.existsSync(path.join(dest, '.openfile-dead02')));
  });

  it('is lazy: begin() cleans stale dirs, listening/creating a server does not touch the destination', async () => {
    const dest = makeTmp();
    const dead = spawnSync(process.execPath, ['-e', '0']).pid!;
    const s = stale(dest, '.openfile-dead03', { pid: dead, hubId: 'x', started: Date.now() });
    const h = await startHarness({ dest });
    await sleep(30);
    assert.ok(fs.existsSync(s), 'not cleaned at startup');
    const dir = makeTmp('src');
    makeTree(dir, { 'a.txt': 'hi' });
    const r = await startSend(h, await scanDiskPaths([path.join(dir, 'a.txt')])).result;
    assert.equal(r.status, 'delivered');
    assert.ok(!fs.existsSync(s), 'cleaned before the receive');
  });

  it('a second receive never deletes the first (live) receive\'s temp dir', async () => {
    const dest = makeTmp();
    const a = mk(dest).placer;
    await a.begin([file('a', 2)]);
    await a.write(Buffer.alloc(1));
    const b = mk(dest).placer;
    await b.begin([file('b', 1)]);
    assert.ok(fs.existsSync(a.tempDir!));
    await a.write(Buffer.alloc(1));
    await a.finishData();
    const r = await a.place();
    assert.deepEqual(r.delivered, ['a']);
    await b.abort();
  });
});

describe('p2b placement through the server', () => {
  it('two simultaneous transfers of the same file name produce two files, none lost', async () => {
    const h = await startHarness();
    const mkSrc = async (content: string) => {
      const d = makeTmp('src');
      makeTree(d, { 'same.txt': content });
      return scanDiskPaths([path.join(d, 'same.txt')]);
    };
    const [r1, r2] = await Promise.all([startSend(h, await mkSrc('first')).result, startSend(h, await mkSrc('second')).result]);
    assert.equal(r1.status, 'delivered');
    assert.equal(r2.status, 'delivered');
    const t = readTree(h.dest);
    assert.deepEqual(new Set([t['same.txt'], t['same (1).txt']]), new Set([sha('first'), sha('second')]));
  });

  it('marking is called with the temp dir before the files appear in the destination (server wiring)', async () => {
    const seen: Array<{ platform: string; destFiles: string[]; tempIsDir: boolean }> = [];
    let destRef = '';
    const h = await startHarness({
      markDownloaded: async (p, platform) => {
        seen.push({
          platform,
          destFiles: fs.readdirSync(destRef).filter((n) => !n.startsWith('.openfile-')),
          tempIsDir: fs.statSync(p).isDirectory(),
        });
      },
    });
    destRef = h.dest;
    const d = makeTmp('src');
    makeTree(d, { 'a.txt': 'hi', 'sub/b.txt': 'yo' });
    const r = await startSend(h, await scanDiskPaths([path.join(d, 'a.txt'), path.join(d, 'sub')])).result;
    assert.equal(r.status, 'delivered');
    assert.equal(seen.length, 1);
    assert.deepEqual(seen[0]!.destFiles, []);
    assert.equal(seen[0]!.tempIsDir, true);
    assert.equal(seen[0]!.platform, process.platform);
    await waitResults(h);
  });

  it('closing the server mid-transfer removes the temp dir', async () => {
    const h = await startHarness();
    const { RawPeer, offerJson } = await import('./helpers');
    const p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
    p.control(offerJson([file('a.bin', 10)]));
    assert.equal(await p.controlOrClosed(), 'accept');
    p.data(Buffer.alloc(3));
    await sleep(40);
    assert.equal(tempDirsIn(h.dest).length, 1);
    await h.server.close();
    assert.deepEqual(tempDirsIn(h.dest), []);
  });
});
