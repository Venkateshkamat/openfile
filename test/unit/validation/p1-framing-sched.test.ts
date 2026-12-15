// Phase 1 validation (adversarial): framing, scheduler, rate limiter / LRU.
// Tests prefixed [BUG] demonstrate a defect and are expected to FAIL until it is fixed.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, it } from 'mocha';
import fc from 'fast-check';
import { FrameReader, FramingError, encodeFrame, frameBody } from '../../../src/core/framing';
import { LruMap, LruSet, RateLimiter } from '../../../src/core/ratelimit';
import { FakeScheduler, RealScheduler } from '../../../src/core/scheduler';

const SCHEDULER_JS = path.resolve(__dirname, '../../../src/core/scheduler.js');

describe('p1 validation: FrameReader', function () {
  this.timeout(60_000);

  it('[BUG][major] a 60,000-byte frame delivered as 60,000 one-byte chunks is assembled in linear time', () => {
    // take() shifts the chunk array once per chunk: O(n^2). 50k chunks ~2 s, 200k chunks ~30 s of
    // blocked event loop in the leader, reachable by any LAN peer that completes the handshake.
    const n = 60_000;
    const r = new FrameReader(4 * 1024 * 1024);
    const hdr = Buffer.alloc(4);
    hdr.writeUInt32BE(n);
    r.feed(hdr);
    const one = Buffer.from([7]);
    const t0 = process.hrtime.bigint();
    for (let i = 0; i < n; i++) r.feed(one);
    const frame = r.next();
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    assert.ok(frame && frame.length === n + 4);
    assert.ok(ms < 1000, `assembling took ${ms.toFixed(0)} ms (quadratic chunk handling)`);
  });

  it('many tiny frames in one big chunk: bounded work and exact output', () => {
    const frames: Buffer[] = [];
    for (let i = 0; i < 100_000; i++) frames.push(encodeFrame(Buffer.from([i & 255])));
    const wire = Buffer.concat(frames);
    const r = new FrameReader(96);
    const t0 = Date.now();
    const got = r.push(wire);
    assert.equal(got.length, 100_000);
    assert.ok(Date.now() - t0 < 3000);
    assert.equal(r.pendingBytes, 0);
    assert.equal(frameBody(got[99_999]!)[0], 99_999 & 255);
  });

  it('header split at every possible boundary still enforces the limit before any body arrives', () => {
    for (let cut = 1; cut < 4; cut++) {
      const r = new FrameReader(96);
      const h = Buffer.alloc(4);
      h.writeUInt32BE(0x7fffffff);
      r.feed(h.subarray(0, cut));
      assert.throws(() => r.feed(h.subarray(cut)), (e) => e instanceof FramingError && e.code === 'too-large');
    }
  });

  it('oversized frame hidden behind valid frames in the same chunk is caught when reached', () => {
    const r = new FrameReader(96);
    const big = Buffer.alloc(4);
    big.writeUInt32BE(97);
    r.feed(Buffer.concat([encodeFrame(Buffer.alloc(10, 1)), big]));
    assert.ok(r.next());
    assert.throws(() => r.next(), FramingError);
    assert.throws(() => r.feed(Buffer.from([1])), FramingError, 'poisoned');
  });

  it('returned frames are independent copies (mutating a returned frame does not corrupt the next one)', () => {
    const r = new FrameReader(96);
    const wire = Buffer.concat([encodeFrame(Buffer.alloc(8, 1)), encodeFrame(Buffer.alloc(8, 2))]);
    r.feed(wire);
    const a = r.next()!;
    a.fill(0xff);
    const b = r.next()!;
    assert.deepEqual(frameBody(b), Buffer.alloc(8, 2));
  });

  it('property: arbitrary chunking of an arbitrary byte stream never yields a frame over the limit', () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 600 }), fc.array(fc.integer({ min: 1, max: 40 }), { minLength: 1, maxLength: 80 }), (bytes, cuts) => {
        const r = new FrameReader(40);
        let pos = 0;
        let i = 0;
        try {
          while (pos < bytes.length) {
            const n = cuts[i++ % cuts.length]!;
            for (const f of r.push(bytes.subarray(pos, pos + n))) assert.ok(f.length <= 44 && f.length >= 5);
            pos += n;
          }
        } catch (e) {
          assert.ok(e instanceof FramingError);
        }
      }),
      { numRuns: 300 },
    );
  });
});

describe('p1 validation: FakeScheduler semantics', () => {
  it('same-deadline timers fire in creation order, including ones created by callbacks at the same instant', () => {
    const s = new FakeScheduler();
    const log: string[] = [];
    s.timeout(10, () => {
      log.push('a');
      s.timeout(0, () => log.push('a-zero'));
    });
    s.timeout(10, () => log.push('b'));
    s.timeout(10, () => log.push('c'));
    s.advance(10);
    assert.deepEqual(log, ['a', 'b', 'c', 'a-zero']);
  });

  it('a callback can cancel a later timer, a timer that is already firing, and itself without effect', () => {
    const s = new FakeScheduler();
    const log: string[] = [];
    let self: { cancel(): void } | undefined;
    const later = s.timeout(20, () => log.push('later'));
    self = s.timeout(10, () => {
      log.push('first');
      later.cancel();
      self!.cancel(); // already fired: no-op
    });
    s.advance(100);
    assert.deepEqual(log, ['first']);
    assert.equal(s.pending().length, 0);
  });

  it('repeating timers do not drift and fire on the boundary', () => {
    const s = new FakeScheduler();
    const at: number[] = [];
    s.repeating(30, () => at.push(s.monotonic()), 'x');
    s.advance(29);
    assert.deepEqual(at, []);
    s.advance(1);
    s.advance(95);
    assert.deepEqual(at, [30, 60, 90, 120]);
    assert.equal(s.pending()[0]!.at, 150);
  });

  it('a throwing callback leaves the scheduler consistent: remaining timers still fire on the next advance', () => {
    const s = new FakeScheduler();
    const log: string[] = [];
    s.timeout(5, () => {
      throw new Error('boom');
    });
    s.timeout(6, () => log.push('six'));
    assert.throws(() => s.advance(10), /boom/);
    assert.deepEqual(log, []);
    s.advance(10);
    assert.deepEqual(log, ['six']);
    assert.equal(s.pending().length, 0);
  });

  it('advance(0) fires exactly the timers that are due now and nothing else', () => {
    const s = new FakeScheduler();
    const log: string[] = [];
    s.timeout(0, () => log.push('now'));
    s.timeout(1, () => log.push('soon'));
    s.advance(0);
    assert.deepEqual(log, ['now']);
  });

  it('a timer created inside a callback is measured from the callback time, not from the end of advance()', () => {
    const s = new FakeScheduler();
    const log: number[] = [];
    s.timeout(10, () => s.timeout(10, () => log.push(s.monotonic())));
    s.advance(1000);
    assert.deepEqual(log, [20]);
    assert.equal(s.monotonic(), 1000);
  });

  it('the wall clock and the monotonic clock advance together but jumpWall only moves the wall clock', () => {
    const s = new FakeScheduler(5000);
    s.advance(100);
    s.jumpWall(-1000);
    s.advance(100);
    assert.equal(s.monotonic(), 200);
    assert.equal(s.now(), 5000 + 200 - 1000);
  });
});

describe('p1 validation: RealScheduler', function () {
  this.timeout(30_000);

  function child(code: string) {
    const t0 = Date.now();
    const r = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8', timeout: 10_000 });
    return { ...r, ms: Date.now() - t0 };
  }

  it('default timeout() and repeating() are unref()ed: a process whose only work is scheduler timers exits at once', () => {
    const r = child(
      `const {RealScheduler}=require(${JSON.stringify(SCHEDULER_JS)});` +
        `const s=new RealScheduler(); s.timeout(5000,()=>console.log('T')); s.repeating(500,()=>console.log('R'),'x');`,
    );
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '', 'nothing fired because the process did not wait');
    assert.ok(r.ms < 3000, `took ${r.ms} ms`);
  });

  it('RealScheduler(false) keeps the process alive until the timer fires', () => {
    const r = child(
      `const {RealScheduler}=require(${JSON.stringify(SCHEDULER_JS)});` + `new RealScheduler(false).timeout(300,()=>console.log('fired'));`,
    );
    assert.equal(r.status, 0);
    assert.equal(r.stdout.trim(), 'fired');
  });

  it('repeating can cancel itself from inside its callback and then never fires again', async () => {
    const s = new RealScheduler();
    let n = 0;
    const h = s.repeating(
      2,
      () => {
        n++;
        if (n === 3) h.cancel();
      },
      't',
    );
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(n, 3);
  });

  it('now() is wall-clock ms and monotonic() never decreases', () => {
    const s = new RealScheduler();
    let prev = s.monotonic();
    for (let i = 0; i < 1000; i++) {
      const m = s.monotonic();
      assert.ok(m >= prev);
      prev = m;
    }
    assert.ok(Math.abs(s.now() - Date.now()) < 50);
  });
});

describe('p1 validation: LruMap / LruSet / RateLimiter', () => {
  it('LruMap(1) keeps only the newest key and reports the eviction', () => {
    const m = new LruMap<string, number>(1);
    assert.equal(m.set('a', 1), undefined);
    assert.deepEqual(m.set('b', 2), ['a', 1]);
    assert.equal(m.size, 1);
    assert.equal(m.set('b', 3), undefined, 'updating the sole key does not evict it');
    assert.equal(m.peek('b'), 3);
  });

  it('LruMap rejects non-integer, zero, NaN and negative bounds', () => {
    for (const n of [0, -1, 1.5, NaN, Infinity]) assert.throws(() => new LruMap(n as number), RangeError);
  });

  it('LruMap.get refreshes recency, peek does not; eviction picks the least recently used', () => {
    const m = new LruMap<number, number>(3);
    m.set(1, 1);
    m.set(2, 2);
    m.set(3, 3);
    m.peek(1);
    m.get(2);
    const ev = m.set(4, 4);
    assert.deepEqual(ev, [1, 1]);
    assert.deepEqual([...m.entries()].map(([k]) => k), [3, 2, 4]);
  });

  it('LruMap stores undefined values distinctly from missing keys', () => {
    const m = new LruMap<string, undefined>(2);
    m.set('u', undefined);
    assert.equal(m.has('u'), true);
    assert.equal(m.get('u'), undefined);
    assert.equal(m.size, 1);
  });

  it('pruneOldest drops from the oldest end only, stops at the first keeper, honours max, survives mutation', () => {
    const m = new LruMap<number, number>(100);
    for (let i = 0; i < 20; i++) m.set(i, i);
    assert.equal(m.pruneOldest((k) => k < 3, 8), 3);
    assert.equal(m.pruneOldest(() => true, 4), 4);
    assert.equal(m.size, 13);
    assert.equal(m.pruneOldest((k) => k === 99), 0);
  });

  it('LruMap stays bounded and ordered under 100k random operations', () => {
    const m = new LruMap<number, number>(64);
    let seed = 1;
    for (let i = 0; i < 100_000; i++) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      const k = seed % 500;
      if (seed & 0x10000) m.get(k);
      else m.set(k, i);
      assert.ok(m.size <= 64);
    }
  });

  it('LruSet.add is true only for new keys and forgets the oldest beyond the bound', () => {
    const s = new LruSet<string>(2);
    assert.equal(s.add('a'), true);
    assert.equal(s.add('a'), false);
    s.add('b');
    s.add('a'); // refresh: order is now b, a
    s.add('c'); // evicts b
    assert.equal(s.size, 2);
    assert.equal(s.has('b'), false);
    assert.equal(s.has('a') && s.has('c'), true);
  });

  it('RateLimiter: refill is exact at the nominal period for the spec rates (no float stall)', () => {
    for (const [cap, rate] of [
      [6, 6 / 60],
      [20, 20 / 60],
      [20, 20],
      [200, 200],
      [3, 3],
    ] as const) {
      let t = 0;
      const l = new RateLimiter({ capacity: cap, refillPerSec: rate, maxKeys: 4 }, () => t);
      for (let i = 0; i < cap; i++) assert.ok(l.tryTake('k'));
      assert.ok(!l.tryTake('k'));
      t += 1000 / rate;
      assert.ok(l.tryTake('k'), `cap ${cap} rate ${rate}`);
    }
  });

  it('RateLimiter: never more than capacity tokens regardless of idle time or tiny steps', () => {
    let t = 0;
    const l = new RateLimiter({ capacity: 5, refillPerSec: 100, maxKeys: 4 }, () => t);
    t += 3_600_000;
    assert.equal(l.available('k'), 5);
    let ok = 0;
    for (let i = 0; i < 50; i++) if (l.tryTake('k')) ok++;
    assert.equal(ok, 5);
  });

  it('RateLimiter: memory is bounded by maxKeys under a spoofed-source flood', () => {
    let t = 0;
    const l = new RateLimiter({ capacity: 2, refillPerSec: 1, maxKeys: 32 }, () => t);
    for (let i = 0; i < 50_000; i++) {
      t += 1;
      l.tryTake(`10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`);
      assert.ok(l.size <= 32);
    }
  });
});
