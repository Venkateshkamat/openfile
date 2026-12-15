import assert from 'node:assert/strict';
import { describe, it } from 'mocha';
import { FakeScheduler, RealScheduler } from '../../src/core/scheduler';

describe('FakeScheduler', () => {
  it('fires one-shot timers in time order when advanced', () => {
    const s = new FakeScheduler();
    const log: string[] = [];
    s.timeout(300, () => log.push('c'));
    s.timeout(100, () => log.push('a'));
    s.timeout(200, () => log.push('b'));
    s.advance(99);
    assert.deepEqual(log, []);
    s.advance(1);
    assert.deepEqual(log, ['a']);
    s.advance(500);
    assert.deepEqual(log, ['a', 'b', 'c']);
    assert.equal(s.pending().length, 0);
  });

  it('cancel prevents firing and is idempotent', () => {
    const s = new FakeScheduler();
    let n = 0;
    const h = s.timeout(10, () => n++);
    h.cancel();
    h.cancel();
    s.advance(100);
    assert.equal(n, 0);
    assert.equal(s.pending().length, 0);
  });

  it('lists pending timers with repeating flag and tag', () => {
    const s = new FakeScheduler();
    s.timeout(50, () => undefined);
    s.repeating(20_000, () => undefined, 'discovery-refresh');
    const p = s.pending();
    assert.equal(p.length, 2);
    assert.deepEqual(p.map((t) => [t.repeating, t.tag]), [[false, undefined], [true, 'discovery-refresh']]);
  });

  it('repeating timers re-arm and can be cancelled from inside their callback', () => {
    const s = new FakeScheduler();
    let n = 0;
    const h = s.repeating(10, () => {
      n++;
      if (n === 3) h.cancel();
    }, 't');
    s.advance(1000);
    assert.equal(n, 3);
    assert.equal(s.pending().length, 0);
  });

  it('a repeating timer fires once per period during a long advance', () => {
    const s = new FakeScheduler();
    let n = 0;
    s.repeating(100, () => n++, 't');
    s.advance(1050);
    assert.equal(n, 10);
  });

  it('timers scheduled by callbacks inside the advance window also fire', () => {
    const s = new FakeScheduler();
    const log: number[] = [];
    s.timeout(10, () => {
      log.push(s.monotonic());
      s.timeout(10, () => log.push(s.monotonic()));
    });
    s.advance(25);
    assert.deepEqual(log, [10, 20]);
    assert.equal(s.monotonic(), 25);
  });

  it('clocks: now() is wall, monotonic() is separate and jumpWall moves only the wall clock', () => {
    const s = new FakeScheduler(1000);
    assert.equal(s.now(), 1000);
    s.advance(500);
    assert.equal(s.now(), 1500);
    assert.equal(s.monotonic(), 500);
    s.jumpWall(-300);
    assert.equal(s.now(), 1200);
    assert.equal(s.monotonic(), 500);
    s.jumpWall(10 * 60_000); // laptop slept
    assert.equal(s.monotonic(), 500);
  });

  it('refuses to go backwards or to repeat at interval 0', () => {
    const s = new FakeScheduler();
    assert.throws(() => s.advance(-1));
    assert.throws(() => s.repeating(0, () => undefined, 'x'));
  });

  it('timeouts of 0 fire on the next advance, not synchronously', () => {
    const s = new FakeScheduler();
    let n = 0;
    s.timeout(0, () => n++);
    assert.equal(n, 0);
    s.advance(0);
    assert.equal(n, 1);
  });
});

describe('RealScheduler', () => {
  it('fires a timeout, supports cancel, and exposes both clocks', async () => {
    const s = new RealScheduler();
    const fired = await new Promise<boolean>((resolve) => {
      s.timeout(5, () => resolve(true));
      // keep the process alive: timers are unref'd by design
      const keep = setTimeout(() => resolve(false), 1000);
      keep.unref?.();
      void keep;
    });
    assert.ok(fired);
    let cancelled = false;
    const h = s.timeout(5, () => (cancelled = true));
    h.cancel();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(cancelled, false);
    assert.ok(Math.abs(s.now() - Date.now()) < 1000);
    const m1 = s.monotonic();
    assert.ok(s.monotonic() >= m1);
  });

  it('timers are unref()ed by default so they never keep the process alive', () => {
    const s = new RealScheduler();
    // cannot observe unref directly through the handle; assert via the underlying implementation
    const orig = global.setTimeout;
    let unrefCalled = false;
    (global as { setTimeout: unknown }).setTimeout = ((fn: () => void, ms: number) => {
      const t = orig(fn, ms);
      const u = t.unref.bind(t);
      t.unref = () => {
        unrefCalled = true;
        return u();
      };
      return t;
    }) as typeof setTimeout;
    try {
      s.timeout(10_000, () => undefined).cancel();
    } finally {
      global.setTimeout = orig;
    }
    assert.ok(unrefCalled);
  });

  it('repeating fires repeatedly until cancelled', async () => {
    const s = new RealScheduler();
    let n = 0;
    const h = s.repeating(5, () => n++, 'test');
    await new Promise((r) => setTimeout(r, 60));
    h.cancel();
    const at = n;
    assert.ok(at >= 2, `fired ${at} times`);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(n, at);
  });
});
