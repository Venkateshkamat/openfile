import assert from 'node:assert/strict';
import { describe, it } from 'mocha';
import { withLimits } from '../../../src/core/limits';
import { FakeScheduler } from '../../../src/core/scheduler';
import type { HostMessage } from '../../../src/host/protocol';
import { PullServicer } from '../../../src/host/pull';

function rig(opts: { deliver?: boolean } = {}) {
  const sched = new FakeScheduler();
  const posted: HostMessage[] = [];
  const s = new PullServicer({
    scheduler: sched,
    post: (m) => {
      posted.push(m);
      return opts.deliver === false ? false : true;
    },
  });
  const pulls = () => posted.filter((m): m is Extract<HostMessage, { type: 'pull' }> => m.type === 'pull');
  return { sched, posted, s, pulls };
}

const seg = (entryIndex: number, offset: number, length: number) => ({ entryIndex, offset, length });
const rejection = async (p: Promise<unknown>): Promise<Error> => {
  try {
    await p;
  } catch (e) {
    return e as Error;
  }
  throw new Error('expected a rejection');
};

describe('p4 pull servicer', () => {
  it('turns a PullFn call into a pull message and the matching result into a PullResponse', async () => {
    const { s, posted, pulls } = rig();
    const p = s.pullFn(7)(0, 2, 100, 1000);
    assert.deepEqual(posted, [{ type: 'pull', srcId: 7, seq: 0, entryIndex: 2, offset: 100, maxBytes: 1000 }]);
    s.handleResult({ srcId: 7, seq: 0, segments: [seg(2, 100, 600), seg(3, 0, 400)], data: new Uint8Array(1000).fill(9).buffer });
    const r = await p;
    assert.deepEqual(r.segments, [seg(2, 100, 600), seg(3, 0, 400)]);
    assert.equal(r.payload.length, 1000);
    assert.equal(pulls().length, 1);
    assert.equal(s.outstanding(7), 0);
  });

  it('accepts multi-segment replies with zero-length entries and typed-array views', async () => {
    const { s } = rig();
    const p = s.pullFn(1)(0, 0, 0, 10);
    const backing = new Uint8Array(30);
    backing.set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 5);
    s.handleResult({ srcId: 1, seq: 0, segments: [seg(0, 0, 4), seg(1, 0, 0), seg(2, 0, 6)], data: backing.subarray(5, 15) });
    const r = await p;
    assert.deepEqual([...r.payload], [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    assert.equal(r.segments.length, 3);
  });

  it('keeps at most 4 pulls outstanding per source and queues the rest in order', async () => {
    const { s, pulls } = rig();
    const fn = s.pullFn(1);
    const ps = Array.from({ length: 7 }, (_, i) => fn(i, 0, i * 10, 10));
    assert.deepEqual(pulls().map((m) => m.seq), [0, 1, 2, 3]);
    assert.equal(s.outstanding(1), 4);
    s.handleResult({ srcId: 1, seq: 1, segments: [seg(0, 10, 10)], data: new ArrayBuffer(10) });
    await ps[1];
    assert.deepEqual(pulls().map((m) => m.seq), [0, 1, 2, 3, 4]);
    for (const seq of [0, 2, 3, 4]) s.handleResult({ srcId: 1, seq, segments: [seg(0, seq * 10, 10)], data: new ArrayBuffer(10) });
    assert.deepEqual(pulls().map((m) => m.seq), [0, 1, 2, 3, 4, 5, 6]);
    for (const seq of [5, 6]) s.handleResult({ srcId: 1, seq, segments: [seg(0, seq * 10, 10)], data: new ArrayBuffer(10) });
    await Promise.all(ps);
    assert.equal(s.outstanding(1), 0);
  });

  it('sources are independent: the 4-outstanding cap is per source', () => {
    const { s, pulls } = rig();
    for (let i = 0; i < 5; i++) void s.pullFn(1)(i, 0, 0, 1).catch(() => undefined);
    for (let i = 0; i < 5; i++) void s.pullFn(2)(i, 0, 0, 1).catch(() => undefined);
    assert.equal(pulls().filter((m) => m.srcId === 1).length, 4);
    assert.equal(pulls().filter((m) => m.srcId === 2).length, 4);
    s.closeAll();
  });

  it('times out after 30 s through the scheduler, telling the webview to stop reading', async () => {
    const { s, sched, posted } = rig();
    const p = s.pullFn(1)(0, 0, 0, 10);
    assert.equal(sched.pending().length, 1);
    assert.equal(sched.pending()[0]!.ms, 30_000);
    sched.advance(29_999);
    s.handleResult({ srcId: 1, seq: 99, segments: [], data: new ArrayBuffer(0) }); // unrelated: ignored
    sched.advance(1);
    const e = await rejection(p);
    assert.match(e.message, /did not answer in time/);
    assert.ok(posted.some((m) => m.type === 'pull-cancel' && m.srcId === 1 && m.seq === 0));
    assert.equal(sched.pending().length, 0, 'the timer is gone');
  });

  it('a result that arrives after the timeout is ignored', async () => {
    const { s, sched } = rig();
    const p = s.pullFn(1)(0, 0, 0, 4);
    sched.advance(30_000);
    await rejection(p);
    s.handleResult({ srcId: 1, seq: 0, segments: [seg(0, 0, 4)], data: new ArrayBuffer(4) });
    assert.equal(s.outstanding(1), 0);
  });

  it('an abort signal cancels: pull-cancel goes out, the promise rejects, the timer is cancelled', async () => {
    const { s, sched, posted } = rig();
    const ac = new AbortController();
    const p = s.pullFn(1)(0, 0, 0, 4, ac.signal);
    ac.abort();
    const e = await rejection(p);
    assert.match(e.message, /Cancelled/);
    assert.ok(posted.some((m) => m.type === 'pull-cancel' && m.seq === 0));
    assert.equal(sched.pending().length, 0);
    assert.equal(s.outstanding(1), 0);
  });

  it('an already-aborted signal rejects without posting anything', async () => {
    const { s, posted } = rig();
    const ac = new AbortController();
    ac.abort();
    await rejection(s.pullFn(1)(0, 0, 0, 4, ac.signal));
    assert.deepEqual(posted, []);
  });

  it('aborting a queued (not yet sent) pull does not send a cancel for it', async () => {
    const { s, posted } = rig();
    const fn = s.pullFn(1);
    for (let i = 0; i < 4; i++) void fn(i, 0, 0, 1).catch(() => undefined);
    const ac = new AbortController();
    const queued = fn(4, 0, 0, 1, ac.signal);
    ac.abort();
    await rejection(queued);
    assert.ok(!posted.some((m) => m.type === 'pull-cancel'));
    s.closeAll();
  });

  it('rejects malformed replies: wrong size, wrong start, bad segments, non-binary', async () => {
    const { s } = rig();
    const run = async (reply: Parameters<PullServicer['handleResult']>[0], re: RegExp): Promise<void> => {
      const p = s.pullFn(1)(5, 3, 7, 8);
      s.handleResult({ ...reply, seq: 5 });
      assert.match((await rejection(p)).message, re);
    };
    await run({ srcId: 1, seq: 5, segments: [seg(3, 7, 8)], data: new ArrayBuffer(7) }, /wrong size/);
    await run({ srcId: 1, seq: 5, segments: [seg(3, 7, 4)], data: new ArrayBuffer(8) }, /wrong size/);
    await run({ srcId: 1, seq: 5, segments: [seg(3, 7, 9)], data: new ArrayBuffer(9) }, /wrong size/); // more than asked
    await run({ srcId: 1, seq: 5, segments: [seg(4, 0, 8)], data: new ArrayBuffer(8) }, /different range/);
    await run({ srcId: 1, seq: 5, segments: [seg(3, 6, 8)], data: new ArrayBuffer(8) }, /different range/);
    await run({ srcId: 1, seq: 5, segments: [seg(3, 7, -1)], data: new ArrayBuffer(8) }, /bad segments/);
    await run({ srcId: 1, seq: 5, segments: [seg(3, 7, 8)], data: 'zzzzzzzz' as unknown as ArrayBuffer }, /unreadable/);
  });

  it('a pull-error from the webview rejects with its message', async () => {
    const { s } = rig();
    const p = s.pullFn(1)(0, 0, 0, 4);
    s.handleError({ srcId: 1, seq: 0, message: 'A file changed or was deleted.' });
    assert.match((await rejection(p)).message, /changed or was deleted/);
  });

  it('rejects absurd requests: > 1 MiB, zero, negative, non-integers', async () => {
    const { s, posted } = rig();
    const fn = s.pullFn(1);
    for (const [e, o, m] of [[0, 0, 1024 * 1024 + 1], [0, 0, 0], [0, 0, -5], [-1, 0, 4], [0, -1, 4], [0.5, 0, 4], [0, 0, Number.NaN]] as const) {
      await rejection(fn(0, e, o, m));
    }
    assert.deepEqual(posted, []);
  });

  it('honours custom limits (pull size and outstanding count)', async () => {
    const limits = withLimits({ stream: { pullMaxBytes: 16, pullOutstanding: 2 } });
    const sched = new FakeScheduler();
    const posted: HostMessage[] = [];
    const s = new PullServicer({ scheduler: sched, post: (m) => void posted.push(m), limits });
    await rejection(s.pullFn(1)(0, 0, 0, 17));
    for (let i = 0; i < 3; i++) void s.pullFn(1)(i, 0, 0, 16).catch(() => undefined);
    assert.equal(posted.filter((m) => m.type === 'pull').length, 2);
    s.closeAll();
  });

  it('closeSource rejects what is pending, tells the webview (source-end) and refuses later pulls', async () => {
    const { s, posted } = rig();
    const fn = s.pullFn(3);
    const a = fn(0, 0, 0, 4);
    const b = fn(1, 0, 4, 4);
    s.closeSource(3);
    await rejection(a);
    await rejection(b);
    assert.ok(posted.some((m) => m.type === 'source-end' && m.srcId === 3));
    assert.equal(s.openSources, 0);
    assert.match((await rejection(fn(2, 0, 8, 4))).message, /no longer available/);
  });

  it('closeAll (the webview went away) rejects everything and posts nothing', async () => {
    const { s, posted } = rig();
    const ps = [s.pullFn(1)(0, 0, 0, 4), s.pullFn(2)(0, 0, 0, 4)];
    const before = posted.length;
    s.closeAll();
    for (const p of ps) await rejection(p);
    assert.equal(posted.length, before);
    assert.equal(s.openSources, 0);
  });

  it('when there is no webview to post to, the pull fails at once (no hang, no timer left)', async () => {
    const { s, sched } = rig({ deliver: false });
    await rejection(s.pullFn(1)(0, 0, 0, 4));
    assert.equal(sched.pending().length, 0);
    assert.equal(s.outstanding(1), 0);
  });

  it('a post that throws also fails the pull', async () => {
    const sched = new FakeScheduler();
    const s = new PullServicer({ scheduler: sched, post: () => { throw new Error('disposed'); } });
    await rejection(s.pullFn(1)(0, 0, 0, 4));
    assert.equal(sched.pending().length, 0);
  });

  it('a duplicate sequence number is refused instead of replacing the first', async () => {
    const { s } = rig();
    const fn = s.pullFn(1);
    const first = fn(0, 0, 0, 4);
    const dup = fn(0, 0, 0, 4);
    assert.match((await rejection(dup)).message, /Duplicate|duplicate/);
    s.handleResult({ srcId: 1, seq: 0, segments: [seg(0, 0, 4)], data: new ArrayBuffer(4) });
    await first;
  });

  it('a PullFn made before closeAll() (an old webview document) can never reach the next document, whose ids restart at 1', async () => {
    const { s, posted } = rig();
    const old = s.pullFn(1);
    s.closeAll();
    const before = posted.length;
    await rejection(old(0, 0, 0, 4));
    assert.equal(posted.length, before, 'nothing was posted to the new document');
    const fresh = s.pullFn(1)(0, 0, 0, 4);
    assert.equal(posted.length, before + 1, 'a PullFn made after the reload works');
    s.handleResult({ srcId: 1, seq: 0, segments: [seg(0, 0, 4)], data: new ArrayBuffer(4) });
    await fresh;
  });
});
