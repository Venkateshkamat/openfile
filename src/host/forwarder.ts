// Engine events -> webview messages (spec §2.4): a snapshot is sent only when its content changed, at most 10
// times per second, and only while the panel is visible; progress is coalesced into at most 10 messages per
// second. While hidden nothing is posted for state or progress (pull traffic is separate and never gated).
// The only timer is one trailing one-shot through the injected Scheduler, alive only while changes are queued.

import type { EngineEvent, EngineSnapshot } from '../core/engine/types';
import type { Scheduler, TimerHandle } from '../core/scheduler';
import type { HostMessage } from './protocol';

export interface ForwarderOptions {
  scheduler: Scheduler;
  /** Deliver a message to the webview. */
  post(msg: HostMessage): void;
  /** Minimum gap between two messages of the same kind. Default 110 ms: at most 10 in ANY 1 s window, even with delivery jitter (spec: at most 10/s). */
  minIntervalMs?: number;
}

/** The content of a snapshot without the revision counter (rev bumps on every event even if nothing changed). */
export function snapshotKey(s: EngineSnapshot): string {
  return JSON.stringify({ ...s, rev: 0 });
}

export class SnapshotForwarder {
  private readonly scheduler: Scheduler;
  private readonly post: (m: HostMessage) => void;
  private readonly minInterval: number;
  private visible = false;
  private latest: EngineSnapshot | undefined;
  private lastKey: string | undefined;
  private lastStateAt = Number.NEGATIVE_INFINITY;
  private stateTimer: TimerHandle | undefined;
  private readonly progress = new Map<string, { transferId: string; bytes: number; totalBytes: number }>();
  private progressDirty = new Set<string>();
  private lastProgressAt = Number.NEGATIVE_INFINITY;
  private progressTimer: TimerHandle | undefined;
  private disposed = false;

  constructor(opts: ForwarderOptions) {
    this.scheduler = opts.scheduler;
    this.post = opts.post;
    this.minInterval = opts.minIntervalMs ?? 110;
  }

  /** Feed an engine event. */
  onEvent(e: EngineEvent): void {
    if (this.disposed) return;
    if (e.type === 'state') {
      this.latest = e.snapshot;
      const live = new Set(e.snapshot.transfers.map((t) => t.id));
      for (const id of [...this.progress.keys()]) if (!live.has(id)) this.progress.delete(id);
      this.progressDirty = new Set([...this.progressDirty].filter((id) => live.has(id)));
      if (this.visible) this.scheduleState();
    } else if (e.type === 'progress') {
      this.progress.set(e.transferId, { transferId: e.transferId, bytes: e.bytes, totalBytes: e.totalBytes });
      this.progressDirty.add(e.transferId);
      if (this.visible) this.scheduleProgress();
    }
  }

  /** Mirror of the view's visibility. Becoming visible sends whatever changed meanwhile, at once. */
  setVisible(visible: boolean): void {
    if (this.disposed || visible === this.visible) return;
    this.visible = visible;
    if (visible) {
      this.sendState(true);
      for (const id of this.progress.keys()) this.progressDirty.add(id);
      this.sendProgress();
    } else {
      this.cancelTimers();
    }
  }

  /** A new webview document: it knows nothing, so the next snapshot must go out even if unchanged. */
  reset(): void {
    this.lastKey = undefined;
    this.lastStateAt = Number.NEGATIVE_INFINITY;
  }

  /** Send the latest snapshot now, whatever the visibility and throttle (the webview said `ready`, test hook). */
  flush(): void {
    if (this.disposed) return;
    this.sendState(true);
    for (const id of this.progress.keys()) this.progressDirty.add(id);
    this.sendProgress();
  }

  dispose(): void {
    this.disposed = true;
    this.cancelTimers();
    this.progress.clear();
    this.progressDirty.clear();
  }

  private cancelTimers(): void {
    this.stateTimer?.cancel();
    this.stateTimer = undefined;
    this.progressTimer?.cancel();
    this.progressTimer = undefined;
  }

  private scheduleState(): void {
    if (this.stateTimer) return; // a trailing send is already queued and will use the newest snapshot
    const wait = this.lastStateAt + this.minInterval - this.scheduler.monotonic();
    if (wait <= 0) {
      this.sendState(false);
      return;
    }
    this.stateTimer = this.scheduler.timeout(wait, () => {
      this.stateTimer = undefined;
      if (this.visible && !this.disposed) this.sendState(false);
    });
  }

  private sendState(_force: boolean): void {
    const s = this.latest;
    if (!s) return;
    const key = snapshotKey(s);
    if (key === this.lastKey) return; // nothing changed since the last post: the webview already has it
    this.lastKey = key;
    this.lastStateAt = this.scheduler.monotonic();
    this.post({ type: 'state', snapshot: s });
  }

  private scheduleProgress(): void {
    if (this.progressTimer) return;
    const wait = this.lastProgressAt + this.minInterval - this.scheduler.monotonic();
    if (wait <= 0) {
      this.sendProgress();
      return;
    }
    this.progressTimer = this.scheduler.timeout(wait, () => {
      this.progressTimer = undefined;
      if (this.visible && !this.disposed) this.sendProgress();
    });
  }

  private sendProgress(): void {
    if (this.progressDirty.size === 0) return;
    const items = [...this.progressDirty].map((id) => this.progress.get(id)).filter((x): x is NonNullable<typeof x> => x !== undefined);
    this.progressDirty.clear();
    if (items.length === 0) return;
    this.lastProgressAt = this.scheduler.monotonic();
    this.post({ type: 'progress', items });
  }
}
