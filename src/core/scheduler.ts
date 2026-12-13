// The ONLY place in src/ allowed to create timers (spec §2.1). A unit test scans the sources for
// global setTimeout/setInterval/setImmediate anywhere else. Everything time-driven takes a Scheduler
// so tests can run it under FakeScheduler without real waiting.

import { performance } from 'node:perf_hooks';

export interface TimerHandle {
  cancel(): void;
}

export interface Scheduler {
  /** One-shot timer. Allowed only for in-flight work (handshakes, requests, keepalive, backoff). */
  timeout(ms: number, fn: () => void): TimerHandle;
  /**
   * The ONE allowed repeating use: the discovery refresh, only while a panel is visible and focused.
   * `tag` names the purpose so tests can audit that nothing else repeats.
   */
  repeating(ms: number, fn: () => void, tag: string): TimerHandle;
  /** Wall clock (ms since epoch). May jump. Used for expiry deadlines and packet timestamps. */
  now(): number;
  /** Monotonic clock (ms). Never goes backwards; used together with now() when re-checking on wake. */
  monotonic(): number;
}

/** Largest delay setTimeout supports; bigger values silently fire immediately in Node. */
export const MAX_DELAY_MS = 2 ** 31 - 1;

/** Shared by both schedulers so they agree: finite, >= 0 (> 0 when repeating), <= 2^31-1. */
function checkDelay(ms: number, repeating: boolean): void {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0 || ms > MAX_DELAY_MS) {
    throw new RangeError(`timer delay must be a finite number in [0, ${MAX_DELAY_MS}] ms`);
  }
  if (repeating && ms <= 0) throw new RangeError('repeating interval must be > 0');
}

export class RealScheduler implements Scheduler {
  /**
   * @param unref when true (default) timers never keep the process alive. The extension host and
   *              tests are kept alive by sockets, not by our timers.
   */
  constructor(private readonly unref = true) {}

  timeout(ms: number, fn: () => void): TimerHandle {
    checkDelay(ms, false);
    const t = setTimeout(fn, ms);
    if (this.unref) t.unref();
    return { cancel: () => clearTimeout(t) };
  }

  repeating(ms: number, fn: () => void, _tag: string): TimerHandle {
    checkDelay(ms, true);
    const t = setInterval(fn, ms);
    if (this.unref) t.unref();
    return { cancel: () => clearInterval(t) };
  }

  now(): number {
    return Date.now();
  }

  monotonic(): number {
    return performance.now();
  }
}

export interface PendingTimer {
  id: number;
  /** Absolute monotonic time at which it fires next. */
  at: number;
  repeating: boolean;
  tag: string | undefined;
  ms: number;
}

interface FakeTimer extends PendingTimer {
  fn: () => void;
}

/** Deterministic scheduler for tests. Time only moves when advance() is called. */
export class FakeScheduler implements Scheduler {
  private mono = 0;
  private wallOffset: number;
  private nextId = 1;
  private timers = new Map<number, FakeTimer>();

  constructor(startWall = 1_700_000_000_000) {
    this.wallOffset = startWall;
  }

  timeout(ms: number, fn: () => void): TimerHandle {
    checkDelay(ms, false);
    return this.add(ms, fn, false, undefined);
  }

  repeating(ms: number, fn: () => void, tag: string): TimerHandle {
    checkDelay(ms, true);
    return this.add(ms, fn, true, tag);
  }

  now(): number {
    return this.wallOffset + this.mono;
  }

  monotonic(): number {
    return this.mono;
  }

  /** Step the wall clock without moving monotonic time (simulates a clock change or system sleep). */
  jumpWall(deltaMs: number): void {
    this.wallOffset += deltaMs;
  }

  /** Timers that have not fired and not been cancelled, soonest first. */
  pending(): PendingTimer[] {
    return [...this.timers.values()]
      .sort((a, b) => a.at - b.at || a.id - b.id)
      .map(({ id, at, repeating, tag, ms }) => ({ id, at, repeating, tag, ms }));
  }

  /** Move both clocks forward, firing due timers in order (including ones scheduled by callbacks). */
  advance(ms: number): void {
    if (ms < 0) throw new Error('cannot go backwards');
    const target = this.mono + ms;
    for (;;) {
      let next: FakeTimer | undefined;
      for (const t of this.timers.values()) {
        if (t.at <= target && (!next || t.at < next.at || (t.at === next.at && t.id < next.id))) next = t;
      }
      if (!next) break;
      this.mono = Math.max(this.mono, next.at);
      if (next.repeating) next.at += Math.max(1, next.ms);
      else this.timers.delete(next.id);
      next.fn();
    }
    this.mono = target;
  }

  private add(ms: number, fn: () => void, repeating: boolean, tag: string | undefined): TimerHandle {
    const id = this.nextId++;
    const delay = ms;
    this.timers.set(id, { id, at: this.mono + delay, repeating, tag, ms: delay, fn });
    return { cancel: () => void this.timers.delete(id) };
  }
}
