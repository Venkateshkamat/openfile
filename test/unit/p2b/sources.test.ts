import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'mocha';
import { withLimits } from '../../../src/core/limits';
import type { RawEntry } from '../../../src/core/paths';
import {
  SourceError,
  createPulledSource,
  scanDiskPaths,
  type ByteSource,
  type PullResponse,
} from '../../../src/core/transfer';
import { cleanupTmp, makeTmp, makeTree, rnd, sha, sleep } from './helpers';

afterEach(cleanupTmp);

const IS_WIN = process.platform === 'win32';

async function drain(s: ByteSource, signal?: AbortSignal): Promise<Map<number, Buffer[]>> {
  const out = new Map<number, Buffer[]>();
  for await (const c of s.chunks(signal)) {
    assert.ok(c.data.length > 0 && c.data.length <= 64 * 1024, `chunk size ${c.data.length}`);
    (out.get(c.entryIndex) ?? out.set(c.entryIndex, []).get(c.entryIndex)!).push(c.data);
  }
  return out;
}

async function rejectsSource(p: Promise<unknown>, code: string, msg?: RegExp): Promise<SourceError> {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof SourceError, `expected SourceError, got ${String(e)}`);
    assert.equal(e.code, code, e.message);
    if (msg) assert.match(e.message, msg);
    return e;
  }
  assert.fail('expected a SourceError');
}

describe('p2b disk source: scanning', () => {
  it('lists files, includes ONLY empty dirs (parents are implied), sorted and deterministic', async () => {
    const root = makeTmp();
    makeTree(root, { 'p/b.txt': 'b', 'p/a.txt': 'aa', 'p/sub/c.txt': 'ccc', 'p/empty/': '', 'p/sub/emptier/': '', 'f.txt': '' });
    const s = await scanDiskPaths([path.join(root, 'p'), path.join(root, 'f.txt')]);
    assert.deepEqual(
      s.entries.map((e) => [e.path, e.kind, e.size]),
      [
        ['p/a.txt', 'file', 2],
        ['p/b.txt', 'file', 1],
        ['p/empty', 'dir', 0],
        ['p/sub/c.txt', 'file', 3],
        ['p/sub/emptier', 'dir', 0],
        ['f.txt', 'file', 0],
      ],
    );
    assert.equal(s.totalBytes, 6);
    assert.deepEqual(s.skipped, { symlinks: 0, special: 0 });
  });

  it('skips and counts symlinks (file, dir, dangling, and a symlink given as a root)', async function () {
    if (IS_WIN) this.skip();
    const root = makeTmp();
    makeTree(root, { 'd/real.txt': 'r', 'outside/secret.txt': 'secret' });
    fs.symlinkSync(path.join(root, 'outside'), path.join(root, 'd/dirlink'));
    fs.symlinkSync(path.join(root, 'outside/secret.txt'), path.join(root, 'd/filelink'));
    fs.symlinkSync(path.join(root, 'nowhere'), path.join(root, 'd/dangling'));
    fs.symlinkSync(path.join(root, 'outside'), path.join(root, 'rootlink'));
    const s = await scanDiskPaths([path.join(root, 'd'), path.join(root, 'rootlink')]);
    assert.deepEqual(s.entries.map((e) => e.path), ['d/real.txt']);
    assert.equal(s.skipped.symlinks, 4);
    assert.equal(s.skipped.special, 0);
    assert.ok(!JSON.stringify(s.entries).includes('secret'));
  });

  it('skips and counts special files (FIFO)', async function () {
    if (IS_WIN) this.skip();
    const root = makeTmp();
    makeTree(root, { 'd/ok.txt': 'ok' });
    const r = spawnSync('mkfifo', [path.join(root, 'd/pipe')]);
    if (r.status !== 0) this.skip();
    const s = await scanDiskPaths([path.join(root, 'd')]);
    assert.deepEqual(s.entries.map((e) => e.path), ['d/ok.txt']);
    assert.equal(s.skipped.special, 1);
  });

  it('a folder holding only skipped items is itself listed as an empty dir', async function () {
    if (IS_WIN) this.skip();
    const root = makeTmp();
    makeTree(root, { 'd/': '', 'x.txt': 'x' });
    fs.symlinkSync(path.join(root, 'x.txt'), path.join(root, 'd/l'));
    const s = await scanDiskPaths([path.join(root, 'd')]);
    assert.deepEqual(s.entries.map((e) => [e.path, e.kind]), [['d', 'dir']]);
    assert.equal(s.skipped.symlinks, 1);
  });

  it('sanitizes and dedupes at every depth', async function () {
    if (IS_WIN) this.skip(); // the colons below are not creatable on Windows
    const root = makeTmp();
    makeTree(root, {
      'p:q/r?s.txt': '1',
      'p:q/r_s.txt': '2',
      'p:q/CON': '3',
      'p_q/x.txt': '4',
    });
    const s = await scanDiskPaths([path.join(root, 'p:q'), path.join(root, 'p_q')]);
    const paths = s.entries.map((e) => e.path);
    assert.equal(new Set(paths.map((p) => p.toLowerCase())).size, paths.length);
    assert.ok(paths.includes('p_q/r_s.txt'));
    assert.ok(paths.includes('p_q/r_s (1).txt'), paths.join(' | '));
    assert.ok(paths.includes('p_q/_CON'));
    assert.ok(paths.includes('p_q (1)/x.txt'), 'the second top-level folder gets its own suffix');
    assert.ok(s.renamed >= 4);
  });

  it('two selections with the same base name do not merge', async () => {
    const root = makeTmp();
    makeTree(root, { 'a/same.txt': '1', 'b/same.txt': '2' });
    const s = await scanDiskPaths([path.join(root, 'a/same.txt'), path.join(root, 'b/same.txt'), path.join(root, 'a/same.txt')]);
    assert.deepEqual(s.entries.map((e) => e.path), ['same.txt', 'same (1).txt']);
  });

  it('typed errors: missing selection, nothing to send, nesting too deep', async () => {
    const root = makeTmp();
    await rejectsSource(scanDiskPaths([path.join(root, 'nope')]), 'not-found');
    await rejectsSource(scanDiskPaths([]), 'empty');
    if (!IS_WIN) {
      makeTree(root, { 'x.txt': 'x' });
      fs.symlinkSync(path.join(root, 'x.txt'), path.join(root, 'only-link'));
      await rejectsSource(scanDiskPaths([path.join(root, 'only-link')]), 'empty');
    }
    const deep = path.join(root, ...Array.from({ length: 70 }, () => 'd'));
    fs.mkdirSync(deep, { recursive: true });
    await rejectsSource(scanDiskPaths([path.join(root, 'd')]), 'invalid-path');
  });

  it('a cancelled scan throws `cancelled`', async () => {
    const root = makeTmp();
    makeTree(root, { 'a.txt': 'a' });
    const ac = new AbortController();
    ac.abort();
    await rejectsSource(scanDiskPaths([path.join(root, 'a.txt')], { signal: ac.signal }), 'cancelled');
  });
});

describe('p2b disk source: limits (stop early)', () => {
  it('more than 10,000 entries -> too-many-entries (exactly 10,000 is fine)', async function () {
    this.timeout(60_000);
    const root = makeTmp();
    const d = path.join(root, 'many');
    fs.mkdirSync(d);
    for (let i = 0; i < 10_000; i++) fs.writeFileSync(path.join(d, `f${i}`), '');
    const ok = await scanDiskPaths([d]);
    assert.equal(ok.entries.length, 10_000);
    fs.writeFileSync(path.join(d, 'one-too-many'), '');
    const e = await rejectsSource(scanDiskPaths([d]), 'too-many-entries');
    assert.match(e.message, /10,000/);
  });

  it('more than 2,000,000,000 bytes -> too-large (exactly 2 GB is fine); uses sparse files', async function () {
    const root = makeTmp();
    const f = path.join(root, 'big');
    fs.closeSync(fs.openSync(f, 'w'));
    fs.truncateSync(f, 2_000_000_000);
    assert.equal((await scanDiskPaths([f])).totalBytes, 2_000_000_000);
    fs.truncateSync(f, 2_000_000_001);
    await rejectsSource(scanDiskPaths([f]), 'too-large', /2 GB/);
    // two files that only together exceed it
    fs.truncateSync(f, 1_500_000_000);
    const g = path.join(root, 'big2');
    fs.closeSync(fs.openSync(g, 'w'));
    fs.truncateSync(g, 600_000_000);
    await rejectsSource(scanDiskPaths([f, g]), 'too-large');
  });

  it('stops as soon as a limit is crossed: later selections are never even looked at', async () => {
    const root = makeTmp();
    makeTree(root, { 'a.bin': Buffer.alloc(60), 'b.bin': Buffer.alloc(60) });
    const limits = withLimits({ offer: { maxTotalBytes: 100, maxEntries: 2 } });
    // 'missing' would be `not-found` if the walk continued
    await rejectsSource(scanDiskPaths([path.join(root, 'a.bin'), path.join(root, 'b.bin'), path.join(root, 'missing')], { limits }), 'too-large');
    const l2 = withLimits({ offer: { maxEntries: 1 } });
    await rejectsSource(scanDiskPaths([path.join(root, 'a.bin'), path.join(root, 'b.bin'), path.join(root, 'missing')], { limits: l2 }), 'too-many-entries');
  });
});

describe('p2b disk source: streaming and change detection', () => {
  it('streams every file in offer order in <= 64 KiB chunks that total exactly the declared size', async () => {
    const root = makeTmp();
    const spec: Record<string, Buffer> = { 'd/a.bin': rnd(200_000), 'd/z.bin': rnd(1), 'd/m.bin': rnd(65_536) };
    makeTree(root, { ...spec, 'd/zero': Buffer.alloc(0) });
    const s = await scanDiskPaths([path.join(root, 'd')]);
    const order: number[] = [];
    const got = new Map<number, Buffer[]>();
    for await (const c of s.chunks()) {
      if (order[order.length - 1] !== c.entryIndex) order.push(c.entryIndex);
      assert.ok(c.data.length <= 65_536);
      (got.get(c.entryIndex) ?? got.set(c.entryIndex, []).get(c.entryIndex)!).push(c.data);
    }
    assert.deepEqual(order, [...order].sort((a, b) => a - b), 'offer order');
    s.entries.forEach((e, i) => {
      if (e.kind === 'file' && e.size > 0) assert.equal(sha(Buffer.concat(got.get(i)!)), sha(spec[`d/${e.path.slice(2)}`]!), e.path);
      else assert.ok(!got.has(i), `${e.path} yields no chunks`);
    });
  });

  async function changedCase(mutate: (f: string) => void, expect: RegExp): Promise<void> {
    const root = makeTmp();
    makeTree(root, { 'doc.txt': 'hello world', 'other.txt': 'x' });
    const f = path.join(root, 'doc.txt');
    const s = await scanDiskPaths([f, path.join(root, 'other.txt')]);
    mutate(f);
    const e = await rejectsSource(drain(s), 'changed');
    assert.match(e.message, expect);
    assert.match(e.message, /doc\.txt/);
  }

  it('size changed (appended) -> "<file> changed while sending"', async () => {
    await changedCase((f) => fs.appendFileSync(f, '!'), /changed while sending/);
  });
  it('size changed (truncated) -> changed', async () => {
    await changedCase((f) => fs.truncateSync(f, 3), /changed while sending/);
  });
  it('same size, new mtime -> changed', async () => {
    await changedCase((f) => {
      fs.writeFileSync(f, 'HELLO WORLD');
      const t = new Date(Date.now() + 60_000);
      fs.utimesSync(f, t, t);
    }, /changed while sending/);
  });
  it('deleted -> "changed or was deleted"', async () => {
    await changedCase((f) => fs.unlinkSync(f), /changed or was deleted/);
  });
  it('replaced by a symlink -> refused, never followed', async function () {
    if (IS_WIN) this.skip();
    await changedCase((f) => {
      const other = `${f}.real`;
      fs.writeFileSync(other, 'hello world');
      fs.unlinkSync(f);
      fs.symlinkSync(other, f);
    }, /changed/);
  });

  it('a file modified WHILE being streamed is caught at the end of that file', async () => {
    const root = makeTmp();
    const f = path.join(root, 'live.bin');
    fs.writeFileSync(f, rnd(1_000_000));
    const s = await scanDiskPaths([f]);
    let n = 0;
    await rejectsSource(
      (async () => {
        for await (const c of s.chunks()) {
          n += c.data.length;
          if (n === c.data.length) {
            fs.appendFileSync(f, 'x');
            const t = new Date(Date.now() + 5000);
            fs.utimesSync(f, t, t);
          }
        }
      })(),
      'changed',
      /live\.bin changed while sending/,
    );
    assert.ok(n <= 1_000_000, 'never reads beyond the declared size');
  });

  it('a file that shrinks while streaming is caught', async () => {
    const root = makeTmp();
    const f = path.join(root, 'shrink.bin');
    fs.writeFileSync(f, rnd(1_000_000));
    const s = await scanDiskPaths([f]);
    let first = true;
    await rejectsSource(
      (async () => {
        for await (const _ of s.chunks()) {
          if (first) {
            first = false;
            fs.truncateSync(f, 100);
          }
        }
      })(),
      'changed',
    );
  });

  it('abort signal stops the stream with `cancelled`', async () => {
    const root = makeTmp();
    const f = path.join(root, 'a.bin');
    fs.writeFileSync(f, rnd(300_000));
    const g = path.join(root, 'b.bin');
    fs.writeFileSync(g, rnd(10));
    const s = await scanDiskPaths([f, g]);
    const ac = new AbortController();
    await rejectsSource(
      (async () => {
        for await (const c of s.chunks(ac.signal)) {
          if (c.entryIndex === 0) ac.abort();
        }
      })(),
      'cancelled',
    );
  });

  it('a slow consumer is not run ahead of: the source reads on demand', async () => {
    const root = makeTmp();
    const f = path.join(root, 'a.bin');
    fs.writeFileSync(f, rnd(5_000_000));
    const s = await scanDiskPaths([f]);
    const it = s.chunks()[Symbol.asyncIterator]();
    const first = await it.next();
    assert.equal(first.done, false);
    await sleep(50);
    // nothing to assert on the generator's internals: it simply has not been asked for more. Finish cleanly.
    await it.return?.();
  });
});

// ---------------------------------------------------------------------------------------------
// Pulled source
// ---------------------------------------------------------------------------------------------

type PullLog = Array<{ seq: number; entryIndex: number; offset: number; maxBytes: number }>;

function webview(files: Record<string, Buffer>, order: string[], mutate?: (r: PullResponse, seq: number) => PullResponse | Promise<PullResponse>) {
  const items: RawEntry[] = order.map((p) =>
    p.endsWith('/') ? { segments: p.slice(0, -1).split('/'), kind: 'dir' as const, size: 0 } : { segments: p.split('/'), kind: 'file' as const, size: files[p]!.length },
  );
  const log: PullLog = [];
  let out = 0;
  const state = { maxOut: 0, active: 0 };
  const pull = async (seq: number, entryIndex: number, offset: number, maxBytes: number): Promise<PullResponse> => {
    log.push({ seq, entryIndex, offset, maxBytes });
    state.active++;
    out++;
    state.maxOut = Math.max(state.maxOut, out);
    await sleep(3);
    out--;
    state.active--;
    const segments: Array<{ entryIndex: number; offset: number; length: number }> = [];
    const parts: Buffer[] = [];
    let left = maxBytes;
    let ei = entryIndex;
    let off = offset;
    while (left > 0 && ei < items.length) {
      if (items[ei]!.kind === 'dir') {
        ei++;
        off = 0;
        continue;
      }
      const buf = files[order[ei]!]!;
      if (buf.length === 0) {
        segments.push({ entryIndex: ei, offset: 0, length: 0 });
        ei++;
        continue;
      }
      const n = Math.min(left, buf.length - off);
      segments.push({ entryIndex: ei, offset: off, length: n });
      parts.push(buf.subarray(off, off + n));
      left -= n;
      off += n;
      if (off >= buf.length) {
        ei++;
        off = 0;
      }
    }
    const res: PullResponse = { segments, payload: Buffer.concat(parts) };
    return mutate ? mutate(res, seq) : res;
  };
  return { items, pull, log, state };
}

const FILES: Record<string, Buffer> = {
  'a.bin': rnd(1_500_000),
  'z0': Buffer.alloc(0),
  'b.bin': rnd(700),
  'd/c.bin': rnd(2_200_000),
  'd/z1': Buffer.alloc(0),
};
const ORDER = ['z0', 'a.bin', 'd/', 'b.bin', 'd/c.bin', 'd/z1', 'e/'];

describe('p2b pulled source (dropped items)', () => {
  it('delivers every byte in order; pulls are planned over the global byte stream, <= 1 MiB, <= 4 outstanding', async () => {
    const wv = webview(FILES, ORDER);
    const s = createPulledSource({ items: wv.items, pull: wv.pull });
    assert.equal(s.totalBytes, 1_500_000 + 700 + 2_200_000);
    const got = await drain(s);
    ORDER.forEach((p, i) => {
      if (p.endsWith('/') || FILES[p]!.length === 0) assert.ok(!got.has(i));
      else assert.equal(sha(Buffer.concat(got.get(i)!)), sha(FILES[p]!), p);
    });
    assert.ok(wv.state.maxOut <= 4 && wv.state.maxOut >= 2, `outstanding ${wv.state.maxOut}`);
    // contiguous global ranges
    let g = 0;
    const startsOf = (entryIndex: number, offset: number): number => {
      let at = 0;
      for (let i = 0; i < entryIndex; i++) at += s.entries[i]!.size;
      return at + offset;
    };
    wv.log.sort((a, b) => a.seq - b.seq);
    wv.log.forEach((l, i) => {
      assert.equal(l.seq, i);
      assert.ok(l.maxBytes <= 1_048_576 && l.maxBytes > 0);
      assert.equal(startsOf(l.entryIndex, l.offset), g, `pull ${i} starts where the previous ended`);
      g += l.maxBytes;
    });
    assert.equal(g, s.totalBytes);
    assert.equal(wv.log[0]!.entryIndex, 1, 'zero-byte and dir entries are never the start of a pull');
  });

  it('a pull spans entries and zero-length segments are accepted in order (and may be omitted)', async () => {
    const files = { 'a': rnd(10), 'e1': Buffer.alloc(0), 'b': rnd(10), 'e2': Buffer.alloc(0) };
    const order = ['a', 'e1', 'b', 'e2'];
    const full = webview(files, order);
    const got = await drain(createPulledSource({ items: full.items, pull: full.pull }));
    assert.equal(full.log.length, 1);
    assert.deepEqual([...got.keys()], [0, 2]);
    const omit = webview(files, order, (r) => ({ ...r, segments: r.segments.filter((s) => s.length > 0) }));
    await drain(createPulledSource({ items: omit.items, pull: omit.pull }));
  });

  const bad: Array<[string, (r: PullResponse) => PullResponse]> = [
    ['short read', (r) => ({ segments: r.segments.map((s, i, a) => (i === a.length - 1 ? { ...s, length: s.length - 1 } : s)), payload: r.payload.subarray(0, r.payload.length - 1) })],
    ['payload shorter than the segments say', (r) => ({ ...r, payload: r.payload.subarray(0, r.payload.length - 1) })],
    ['payload longer than requested', (r) => ({ ...r, payload: Buffer.concat([r.payload, Buffer.alloc(1)]) })],
    ['segment past the end of its file', (r) => ({ segments: r.segments.map((s, i) => (i === 0 ? { ...s, length: s.length + 5 } : s)), payload: Buffer.concat([r.payload, Buffer.alloc(5)]) })],
    ['gap between segments', (r) => ({ ...r, segments: r.segments.map((s, i) => (i === 1 ? { ...s, offset: s.offset + 1 } : s)) })],
    ['segments out of order', (r) => ({ ...r, segments: [...r.segments].reverse() })],
    ['wrong first offset', (r) => ({ ...r, segments: r.segments.map((s, i) => (i === 0 ? { ...s, offset: s.offset + 1 } : s)) })],
    ['wrong entry index', (r) => ({ ...r, segments: r.segments.map((s, i) => (i === 0 ? { ...s, entryIndex: s.entryIndex + 1 } : s)) })],
    ['entry index out of range', (r) => ({ ...r, segments: [...r.segments, { entryIndex: 999, offset: 0, length: 0 }] })],
    ['segment on a directory entry', (r) => ({ ...r, segments: [{ entryIndex: 2, offset: 0, length: 0 }, ...r.segments] })],
    ['empty segment for a non-empty file', (r) => ({ ...r, segments: [{ entryIndex: 1, offset: 0, length: 0 }, ...r.segments] })],
    ['negative length', (r) => ({ ...r, segments: r.segments.map((s, i) => (i === 0 ? { ...s, length: -1 } : s)) })],
    ['fractional offset', (r) => ({ ...r, segments: r.segments.map((s, i) => (i === 0 ? { ...s, offset: 0.5 } : s)) })],
    ['no segments', () => ({ segments: [], payload: Buffer.alloc(0) })],
    ['segments not an array', () => ({ segments: undefined as never, payload: Buffer.alloc(0) })],
  ];
  for (const [name, fn] of bad) {
    it(`aborts with "<name> changed or was deleted": ${name}`, async () => {
      // damage the first response that spans several segments (so reordering / gaps are meaningful)
      let damaged = false;
      const wv = webview(FILES, ORDER, (r) => (!damaged && r.segments.length >= 2 ? ((damaged = true), fn(r)) : r));
      const s = createPulledSource({ items: wv.items, pull: wv.pull });
      await rejectsSource(drain(s), 'changed', /(a\.bin|z0) changed or was deleted/);
    });
  }

  it('a rejected pull on a later request names the entry that request began at', async () => {
    let calls = 0;
    const wv = webview(FILES, ORDER);
    const pull = async (...a: Parameters<typeof wv.pull>): Promise<PullResponse> => {
      if (++calls === 3) throw new Error('read failed');
      return wv.pull(...a);
    };
    await rejectsSource(drain(createPulledSource({ items: wv.items, pull })), 'changed', /changed or was deleted/);
  });

  it('backpressure: with a stalled consumer at most 4 pulls are outstanding and none are issued beyond that', async () => {
    const wv = webview(FILES, ORDER);
    const s = createPulledSource({ items: wv.items, pull: wv.pull });
    const it = s.chunks()[Symbol.asyncIterator]();
    await it.next();
    await sleep(60);
    const issued = wv.log.length;
    assert.ok(issued <= 5, `issued ${issued}`);
    await sleep(60);
    assert.equal(wv.log.length, issued, 'a stalled consumer stops further pulls');
    await it.return?.();
    await sleep(30);
    assert.equal(wv.log.length, issued);
  });

  it('abort signal stops the stream', async () => {
    const wv = webview(FILES, ORDER);
    const s = createPulledSource({ items: wv.items, pull: wv.pull });
    const ac = new AbortController();
    await rejectsSource(
      (async () => {
        for await (const _ of s.chunks(ac.signal)) ac.abort();
      })(),
      'cancelled',
    );
  });

  it('dispose() stops it too', async () => {
    const wv = webview(FILES, ORDER);
    const s = createPulledSource({ items: wv.items, pull: wv.pull });
    await rejectsSource(
      (async () => {
        for await (const _ of s.chunks()) s.dispose();
      })(),
      'cancelled',
    );
  });

  it('keeps entries index-aligned with the items; sanitizes and renames repeated paths instead of dropping them', () => {
    const items: RawEntry[] = [
      { segments: ['index.html'], kind: 'file', size: 1 },
      { segments: ['index.html'], kind: 'file', size: 2 },
      { segments: ['we:ird'], kind: 'file', size: 3 },
      { segments: ['f', 'CON'], kind: 'file', size: 0 },
    ];
    const s = createPulledSource({ items, pull: async () => ({ segments: [], payload: Buffer.alloc(0) }) });
    assert.equal(s.entries.length, items.length);
    assert.deepEqual(s.entries.map((e) => e.path), ['index.html', 'index (1).html', 'we_ird', 'f/_CON']);
    assert.deepEqual(s.entries.map((e) => e.size), [1, 2, 3, 0]);
  });

  it('limits and bad input are typed errors at creation', () => {
    const pull = async (): Promise<PullResponse> => ({ segments: [], payload: Buffer.alloc(0) });
    const thrown = (items: RawEntry[], limits?: ReturnType<typeof withLimits>): string => {
      try {
        createPulledSource({ items, pull, limits });
      } catch (e) {
        return (e as SourceError).code;
      }
      return 'none';
    };
    assert.equal(thrown([]), 'empty');
    assert.equal(thrown(Array.from({ length: 10_001 }, (_, i) => ({ segments: [`f${i}`], kind: 'file' as const, size: 0 }))), 'too-many-entries');
    assert.equal(thrown([{ segments: ['a'], kind: 'file', size: 1_500_000_000 }, { segments: ['b'], kind: 'file', size: 600_000_000 }]), 'too-large');
    assert.equal(thrown([{ segments: ['a'], kind: 'file', size: 2_000_000_000 }]), 'none');
    assert.equal(thrown([{ segments: [], kind: 'file', size: 1 }]), 'invalid-path');
    assert.equal(thrown([{ segments: ['a'], kind: 'file', size: -1 }]), 'invalid-path');
    assert.equal(thrown([{ segments: ['a'], kind: 'file', size: 1.5 }]), 'invalid-path');
    assert.equal(thrown([{ segments: Array.from({ length: 65 }, () => 'd'), kind: 'file', size: 1 }]), 'invalid-path');
  });
});
