// Bounded token buckets and LRU maps. No timers: the clock is injected and stale entries are pruned
// lazily on use (spec §2.1, §6). Memory is bounded by `maxKeys` no matter how many distinct keys an
// attacker invents (e.g. spoofed source IPs).

/** Insertion-ordered LRU map with a hard size bound. Oldest-used entries are evicted first. */
export class LruMap<K, V> {
  private readonly map = new Map<K, V>();

  constructor(readonly maxEntries: number) {
    if (!Number.isInteger(maxEntries) || maxEntries < 1) throw new RangeError('maxEntries must be >= 1');
  }

  get size(): number {
    return this.map.size;
  }

  has(key: K): boolean {
    return this.map.has(key);
  }

  /** Read without changing recency. */
  peek(key: K): V | undefined {
    return this.map.get(key);
  }

  /** Read and mark as most recently used. */
  get(key: K): V | undefined {
    if (!this.map.has(key)) return undefined;
    const v = this.map.get(key) as V;
    this.map.delete(key);
    this.map.set(key, v);
    return v;
  }

  /** Insert or update (marks most recently used). Returns the evicted entry, if any. */
  set(key: K, value: V): [K, V] | undefined {
    this.map.delete(key);
    this.map.set(key, value);
    if (this.map.size > this.maxEntries) {
      const oldest = this.map.entries().next().value as [K, V];
      this.map.delete(oldest[0]);
      return oldest;
    }
    return undefined;
  }

  delete(key: K): boolean {
    return this.map.delete(key);
  }

  clear(): void {
    this.map.clear();
  }

  /** Oldest-first iteration (does not touch recency). */
  entries(): IterableIterator<[K, V]> {
    return this.map.entries();
  }

  /** Remove entries from the oldest end while `shouldDrop` says so, at most `max` of them. */
  pruneOldest(shouldDrop: (key: K, value: V) => boolean, max = 8): number {
    let dropped = 0;
    for (const [k, v] of this.map) {
      if (dropped >= max || !shouldDrop(k, v)) break;
      this.map.delete(k);
      dropped++;
    }
    return dropped;
  }
}

export interface BucketConfig {
  /** Burst size: tokens available to a key that has been idle. */
  capacity: number;
  /** Sustained rate. */
  refillPerSec: number;
  /** Max distinct keys tracked (LRU-evicted beyond this). */
  maxKeys: number;
}

interface Bucket {
  tokens: number;
  at: number;
}

/**
 * Token bucket per string key. `now` returns milliseconds (monotonic preferred; pass
 * scheduler.monotonic).
 *
 * This is a smoothing limiter (burst + sustained rate), NOT an exact "at most N per window" counter:
 * use WindowLimiter for the spec's per-minute / per-second limits.
 *
 * Key eviction: under a flood of distinct keys (e.g. spoofed source addresses) the LRU can evict a
 * key's bucket, which resets that key to a full bucket. That can let one abuser burst again, which is
 * acceptable here because the global limits also apply and bound the total regardless of key churn.
 */
export class RateLimiter {
  private readonly buckets: LruMap<string, Bucket>;

  constructor(
    private readonly cfg: BucketConfig,
    private readonly now: () => number,
  ) {
    if (cfg.capacity <= 0 || cfg.refillPerSec <= 0) throw new RangeError('capacity and refill must be > 0');
    this.buckets = new LruMap(cfg.maxKeys);
  }

  /** Number of tracked keys (for tests and memory audits). */
  get size(): number {
    return this.buckets.size;
  }

  /** Try to consume `cost` tokens for `key`. Returns false when the key is over its limit. */
  tryTake(key: string, cost = 1): boolean {
    const t = this.now();
    this.prune(t);
    const b = this.refilled(this.buckets.get(key), t);
    const ok = b.tokens >= cost;
    if (ok) b.tokens -= cost;
    this.buckets.set(key, b);
    return ok;
  }

  /** Tokens currently available to `key` (does not consume or create). */
  available(key: string): number {
    return this.refilled(this.buckets.peek(key), this.now()).tokens;
  }

  private refilled(b: Bucket | undefined, t: number): Bucket {
    if (!b) return { tokens: this.cfg.capacity, at: t };
    const elapsed = Math.max(0, t - b.at); // tolerate a clock that stands still or steps back
    return { tokens: Math.min(this.cfg.capacity, b.tokens + (elapsed / 1000) * this.cfg.refillPerSec), at: t };
  }

  /** Lazily drop the oldest entries that have fully refilled: they are equivalent to absent. */
  private prune(t: number): void {
    this.buckets.pruneOldest((_k, b) => this.refilled(b, t).tokens >= this.cfg.capacity);
  }
}

/**
 * Bounded "have I seen this recently" set, e.g. discovery dedupe on (id, ts, sourceIP).
 * add() returns true if the key was new.
 */
export class LruSet<K> {
  private readonly lru: LruMap<K, true>;

  constructor(maxEntries: number) {
    this.lru = new LruMap(maxEntries);
  }

  get size(): number {
    return this.lru.size;
  }

  has(key: K): boolean {
    return this.lru.has(key);
  }

  add(key: K): boolean {
    const fresh = !this.lru.has(key);
    this.lru.set(key, true);
    return fresh;
  }

  delete(key: K): boolean {
    return this.lru.delete(key);
  }
}

/**
 * Exact sliding-window limiter: at most `max` admissions per `windowMs` for each key, i.e. any
 * half-open interval (t - windowMs, t] contains at most `max` admitted events for that key.
 * Per key it stores up to `max` timestamps, and keys are bounded by an LRU (`maxKeys`), so memory is
 * O(max * maxKeys). No timers: the clock is injected and expired entries are pruned lazily.
 *
 * Use one instance keyed per source IP and another with a constant key for a global limit. As with
 * RateLimiter, evicting a key under a flood of distinct keys resets that key's history, which is
 * acceptable because the global limit still applies. If the injected clock steps backwards, existing
 * timestamps simply age more slowly (conservative); pass a monotonic clock to avoid that.
 */
export class WindowLimiter {
  private readonly hits: LruMap<string, number[]>;
  private readonly max: number;
  private readonly windowMs: number;

  constructor(
    cfg: { max: number; windowMs: number; maxKeys: number },
    private readonly now: () => number,
  ) {
    if (!Number.isInteger(cfg.max) || cfg.max < 1) throw new RangeError('max must be an integer >= 1');
    if (!(cfg.windowMs > 0) || !Number.isFinite(cfg.windowMs)) throw new RangeError('windowMs must be > 0');
    this.max = cfg.max;
    this.windowMs = cfg.windowMs;
    this.hits = new LruMap(cfg.maxKeys);
  }

  /** Number of tracked keys. */
  get size(): number {
    return this.hits.size;
  }

  /** Admit and record one event for `key`, or return false if that would exceed `max` in the window. */
  tryTake(key: string): boolean {
    const t = this.now();
    this.pruneKeys(t);
    const list = this.hits.get(key) ?? [];
    this.expire(list, t);
    const ok = list.length < this.max;
    if (ok) list.push(t);
    this.hits.set(key, list);
    return ok;
  }

  /** Events currently counted against `key` (does not record anything). */
  count(key: string): number {
    const list = this.hits.peek(key);
    if (!list) return 0;
    const t = this.now();
    return list.filter((x) => x > t - this.windowMs).length;
  }

  private expire(list: number[], t: number): void {
    let drop = 0;
    while (drop < list.length && list[drop]! <= t - this.windowMs) drop++;
    if (drop > 0) list.splice(0, drop);
  }

  /** Drop the oldest keys whose newest event has expired: they are equivalent to absent. */
  private pruneKeys(t: number): void {
    this.hits.pruneOldest((_k, list) => list.length === 0 || list[list.length - 1]! <= t - this.windowMs);
  }
}
