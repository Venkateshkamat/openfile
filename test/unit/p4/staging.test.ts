import assert from 'node:assert/strict';
import { describe, it } from 'mocha';
import type { ScanResult } from '../../../src/core/engine/types';
import { DiskStaging, PER_ITEM_SCAN_MAX } from '../../../src/host/staging';

type Fs = Record<string, { name: string; kind: 'file' | 'dir'; size: number; entries?: number }>;

function scanner(fs: Fs, opts: { limit?: number; fail?: string } = {}) {
  const calls: string[][] = [];
  return {
    calls,
    scanPaths: async (paths: string[]): Promise<ScanResult> => {
      calls.push([...paths]);
      if (opts.fail && paths.includes(opts.fail)) return { ok: false, code: 'source', error: 'Could not read that.' };
      const items = paths.map((p) => fs[p]!);
      const total = items.reduce((n, i) => n + i.size, 0);
      const entries = items.reduce((n, i) => n + (i.entries ?? 1), 0);
      if (total > (opts.limit ?? 2_000_000_000)) return { ok: true, itemCount: 0, entryCount: 0, totalBytes: opts.limit ?? 2_000_000_000, topLevel: [], skipped: { symlinks: 0, special: 0 }, overLimit: 'size' };
      return { ok: true, itemCount: items.length, entryCount: entries, totalBytes: total, topLevel: items.map((i) => ({ name: i.name, kind: i.kind, size: i.size })), skipped: { symlinks: 1, special: 0 }, overLimit: null };
    },
  };
}

const FS: Fs = {
  '/a/one.txt': { name: 'one.txt', kind: 'file', size: 10 },
  '/a/two': { name: 'two', kind: 'dir', size: 500, entries: 4 },
  '/a/three.bin': { name: 'three.bin', kind: 'file', size: 7 },
  '/a/huge.iso': { name: 'huge.iso', kind: 'file', size: 3_000_000_000 },
};

describe('p4 disk staging (the host holds the paths)', () => {
  it('stages paths and exposes only names, sizes and counts in the view', async () => {
    const st = new DiskStaging(scanner(FS));
    const r = await st.add(['/a/one.txt', '/a/two']);
    assert.ok(r.ok);
    assert.equal(r.view?.kind, 'disk');
    assert.deepEqual(r.view?.items, [{ name: 'one.txt', kind: 'file', size: 10 }, { name: 'two', kind: 'dir', size: 500 }]);
    assert.equal(r.view?.totalBytes, 510);
    assert.equal(r.view?.entryCount, 5);
    assert.equal(r.view?.canRemove, true);
    assert.equal(r.view?.skipped.symlinks, 1);
    assert.ok(!JSON.stringify(r.view).includes('/a/'), 'no path in the view');
    assert.deepEqual([...st.stagedPaths], ['/a/one.txt', '/a/two']);
  });

  it('adding merges and dedupes; the rescan covers everything', async () => {
    const sc = scanner(FS);
    const st = new DiskStaging(sc);
    await st.add(['/a/one.txt']);
    const r = await st.add(['/a/one.txt', '/a/three.bin']);
    assert.ok(r.ok);
    assert.deepEqual([...st.stagedPaths], ['/a/one.txt', '/a/three.bin']);
    assert.equal(r.view?.itemCount, 2);
    assert.equal(r.view?.totalBytes, 17);
  });

  it('remove drops exactly that path (by item index) and clears when empty', async () => {
    const st = new DiskStaging(scanner(FS));
    await st.add(['/a/one.txt', '/a/two', '/a/three.bin']);
    const r = await st.remove(1);
    assert.ok(r.ok);
    assert.deepEqual([...st.stagedPaths], ['/a/one.txt', '/a/three.bin']);
    assert.deepEqual(r.view?.items.map((i) => i.name), ['one.txt', 'three.bin']);
    await st.remove(0);
    const last = await st.remove(0);
    assert.ok(last.ok && last.view === null);
    assert.equal(st.isEmpty, true);
    assert.equal(st.view, null);
  });

  it('remove ignores out-of-range indexes', async () => {
    const st = new DiskStaging(scanner(FS));
    await st.add(['/a/one.txt']);
    for (const i of [-1, 5, 1.5, Number.NaN]) {
      const r = await st.remove(i);
      assert.ok(r.ok);
    }
    assert.equal(st.stagedPaths.length, 1);
  });

  it('an over-limit selection is reported, and the offending item can still be removed', async () => {
    const st = new DiskStaging(scanner(FS));
    const r = await st.add(['/a/one.txt', '/a/huge.iso']);
    assert.ok(r.ok);
    assert.equal(r.view?.overLimit, 'size');
    assert.equal(r.view?.canRemove, true);
    assert.equal(r.view?.items.length, 2);
    const fixed = await st.remove(1);
    assert.ok(fixed.ok);
    assert.equal(fixed.view?.overLimit, null);
  });

  it('a failing scan leaves the previous selection untouched and reports the engine sentence', async () => {
    const st = new DiskStaging(scanner({ ...FS, '/bad': { name: 'bad', kind: 'file', size: 1 } }, { fail: '/bad' }));
    await st.add(['/a/one.txt']);
    const r = await st.add(['/bad']);
    assert.deepEqual(r, { ok: false, error: 'Could not read that.' });
    assert.deepEqual([...st.stagedPaths], ['/a/one.txt']);
  });

  it('large selections use the combined scan only (no per-item removal)', async () => {
    const big: Fs = {};
    const paths: string[] = [];
    for (let i = 0; i < PER_ITEM_SCAN_MAX + 5; i++) {
      big[`/p/${i}`] = { name: `f${i}`, kind: 'file', size: 1 };
      paths.push(`/p/${i}`);
    }
    const sc = scanner(big);
    const st = new DiskStaging(sc);
    const r = await st.add(paths);
    assert.ok(r.ok);
    assert.equal(r.view?.canRemove, false);
    assert.equal(sc.calls.length, 1, 'one scan');
    assert.equal(r.view?.itemCount, paths.length);
  });

  it('clear forgets everything; concurrent adds are serialized', async () => {
    const st = new DiskStaging(scanner(FS));
    await Promise.all([st.add(['/a/one.txt']), st.add(['/a/three.bin']), st.add(['/a/two'])]);
    assert.equal(st.stagedPaths.length, 3);
    assert.deepEqual(st.clear(), { ok: true, view: null });
    assert.equal(st.stagedPaths.length, 0);
  });
});
