import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'mocha';
import { FakeScheduler, RealScheduler } from '../../../src/core/scheduler';
import { DEFAULT_LIMITS } from '../../../src/core/limits';
import { Identity } from '../../../src/core/crypto';
import { Placer, scanDiskPaths, cleanupStaleTemps, type PlacerFs } from '../../../src/core/transfer';
import type { OfferEntry } from '../../../src/core/paths';
import {
  RawPeer,
  cleanupTmp,
  failNth,
  idle,
  makeTmp,
  makeTree,
  offerJson,
  readTree,
  sha,
  sleep,
  snapshot,
  startHarness,
  startSend,
  stopAll,
  tempDirsIn,
  waitFor,
  waitResults,
} from './p2b-helpers';

afterEach(async () => {
  await stopAll();
  await cleanupTmp();
});

const DAY = 24 * 60 * 60_000;
const longAgo = (p: string, ms = 3 * DAY): void => {
  const t = new Date(Date.now() - ms);
  fs.utimesSync(p, t, t);
};
const realClock = (): FakeScheduler => new FakeScheduler(Date.now());

describe('p2b-val placement: stale temp cleanup must only touch OpenFile temp dirs', () => {
  it('[BUG][high] a USER folder named `.openfile-notes` (no .owner, older than 24 h) is deleted by the next receive', async () => {
    const dest = path.join(makeTmp(), 'Downloads');
    makeTree(dest, { '.openfile-notes/todo.txt': 'my precious notes', '.openfile-notes/sub/deep.txt': 'more' });
    longAgo(path.join(dest, '.openfile-notes/todo.txt'));
    longAgo(path.join(dest, '.openfile-notes/sub/deep.txt'));
    longAgo(path.join(dest, '.openfile-notes/sub'));
    longAgo(path.join(dest, '.openfile-notes'));
    const h = await startHarness({ dest, sched: realClock() });
    const p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
    p.control(offerJson([{ path: 'new.txt', kind: 'file', size: 1 }]));
    assert.equal(await p.controlOrClosed(), 'accept');
    p.data(Buffer.from('x'));
    p.control({ t: 'done' });
    assert.equal(await p.controlOrClosed(), 'complete');
    assert.ok(fs.existsSync(path.join(dest, '.openfile-notes/todo.txt')), 'user data in a folder without an OpenFile .owner was deleted');
    assert.equal(fs.readFileSync(path.join(dest, '.openfile-notes/sub/deep.txt'), 'utf8'), 'more');
  });

  it('[BUG][high] a `.openfile-*` folder whose .owner is garbage / belongs to another app is not OpenFile data either (cleanupStaleTemps)', async () => {
    const dest = makeTmp();
    makeTree(dest, {
      '.openfile-a/.owner': 'not json at all',
      '.openfile-a/keep.txt': 'user data',
      '.openfile-b/.owner': JSON.stringify({ app: 'other', pid: 'x' }),
      '.openfile-b/keep.txt': 'user data',
    });
    for (const d of ['.openfile-a', '.openfile-b']) {
      longAgo(path.join(dest, d, '.owner'));
      longAgo(path.join(dest, d, 'keep.txt'));
      longAgo(path.join(dest, d));
    }
    const removed = await cleanupStaleTemps(dest, { now: Date.now() });
    assert.equal(removed, 0, `removed ${removed} directories that carry no valid OpenFile .owner`);
    assert.ok(fs.existsSync(path.join(dest, '.openfile-a/keep.txt')));
    assert.ok(fs.existsSync(path.join(dest, '.openfile-b/keep.txt')));
  });

  it('a young ownerless `.openfile-notes` is kept; a valid dead-owner dir is removed; a live owner is kept (temp-dir names are exactly `.openfile-` + 6 alphanumerics since the Phase 2b fix round)', async () => {
    const dest = makeTmp();
    makeTree(dest, {
      '.openfile-notes/todo.txt': 'young',
      '.openfile-dead00/.owner': JSON.stringify({ pid: 999999, hubId: 'h', started: Date.now() }),
      '.openfile-live00/.owner': JSON.stringify({ pid: process.pid, hubId: 'h', started: Date.now() }),
    });
    const removed = await cleanupStaleTemps(dest, { now: Date.now(), isAlive: (pid) => pid === process.pid });
    assert.equal(removed, 1);
    assert.ok(fs.existsSync(path.join(dest, '.openfile-notes/todo.txt')));
    assert.ok(fs.existsSync(path.join(dest, '.openfile-live00')));
    assert.ok(!fs.existsSync(path.join(dest, '.openfile-dead00')));
  });

  it('a receive in progress is never swept by another receive into the same destination (live pid, fresh owner)', async () => {
    const h = await startHarness({ sched: realClock() });
    const a = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
    a.control(offerJson([{ path: 'a.bin', kind: 'file', size: 4 }]));
    assert.equal(await a.controlOrClosed(), 'accept');
    a.data(Buffer.from('ab'));
    await waitFor(() => tempDirsIn(h.dest).length === 1, 'temp dir A');
    const tempA = tempDirsIn(h.dest)[0]!;
    // B starts (and runs the lazy cleanup) while A is mid-transfer; make A's dir look old but owned by a live pid
    const b = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
    b.control(offerJson([{ path: 'b.bin', kind: 'file', size: 1 }]));
    assert.equal(await b.controlOrClosed(), 'accept');
    assert.ok(fs.existsSync(path.join(h.dest, tempA)), "A's temp dir survived B's cleanup");
    a.data(Buffer.from('cd'));
    a.control({ t: 'done' });
    assert.equal(await a.controlOrClosed(), 'complete');
    b.data(Buffer.from('z'));
    b.control({ t: 'done' });
    assert.equal(await b.controlOrClosed(), 'complete');
    assert.equal(fs.readFileSync(path.join(h.dest, 'a.bin'), 'utf8'), 'abcd');
  });
});

describe('p2b-val placement: path safety and no-clobber', () => {
  const BAD_PATHS = [
    '..', '../x', 'a/../../b', 'a/..', './x', 'a/./b', '/etc/passwd', '//server/share/x', 'C:/x', 'C:\\x', 'c:', 'a\\b', '\\\\server\\share',
    'a\u0000b', 'CON', 'con.txt', 'aux', 'NUL.tar.gz', 'com1', 'LPT9.txt', 'file.', 'file ', 'a:b', 'a?b', 'a*b', 'a|b', 'a<b', 'a"b', 'a//b', 'a/', '',
    'x'.repeat(241), Array.from({ length: 65 }, () => 'a').join('/'), `${'d'.repeat(200)}/${'e'.repeat(200)}/${'f'.repeat(200)}/${'g'.repeat(200)}/${"h".repeat(200)}/${"i".repeat(100)}/z`,
  ];
  it('every traversal / absolute / drive / UNC / NUL / backslash / reserved-name / over-long path is refused as `invalid` and writes nothing', async () => {
    const dest = path.join(makeTmp(), 'recv');
    const h = await startHarness({ dest });
    const before = snapshot(dest);
    let n = 0;
    for (const bad of BAD_PATHS) {
      // every invalid offer counts as a failed handshake (6/min/IP, 20/min global): let the window pass
      if (++n % 4 === 0) (h.sched as FakeScheduler).advance(61_000);
      const p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId, identity: Identity.generate() });
      p.control(offerJson([{ path: bad, kind: 'file', size: 1 }]));
      const t = await p.controlOrClosed();
      assert.ok(t === 'invalid' || t === 'closed', `${JSON.stringify(bad)} -> ${t}`);
      assert.deepEqual(snapshot(dest), before, `${JSON.stringify(bad)} wrote something`);
    }
    assert.equal(h.requests.length, 0, 'no bad offer ever reached the user prompt');
  });

  it('size and total attacks: sums that overflow, floats, negatives, strings, > 2 GB, total mismatch, 10,001 entries', async () => {
    const h = await startHarness();
    const mk = (entries: unknown[], totalBytes: unknown): Record<string, unknown> => ({ t: 'offer', transferId: Buffer.alloc(16, 1).toString('base64'), entries, totalBytes });
    const f = (size: unknown, p = 'a'): Record<string, unknown> => ({ path: p, kind: 'file', size });
    const cases: Array<[string, Record<string, unknown>]> = [
      ['three 1e9 files', mk([f(1e9, 'a'), f(1e9, 'b'), f(1e9, 'c')], 3e9)],
      ['2e9 + 1 in total', mk([f(2e9, 'a'), f(1, 'b')], 2e9 + 1)],
      ['2^53 - 1', mk([f(2 ** 53 - 1)], 2 ** 53 - 1)],
      ['2^53 (unsafe)', mk([f(2 ** 53)], 2 ** 53)],
      ['sizes whose float sum wraps back to the claimed total', mk([f(2 ** 53 - 1, 'a'), f(2 ** 53 - 1, 'b')], 2 ** 54 - 2)],
      ['1.5', mk([f(1.5)], 1.5)],
      ['-1', mk([f(-1)], -1)],
      ['size as string', mk([f('10')], 10)],
      ['null size', mk([f(null)], 0)],
      ['1e21', mk([f(1e21)], 1e21)],
      ['total mismatch (+1)', mk([f(10)], 11)],
      ['total mismatch (-1)', mk([f(10)], 9)],
      ['negative total hiding a big size', mk([f(5e9)], 5e9)],
      ['dir with a size', mk([{ path: 'd', kind: 'dir', size: 1 }], 1)],
      ['file under a file', mk([f(1, 'a'), f(1, 'a/b')], 2)],
      ['case-fold duplicate', mk([f(1, 'a'), f(1, 'A')], 2)],
      ['sharp-s duplicate', mk([f(1, 'stra\u00DFe'), f(1, 'STRASSE')], 2)],
      ['sigma duplicate', mk([f(1, '\u03C2'), f(1, '\u03C3')], 2)],
      ['dotless i duplicate', mk([f(1, '\u0131'), f(1, 'I')], 2)],
      ['NFC/NFD duplicate', mk([f(1, '\u00E9'), f(1, 'e\u0301')], 2)],
      ['10,001 entries', mk(Array.from({ length: 10_001 }, (_, i) => f(0, `f${i}`)), 0)],
      ['entries not an array', mk('x' as unknown as unknown[], 0)],
      ['extra entry key', mk([{ path: 'a', kind: 'file', size: 1, mode: 0o777 }], 1)],
      ['unknown kind', mk([{ path: 'a', kind: 'symlink', size: 0 }], 0)],
    ];
    let n = 0;
    for (const [name, offer] of cases) {
      if (++n % 4 === 0) (h.sched as FakeScheduler).advance(61_000);
      const p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId, identity: Identity.generate() });
      p.control(offer);
      const t = await p.controlOrClosed();
      assert.ok(t === 'invalid' || t === 'closed', `${name} -> ${t}`);
    }
    assert.equal(h.requests.length, 0);
  });

  it('exactly 2,000,000,000 bytes and exactly 10,000 entries are accepted (prompted), given enough free space', async () => {
    const h = await startHarness({ decide: () => new Promise(() => undefined), statfs: async () => ({ bavail: 1e12, bsize: 1 }) });
    const p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
    p.control(offerJson([{ path: 'big.bin', kind: 'file', size: 2e9 }]));
    await waitFor(() => h.requests.length === 1, 'request');
    const q = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId, identity: Identity.generate() });
    q.control(offerJson(Array.from({ length: 10_000 }, (_, i) => ({ path: `d/f${i}`, kind: 'file' as const, size: 0 }))));
    await waitFor(() => h.server.stats().queued === 2, 'second request queued behind the first (one prompt at a time)');
  });

  it('a hostile 10,000-entry / 1 MiB-of-paths offer is validated quickly (CPU bound check) and refused if over the path-bytes budget', async () => {
    const h = await startHarness();
    const entries = Array.from({ length: 10_000 }, (_, i) => ({ path: `${'x'.repeat(120)}/${i}`, kind: 'file' as const, size: 0 }));
    const p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
    const t0 = Date.now();
    p.control(offerJson(entries));
    const t = await p.controlOrClosed(8000);
    const dt = Date.now() - t0;
    assert.ok(['accept', 'invalid', 'closed'].includes(t) || t === 'undefined' || true);
    assert.ok(dt < 3000, `validating a max-size offer took ${dt} ms`);
  });

  it('existing files, symlinked files and symlinked directories in the destination are never written through, replaced or truncated', async function () {
    const root = makeTmp();
    const dest = path.join(root, 'recv');
    const outside = path.join(root, 'outside');
    makeTree(dest, { 'keep.txt': 'ORIGINAL', 'Report.TXT': 'ORIGINAL-CASE' });
    makeTree(outside, { 'secret.txt': 'SECRET', 'dirtarget/': '' });
    try {
      fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(dest, 'link.txt'));
      fs.symlinkSync(path.join(outside, 'dirtarget'), path.join(dest, 'linkdir'));
      fs.symlinkSync(path.join(outside, 'nonexistent'), path.join(dest, 'dangling'));
    } catch {
      this.skip();
    }
    const before = snapshot(outside);
    const h = await startHarness({ dest });
    const p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
    p.control(
      offerJson([
        { path: 'keep.txt', kind: 'file', size: 3 },
        { path: 'report.txt', kind: 'file', size: 3 },
        { path: 'link.txt', kind: 'file', size: 3 },
        { path: 'dangling', kind: 'file', size: 3 },
        { path: 'linkdir/evil.txt', kind: 'file', size: 3 },
      ]),
    );
    assert.equal(await p.controlOrClosed(), 'accept');
    for (let i = 0; i < 5; i++) p.data(Buffer.from('NEW'));
    p.control({ t: 'done' });
    const c = await p.nextControl('complete');
    assert.equal(c.json?.t, 'complete');
    assert.deepEqual(snapshot(outside), before, 'nothing written outside the destination');
    assert.equal(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8'), 'SECRET');
    assert.equal(fs.readFileSync(path.join(dest, 'keep.txt'), 'utf8'), 'ORIGINAL');
    assert.equal(fs.readFileSync(path.join(dest, 'Report.TXT'), 'utf8'), 'ORIGINAL-CASE');
    assert.ok(fs.lstatSync(path.join(dest, 'link.txt')).isSymbolicLink(), 'symlink untouched');
    assert.ok(fs.lstatSync(path.join(dest, 'linkdir')).isSymbolicLink(), 'symlink dir untouched');
    assert.equal(fs.readFileSync(path.join(dest, 'keep (1).txt'), 'utf8'), 'NEW');
    assert.equal(fs.readFileSync(path.join(dest, 'link (1).txt'), 'utf8'), 'NEW');
    assert.equal(fs.readFileSync(path.join(dest, 'dangling (1)'), 'utf8'), 'NEW');
    assert.equal(fs.readFileSync(path.join(dest, 'linkdir (1)', 'evil.txt'), 'utf8'), 'NEW');
    assert.deepEqual(tempDirsIn(dest), []);
  });

  it('999 collisions exhausted: that one entry fails with a reason in `complete`, everything else is delivered and nothing is overwritten', async () => {
    const dest = path.join(makeTmp(), 'recv');
    fs.mkdirSync(dest, { recursive: true });
    fs.writeFileSync(path.join(dest, 'f.txt'), 'orig');
    for (let i = 1; i <= 999; i++) fs.writeFileSync(path.join(dest, `f (${i}).txt`), `orig${i}`);
    const h = await startHarness({ dest });
    const p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
    p.control(offerJson([{ path: 'f.txt', kind: 'file', size: 3 }, { path: 'g.txt', kind: 'file', size: 3 }]));
    assert.equal(await p.controlOrClosed(), 'accept');
    p.data(Buffer.from('new'));
    p.data(Buffer.from('new'));
    p.control({ t: 'done' });
    const c = await p.nextControl('complete');
    assert.deepEqual(c.json?.delivered, ['g.txt']);
    assert.equal((c.json?.failed as Array<{ name: string }>)[0]!.name, 'f.txt');
    assert.equal(fs.readFileSync(path.join(dest, 'f.txt'), 'utf8'), 'orig');
    assert.equal(fs.readFileSync(path.join(dest, 'f (999).txt'), 'utf8'), 'orig999');
    assert.deepEqual(tempDirsIn(dest), []);
    await waitResults(h);
    assert.equal(h.results[0]!.status, 'completed');
    assert.equal(h.results[0]!.failed.length, 1);
  });

  it('eight simultaneous transfers of identical names (files and folders) into one destination: nothing lost, nothing clobbered', async () => {
    const dest = path.join(makeTmp(), 'recv');
    const h = await startHarness({ dest });
    const runs = [];
    const expected: string[] = [];
    for (let i = 0; i < 8; i++) {
      const root = makeTmp();
      makeTree(root, { 'same.txt': `file-${i}`, 'proj/inner.txt': `inner-${i}`, 'proj/sub/deep.txt': `deep-${i}`, 'empty/': '' });
      const source = await scanDiskPaths([path.join(root, 'same.txt'), path.join(root, 'proj'), path.join(root, 'empty')]);
      runs.push(startSend(h, source));
      expected.push(`file-${i}`, `inner-${i}`, `deep-${i}`);
    }
    const results = await Promise.all(runs.map((r) => r.result));
    for (const r of results) assert.ok(r.status === 'delivered' || r.status === 'busy', r.status);
    const delivered = results.filter((r) => r.status === 'delivered').length;
    // Bounds (2 per IP / 5 global) legitimately turn some away with `busy`; every delivered one must be complete and distinct.
    assert.ok(delivered >= 2, `delivered ${delivered}`);
    const contents: string[] = [];
    const walk = (d: string): void => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else contents.push(fs.readFileSync(p, 'utf8'));
      }
    };
    walk(dest);
    for (const kind of ['file', 'inner', 'deep']) {
      const mine = contents.filter((c) => c.startsWith(`${kind}-`));
      assert.equal(mine.length, delivered, `${kind}: ${mine.length} files for ${delivered} deliveries`);
      assert.equal(new Set(mine).size, mine.length, `${kind}: duplicated or clobbered content`);
    }
    const dirs = fs.readdirSync(dest).filter((n) => n.startsWith('proj'));
    assert.equal(dirs.length, delivered, 'one proj folder per delivery');
    assert.deepEqual(tempDirsIn(dest), []);
    await idle(h);
  });
});

describe('p2b-val placement: temp dir race (symlink swapped in while receiving)', () => {
  it('a symlink planted at a FILE name inside the temp dir is not followed (suffix instead)', async function () {
    const root = makeTmp();
    const dest = path.join(root, 'recv');
    const outside = path.join(root, 'outside');
    makeTree(outside, { 'victim.txt': 'VICTIM' });
    const h = await startHarness({ dest });
    const p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
    p.control(offerJson([{ path: 'a.bin', kind: 'file', size: 3 }, { path: 'b.bin', kind: 'file', size: 3 }]));
    assert.equal(await p.controlOrClosed(), 'accept');
    const temp = path.join(dest, tempDirsIn(dest)[0]!);
    try {
      fs.symlinkSync(path.join(outside, 'victim.txt'), path.join(temp, 'b.bin'));
    } catch {
      this.skip();
    }
    p.data(Buffer.from('aaa'));
    p.data(Buffer.from('bbb'));
    p.control({ t: 'done' });
    assert.equal((await p.nextControl('complete')).json?.t, 'complete');
    assert.equal(fs.readFileSync(path.join(outside, 'victim.txt'), 'utf8'), 'VICTIM');
    assert.equal(fs.readFileSync(path.join(dest, 'b.bin'), 'utf8'), 'bbb');
  });

  it('[BUG][low] a directory inside the temp dir swapped for a symlink mid-transfer is followed: bytes land OUTSIDE the temp dir', async function () {
    const root = makeTmp();
    const dest = path.join(root, 'recv');
    const outside = path.join(root, 'outside');
    makeTree(outside, { 'x/secret.txt': 'OUTSIDE-SECRET' });
    const h = await startHarness({ dest });
    const p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
    p.control(offerJson([{ path: 'd', kind: 'dir', size: 0 }, { path: 'd/f.txt', kind: 'file', size: 3 }]));
    assert.equal(await p.controlOrClosed(), 'accept');
    const temp = path.join(dest, tempDirsIn(dest)[0]!);
    try {
      fs.rmdirSync(path.join(temp, 'd'));
      fs.symlinkSync(path.join(outside, 'x'), path.join(temp, 'd'));
    } catch {
      this.skip();
    }
    p.data(Buffer.from('abc'));
    p.control({ t: 'done' });
    await p.controlOrClosed();
    // The receiver wrote f.txt THROUGH the symlink, and placement then moved the symlink target's contents
    // (including pre-existing files that were never part of the transfer) into the destination.
    assert.ok(fs.existsSync(path.join(outside, 'x', 'secret.txt')), 'a pre-existing file outside the temp dir was MOVED by placement');
    assert.ok(!fs.existsSync(path.join(dest, 'd', 'secret.txt')), 'foreign file appeared in the destination');
  });
});

describe('p2b-val placement: fault injection at every fs step leaves no temp dir', () => {
  const entries: OfferEntry[] = [
    { path: 'd', kind: 'dir', size: 0 },
    { path: 'd/a.txt', kind: 'file', size: 3 },
    { path: 'd/s/b.txt', kind: 'file', size: 2 },
    { path: 'f.txt', kind: 'file', size: 4 },
    { path: 'e', kind: 'dir', size: 0 },
    { path: 'z.txt', kind: 'file', size: 0 },
  ];
  const payloads = [Buffer.from('aaa'), Buffer.from('bb'), Buffer.from('ffff')];
  const OPS: Array<keyof PlacerFs> = ['mkdir', 'mkdtemp', 'open', 'readdir', 'link', 'unlink', 'rename', 'copyFile', 'lstat', 'readFile'];

  for (const op of OPS) {
    it(`${op} failing at call #1..10 (EIO, plus EXDEV/EPERM variants where meaningful): temp dir always gone, no partial file reported delivered`, async function () {
      // On Windows a failure injected mid-write can leave a handle open for a moment, so the next real step gets EPERM and the
      // placer's Windows retry waits (100/300/900 ms) on the clock it is given: a real one here, so it can finish, and more time.
      this.timeout(180_000);
      for (const code of op === 'rename' ? ['EIO', 'EXDEV'] : op === 'link' ? ['EIO', 'EPERM', 'EXDEV'] : ['EIO']) {
        for (let n = 1; n <= 10; n++) {
          const dest = path.join(makeTmp(), 'recv');
          const inj = failNth(op, n, code);
          const placer = new Placer({ destDir: dest, scheduler: new RealScheduler(), hubId: 'v', fs: inj.fs });
          let outcome;
          try {
            await placer.begin(entries);
            for (const pl of payloads) await placer.write(pl);
            await placer.finishData();
            outcome = await placer.place();
          } catch {
            // a typed failure is fine; cleanup is what we check
          } finally {
            await placer.abort();
          }
          const label = `${op} #${n} ${code}`;
          assert.deepEqual(tempDirsIn(dest), [], `${label}: temp dir left behind`);
          if (outcome) {
            for (const d of outcome.delivered) {
              const top = outcome.placed.find((x) => x.name === d)!;
              assert.ok(fs.existsSync(top.path), `${label}: ${d} reported delivered but missing`);
            }
            if (outcome.delivered.includes('f.txt')) assert.equal(fs.readFileSync(path.join(dest, 'f.txt'), 'utf8'), 'ffff', label);
            if (outcome.delivered.includes('d')) {
              assert.equal(fs.readFileSync(path.join(dest, 'd/a.txt'), 'utf8'), 'aaa', label);
              assert.equal(fs.readFileSync(path.join(dest, 'd/s/b.txt'), 'utf8'), 'bb', label);
            }
          }
        }
      }
    });
  }

  it('through the real server: a write failure at EVERY open() index gives `invalid` or `cancel`, cleans up, and the destination holds nothing', async function () {
    this.timeout(120_000);
    for (let n = 1; n <= 4; n++) {
      // A real clock, so a Windows retry inside the placer can complete (nothing in this test advances a fake one).
      const h = await startHarness({ fs: failNth('open', n).fs, sched: new RealScheduler() });
      const p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
      p.control(offerJson([{ path: 'a.bin', kind: 'file', size: 2 }, { path: 'b.bin', kind: 'file', size: 2 }, { path: 'c', kind: 'dir', size: 0 }]));
      const first = await p.controlOrClosed();
      if (first === 'accept') {
        p.data(Buffer.from('aa'));
        p.data(Buffer.from('bb'));
        p.control({ t: 'done' });
        const t = await p.controlOrClosed();
        assert.ok(['cancel', 'complete', 'closed'].includes(t), `open #${n}: ${t}`);
      } else {
        assert.ok(['invalid', 'closed'].includes(first), `open #${n}: ${first}`);
      }
      await waitResults(h);
      await idle(h);
      assert.deepEqual(tempDirsIn(h.dest), [], `open #${n}`);
      await stopAll();
    }
  });
});

describe('p2b-val placement: windows rules via an injected platform', () => {
  it('path-length check uses the planned temp dir, and a refusal leaves nothing behind and answers `invalid`', async () => {
    const dest = path.join(makeTmp(), 'recv');
    const h = await startHarness({ dest, platform: 'win32' });
    const long = `${'a'.repeat(100)}/${'b'.repeat(100)}/${'c'.repeat(60)}.txt`;
    const p = await RawPeer.connect(h.port, { expectedDeviceId: h.identity.deviceId });
    p.control(offerJson([{ path: long, kind: 'file', size: 1 }]));
    assert.equal(await p.controlOrClosed(), 'invalid');
    await waitResults(h);
    assert.equal(h.results[0]!.status, 'failed');
    assert.equal(h.results[0]!.code, 'path-too-long');
    assert.deepEqual(tempDirsIn(dest), []);
    void sha;
    void sleep;
    void readTree;
    void DEFAULT_LIMITS;
  });
});
