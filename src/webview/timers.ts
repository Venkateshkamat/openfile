// The ONLY timer user in webview/ (spec §2.1, §2.4). Every timer is created here and every timer is cancelled the
// moment the panel is hidden: a hidden panel runs no timers and no animation-frame loops. Never create a timer
// anywhere else in this directory.

export interface TimerApi {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const realTimers: TimerApi = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export interface UiTimer {
  cancel(): void;
}

export class UiScheduler {
  private readonly live = new Set<unknown>();
  private paused = false;

  constructor(private readonly api: TimerApi = realTimers) {}

  /** One-shot. While paused (panel hidden) nothing is scheduled and `undefined` is returned. */
  after(ms: number, fn: () => void): UiTimer | undefined {
    if (this.paused) return undefined;
    const handle = this.api.set(() => {
      this.live.delete(handle);
      fn();
    }, Math.max(0, ms));
    this.live.add(handle);
    return {
      cancel: () => {
        if (this.live.delete(handle)) this.api.clear(handle);
      },
    };
  }

  /** Hide: cancel everything. Show: allow timers again (callers re-arm what they need). */
  setPaused(paused: boolean): void {
    this.paused = paused;
    if (paused) this.cancelAll();
  }

  cancelAll(): void {
    for (const h of this.live) this.api.clear(h);
    this.live.clear();
  }

  get pending(): number {
    return this.live.size;
  }
}
