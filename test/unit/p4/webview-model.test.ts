import assert from 'node:assert/strict';
import fc from 'fast-check';
import { describe, it } from 'mocha';
import { walkRoot, type EntryLike, type FileLike } from '../../../src/webview/dnd';
import { DroppedSelection } from '../../../src/webview/selection';
import { UiScheduler, type TimerApi } from '../../../src/webview/timers';
import { withLimits } from '../../../src/core/limits';

class F implements FileLike {
  constructor(readonly size: number) {}
}
const fileE = (name: string, size: number, fail = false): EntryLike => ({ isFile: true, isDirectory: false, name, file: (ok, err) => (fail ? err(new Error('nope')) : ok(new F(size))) });
/** readEntries returns `batch` entries at a time, then an empty array (the browser's behaviour). */
const dirE = (name: string, children: EntryLike[], batch = 100, failRead = false): EntryLike => ({
  isFile: false,
  isDirectory: true,
  name,
  createReader: () => {
    let at = 0;
    return {
      readEntries: (ok, err) => {
        if (failRead) return err(new Error('denied'));
        const out = children.slice(at, at + batch);
        at += batch;
        queueMicrotask(() => ok(out));
      },
    };
  },
});

describe('p4 dropped-folder walking (webkitGetAsEntry)', () => {
  it('a single file', async () => {
    const w = await walkRoot<F>(fileE('a.txt', 5));
    assert.deepEqual(w.entries.map((e) => [e.segments.join('/'), e.kind, e.size]), [['a.txt', 'file', 5]]);
    assert.equal(w.size, 5);
    assert.equal(w.kind, 'file');
  });

  it('a nested folder: relative paths with "/", empty folders kept, sizes summed', async () => {
    const root = dirE('proj', [fileE('a.txt', 10), dirE('sub', [fileE('b.bin', 20), dirE('deeper', [])]), dirE('empty', []), fileE('z', 0)]);
    const w = await walkRoot<F>(root);
    assert.deepEqual(w.entries.map((e) => `${e.kind}:${e.segments.join('/')}`), [
      'dir:proj',
      'file:proj/a.txt',
      'dir:proj/sub',
      'file:proj/sub/b.bin',
      'dir:proj/sub/deeper',
      'dir:proj/empty',
      'file:proj/z',
    ]);
    assert.equal(w.size, 30);
    assert.equal(w.kind, 'dir');
    assert.equal(w.overLimit, null);
  });

  it('readEntries is called until it returns empty (the browser returns at most ~100 per call)', async () => {
    const kids = Array.from({ length: 250 }, (_, i) => fileE(`f${i}`, 1));
    const w = await walkRoot<F>(dirE('big', kids, 100));
    assert.equal(w.entries.filter((e) => e.kind === 'file').length, 250);
    assert.deepEqual(w.entries.filter((e) => e.kind === 'file').map((e) => e.segments[1]), kids.map((k) => k.name), 'listing order is kept');
  });

  it('unreadable files and folders are counted, not fatal', async () => {
    const w = await walkRoot<F>(dirE('d', [fileE('ok', 3), fileE('bad', 3, true), dirE('locked', [], 100, true)]));
    assert.equal(w.unreadable, 2);
    assert.deepEqual(w.entries.map((e) => e.segments.join('/')), ['d', 'd/ok', 'd/locked']);
    const single = await walkRoot<F>(fileE('x', 1, true));
    assert.equal(single.unreadable, 1);
    assert.equal(single.entries.length, 0);
  });

  it('stops early beyond the entry limit', async () => {
    const limits = withLimits({ offer: { maxEntries: 50 } });
    const kids = Array.from({ length: 500 }, (_, i) => fileE(`f${i}`, 1));
    const w = await walkRoot<F>(dirE('big', kids), limits);
    assert.equal(w.overLimit, 'count');
    assert.ok(w.entries.length <= 120, `stopped early (${w.entries.length})`);
  });

  it('stops early beyond the size limit', async () => {
    const limits = withLimits({ offer: { maxTotalBytes: 100 } });
    const w = await walkRoot<F>(dirE('big', [fileE('a', 60), fileE('b', 60), dirE('s', [fileE('c', 60)])]), limits);
    assert.equal(w.overLimit, 'size');
  });

  it('property: the walk lists every file exactly once with the right path, for random trees', async () => {
    type Node = { name: string; size?: number; kids?: Node[] };
    const node: fc.Arbitrary<Node> = fc.letrec<{ n: Node }>((tie) => ({
      n: fc.oneof(
        { depthSize: 'small' },
        fc.record({ name: fc.stringMatching(/^[a-z]{1,4}$/), size: fc.integer({ min: 0, max: 99 }) }),
        fc.record({ name: fc.stringMatching(/^[a-z]{1,4}$/), kids: fc.array(tie('n'), { maxLength: 4 }) }),
      ),
    })).n;
    const toEntry = (n: Node): EntryLike => (n.kids ? dirE(n.name, n.kids.map(toEntry), 3) : fileE(n.name, n.size ?? 0));
    const files = (n: Node, prefix: string[]): Array<[string, number]> => (n.kids ? n.kids.flatMap((k) => files(k, [...prefix, n.name])) : [[[...prefix, n.name].join('/'), n.size ?? 0]]);
    await fc.assert(
      fc.asyncProperty(node, async (n) => {
        const w = await walkRoot<F>(toEntry(n));
        const got = w.entries.filter((e) => e.kind === 'file').map((e) => [e.segments.join('/'), e.size] as [string, number]);
        const want = n.kids ? n.kids.flatMap((k) => files(k, [n.name])) : files(n, []);
        assert.deepEqual(got, want);
        assert.equal(w.size, want.reduce((s, x) => s + x[1], 0));
      }),
      { numRuns: 100 },
    );
  });
});

describe('p4 dropped selection', () => {
  const rootOf = async (e: EntryLike) => walkRoot<F>(e);

  it('stages items with sizes, removes by index, and reports totals', async () => {
    const sel = new DroppedSelection<F>();
    assert.equal(sel.isEmpty, true);
    sel.add([await rootOf(fileE('a.txt', 10)), await rootOf(dirE('d', [fileE('x', 5), fileE('y', 6)]))]);
    assert.deepEqual(sel.top().map((t) => [t.name, t.kind, t.size]), [['a.txt', 'file', 10], ['d', 'dir', 11]]);
    assert.equal(sel.totalBytes, 21);
    assert.equal(sel.entryCount, 4);
    sel.remove(0);
    assert.deepEqual(sel.top().map((t) => t.name), ['d']);
    sel.remove(9);
    sel.remove(-1);
    assert.equal(sel.top().length, 1);
    sel.clear();
    assert.equal(sel.isEmpty, true);
  });

  it('toItems has names, kinds and sizes only: no File objects, in offer order', async () => {
    const sel = new DroppedSelection<F>();
    sel.add([await rootOf(dirE('d', [fileE('x', 5)])), await rootOf(fileE('z', 0))]);
    assert.deepEqual(sel.toItems(), [
      { segments: ['d'], kind: 'dir', size: 0 },
      { segments: ['d', 'x'], kind: 'file', size: 5 },
      { segments: ['z'], kind: 'file', size: 0 },
    ]);
    assert.ok(!JSON.stringify(sel.toItems()).includes('"file":'));
    assert.equal(sel.entries()[1]!.file instanceof F, true, 'the File objects stay in entries()');
  });

  it('the 2 GB / 10,000 limits are checked locally for instant feedback', async () => {
    const sel = new DroppedSelection<F>();
    sel.add([await rootOf(fileE('a', 1_500_000_000))]);
    assert.equal(sel.overLimit, null);
    sel.add([await rootOf(fileE('b', 600_000_000))]);
    assert.equal(sel.overLimit, 'size');
    sel.remove(1);
    assert.equal(sel.overLimit, null);
    const many = new DroppedSelection<F>(withLimits({ offer: { maxEntries: 5 } }));
    many.add([await rootOf(dirE('d', Array.from({ length: 6 }, (_, i) => fileE(`f${i}`, 1))))]);
    assert.equal(many.overLimit, 'count');
  });

  it('a root that hit a limit while walking keeps the selection over limit until it is removed', async () => {
    const limits = withLimits({ offer: { maxTotalBytes: 100 } });
    const sel = new DroppedSelection<F>(limits);
    sel.add([await walkRoot<F>(dirE('big', [fileE('a', 60), fileE('b', 60)]), limits)]);
    assert.equal(sel.overLimit, 'size');
    sel.remove(0);
    assert.equal(sel.overLimit, null);
  });

  it('add returns the number of unreadable files and skips roots with nothing in them', async () => {
    const sel = new DroppedSelection<F>();
    const n = sel.add([await rootOf(fileE('bad', 1, true)), await rootOf(fileE('ok', 1))]);
    assert.equal(n, 1);
    assert.equal(sel.top().length, 1);
  });
});

describe('p4 webview scheduler (the only timer user in webview/)', () => {
  function fake() {
    const live = new Map<number, () => void>();
    let n = 0;
    const api: TimerApi = { set: (fn) => (live.set(++n, fn), n), clear: (h) => void live.delete(h as number) };
    return { api, live, fire: () => { const fns = [...live.values()]; live.clear(); fns.forEach((f) => f()); } };
  }

  it('runs a one-shot once', () => {
    const { api, fire, live } = fake();
    const s = new UiScheduler(api);
    let c = 0;
    s.after(10, () => c++);
    assert.equal(s.pending, 1);
    fire();
    assert.equal(c, 1);
    assert.equal(s.pending, 0);
    assert.equal(live.size, 0);
  });

  it('hiding cancels every timer and refuses new ones until shown again', () => {
    const { api, live } = fake();
    const s = new UiScheduler(api);
    s.after(10, () => undefined);
    s.after(20, () => undefined);
    s.setPaused(true);
    assert.equal(s.pending, 0);
    assert.equal(live.size, 0, 'the underlying timers are cleared');
    assert.equal(s.after(10, () => undefined), undefined);
    assert.equal(live.size, 0);
    s.setPaused(false);
    assert.ok(s.after(10, () => undefined));
    assert.equal(live.size, 1);
  });

  it('cancel() works once', () => {
    const { api, live } = fake();
    const s = new UiScheduler(api);
    const t = s.after(10, () => undefined)!;
    t.cancel();
    t.cancel();
    assert.equal(live.size, 0);
  });
});
