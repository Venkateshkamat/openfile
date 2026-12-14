// The webview's pull answering (planPull) is tested against the REAL engine pulled source: a fake webview built
// from planPull + in-memory files serves the engine's pulls through the PullServicer, and the bytes that come out
// of the source must equal the files concatenated, for awkward layouts (zero-byte files, folders, tiny pulls).
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { describe, it } from 'mocha';
import { withLimits } from '../../../src/core/limits';
import { FakeScheduler } from '../../../src/core/scheduler';
import { createPulledSource } from '../../../src/core/transfer';
import type { HostMessage } from '../../../src/host/protocol';
import { PullServicer } from '../../../src/host/pull';
import { planPull, type PlanEntry } from '../../../src/webview/pullplan';

interface Item {
  segments: string[];
  kind: 'file' | 'dir';
  size: number;
  bytes?: Uint8Array;
}

const file = (name: string, size: number, seed = 1): Item => {
  const b = new Uint8Array(size);
  for (let i = 0; i < size; i++) b[i] = (i * 31 + seed * 17 + name.length) & 0xff;
  return { segments: name.split('/'), kind: 'file', size, bytes: b };
};
const dir = (name: string): Item => ({ segments: name.split('/'), kind: 'dir', size: 0 });

/** Runs a full pull transfer of `items` through source + servicer + fake webview; returns the bytes the source yields. */
async function transfer(items: Item[], pullMax: number, outstanding = 4, chunk = 7): Promise<Uint8Array> {
  const limits = withLimits({ stream: { pullMaxBytes: pullMax, pullOutstanding: outstanding, chunkBytes: chunk } });
  const sched = new FakeScheduler();
  let servicer!: PullServicer;
  const webview = (m: HostMessage): boolean => {
    if (m.type !== 'pull') return true;
    // The fake webview: plan, read, reply (asynchronously, like File.slice().arrayBuffer()).
    queueMicrotask(() => {
      const plan = planPull(items, m.entryIndex, m.offset, m.maxBytes);
      if (!plan.ok) return servicer.handleError({ srcId: m.srcId, seq: m.seq, message: plan.error });
      const parts: Uint8Array[] = [];
      for (const s of plan.segments) if (s.length > 0) parts.push(items[s.entryIndex]!.bytes!.subarray(s.offset, s.offset + s.length));
      const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
      let at = 0;
      for (const p of parts) {
        out.set(p, at);
        at += p.length;
      }
      servicer.handleResult({ srcId: m.srcId, seq: m.seq, segments: plan.segments, data: out.buffer });
    });
    return true;
  };
  servicer = new PullServicer({ scheduler: sched, post: webview, limits });
  const source = createPulledSource({
    items: items.map((i) => ({ segments: i.segments, kind: i.kind, size: i.size })),
    pull: servicer.pullFn(1),
    limits,
    scheduler: sched,
  });
  const got: Buffer[] = [];
  for await (const c of source.chunks()) {
    assert.ok(c.data.length <= chunk);
    got.push(c.data);
  }
  source.dispose();
  return Buffer.concat(got);
}

const expected = (items: Item[]): Buffer => Buffer.concat(items.filter((i) => i.kind === 'file' && i.bytes).map((i) => Buffer.from(i.bytes!)));

describe('p4 planPull', () => {
  const entries: PlanEntry[] = [
    { kind: 'dir', size: 0 }, // 0
    { kind: 'file', size: 10 }, // 1
    { kind: 'file', size: 0 }, // 2
    { kind: 'file', size: 0 }, // 3
    { kind: 'file', size: 5 }, // 4
    { kind: 'dir', size: 0 }, // 5
    { kind: 'file', size: 0 }, // 6 (trailing)
  ];

  it('stays inside one entry when it can', () => {
    assert.deepEqual(planPull(entries, 1, 2, 4), { ok: true, segments: [{ entryIndex: 1, offset: 2, length: 4 }] });
  });

  it('runs on into following entries and lists the zero-byte files between data, in order', () => {
    assert.deepEqual(planPull(entries, 1, 8, 5), {
      ok: true,
      segments: [
        { entryIndex: 1, offset: 8, length: 2 },
        { entryIndex: 2, offset: 0, length: 0 },
        { entryIndex: 3, offset: 0, length: 0 },
        { entryIndex: 4, offset: 0, length: 3 },
      ],
    });
  });

  it('does not list zero-byte files after the last data byte of the reply', () => {
    assert.deepEqual(planPull(entries, 1, 0, 10), { ok: true, segments: [{ entryIndex: 1, offset: 0, length: 10 }] });
    assert.deepEqual(planPull(entries, 4, 0, 5), { ok: true, segments: [{ entryIndex: 4, offset: 0, length: 5 }] });
  });

  it('refuses ranges that do not exist', () => {
    assert.equal(planPull(entries, 0, 0, 1).ok, false, 'a directory');
    assert.equal(planPull(entries, 2, 0, 1).ok, false, 'a zero-byte file');
    assert.equal(planPull(entries, 1, 10, 1).ok, false, 'offset at the end');
    assert.equal(planPull(entries, 99, 0, 1).ok, false);
    assert.equal(planPull(entries, 4, 0, 6).ok, false, 'past the end of the selection');
    assert.equal(planPull(entries, 1, 0, 0).ok, false);
    assert.equal(planPull(entries, 1, -1, 4).ok, false);
    assert.equal(planPull(entries, 1.5, 0, 4).ok, false);
  });
});

describe('p4 pull path end to end (real pulled source <-> servicer <-> planPull)', () => {
  it('files, folders, empty files and empty folders arrive byte for byte', async () => {
    const items = [dir('proj'), file('proj/a.txt', 25, 1), file('proj/empty.txt', 0), dir('proj/sub'), file('proj/sub/b.bin', 100, 2), dir('proj/emptydir'), file('solo.md', 3, 3), file('zero', 0)];
    const out = await transfer(items, 16);
    assert.ok(Buffer.from(out).equals(expected(items)));
  });

  it('a pull crossing several entries (tiny files, big pulls) is served in one reply', async () => {
    const items = Array.from({ length: 30 }, (_, i) => file(`f${i}`, i % 5, i));
    const out = await transfer(items, 1024);
    assert.ok(Buffer.from(out).equals(expected(items)));
  });

  it('only zero-byte files and folders: nothing is pulled', async () => {
    const items = [dir('d'), file('d/a', 0), file('b', 0)];
    const out = await transfer(items, 16);
    assert.equal(out.length, 0);
  });

  it('property: any layout of files, empty files and folders, any pull size, any concurrency', async () => {
    const itemArb = fc.oneof(
      fc.record({ kind: fc.constant<'file'>('file'), size: fc.integer({ min: 0, max: 60 }) }),
      fc.record({ kind: fc.constant<'dir'>('dir'), size: fc.constant(0) }),
    );
    await fc.assert(
      fc.asyncProperty(fc.array(itemArb, { minLength: 1, maxLength: 14 }), fc.integer({ min: 1, max: 80 }), fc.integer({ min: 1, max: 4 }), async (raw, pullMax, out) => {
        const items: Item[] = raw.map((r, i) => (r.kind === 'dir' ? dir(`d${i}`) : file(`f${i}`, r.size, i)));
        if (!items.some((i) => i.kind === 'file' && i.size > 0)) return; // an empty selection is refused elsewhere
        const got = await transfer(items, pullMax, out, 9);
        assert.ok(Buffer.from(got).equals(expected(items)));
      }),
      { numRuns: 150 },
    );
  });
});
