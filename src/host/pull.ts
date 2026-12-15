// Pull servicing for dropped files (spec §7 "Pull protocol", §3.7 data paths): the engine asks for byte ranges
// of a selection whose File objects live in the webview. This class turns each engine `PullFn` call into a
// `pull` message for the webview and the matching `pull-result` back into a `PullResponse`.
//
//   * <= 4 outstanding per source (extra calls queue), each request <= 1 MiB;
//   * a 30 s timeout per pull (limits.transfer.pullTimeoutMs, through the Scheduler: never a global timer);
//   * an AbortSignal (the engine gave up) sends `pull-cancel` so the webview stops reading;
//   * a reply is checked before it is trusted: shape, segment arithmetic, payload size.
//
// vscode-free: it only needs a `post` function and a Scheduler.

import { DEFAULT_LIMITS, type Limits } from '../core/limits';
import type { Scheduler, TimerHandle } from '../core/scheduler';
import type { PullFn, PullResponse } from '../core/transfer';
import type { HostMessage, PullSegmentMsg } from './protocol';

export interface PullServicerOptions {
  scheduler: Scheduler;
  /** Delivers a message to the webview. Returns false (or throws) when there is no webview. */
  post(msg: HostMessage): boolean | void;
  limits?: Limits;
  log?: (message: string) => void;
}

interface Pending {
  srcId: number;
  seq: number;
  entryIndex: number;
  offset: number;
  maxBytes: number;
  signal: AbortSignal | undefined;
  resolve(r: PullResponse): void;
  reject(e: Error): void;
  timer?: TimerHandle;
  onAbort?: () => void;
  sent: boolean;
  done: boolean;
}

class SourceState {
  readonly queue: Pending[] = [];
  readonly active = new Map<number, Pending>();
  ended = false;
}

export class PullError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PullError';
  }
}

export class PullServicer {
  private readonly scheduler: Scheduler;
  private readonly post: (msg: HostMessage) => boolean | void;
  private readonly limits: Limits;
  private readonly log: (m: string) => void;
  private readonly sources = new Map<number, SourceState>();
  /** Sources the engine is done with: a straggling pull for one of them must fail, not reopen it. */
  private readonly closed = new Set<number>();
  /** Bumped by closeAll(): a PullFn made for an earlier webview document must never reach the next one (ids restart at 1). */
  private generation = 0;

  constructor(opts: PullServicerOptions) {
    this.scheduler = opts.scheduler;
    this.post = opts.post;
    this.limits = opts.limits ?? DEFAULT_LIMITS;
    this.log = opts.log ?? (() => undefined);
  }

  /** The `PullFn` to hand to the engine for the dropped selection `srcId` (the webview's id for it). */
  pullFn(srcId: number): PullFn {
    const gen = this.generation;
    return (seq, entryIndex, offset, maxBytes, signal) =>
      new Promise<PullResponse>((resolve, reject) => {
        if (gen !== this.generation) return reject(new PullError('The panel was reloaded.'));
        if (this.closed.has(srcId)) return reject(new PullError('The selection is no longer available.'));
        const st = this.state(srcId);
        if (st.ended) return reject(new PullError('The selection is no longer available.'));
        if (!Number.isSafeInteger(seq) || !Number.isSafeInteger(entryIndex) || !Number.isSafeInteger(offset) || !Number.isSafeInteger(maxBytes)) {
          return reject(new PullError('Bad pull request.'));
        }
        if (entryIndex < 0 || offset < 0 || maxBytes <= 0 || maxBytes > this.limits.stream.pullMaxBytes) {
          return reject(new PullError('Bad pull request.'));
        }
        if (signal?.aborted) return reject(new PullError('Cancelled.'));
        const p: Pending = { srcId, seq, entryIndex, offset, maxBytes, signal, resolve, reject, sent: false, done: false };
        if (signal) {
          p.onAbort = (): void => this.abort(st, p);
          signal.addEventListener('abort', p.onAbort, { once: true });
        }
        st.queue.push(p);
        this.pump(st);
      });
  }

  /** A `pull-result` arrived from the webview (already shape-validated by the protocol parser). */
  handleResult(msg: { srcId: number; seq: number; segments: PullSegmentMsg[]; data: ArrayBuffer | ArrayBufferView }): void {
    const st = this.sources.get(msg.srcId);
    const p = st?.active.get(msg.seq);
    if (!st || !p) return; // late (timed out / cancelled) or unknown: ignore
    let payload: Uint8Array;
    try {
      payload = toBytes(msg.data);
    } catch {
      return this.finish(st, p, new PullError('The webview sent unreadable data.'));
    }
    let sum = 0;
    for (const s of msg.segments) {
      if (!Number.isSafeInteger(s.length) || s.length < 0) return this.finish(st, p, new PullError('The webview sent bad segments.'));
      sum += s.length;
    }
    if (sum !== payload.byteLength || sum > p.maxBytes) return this.finish(st, p, new PullError('The webview sent a reply of the wrong size.'));
    // Segments are validated against the offer by the engine; here only check they start where we asked.
    const first = msg.segments.find((s) => s.length > 0);
    if (first && (first.entryIndex !== p.entryIndex || first.offset !== p.offset)) {
      return this.finish(st, p, new PullError('The webview answered a different range.'));
    }
    this.finish(st, p, undefined, { segments: msg.segments.map((s) => ({ ...s })), payload });
  }

  handleError(msg: { srcId: number; seq: number; message: string }): void {
    const st = this.sources.get(msg.srcId);
    const p = st?.active.get(msg.seq);
    if (!st || !p) return;
    this.finish(st, p, new PullError(msg.message || 'The file could not be read.'));
  }

  /** The send using `srcId` is over (or its engine call failed): reject whatever is still waiting and tell the webview. */
  closeSource(srcId: number): void {
    this.closed.add(srcId);
    if (this.closed.size > 1024) this.closed.delete(this.closed.values().next().value as number);
    const st = this.sources.get(srcId);
    if (!st) {
      this.safePost({ type: 'source-end', srcId });
      return;
    }
    this.sources.delete(srcId);
    st.ended = true;
    for (const p of [...st.active.values(), ...st.queue]) this.settle(p, new PullError('The transfer ended.'));
    st.active.clear();
    st.queue.length = 0;
    this.safePost({ type: 'source-end', srcId });
  }

  /** The webview is gone: nothing can be read any more. */
  closeAll(reason = 'The panel was closed.'): void {
    this.closed.clear(); // a new webview numbers its selections from 1 again
    this.generation++;
    for (const [srcId, st] of [...this.sources]) {
      this.sources.delete(srcId);
      st.ended = true;
      for (const p of [...st.active.values(), ...st.queue]) this.settle(p, new PullError(reason));
      st.active.clear();
      st.queue.length = 0;
    }
  }

  /** Open sources (for tests and leak checks). */
  get openSources(): number {
    return this.sources.size;
  }

  outstanding(srcId: number): number {
    return this.sources.get(srcId)?.active.size ?? 0;
  }

  // ---- internals ---------------------------------------------------------------------------------

  private state(srcId: number): SourceState {
    let st = this.sources.get(srcId);
    if (!st) {
      st = new SourceState();
      this.sources.set(srcId, st);
    }
    return st;
  }

  private pump(st: SourceState): void {
    while (st.queue.length > 0 && st.active.size < this.limits.stream.pullOutstanding) {
      const p = st.queue.shift()!;
      if (p.done) continue;
      if (st.active.has(p.seq)) {
        this.settle(p, new PullError('Duplicate pull.'));
        continue;
      }
      st.active.set(p.seq, p);
      p.sent = true;
      p.timer = this.scheduler.timeout(this.limits.transfer.pullTimeoutMs, () => this.timeout(st, p));
      let delivered: boolean | void = true;
      try {
        delivered = this.post({ type: 'pull', srcId: p.srcId, seq: p.seq, entryIndex: p.entryIndex, offset: p.offset, maxBytes: p.maxBytes });
      } catch {
        delivered = false;
      }
      if (delivered === false) this.finish(st, p, new PullError('The panel is not available to read the files.'));
    }
  }

  private timeout(st: SourceState, p: Pending): void {
    if (p.done) return;
    this.safePost({ type: 'pull-cancel', srcId: p.srcId, seq: p.seq });
    this.finish(st, p, new PullError('The file did not answer in time.'));
  }

  private abort(st: SourceState, p: Pending): void {
    if (p.done) return;
    if (p.sent) this.safePost({ type: 'pull-cancel', srcId: p.srcId, seq: p.seq });
    this.finish(st, p, new PullError('Cancelled.'));
  }

  private finish(st: SourceState, p: Pending, err?: Error, ok?: PullResponse): void {
    if (p.done) return;
    st.active.delete(p.seq);
    const qi = st.queue.indexOf(p);
    if (qi >= 0) st.queue.splice(qi, 1);
    this.settle(p, err, ok);
    if (!st.ended) this.pump(st);
  }

  private settle(p: Pending, err?: Error, ok?: PullResponse): void {
    if (p.done) return;
    p.done = true;
    p.timer?.cancel();
    if (p.onAbort) p.signal?.removeEventListener('abort', p.onAbort);
    if (err) {
      this.log(`pull ${p.srcId}/${p.seq} failed: ${err.message}`);
      p.reject(err);
    } else if (ok) p.resolve(ok);
  }

  private safePost(msg: HostMessage): void {
    try {
      this.post(msg);
    } catch {
      /* the webview may be gone */
    }
  }
}

function toBytes(data: ArrayBuffer | ArrayBufferView): Uint8Array {
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (Object.prototype.toString.call(data) === '[object ArrayBuffer]') return new Uint8Array(data);
  throw new Error('not binary');
}
