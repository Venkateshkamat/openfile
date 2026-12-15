import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'mocha';
import {
  StateStore,
  StoreError,
  validateState,
  type HistoryEntry,
  type StoreFs,
} from '../../../src/core/store';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openfile-store-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const file = (): string => path.join(dir, 'state.json');
const id = (n: number): string => n.toString(16).padStart(32, '0');
const pin = (n: number) => ({ id: id(n), name: `Dev${n}`, host: `host${n}`, editor: 'VS Code', firstSeen: n, lastSeen: n + 1 });
const hist = (n: number, over: Partial<HistoryEntry> = {}): HistoryEntry => ({
  id: `h${n}`,
  direction: 'received',
  at: 1_700_000_000_000 + n,
  peerId: id(n),
  peerName: `Peer${n}`,
  peerHost: `host${n}`,
  items: 2,
  bytes: 1234,
  names: ['a.txt', 'b.txt'],
  status: 'completed',
  paths: ['/home/u/Downloads/a.txt'],
  ...over,
});
const leftovers = (): string[] => fs.readdirSync(dir).filter((f) => f.includes('.tmp'));
const mk = (over: { fs?: StoreFs; now?: () => number } = {}) => new StateStore({ dir, ...over });

describe('p2a store: load', () => {
  it('a missing file starts fresh (status created) and writes nothing until the first change', async () => {
    const s = mk();
    const r = await s.load();
    assert.equal(r.status, 'created');
    assert.deepEqual(r.warnings, []);
    assert.equal(fs.existsSync(file()), false);
    assert.deepEqual(s.get(), { v: 1, name: null, firstRunShown: false, keyStore: null, pinned: [], history: [] });
  });

  it('creates the directory if needed', async () => {
    dir = path.join(dir, 'a', 'b');
    const s = mk();
    await s.load();
    await s.setName('Sam');
    assert.equal(fs.existsSync(file()), true);
  });

  it('round-trips every field through a new instance', async () => {
    const a = mk();
    await a.load();
    await a.setName('Sam');
    await a.setFirstRunShown();
    await a.setKeyStore('file');
    await a.setPinned([pin(1), pin(2)]);
    await a.addHistory(hist(1));
    const b = mk();
    const r = await b.load();
    assert.equal(r.status, 'ok');
    assert.equal(b.name, 'Sam');
    assert.equal(b.firstRunShown, true);
    assert.equal(b.keyStore, 'file');
    assert.deepEqual(b.pinned, [pin(1), pin(2)]);
    assert.deepEqual(b.history, [hist(1)]);
    assert.deepEqual(b.getHistoryEntry('h1'), hist(1));
    assert.equal(b.getHistoryEntry('nope'), undefined);
  });

  it('the file is private (0600) JSON with a version field', async function () {
    const s = mk();
    await s.load();
    await s.setName('Sam');
    const parsed = JSON.parse(fs.readFileSync(file(), 'utf8')) as { v: number };
    assert.equal(parsed.v, 1);
    if (process.platform !== 'win32') assert.equal(fs.statSync(file()).mode & 0o777, 0o600);
  });

  it('use before load() throws', () => {
    assert.throws(() => mk().name, /load/);
  });

  it('an unreadable (non-ENOENT) state.json is an io error and is left alone', async () => {
    fs.mkdirSync(file()); // a directory where the file should be
    const s = mk();
    await assert.rejects(s.load(), (e: unknown) => e instanceof StoreError && e.code === 'io');
    assert.equal(fs.statSync(file()).isDirectory(), true);
  });
});

describe('p2a store: corrupt and invalid files', () => {
  it('Windows: the unusable original is renamed onto its backup, not unlinked (an unlinked name stays delete-pending there)', async () => {
    fs.writeFileSync(file(), '{ not json');
    // Model Windows: once state.json has been unlinked, nothing can be renamed onto that name (it is delete-pending).
    let pending = false;
    const calls: string[] = [];
    const winFs: StoreFs = {
      ...(fsp as unknown as StoreFs),
      unlink: (async (p: string) => {
        calls.push(`unlink ${path.basename(p)}`);
        if (p === file()) pending = true;
        return fsp.unlink(p);
      }) as StoreFs['unlink'],
      rename: (async (from: string, to: string) => {
        calls.push(`rename ${path.basename(from)} -> ${path.basename(to)}`);
        if (pending && to === file()) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
        return fsp.rename(from, to);
      }) as StoreFs['rename'],
    };
    const s = new StateStore({ dir, fs: winFs, now: () => 1234, platform: 'win32' });
    const r = await s.load();
    assert.equal(r.status, 'recovered');
    assert.equal(r.backupPath, `${file()}.corrupt-1234`);
    assert.equal(fs.readFileSync(r.backupPath!, 'utf8'), '{ not json');
    assert.equal(fs.existsSync(file()), false, 'original moved away');
    assert.ok(calls.includes('rename state.json -> state.json.corrupt-1234'), calls.join(', '));
    assert.ok(!calls.includes('unlink state.json'), calls.join(', '));
    await s.setName('New'); // would be refused (and retried on a timer) if the name were delete-pending
    assert.equal(JSON.parse(fs.readFileSync(file(), 'utf8')).name, 'New');
  });

  it('invalid JSON -> backed up as state.json.corrupt-<ts>, fresh state, warning', async () => {
    fs.writeFileSync(file(), '{ not json');
    const s = mk({ now: () => 1234 });
    const r = await s.load();
    assert.equal(r.status, 'recovered');
    assert.equal(r.backupPath, `${file()}.corrupt-1234`);
    assert.equal(fs.readFileSync(r.backupPath!, 'utf8'), '{ not json');
    assert.equal(fs.existsSync(file()), false, 'original moved away');
    assert.equal(r.warnings.length, 1);
    assert.equal(s.name, null);
    await s.setName('New');
    assert.equal(JSON.parse(fs.readFileSync(file(), 'utf8')).name, 'New');
    assert.equal(fs.readFileSync(r.backupPath!, 'utf8'), '{ not json', 'backup is not touched by later saves');
  });

  it('wrong root shapes and unknown versions are recovered', async () => {
    for (const [i, text] of ['[]', 'null', '"x"', '42', '{}', '{"v":2,"name":"future"}', '{"v":"1"}'].entries()) {
      fs.writeFileSync(file(), text);
      const s = mk({ now: () => 5000 + i });
      const r = await s.load();
      assert.equal(r.status, 'recovered', text);
      assert.equal(fs.readFileSync(r.backupPath!, 'utf8'), text);
    }
  });

  it('a second corrupt file in the same millisecond gets a distinct backup name', async () => {
    fs.writeFileSync(file(), 'x1');
    const r1 = await mk({ now: () => 7 }).load();
    fs.writeFileSync(file(), 'x2');
    const r2 = await mk({ now: () => 7 }).load();
    assert.notEqual(r1.backupPath, r2.backupPath);
    assert.equal(fs.readFileSync(r1.backupPath!, 'utf8'), 'x1');
    assert.equal(fs.readFileSync(r2.backupPath!, 'utf8'), 'x2');
  });

  it('invalid entries are dropped individually: status repaired, original copied to a backup, valid data kept', async () => {
    const good = pin(1);
    fs.writeFileSync(
      file(),
      JSON.stringify({
        v: 1,
        name: 'Sam',
        firstRunShown: true,
        keyStore: 'secret',
        pinned: [good, { id: 'short', name: 'x', host: 'y', editor: 'z', firstSeen: 1, lastSeen: 1 }, { ...pin(2), name: '' }, 'junk', { ...good }],
        history: [hist(1), { id: 'bad' }, hist(2, { status: 'weird' as never })],
      }),
    );
    const s = mk({ now: () => 99 });
    const r = await s.load();
    assert.equal(r.status, 'repaired');
    assert.ok(r.backupPath && fs.existsSync(r.backupPath));
    assert.ok(fs.existsSync(file()), 'original stays (copy, not move)');
    assert.equal(r.warnings.length, 2);
    assert.equal(s.name, 'Sam');
    assert.equal(s.keyStore, 'secret');
    assert.deepEqual(s.pinned, [good]);
    assert.deepEqual(s.history.map((h) => h.id), ['h1']);
  });

  it('bad scalar fields fall back to defaults with warnings', () => {
    const v = validateState({ v: 1, name: 5, firstRunShown: 'yes', keyStore: 'cloud', pinned: 'no', history: {} })!;
    assert.equal(v.state.name, null);
    assert.equal(v.state.firstRunShown, false);
    assert.equal(v.state.keyStore, null);
    assert.deepEqual(v.state.pinned, []);
    assert.deepEqual(v.state.history, []);
    assert.equal(v.warnings.length, 5);
  });

  it('names are sanitized on load; control and bidi characters are removed', () => {
    const v = validateState({ v: 1, name: '  Sam‮\u0007  ' })!;
    assert.equal(v.state.name, 'Sam');
    assert.deepEqual(v.warnings, []);
    assert.equal(validateState({ v: 1, name: '​' })!.state.name, null);
  });

  it('more than 20 history entries is not corruption: the newest 20 are kept silently', async () => {
    const entries = Array.from({ length: 30 }, (_, i) => hist(i));
    fs.writeFileSync(file(), JSON.stringify({ v: 1, name: 'Sam', firstRunShown: false, keyStore: null, pinned: [], history: entries }));
    const s = mk();
    const r = await s.load();
    assert.equal(r.status, 'ok');
    assert.equal(s.history.length, 20);
    assert.equal(s.history[0]!.id, 'h0');
  });

  it('unknown top-level fields are dropped on save, and duplicate pinned ids are collapsed', async () => {
    fs.writeFileSync(file(), JSON.stringify({ v: 1, extra: 1, pinned: [pin(1), pin(1)] }));
    const s = mk();
    assert.equal((await s.load()).status, 'repaired');
    await s.setFirstRunShown();
    const saved = JSON.parse(fs.readFileSync(file(), 'utf8')) as Record<string, unknown>;
    assert.equal('extra' in saved, false);
    assert.equal((saved.pinned as unknown[]).length, 1);
  });
});

describe('p2a store: mutations and history', () => {
  it('history is capped at 20, newest first, and re-adding an id replaces it', async () => {
    const s = mk();
    await s.load();
    for (let i = 0; i < 25; i++) await s.addHistory(hist(i));
    assert.equal(s.history.length, 20);
    assert.equal(s.history[0]!.id, 'h24');
    assert.equal(s.history[19]!.id, 'h5');
    await s.addHistory(hist(10, { status: 'failed', detail: 'oops' }));
    assert.equal(s.history.length, 20);
    assert.equal(s.history[0]!.id, 'h10');
    assert.equal(s.history[0]!.status, 'failed');
    assert.equal(s.history.filter((h) => h.id === 'h10').length, 1);
    await s.clearHistory();
    assert.deepEqual(s.history, []);
  });

  it('rejects invalid input without changing state', async () => {
    const s = mk();
    await s.load();
    await s.setName('Sam');
    await assert.rejects(s.setName('​'), (e: unknown) => e instanceof StoreError && e.code === 'invalid');
    assert.equal(s.name, 'Sam');
    await assert.rejects(s.addHistory({ ...hist(1), id: '../x' }), StoreError);
    await assert.rejects(s.setPinned([pin(1), pin(1)]), StoreError);
    await assert.rejects(s.setPinned([{ ...pin(1), id: 'nope' }]), StoreError);
    assert.deepEqual(s.pinned, []);
    await s.setName(null);
    assert.equal(s.name, null);
  });

  it('get() and the getters return copies', async () => {
    const s = mk();
    await s.load();
    await s.setPinned([pin(1)]);
    s.get().pinned[0]!.name = 'hacked';
    s.pinned[0]!.name = 'hacked';
    assert.equal(s.pinned[0]!.name, 'Dev1');
  });

  it('the history entry with a missing peer host or paths still validates (optional fields)', async () => {
    const s = mk();
    await s.load();
    const e: HistoryEntry = { ...hist(1), peerHost: '', paths: undefined, direction: 'sent', peerId: '' };
    delete (e as { paths?: unknown }).paths;
    await s.addHistory(e);
    assert.equal(s.history[0]!.direction, 'sent');
  });
});

describe('p2a store: atomic, serialized writes (spec section 3.5)', () => {
  it('writes through a temp file and a rename; no temp files remain', async () => {
    const calls: string[] = [];
    const rec: StoreFs = {
      ...fsp,
      writeFile: ((p: string, ...rest: unknown[]) => {
        calls.push(`write ${path.basename(p)}`);
        return (fsp.writeFile as (...a: unknown[]) => Promise<void>)(p, ...rest);
      }) as StoreFs['writeFile'],
      rename: ((a: string, b: string) => {
        calls.push(`rename ${path.basename(a).replace(/-.*/, '')} -> ${path.basename(b)}`);
        return fsp.rename(a, b);
      }) as StoreFs['rename'],
    };
    const s = mk({ fs: rec });
    await s.load();
    await s.setName('Sam');
    assert.equal(calls.length, 2);
    assert.match(calls[0]!, /^write state\.json\.tmp-/);
    assert.equal(calls[1], 'rename state.json.tmp -> state.json');
    assert.deepEqual(leftovers(), []);
  });

  it('a failed rename leaves the previous file intact, removes the temp file, rejects, and the next write includes both changes', async () => {
    let fail = false;
    const flaky: StoreFs = {
      ...fsp,
      rename: ((a: string, b: string) => (fail ? Promise.reject(Object.assign(new Error('EIO'), { code: 'EIO' })) : fsp.rename(a, b))) as StoreFs['rename'],
    };
    const s = mk({ fs: flaky });
    await s.load();
    await s.setName('Before');
    const before = fs.readFileSync(file(), 'utf8');
    fail = true;
    await assert.rejects(s.setFirstRunShown(), (e: unknown) => e instanceof StoreError && e.code === 'io');
    assert.equal(fs.readFileSync(file(), 'utf8'), before, 'old content untouched');
    assert.deepEqual(leftovers(), []);
    assert.equal(s.firstRunShown, true, 'the change stays in memory');
    fail = false;
    await s.setName('After');
    const saved = JSON.parse(fs.readFileSync(file(), 'utf8')) as { name: string; firstRunShown: boolean };
    assert.equal(saved.name, 'After');
    assert.equal(saved.firstRunShown, true);
  });

  it('a crash while writing the temp file (partial data) never damages state.json', async () => {
    let crash = false;
    const crashing: StoreFs = {
      ...fsp,
      writeFile: (async (p: string, data: string, o: unknown) => {
        if (crash) {
          await fsp.writeFile(p, String(data).slice(0, 10), o as never); // torn write
          throw new Error('power cut');
        }
        return fsp.writeFile(p, data, o as never);
      }) as StoreFs['writeFile'],
    };
    const s = mk({ fs: crashing });
    await s.load();
    await s.setName('Safe');
    crash = true;
    await assert.rejects(s.setName('Unsafe'));
    const reread = mk();
    await reread.load();
    assert.equal(reread.name, 'Safe');
    assert.deepEqual(leftovers(), []);
  });

  it('never runs two writes or renames at once, and coalesces a burst of mutations', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    let renames = 0;
    const slow: StoreFs = {
      ...fsp,
      writeFile: (async (p: string, d: string, o: unknown) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setImmediate(r));
        await fsp.writeFile(p, d, o as never);
        inFlight--;
      }) as StoreFs['writeFile'],
      rename: (async (a: string, b: string) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        renames++;
        await new Promise((r) => setImmediate(r));
        await fsp.rename(a, b);
        inFlight--;
      }) as StoreFs['rename'],
    };
    const s = mk({ fs: slow });
    await s.load();
    const ps: Promise<void>[] = [];
    for (let i = 0; i < 30; i++) ps.push(s.addHistory(hist(i)));
    ps.push(s.setName('Burst'));
    await Promise.all(ps);
    assert.equal(maxInFlight, 1);
    assert.ok(renames < 31, `expected coalescing, got ${renames} renames`);
    await s.flush();
    const r = mk();
    await r.load();
    assert.equal(r.name, 'Burst');
    assert.equal(r.history.length, 20);
    assert.equal(r.history[0]!.id, 'h29', 'the last mutation made it to disk');
    assert.deepEqual(leftovers(), []);
  });

  it('a mutation that arrives while a write is in flight is written by the same drain', async () => {
    const s = mk();
    await s.load();
    const first = s.setName('One');
    const second = s.setFirstRunShown();
    await Promise.all([first, second]);
    const saved = JSON.parse(fs.readFileSync(file(), 'utf8')) as { name: string; firstRunShown: boolean };
    assert.equal(saved.name, 'One');
    assert.equal(saved.firstRunShown, true);
  });

  it('flush() resolves immediately when idle', async () => {
    const s = mk();
    await s.load();
    await s.flush();
  });
});
