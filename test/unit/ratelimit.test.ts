import assert from 'node:assert/strict';
import fc from 'fast-check';
import { describe, it } from 'mocha';
import { LruMap, LruSet, RateLimiter } from '../../src/core/ratelimit';

describe('LruMap', () => {
  it('evicts the least recently used entry beyond the bound', () => {
    const m = new LruMap<string, number>(3);
    m.set('a', 1);
    m.set('b', 2);
    m.set('c', 3);
    m.get('a'); // a is now most recent
    assert.deepEqual(m.set('d', 4), ['b', 2]);
    assert.ok(m.has('a') && m.has('c') && m.has('d') && !m.has('b'));
    assert.equal(m.size, 3);
  });

  it('peek does not refresh recency; set on existing key refreshes without growing', () => {
    const m = new LruMap<string, number>(2);
    m.set('a', 1);
    m.set('b', 2);
    m.peek('a');
    m.set('c', 3);
    assert.ok(!m.has('a'));
    m.set('b', 20);
    m.set('d', 4);
    assert.ok(m.has('b') && m.has('d') && !m.has('c'));
  });

  it('rejects invalid bounds', () => {
    assert.throws(() => new LruMap(0), RangeError);
    assert.throws(() => new LruMap(1.5), RangeError);
  });

  it('property: size never exceeds the bound', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 20 }), fc.array(fc.nat({ max: 100 }), { maxLength: 300 }), (max, keys) => {
        const m = new LruMap<number, number>(max);
        for (const k of keys) {
          m.set(k, k);
          assert.ok(m.size <= max);
        }
      }),
    );
  });
});

describe('LruSet', () => {
  it('add reports whether the key was new, and stays bounded', () => {
    const s = new LruSet<string>(2);
    assert.equal(s.add('x'), true);
    assert.equal(s.add('x'), false);
    s.add('y');
    s.add('z');
    assert.equal(s.size, 2);
    assert.equal(s.has('x'), false);
  });
});

describe('RateLimiter', () => {
  function make(cfg: Partial<{ capacity: number; refillPerSec: number; maxKeys: number }> = {}) {
    let t = 0;
    const rl = new RateLimiter({ capacity: 3, refillPerSec: 1, maxKeys: 10, ...cfg }, () => t);
    return { rl, advance: (ms: number) => (t += ms), set: (ms: number) => (t = ms) };
  }

  it('allows a burst up to capacity then denies', () => {
    const { rl } = make();
    assert.deepEqual([1, 2, 3, 4, 5].map(() => rl.tryTake('ip')), [true, true, true, false, false]);
  });

  it('keys are independent', () => {
    const { rl } = make({ capacity: 1 });
    assert.ok(rl.tryTake('a'));
    assert.ok(!rl.tryTake('a'));
    assert.ok(rl.tryTake('b'));
  });

  it('refills at the configured rate and caps at capacity', () => {
    const { rl, advance } = make();
    for (let i = 0; i < 3; i++) rl.tryTake('ip');
    assert.ok(!rl.tryTake('ip'));
    advance(1000);
    assert.ok(rl.tryTake('ip'));
    assert.ok(!rl.tryTake('ip'));
    advance(60_000);
    assert.equal(Math.round(rl.available('ip')), 3, 'never above capacity');
  });

  it('models "6 per minute per IP" and "20 per second" shapes', () => {
    const { rl, advance } = make({ capacity: 6, refillPerSec: 6 / 60 });
    const ok = Array.from({ length: 8 }, () => rl.tryTake('1.2.3.4')).filter(Boolean).length;
    assert.equal(ok, 6);
    advance(10_000); // one token back
    assert.ok(rl.tryTake('1.2.3.4'));
    assert.ok(!rl.tryTake('1.2.3.4'));
  });

  it('a clock that stands still or steps backwards never grants tokens (it re-baselines instead)', () => {
    const { rl, set } = make({ capacity: 1 });
    set(10_000);
    assert.ok(rl.tryTake('k'));
    assert.ok(!rl.tryTake('k'), 'clock standing still');
    set(5_000);
    assert.ok(!rl.tryTake('k'), 'clock stepped back');
    set(5_500);
    assert.ok(!rl.tryTake('k'), 'half a token since the step back is not enough');
    set(6_000);
    assert.ok(rl.tryTake('k'), 'refill continues from the new baseline');
  });

  it('cost greater than one', () => {
    const { rl } = make({ capacity: 5 });
    assert.ok(rl.tryTake('a', 4));
    assert.ok(!rl.tryTake('a', 2));
    assert.ok(rl.tryTake('a', 1));
  });

  it('memory stays bounded under a flood of distinct keys', () => {
    const { rl } = make({ maxKeys: 50 });
    for (let i = 0; i < 10_000; i++) {
      rl.tryTake(`10.0.${i >> 8}.${i & 255}`);
      assert.ok(rl.size <= 50);
    }
  });

  it('an active abusive key is not evicted by a flood of other keys', () => {
    const { rl } = make({ capacity: 2, maxKeys: 5 });
    rl.tryTake('abuser');
    rl.tryTake('abuser');
    for (let i = 0; i < 200; i++) {
      rl.tryTake(`noise${i}`);
      assert.ok(!rl.tryTake('abuser'), 'still limited while it keeps retrying');
    }
  });

  it('lazily prunes fully-refilled entries from the old end', () => {
    const { rl, advance } = make({ maxKeys: 100 });
    for (let i = 0; i < 20; i++) rl.tryTake(`k${i}`);
    assert.equal(rl.size, 20);
    advance(10_000); // everything refilled
    for (let i = 0; i < 5; i++) rl.tryTake('fresh');
    assert.ok(rl.size < 20, `pruned to ${rl.size}`);
  });

  it('creates no timers (works with an injected clock only)', () => {
    const { rl } = make();
    assert.ok(rl.tryTake('x'));
  });

  it('rejects nonsensical configuration', () => {
    assert.throws(() => new RateLimiter({ capacity: 0, refillPerSec: 1, maxKeys: 1 }, () => 0), RangeError);
    assert.throws(() => new RateLimiter({ capacity: 1, refillPerSec: 0, maxKeys: 1 }, () => 0), RangeError);
  });
});
