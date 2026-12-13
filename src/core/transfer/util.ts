// Small shared helpers for the transfer engine.

import { randomBytes } from 'node:crypto';
import type { Scheduler } from '../scheduler';

/** Random hex id (request ids, test ids). */
export function randomId(bytes = 8): string {
  return randomBytes(bytes).toString('hex');
}

/**
 * Limits how often a progress callback fires (spec section 2: at most 10 renders/s) WITHOUT a timer:
 * a call is dropped if the last emission was less than `minIntervalMs` ago (monotonic clock). The
 * first call and any `force`d call always go through, so a final 100% is never lost.
 */
export class ProgressThrottle {
  private last = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly scheduler: Scheduler,
    private readonly minIntervalMs: number,
  ) {}

  emit(fn: () => void, force = false): void {
    const t = this.scheduler.monotonic();
    if (!force && t - this.last < this.minIntervalMs) return;
    this.last = t;
    fn();
  }
}
