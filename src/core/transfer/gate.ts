// Request admission for the receiver (spec section 1 and 7): per-device cooldown after decline or
// expiry, bounds on pending requests (1 per device id, 2 per source IP, 5 global), and the prompt
// queue (shown one at a time, pinned devices first). Pure bookkeeping, no I/O, no timers: the clock is
// the injected Scheduler's monotonic time and expired cooldowns are pruned lazily.

import { DEFAULT_LIMITS, type Limits } from '../limits';
import { LruMap } from '../ratelimit';
import type { Scheduler } from '../scheduler';

export class RequestGate {
  private readonly cooldowns = new LruMap<string, number>(512);
  private readonly reservations = new Map<string, { deviceId: string; ip: string }>();

  constructor(
    private readonly scheduler: Scheduler,
    private readonly limits: Limits = DEFAULT_LIMITS,
  ) {}

  /** True while the device is on its 30 s cooldown (new requests are answered `busy`). */
  inCooldown(deviceId: string): boolean {
    const until = this.cooldowns.peek(deviceId);
    if (until === undefined) return false;
    if (this.scheduler.monotonic() >= until) {
      this.cooldowns.delete(deviceId);
      return false;
    }
    return true;
  }

  startCooldown(deviceId: string): void {
    this.cooldowns.set(deviceId, this.scheduler.monotonic() + this.limits.session.cooldownMs);
  }

  /** Reserve one pending-request slot, or return false if a bound would be exceeded. */
  tryReserve(id: string, deviceId: string, ip: string): boolean {
    if (this.reservations.has(id)) return true;
    const s = this.limits.session;
    if (this.reservations.size >= s.pendingGlobal) return false;
    let perDevice = 0;
    let perIp = 0;
    for (const r of this.reservations.values()) {
      if (r.deviceId === deviceId) perDevice++;
      if (r.ip === ip) perIp++;
    }
    if (perDevice >= s.pendingPerDevice || perIp >= s.pendingPerIp) return false;
    this.reservations.set(id, { deviceId, ip });
    return true;
  }

  /** For the log: how many requests are pending in total, from this device and from this address. */
  describe(deviceId: string, ip: string): string {
    let perDevice = 0;
    let perIp = 0;
    for (const r of this.reservations.values()) {
      if (r.deviceId === deviceId) perDevice++;
      if (r.ip === ip) perIp++;
    }
    const s = this.limits.session;
    return `pending: ${this.reservations.size}/${s.pendingGlobal} total, ${perDevice}/${s.pendingPerDevice} from this device, ${perIp}/${s.pendingPerIp} from this address`;
  }

  release(id: string): void {
    this.reservations.delete(id);
  }

  get reserved(): number {
    return this.reservations.size;
  }
}

export interface QueueItem {
  readonly id: string;
  readonly pinned: boolean;
}

/**
 * One prompt at a time. The active item keeps its place until it is released; waiting items are
 * ordered pinned first, then first come first served.
 */
export class PromptQueue<T extends QueueItem> {
  private waiting: Array<{ item: T; seq: number }> = [];
  private current: T | undefined;
  private seq = 0;

  constructor(
    private readonly activate: (item: T) => void,
    private readonly changed: () => void,
  ) {}

  /** `changed` is a UI notification and `activate` runs host code: neither may stop the queue advancing. */
  private notify(): void {
    try {
      this.changed();
    } catch {
      /* ignore */
    }
  }

  /** Activate `item`; if that throws, drop it and move on to the next one. */
  private start(item: T | undefined): void {
    while (item) {
      try {
        this.activate(item);
        return;
      } catch {
        if (this.current === item) this.current = undefined;
        item = this.advance();
        this.notify();
      }
    }
  }

  get active(): T | undefined {
    return this.current;
  }

  get size(): number {
    return this.waiting.length + (this.current ? 1 : 0);
  }

  add(item: T): void {
    this.waiting.push({ item, seq: this.seq++ });
    const started = this.advance();
    this.notify();
    this.start(started);
  }

  /** Remove an item (answered, expired, withdrawn). Returns whether it was present. */
  remove(id: string): boolean {
    let found = false;
    if (this.current?.id === id) {
      this.current = undefined;
      found = true;
    } else {
      const i = this.waiting.findIndex((w) => w.item.id === id);
      if (i !== -1) {
        this.waiting.splice(i, 1);
        found = true;
      }
    }
    if (!found) return false;
    const started = this.advance();
    this.notify();
    this.start(started);
    return true;
  }

  /** Active first, then waiting in display order (pinned first, then arrival order). */
  order(): Array<{ item: T; state: 'active' | 'queued' }> {
    const out: Array<{ item: T; state: 'active' | 'queued' }> = [];
    if (this.current) out.push({ item: this.current, state: 'active' });
    const sorted = [...this.waiting].sort((a, b) => Number(b.item.pinned) - Number(a.item.pinned) || a.seq - b.seq);
    for (const w of sorted) out.push({ item: w.item, state: 'queued' });
    return out;
  }

  /** Pick the next item if nothing is active. Returns it so the caller can activate it after notifying. */
  private advance(): T | undefined {
    if (this.current || this.waiting.length === 0) return undefined;
    let best = 0;
    for (let i = 1; i < this.waiting.length; i++) {
      const a = this.waiting[i]!;
      const b = this.waiting[best]!;
      if (Number(a.item.pinned) > Number(b.item.pinned) || (a.item.pinned === b.item.pinned && a.seq < b.seq)) best = i;
    }
    const [picked] = this.waiting.splice(best, 1);
    this.current = picked!.item;
    return this.current;
  }
}
