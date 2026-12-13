// Local IPC (spec §3.4): framing, request/response, events. vscode-free, Scheduler-driven.
//
// Wire: [u32 BE header length][u32 BE payload length][JSON header][binary payload]
//   header  <= limits.ipc.maxHeaderBytes (8 MiB)   (<= preAuthMaxHeaderBytes until auth completes)
//   payload <= limits.ipc.maxPayloadBytes (1 MiB)
// Lengths are checked BEFORE any buffer for the body is allocated. Every header carries v:1; any
// other version closes the connection.
//
// Layers:
//   IpcParser   sans-IO incremental frame parser
//   IpcChannel  one socket: framing, auth-phase gating, write backpressure, close semantics
//   IpcPeer     authenticated channel: request/response with timeouts, events

import type { Duplex } from 'node:stream';
import { DEFAULT_LIMITS, type Limits } from '../core/limits';
import type { Scheduler, TimerHandle } from '../core/scheduler';

export const IPC_VERSION = 1;
const PREFIX_BYTES = 8;
const MAX_METHOD_CHARS = 128;

export interface Disposable {
  dispose(): void;
}

/** Tiny multicast helper. A throwing listener never breaks the others or the caller. */
export class Listeners<A extends unknown[]> {
  private fns = new Set<(...a: A) => void>();
  constructor(private readonly onError?: (e: unknown) => void) {}
  add(fn: (...a: A) => void): Disposable {
    this.fns.add(fn);
    return { dispose: () => void this.fns.delete(fn) };
  }
  fire(...a: A): void {
    for (const fn of [...this.fns]) {
      try {
        fn(...a);
      } catch (e) {
        this.onError?.(e);
      }
    }
  }
  clear(): void {
    this.fns.clear();
  }
  get size(): number {
    return this.fns.size;
  }
}

export type CloseCode = 'local' | 'remote' | 'protocol' | 'error' | 'auth' | 'timeout' | 'overflow';

export interface CloseReason {
  code: CloseCode;
  message: string;
}

export type IpcErrorCode = 'timeout' | 'closed' | 'remote' | 'too-large' | 'busy' | 'protocol';

export class IpcError extends Error {
  readonly code: IpcErrorCode;
  /** For code 'remote': the error code the other side's handler reported. */
  readonly remoteCode: string | undefined;
  constructor(code: IpcErrorCode, message: string, remoteCode?: string) {
    super(message);
    this.name = 'IpcError';
    this.code = code;
    this.remoteCode = remoteCode;
  }
}

export class IpcProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IpcProtocolError';
  }
}

// ---------------------------------------------------------------------------------------------
// Safe JSON

const POISON_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Parse a JSON header. Keys that could be used for prototype pollution by careless merging
 * (`__proto__`, `constructor`, `prototype`) are dropped at every depth. Returns undefined unless the
 * top-level value is a plain object. Never throws.
 */
export function safeParseObject(text: string): Record<string, unknown> | undefined {
  try {
    const v: unknown = JSON.parse(text, (k, val: unknown) => (POISON_KEYS.has(k) ? undefined : val));
    if (typeof v !== 'object' || v === null || Array.isArray(v)) return undefined;
    return v as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------------------------
// Framing

export interface RawMessage {
  header: Buffer;
  payload: Buffer;
}

/** Encode a message. Throws IpcError('too-large') when over the limits. */
export function encodeMessage(
  header: object,
  payload: Uint8Array | undefined,
  limits: { maxHeaderBytes: number; maxPayloadBytes: number } = DEFAULT_LIMITS.ipc,
): { head: Buffer; payload: Uint8Array | undefined } {
  const json = Buffer.from(JSON.stringify(header), 'utf8');
  if (json.length > limits.maxHeaderBytes) throw new IpcError('too-large', `header is ${json.length} bytes`);
  const plen = payload?.length ?? 0;
  if (plen > limits.maxPayloadBytes) throw new IpcError('too-large', `payload is ${plen} bytes`);
  const head = Buffer.allocUnsafe(PREFIX_BYTES + json.length);
  head.writeUInt32BE(json.length, 0);
  head.writeUInt32BE(plen, 4);
  json.copy(head, PREFIX_BYTES);
  return { head, payload: plen > 0 ? payload : undefined };
}

/** Incremental parser. Limits are checked when the 8 prefix bytes are known, before buffering a body. */
export class IpcParser {
  private chunks: Buffer[] = [];
  private buffered = 0;
  private want: { header: number; payload: number } | undefined;
  private poisoned: IpcProtocolError | undefined;

  constructor(
    public maxHeader: number,
    public maxPayload: number,
  ) {}

  get pendingBytes(): number {
    return this.buffered;
  }

  feed(chunk: Buffer): void {
    if (this.poisoned) throw this.poisoned;
    if (chunk.length === 0) return;
    this.chunks.push(chunk);
    this.buffered += chunk.length;
  }

  /** Next complete message, or undefined. Throws IpcProtocolError on a limit violation (then keeps throwing). */
  next(): RawMessage | undefined {
    if (this.poisoned) throw this.poisoned;
    if (!this.want) {
      if (this.buffered < PREFIX_BYTES) return undefined;
      const prefix = this.take(PREFIX_BYTES);
      const header = prefix.readUInt32BE(0);
      const payload = prefix.readUInt32BE(4);
      if (header === 0) return this.poison('empty header');
      if (header > this.maxHeader) return this.poison(`header length ${header} exceeds ${this.maxHeader}`);
      if (payload > this.maxPayload) return this.poison(`payload length ${payload} exceeds ${this.maxPayload}`);
      this.want = { header, payload };
    }
    const total = this.want.header + this.want.payload;
    if (this.buffered < total) return undefined;
    const body = this.take(total);
    const msg = { header: body.subarray(0, this.want.header), payload: body.subarray(this.want.header) };
    this.want = undefined;
    return msg;
  }

  private poison(message: string): never {
    this.poisoned = new IpcProtocolError(message);
    this.chunks = [];
    this.buffered = 0;
    throw this.poisoned;
  }

  private take(n: number): Buffer {
    this.buffered -= n;
    const first = this.chunks[0]!;
    if (first.length >= n) {
      if (first.length === n) {
        this.chunks.shift();
        return first;
      }
      this.chunks[0] = first.subarray(n);
      return first.subarray(0, n);
    }
    const out = Buffer.allocUnsafe(n);
    let off = 0;
    while (off < n) {
      const c = this.chunks[0]!;
      const need = n - off;
      if (c.length <= need) {
        c.copy(out, off);
        off += c.length;
        this.chunks.shift();
      } else {
        c.copy(out, off, 0, need);
        this.chunks[0] = c.subarray(need);
        off += need;
      }
    }
    return out;
  }
}

// ---------------------------------------------------------------------------------------------
// Channel

export interface InboundMessage {
  header: Record<string, unknown>;
  payload: Buffer;
  /** Wire size of header + payload (for queue accounting). */
  size: number;
}

export interface ChannelOptions {
  scheduler: Scheduler;
  limits?: Limits;
  log?: (msg: string) => void;
}

type ChannelState = 'auth' | 'open' | 'closed';

export class IpcChannel {
  readonly closeListeners = new Listeners<[CloseReason]>();
  private state: ChannelState = 'auth';
  private readonly parser: IpcParser;
  private readonly limits: Limits;
  private readonly scheduler: Scheduler;
  private readonly log: (msg: string) => void;
  private authHandler: ((h: Record<string, unknown>) => void) | undefined;
  private sink: ((m: InboundMessage) => void) | undefined;
  private queue: InboundMessage[] = [];
  private queueBytes = 0;
  private flushing = false;
  /** Fires on every socket 'drain' (the peer's send queue pumps from here). */
  readonly drainListeners = new Listeners<[]>();
  private authTimer: TimerHandle | undefined;
  private graceTimer: TimerHandle | undefined;
  private reason: CloseReason | undefined;
  private drainWaiters: Array<() => void> = [];

  constructor(
    readonly socket: Duplex,
    opts: ChannelOptions,
  ) {
    this.limits = opts.limits ?? DEFAULT_LIMITS;
    this.scheduler = opts.scheduler;
    this.log = opts.log ?? (() => undefined);
    // Auth frames never carry a payload: an unauthenticated peer may declare none at all.
    this.parser = new IpcParser(this.limits.ipc.preAuthMaxHeaderBytes, 0);
    // Every socket gets an error handler, always: an unhandled 'error' event would crash the host.
    socket.on('error', (e: Error) => this.finish({ code: 'error', message: e.message }));
    socket.on('close', () => this.finish({ code: 'remote', message: 'connection closed' }));
    socket.on('end', () => this.finish({ code: 'remote', message: 'connection ended' }));
    socket.on('drain', () => {
      this.releaseDrain();
      this.drainListeners.fire();
    });
    socket.on('data', (chunk: Buffer) => this.onData(chunk));
    const s = socket as Duplex & { setNoDelay?: (v: boolean) => void };
    try {
      s.setNoDelay?.(true);
    } catch {
      // not a TCP socket
    }
  }

  get closed(): boolean {
    return this.state === 'closed';
  }

  get closeReason(): CloseReason | undefined {
    return this.reason;
  }

  /** Install the handler for `k:'auth'` messages and arm the auth deadline (limits.ipc.authTimeoutMs). */
  beginAuth(handler: (h: Record<string, unknown>) => void, timeoutMs = this.limits.ipc.authTimeoutMs): void {
    this.authHandler = handler;
    this.authTimer?.cancel();
    this.authTimer = this.scheduler.timeout(timeoutMs, () =>
      this.finish({ code: 'timeout', message: 'authentication timed out' }),
    );
  }

  /** Auth succeeded: lift the pre-auth header limit and start accepting req/res/evt. Call synchronously from the final auth step. */
  markAuthenticated(): void {
    if (this.state !== 'auth') return;
    this.state = 'open';
    this.authHandler = undefined;
    this.authTimer?.cancel();
    this.authTimer = undefined;
    this.parser.maxHeader = this.limits.ipc.maxHeaderBytes;
    this.parser.maxPayload = this.limits.ipc.maxPayloadBytes;
  }

  /** True when a write now would not pile up behind a slow reader. */
  get writable(): boolean {
    return this.state !== 'closed' && !this.socket.writableNeedDrain;
  }

  /** Attach the consumer of authenticated messages; anything queued since auth is handed over now. */
  setSink(sink: (m: InboundMessage) => void): void {
    this.sink = sink;
    this.flush();
  }

  /** Send a header (+ optional payload). Throws IpcError('too-large') synchronously; the promise never rejects. */
  send(header: Record<string, unknown>, payload?: Uint8Array): Promise<void> {
    if (this.state === 'closed') return Promise.resolve();
    const maxHeader = this.state === 'auth' ? this.limits.ipc.preAuthMaxHeaderBytes : this.limits.ipc.maxHeaderBytes;
    const enc = encodeMessage({ v: IPC_VERSION, ...header }, payload, {
      maxHeaderBytes: maxHeader,
      maxPayloadBytes: this.limits.ipc.maxPayloadBytes,
    });
    const sock = this.socket;
    try {
      sock.cork();
      let ok = sock.write(enc.head);
      if (enc.payload) ok = sock.write(enc.payload) && ok;
      sock.uncork();
      if (sock.writableLength > this.limits.ipc.maxWriteBufferBytes) {
        this.finish({ code: 'overflow', message: 'peer is not reading' });
        return Promise.resolve();
      }
      if (ok) return Promise.resolve();
    } catch (e) {
      this.finish({ code: 'error', message: (e as Error).message });
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => this.drainWaiters.push(resolve));
  }

  /** Graceful local close: flush what is queued, then end the socket (destroyed after closeGraceMs). */
  close(message = 'closed locally'): void {
    this.finish({ code: 'local', message });
  }

  /** Immediate teardown with a reason. */
  destroy(reason: CloseReason): void {
    this.finish(reason, true);
  }

  // -- internals ----------------------------------------------------------------------------

  private releaseDrain(): void {
    const w = this.drainWaiters;
    this.drainWaiters = [];
    for (const r of w) r();
  }

  private onData(chunk: Buffer): void {
    if (this.state === 'closed') return;
    try {
      this.parser.feed(chunk);
      for (;;) {
        if (this.closed) return;
        const raw = this.parser.next();
        if (!raw) return;
        this.onMessage(raw);
      }
    } catch (e) {
      // Garbage never throws out of the 'data' handler: it closes the connection.
      const msg = e instanceof Error ? e.message : String(e);
      this.finish({ code: 'protocol', message: msg }, true);
    }
  }

  private onMessage(raw: RawMessage): void {
    const header = safeParseObject(raw.header.toString('utf8'));
    if (!header) throw new IpcProtocolError('header is not a JSON object');
    if (header.v !== IPC_VERSION) throw new IpcProtocolError(`unsupported protocol version ${String(header.v)}`);
    const k = header.k;
    if (this.state === 'auth') {
      if (k !== 'auth' || !this.authHandler) throw new IpcProtocolError('unexpected message before authentication');
      this.authHandler(header);
      return;
    }
    if (k !== 'req' && k !== 'res' && k !== 'evt') throw new IpcProtocolError(`unknown message kind`);
    const msg: InboundMessage = { header, payload: raw.payload, size: raw.header.length + raw.payload.length };
    if (this.sink && this.queue.length === 0 && !this.flushing) {
      this.sink(msg);
      return;
    }
    if (
      this.queue.length >= this.limits.ipc.maxQueuedMessages ||
      this.queueBytes + msg.size > this.limits.ipc.maxQueuedBytes
    ) {
      throw new IpcProtocolError('too many queued messages');
    }
    this.queue.push(msg);
    this.queueBytes += msg.size;
  }

  private flush(): void {
    if (this.flushing) return;
    this.flushing = true;
    try {
      while (this.sink && this.queue.length > 0 && this.state === 'open') {
        const m = this.queue.shift()!;
        this.queueBytes -= m.size;
        try {
          this.sink(m);
        } catch (e) {
          this.log(`ipc sink threw: ${String(e)}`);
        }
      }
    } finally {
      this.flushing = false;
    }
  }

  private finish(reason: CloseReason, hard = false): void {
    if (this.state === 'closed') return;
    this.state = 'closed';
    this.reason = reason;
    this.authTimer?.cancel();
    this.authTimer = undefined;
    this.authHandler = undefined;
    this.queue = [];
    this.queueBytes = 0;
    this.sink = undefined;
    this.releaseDrain();
    const sock = this.socket;
    const graceful = reason.code === 'local' && !hard;
    try {
      if (graceful && !sock.destroyed) {
        sock.end();
        this.graceTimer = this.scheduler.timeout(this.limits.ipc.closeGraceMs, () => sock.destroy());
        sock.once('close', () => this.graceTimer?.cancel());
      } else {
        sock.destroy();
      }
    } catch {
      // already gone
    }
    this.closeListeners.fire(reason);
  }
}

// ---------------------------------------------------------------------------------------------
// Peer (authenticated)

export interface IpcReply {
  data?: unknown;
  payload?: Uint8Array;
}

export interface IpcResponse<T = unknown> {
  data: T | undefined;
  payload: Buffer;
}

export type RequestHandler = (
  method: string,
  data: unknown,
  payload: Buffer,
) => Promise<IpcReply | void> | IpcReply | void;

export type EventHandler = (method: string, data: unknown, payload: Buffer) => void;

export interface RequestOptions {
  payload?: Uint8Array;
  /** Overrides the default timeout. */
  timeoutMs?: number;
  /** Use the 30 s chunk timeout instead of the 15 s control timeout. */
  chunk?: boolean;
}

interface Pending {
  resolve: (r: IpcResponse) => void;
  reject: (e: Error) => void;
  timer: TimerHandle;
}

interface SendItem {
  /** Request id, so a timed-out request can leave the queue (undefined for events). */
  id: number | undefined;
  bytes: number;
  run: () => Promise<void>;
  done?: () => void;
  /** run() threw (message cannot be encoded). */
  fail?: (e: Error) => void;
}

interface Early {
  msg: InboundMessage;
  timer?: TimerHandle;
}

/**
 * An authenticated connection.
 *
 * Inbound events and requests are HELD until the consumer attaches, i.e. the first onEvent() or
 * onRequest() call. That makes "await startHub(); then register handlers" safe: nothing the other
 * side sent in between is lost. Held messages are bounded by count and bytes (the connection is
 * dropped beyond that), and a held request nobody picks up within handlerWaitMs is answered
 * `no_handler`. After attaching, an event with no listener is dropped and a request with no handler
 * is answered `no_handler` at once: register onEvent AND onRequest in the same synchronous block.
 *
 * Outbound: request() and notify() share one FIFO that only writes while the socket has room, so a
 * slow reader backs the queue up in memory (bounded by maxUnsentBytes) instead of piling bytes into the
 * socket buffer, and long streams of 1 MiB chunks can never trip the socket-level `overflow` guard.
 */
export class IpcPeer {
  /** Hex of the other side's instance nonce (authenticated). */
  readonly peerInstanceId: string;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private inflightIn = 0;
  private requestHandler: RequestHandler | undefined;
  private readonly events: Listeners<[string, unknown, Buffer]>;
  private readonly closeListeners = new Listeners<[CloseReason]>();
  private readonly limits: Limits;
  private readonly scheduler: Scheduler;
  private readonly log: (msg: string) => void;
  private attached = false;
  private early: Early[] = [];
  private earlyBytes = 0;
  private readonly sendq: SendItem[] = [];
  private sendqBytes = 0;

  constructor(
    private readonly channel: IpcChannel,
    peerInstanceId: string,
    opts: ChannelOptions,
  ) {
    this.peerInstanceId = peerInstanceId;
    this.limits = opts.limits ?? DEFAULT_LIMITS;
    this.scheduler = opts.scheduler;
    this.log = opts.log ?? (() => undefined);
    this.events = new Listeners((e) => this.log(`ipc event listener threw: ${String(e)}`));
    channel.closeListeners.add((reason) => this.onChannelClosed(reason));
    channel.drainListeners.add(() => this.pump());
    if (channel.closed) {
      // closed before we attached: report on the next microtask so listeners can still be added
      const reason = channel.closeReason!;
      queueMicrotask(() => this.onChannelClosed(reason));
    } else {
      channel.setSink((m) => this.dispatch(m));
    }
  }

  get closed(): boolean {
    return this.channel.closed;
  }

  /**
   * Register the (single) request handler. Attaches the peer: held messages are delivered in a
   * microtask, so register onEvent in the same synchronous block.
   */
  onRequest(handler: RequestHandler): Disposable {
    this.requestHandler = handler;
    this.attach();
    return {
      dispose: () => {
        if (this.requestHandler === handler) this.requestHandler = undefined;
      },
    };
  }

  onEvent(handler: EventHandler): Disposable {
    const d = this.events.add(handler);
    this.attach();
    return d;
  }

  /** Fires once, when the connection is gone (either side, or error). Immediately-async if already closed. */
  onClose(handler: (reason: CloseReason) => void): Disposable {
    if (this.channel.closed && this.channel.closeReason) {
      const reason = this.channel.closeReason;
      queueMicrotask(() => handler(reason));
      return { dispose: () => undefined };
    }
    return this.closeListeners.add(handler);
  }

  request<T = unknown>(method: string, data?: unknown, opts: RequestOptions = {}): Promise<IpcResponse<T>> {
    if (this.channel.closed) return Promise.reject(new IpcError('closed', 'connection is closed'));
    if (this.pending.size >= this.limits.ipc.maxInflightRequests) {
      return Promise.reject(new IpcError('busy', 'too many requests in flight'));
    }
    try {
      assertMethod(method);
    } catch (e) {
      return Promise.reject(e as Error);
    }
    const plen = opts.payload?.length ?? 0;
    if (plen > this.limits.ipc.maxPayloadBytes) return Promise.reject(new IpcError('too-large', `payload is ${plen} bytes`));
    if (this.sendqBytes + plen > this.limits.ipc.maxUnsentBytes) {
      return Promise.reject(new IpcError('busy', 'too many bytes waiting to be sent'));
    }
    const id = this.nextId++;
    const timeoutMs = opts.timeoutMs ?? (opts.chunk ? this.limits.ipc.chunkTimeoutMs : this.limits.ipc.controlTimeoutMs);
    return new Promise<IpcResponse<T>>((resolve, reject) => {
      const timer = this.scheduler.timeout(timeoutMs, () => {
        if (!this.pending.delete(id)) return;
        this.dropQueued(id);
        reject(new IpcError('timeout', `${method} timed out after ${timeoutMs} ms`));
      });
      this.pending.set(id, { resolve: resolve as (r: IpcResponse) => void, reject, timer });
      try {
        this.enqueue({
          id,
          bytes: plen,
          run: () => this.channel.send({ k: 'req', id, m: method, d: data }, opts.payload),
        });
      } catch (e) {
        timer.cancel();
        this.pending.delete(id);
        reject(e as Error);
      }
    });
  }

  /**
   * Fire-and-forget event. Throws synchronously for programmer errors (bad method, oversized).
   * The returned promise never rejects and resolves once the bytes are flushed (backpressure) or the
   * connection closes; callers streaming many events should await it.
   */
  notify(method: string, data?: unknown, payload?: Uint8Array): Promise<void> {
    assertMethod(method);
    const plen = payload?.length ?? 0;
    if (plen > this.limits.ipc.maxPayloadBytes) throw new IpcError('too-large', `payload is ${plen} bytes`);
    // validate the header size now so a bad message fails at the call site, not later in the queue
    encodeMessage({ v: IPC_VERSION, k: 'evt', m: method, d: data }, undefined, {
      maxHeaderBytes: this.limits.ipc.maxHeaderBytes,
      maxPayloadBytes: this.limits.ipc.maxPayloadBytes,
    });
    if (this.channel.closed) return Promise.resolve();
    return new Promise<void>((resolve) => {
      if (this.sendqBytes + plen > this.limits.ipc.maxUnsentBytes) {
        // a runaway producer: events cannot be refused, so the connection is
        this.channel.destroy({ code: 'overflow', message: 'too many unsent bytes' });
        resolve();
        return;
      }
      this.enqueue({
        id: undefined,
        bytes: plen,
        done: resolve,
        run: () => this.channel.send({ k: 'evt', m: method, d: data }, payload),
      });
    });
  }

  close(): void {
    this.channel.close();
  }

  // -- outbound queue -----------------------------------------------------------------------

  private enqueue(item: SendItem): void {
    if (this.sendq.length === 0 && this.channel.writable) {
      this.runItem(item);
      return;
    }
    this.sendq.push(item);
    this.sendqBytes += item.bytes;
  }

  private runItem(item: SendItem): void {
    let p: Promise<void>;
    try {
      p = item.run();
    } catch (e) {
      // a message that cannot be encoded: surface it to whoever is waiting for it
      if (item.id !== undefined) this.failPending(item.id, e as Error);
      item.fail?.(e as Error);
      item.done?.();
      return;
    }
    if (item.done) void p.then(item.done);
  }

  private pump(): void {
    while (this.sendq.length > 0 && this.channel.writable) {
      const item = this.sendq.shift()!;
      this.sendqBytes -= item.bytes;
      this.runItem(item);
    }
  }

  private dropQueued(id: number): void {
    const i = this.sendq.findIndex((x) => x.id === id);
    if (i >= 0) {
      this.sendqBytes -= this.sendq[i]!.bytes;
      this.sendq.splice(i, 1);
    }
  }

  private failPending(id: number, err: Error): void {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    p.timer.cancel();
    p.reject(err);
  }

  // -- inbound ------------------------------------------------------------------------------

  private attach(): void {
    if (this.attached) return;
    this.attached = true;
    queueMicrotask(() => this.flushEarly());
  }

  private flushEarly(): void {
    const list = this.early;
    this.early = [];
    this.earlyBytes = 0;
    for (const e of list) {
      e.timer?.cancel();
      if (this.channel.closed) return;
      this.deliver(e.msg);
    }
  }

  private onChannelClosed(reason: CloseReason): void {
    const err = new IpcError('closed', reason.message);
    for (const [, p] of this.pending) {
      p.timer.cancel();
      p.reject(err);
    }
    this.pending.clear();
    for (const e of this.early) e.timer?.cancel();
    this.early = [];
    this.earlyBytes = 0;
    for (const it of this.sendq.splice(0)) it.done?.();
    this.sendqBytes = 0;
    this.requestHandler = undefined;
    this.closeListeners.fire(reason);
    this.closeListeners.clear();
    this.events.clear();
  }

  private dispatch(m: InboundMessage): void {
    // Responses answer something we asked: never held.
    if (m.header.k === 'res') {
      this.onResponseMessage(m.header, m.payload);
      return;
    }
    if (!this.attached || this.early.length > 0) {
      this.holdEarly(m);
      return;
    }
    this.deliver(m);
  }

  private holdEarly(m: InboundMessage): void {
    const lim = this.limits.ipc;
    if (this.early.length >= lim.maxQueuedMessages || this.earlyBytes + m.size > lim.maxQueuedBytes) {
      this.channel.destroy({ code: 'protocol', message: 'too many queued messages' });
      return;
    }
    const entry: Early = { msg: m };
    if (m.header.k === 'req' && typeof m.header.id === 'number') {
      const id = m.header.id;
      entry.timer = this.scheduler.timeout(lim.handlerWaitMs, () => {
        const i = this.early.indexOf(entry);
        if (i < 0) return;
        this.early.splice(i, 1);
        this.earlyBytes -= m.size;
        this.respondError(id, 'no_handler', 'no handler attached in time');
      });
    }
    this.early.push(entry);
    this.earlyBytes += m.size;
  }

  private deliver(m: InboundMessage): void {
    const h = m.header;
    if (h.k === 'req') {
      this.onRequestMessage(h, m.payload);
    } else if (h.k === 'evt') {
      const method = h.m;
      if (typeof method !== 'string' || method.length === 0 || method.length > MAX_METHOD_CHARS) return;
      this.events.fire(method, h.d, m.payload);
    }
  }

  private onResponseMessage(h: Record<string, unknown>, payload: Buffer): void {
    const id = h.id;
    if (typeof id !== 'number' || !Number.isSafeInteger(id)) return;
    const p = this.pending.get(id);
    if (!p) return; // late (after timeout) or bogus: ignore
    this.pending.delete(id);
    p.timer.cancel();
    if (h.ok === true) {
      p.resolve({ data: h.d, payload });
      return;
    }
    const e = h.e;
    let remoteCode = 'error';
    let message = 'request failed';
    if (typeof e === 'object' && e !== null) {
      const eo = e as Record<string, unknown>;
      if (typeof eo.code === 'string') remoteCode = eo.code.slice(0, 64);
      if (typeof eo.message === 'string') message = eo.message.slice(0, 512);
    }
    p.reject(new IpcError('remote', message, remoteCode));
  }

  private onRequestMessage(h: Record<string, unknown>, payload: Buffer): void {
    const id = h.id;
    const method = h.m;
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) {
      // Without a usable id we cannot answer; a peer that does this is broken.
      this.channel.destroy({ code: 'protocol', message: 'request without a valid id' });
      return;
    }
    if (typeof method !== 'string' || method.length === 0 || method.length > MAX_METHOD_CHARS) {
      this.respondError(id, 'bad_request', 'invalid method');
      return;
    }
    const handler = this.requestHandler;
    if (!handler) {
      this.respondError(id, 'no_handler', `no handler for ${method}`);
      return;
    }
    if (this.inflightIn >= this.limits.ipc.maxInflightRequests) {
      this.respondError(id, 'busy', 'too many requests in flight');
      return;
    }
    this.inflightIn++;
    const done = (reply: IpcReply | void): void => {
      this.inflightIn--;
      if (this.channel.closed) return;
      const plen = reply?.payload?.length ?? 0;
      if (plen > this.limits.ipc.maxPayloadBytes) {
        this.respondError(id, 'reply_too_large', `payload is ${plen} bytes`);
        return;
      }
      // replies share the backpressure queue with requests and events
      this.enqueue({
        id: undefined,
        bytes: plen,
        run: () => this.channel.send({ k: 'res', id, ok: true, d: reply ? reply.data : undefined }, reply?.payload),
        fail: (e) => this.respondError(id, 'reply_too_large', e.message),
      });
    };
    const fail = (e: unknown): void => {
      this.inflightIn--;
      this.respondError(id, 'handler_error', e instanceof Error ? e.message : String(e));
    };
    let result: ReturnType<RequestHandler>;
    try {
      result = handler(method, h.d, payload);
    } catch (e) {
      fail(e);
      return;
    }
    if (result && typeof (result as Promise<unknown>).then === 'function') {
      (result as Promise<IpcReply | void>).then(done, fail);
    } else {
      done(result as IpcReply | void);
    }
  }

  private respondError(id: number, code: string, message: string): void {
    if (this.channel.closed) return;
    try {
      void this.channel.send({ k: 'res', id, ok: false, e: { code, message: message.slice(0, 512) } });
    } catch {
      // nothing sensible left to do
    }
  }
}

function assertMethod(method: string): void {
  if (typeof method !== 'string' || method.length === 0 || method.length > MAX_METHOD_CHARS) {
    throw new IpcError('protocol', 'invalid method name');
  }
}
