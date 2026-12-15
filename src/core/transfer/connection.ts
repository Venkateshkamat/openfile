// One framed, encrypted TCP connection (spec section 7): handshake driving, per-state frame limits
// (checked by FrameReader BEFORE any allocation), AEAD frames, keepalive / idle liveness, write
// backpressure, and clean teardown. Sans policy: the owner (ReceiveSession / sender) decides what
// the messages mean.
//
// Timers: keepalive and idle are one-shot timers that are re-armed from the clocks when they fire
// (so a busy data stream does not create a timer per frame). Everything goes through Scheduler.
//
// Errors never leak details to the peer: any failure destroys the socket. The few user-visible
// replies (busy, invalid, ...) are sent explicitly by the owner before it calls close().

import type { Socket } from 'node:net';
import {
  CryptoError,
  FRAME_CONTROL,
  FRAME_DATA,
  FRAME_KEEPALIVE,
  type ClientHandshake,
  type FrameCipher,
  type HandshakeResult,
  type ServerHandshake,
} from '../crypto';
import { FrameReader } from '../framing';
import { DEFAULT_LIMITS, type Limits } from '../limits';
import { encodeControl, parseControl, type ControlMessage, type Parsed } from '../protocol';
import type { Scheduler, TimerHandle } from '../scheduler';
import { ProtocolViolation, type CloseInfo, type CloseReason } from './types';

export interface ConnectionHandlers {
  /** A control frame (strictly parsed; `ok:false` carries the parser's reason). May be async: the socket is paused until it settles. */
  onControl(msg: Parsed<ControlMessage>): void | Promise<void>;
  /** A data frame payload (1..64 KiB). May be async (disk write): the socket is paused until it settles. */
  onData(payload: Buffer): void | Promise<void>;
  /** The keepalive/idle timers just fired: a good moment to re-check wall-clock deadlines. */
  onTick?(): void;
}

export interface ConnectionOptions {
  socket: Socket;
  scheduler: Scheduler;
  limits?: Limits;
  /** Defaults to the socket's remote address (IPv4-mapped prefix stripped). */
  remoteAddress?: string;
}

/** A deadline measured on both clocks: expired when EITHER the wall clock or the monotonic clock passed it. */
export class Deadline {
  readonly wallAt: number;
  private readonly monoAt: number;
  private timer: TimerHandle | undefined;
  private fired = false;
  private cancelled = false;

  constructor(
    private readonly scheduler: Scheduler,
    ms: number,
    private readonly onExpire: () => void,
  ) {
    this.wallAt = scheduler.now() + ms;
    this.monoAt = scheduler.monotonic() + ms;
    // The monotonic timer is authoritative when it fires; check() adds the wall-clock view on wake.
    this.timer = scheduler.timeout(ms, () => this.fire());
  }

  /** True once the deadline passed by either clock (even if the callback has not run yet). */
  get expired(): boolean {
    if (this.cancelled) return false;
    return this.fired || this.scheduler.now() >= this.wallAt || this.scheduler.monotonic() >= this.monoAt;
  }

  /** Re-check both clocks (call on wake / focus / any timer tick). Fires onExpire once if reached. */
  check(): boolean {
    if (this.cancelled) return false;
    if (this.expired) {
      this.fire();
      return true;
    }
    return false;
  }

  cancel(): void {
    this.cancelled = true;
    this.timer?.cancel();
    this.timer = undefined;
  }

  private fire(): void {
    if (this.fired || this.cancelled) return;
    this.fired = true;
    this.timer?.cancel();
    this.timer = undefined;
    this.onExpire();
  }
}

type Phase = 'handshake' | 'secure' | 'closing' | 'closed';

export class Connection {
  readonly socket: Socket;
  readonly remoteAddress: string;
  /** Resolves once, when the connection is fully closed. */
  readonly closed: Promise<CloseInfo>;

  private readonly scheduler: Scheduler;
  private readonly limits: Limits;
  private readonly reader: FrameReader;
  private resolveClosed!: (i: CloseInfo) => void;

  private phase: Phase = 'handshake';
  private hs: ClientHandshake | ServerHandshake | undefined;
  private hsSettle: { resolve: (r: HandshakeResult) => void; reject: (e: unknown) => void } | undefined;
  private cipher: FrameCipher | undefined;
  private handlers: ConnectionHandlers | undefined;
  private started = false;

  private firstTimer: TimerHandle | undefined;
  private totalTimer: TimerHandle | undefined;
  private keepaliveTimer: TimerHandle | undefined;
  private idleTimer: TimerHandle | undefined;
  private graceTimer: TimerHandle | undefined;

  private lastSend = 0;
  private lastRecv = 0;
  private pumping = false;
  private socketPaused = false;
  private processing = false;
  private drainWaiters: Array<() => void> = [];
  private closeReason: CloseReason = 'local';
  private bytesIn = 0;
  private afterInputCb: (() => void) | undefined;

  constructor(opts: ConnectionOptions) {
    this.socket = opts.socket;
    this.scheduler = opts.scheduler;
    this.limits = opts.limits ?? DEFAULT_LIMITS;
    this.remoteAddress = opts.remoteAddress ?? normalizeAddress(opts.socket.remoteAddress ?? '');
    this.reader = new FrameReader(this.limits.frame.handshakeBody);
    this.closed = new Promise<CloseInfo>((resolve) => (this.resolveClosed = resolve));

    const s = this.socket;
    s.setNoDelay(true);
    s.on('data', (chunk: Buffer) => this.onSocketData(chunk));
    s.on('error', (e) => this.finalize(this.phase === 'closing' ? this.closeReason : 'error', e));
    s.on('close', () => this.finalize(this.phase === 'closing' ? this.closeReason : 'remote'));
    s.on('drain', () => this.flushDrainWaiters());

    // Spec section 7: the first frame within 3 s, the whole handshake within 10 s.
    const h = this.limits.handshake;
    this.firstTimer = this.scheduler.timeout(h.firstFrameMs, () => this.finalize('handshake-timeout'));
    this.totalTimer = this.scheduler.timeout(h.totalMs, () => this.finalize('handshake-timeout'));
  }

  get isOpen(): boolean {
    return this.phase === 'handshake' || this.phase === 'secure';
  }

  /** True once the connection is closing or closed (nothing more will be sent). */
  get isClosing(): boolean {
    return this.phase === 'closing' || this.phase === 'closed';
  }

  /** Total bytes received from the socket (diagnostics, tests). */
  get receivedBytes(): number {
    return this.bytesIn;
  }

  // -------------------------------------------------------------------------------------------
  // Handshake
  // -------------------------------------------------------------------------------------------

  /**
   * Drive a handshake to completion. Rejects (with the CryptoError, so the sender can tell
   * 'identity-mismatch' apart) if it fails or the deadlines expire; the connection is then closed.
   * On success the connection pauses reading until start() is called.
   */
  handshake(hs: ClientHandshake | ServerHandshake, firstFrame?: Buffer): Promise<HandshakeResult> {
    if (this.hs) throw new Error('handshake already started');
    return new Promise<HandshakeResult>((resolve, reject) => {
      this.hs = hs;
      this.hsSettle = { resolve, reject };
      if (this.phase !== 'handshake') {
        this.settleHandshake(new CryptoError('handshake'));
        return;
      }
      this.reader.setMaxBody(hs.maxFrameBody);
      if (firstFrame) this.socket.write(firstFrame);
      this.pump();
    });
  }

  /** The handshake reached `verifying`/`offer`: stop the 10 s handshake deadline (server side). */
  sessionReached(): void {
    this.firstTimer?.cancel();
    this.totalTimer?.cancel();
    this.firstTimer = this.totalTimer = undefined;
  }

  /**
   * Run `cb` once every complete frame that has already been received has been dispatched (so e.g.
   * frames that follow `done` in the same read are judged before any placement begins).
   */
  afterInput(cb: () => void): void {
    this.afterInputCb = cb;
    if (!this.pumping) this.pump();
  }

  /** Attach the session handlers and begin processing frames (including any already buffered). */
  start(handlers: ConnectionHandlers): void {
    this.handlers = handlers;
    this.started = true;
    this.resumeSocket();
    this.pump();
  }

  // -------------------------------------------------------------------------------------------
  // Sending
  // -------------------------------------------------------------------------------------------

  /** Returns false when the socket buffer is full (await drain()) or nothing can be written. */
  sendControl(msg: ControlMessage): boolean {
    return this.writeFrame(FRAME_CONTROL, encodeControl(msg));
  }

  /** One data frame (<= 64 KiB). Returns false when the socket buffer is full (await drain()). */
  sendData(payload: Uint8Array): boolean {
    return this.writeFrame(FRAME_DATA, payload);
  }

  /** Resolves when the socket's write buffer has drained (or the connection closed). */
  drain(): Promise<void> {
    if (this.isClosing || !this.socket.writableNeedDrain) return Promise.resolve();
    return new Promise<void>((resolve) => this.drainWaiters.push(resolve));
  }

  private writeFrame(type: typeof FRAME_CONTROL | typeof FRAME_DATA | typeof FRAME_KEEPALIVE, payload: Uint8Array): boolean {
    if (this.phase !== 'secure' || !this.cipher) return false;
    let frame: Buffer;
    try {
      frame = this.cipher.seal(type, payload);
    } catch (e) {
      this.finalize('crypto', e);
      return false;
    }
    this.lastSend = this.scheduler.monotonic();
    return this.socket.write(frame);
  }

  /** Change the max body for the NEXT frame to be read (call as the protocol state advances). */
  setRecvLimit(maxBody: number): void {
    this.reader.setMaxBody(maxBody);
  }

  // -------------------------------------------------------------------------------------------
  // Closing
  // -------------------------------------------------------------------------------------------

  /** Flush what we wrote, half-close, discard incoming bytes, and destroy after the grace period. */
  close(reason: CloseReason = 'local'): void {
    if (this.phase === 'closing' || this.phase === 'closed') return;
    if (this.phase === 'handshake') {
      this.finalize(reason);
      return;
    }
    this.phase = 'closing';
    this.closeReason = reason;
    this.cancelLivenessTimers();
    this.sessionReached();
    this.flushDrainWaiters();
    try {
      this.socket.end();
    } catch {
      /* already destroyed */
    }
    // Keep reading (and discarding) so the peer's remaining bytes do not turn into a RST that could
    // destroy our final message before it is read.
    this.socket.resume();
    this.graceTimer = this.scheduler.timeout(this.limits.transfer.closeGraceMs, () => this.finalize(this.closeReason));
  }

  /** Immediate teardown. */
  destroy(reason: CloseReason = 'local', error?: unknown): void {
    this.finalize(reason, error);
  }

  private finalize(reason: CloseReason, error?: unknown): void {
    if (this.phase === 'closed') return;
    this.phase = 'closed';
    this.sessionReached();
    this.cancelLivenessTimers();
    this.graceTimer?.cancel();
    this.graceTimer = undefined;
    try {
      this.socket.destroy();
    } catch {
      /* ignore */
    }
    this.settleHandshake(error ?? new CryptoError('handshake'));
    this.flushDrainWaiters();
    this.resolveClosed({ reason, error });
  }

  private settleHandshake(err: unknown): void {
    const s = this.hsSettle;
    this.hsSettle = undefined;
    s?.reject(err);
  }

  private flushDrainWaiters(): void {
    const w = this.drainWaiters;
    this.drainWaiters = [];
    for (const f of w) f();
  }

  // -------------------------------------------------------------------------------------------
  // Receiving
  // -------------------------------------------------------------------------------------------

  private onSocketData(chunk: Buffer): void {
    if (this.phase === 'closing' || this.phase === 'closed') return; // discard
    this.bytesIn += chunk.length;
    try {
      this.reader.feed(chunk);
    } catch (e) {
      this.finalize('protocol', e);
      return;
    }
    this.pump();
  }

  private pauseSocket(): void {
    if (!this.socketPaused) {
      this.socketPaused = true;
      this.socket.pause();
    }
  }

  private resumeSocket(): void {
    if (this.socketPaused && this.isOpen) {
      this.socketPaused = false;
      this.socket.resume();
    }
  }

  private pump(): void {
    if (this.pumping) return;
    this.pumping = true;
    this.drainFrames();
  }

  /**
   * Take complete frames out of the reader one at a time (the limit can change after each) and
   * dispatch them. If a handler is async, pause the socket until it settles so memory stays bounded.
   */
  private drainFrames(): void {
    for (;;) {
      if (this.phase === 'closing' || this.phase === 'closed') {
        this.pumping = false;
        return;
      }
      if ((this.phase === 'handshake' && !this.hs) || (this.phase === 'secure' && !this.started)) {
        this.pumping = false;
        return;
      }
      let frame: Buffer | undefined;
      try {
        frame = this.reader.next();
      } catch (e) {
        this.pumping = false;
        this.finalize('protocol', e);
        return;
      }
      if (!frame) {
        this.pumping = false;
        this.resumeSocket();
        const cb = this.afterInputCb;
        this.afterInputCb = undefined;
        cb?.();
        return;
      }
      let pending: Promise<void> | undefined;
      try {
        pending = this.phase === 'handshake' ? this.onHandshakeFrame(frame) : this.onSecureFrame(frame);
      } catch (e) {
        this.pumping = false;
        this.finalize(e instanceof CryptoError ? 'crypto' : e instanceof ProtocolViolation ? 'protocol' : 'error', e);
        return;
      }
      if (pending) {
        this.processing = true;
        this.pauseSocket();
        pending.then(
          () => {
            this.processing = false;
            this.lastRecv = this.scheduler.monotonic();
            this.drainFrames();
          },
          (e: unknown) => {
            this.processing = false;
            this.pumping = false;
            this.finalize(e instanceof ProtocolViolation ? 'protocol' : 'error', e);
          },
        );
        return;
      }
    }
  }

  private onHandshakeFrame(frame: Buffer): undefined {
    this.firstTimer?.cancel();
    this.firstTimer = undefined;
    const hs = this.hs!;
    const step = hs.receive(frame); // throws CryptoError: the connection is destroyed, no details sent
    for (const f of step.send) this.socket.write(f);
    if (!step.done) {
      this.reader.setMaxBody(hs.maxFrameBody);
      return undefined;
    }
    this.phase = 'secure';
    this.cipher = step.done.cipher;
    this.reader.setMaxBody(this.limits.frame.controlBody);
    this.lastSend = this.lastRecv = this.scheduler.monotonic();
    this.armKeepalive(this.limits.liveness.keepaliveMs);
    this.armIdle(this.limits.liveness.abortAfterSilenceMs);
    this.pauseSocket(); // nothing is processed until the owner attaches handlers with start()
    const s = this.hsSettle;
    this.hsSettle = undefined;
    s?.resolve(step.done);
    return undefined;
  }

  private onSecureFrame(frame: Buffer): Promise<void> | undefined {
    const opened = this.cipher!.open(frame); // throws CryptoError on tamper/replay/reorder
    this.lastRecv = this.scheduler.monotonic();
    const h = this.handlers!;
    switch (opened.type) {
      case FRAME_KEEPALIVE:
        return undefined;
      case FRAME_CONTROL:
        return asPromise(h.onControl(parseControl(opened.payload, this.limits)));
      case FRAME_DATA:
        return asPromise(h.onData(opened.payload));
      default:
        throw new ProtocolViolation('unknown frame type');
    }
  }

  // -------------------------------------------------------------------------------------------
  // Liveness (spec section 7): keepalive after 10 s of not sending; abort after 30 s of not receiving
  // -------------------------------------------------------------------------------------------

  private armKeepalive(ms: number): void {
    this.keepaliveTimer = this.scheduler.timeout(Math.max(1, ms), () => {
      this.keepaliveTimer = undefined;
      if (this.phase !== 'secure') return;
      this.handlers?.onTick?.();
      if (this.phase !== 'secure') return;
      const every = this.limits.liveness.keepaliveMs;
      const idleFor = this.scheduler.monotonic() - this.lastSend;
      if (idleFor >= every) {
        this.writeFrame(FRAME_KEEPALIVE, new Uint8Array(0));
        this.armKeepalive(every);
      } else {
        this.armKeepalive(every - idleFor);
      }
    });
  }

  private armIdle(ms: number): void {
    this.idleTimer = this.scheduler.timeout(Math.max(1, ms), () => {
      this.idleTimer = undefined;
      if (this.phase !== 'secure') return;
      this.handlers?.onTick?.();
      if (this.phase !== 'secure') return;
      const limit = this.limits.liveness.abortAfterSilenceMs;
      // While we are busy processing (disk writes) or have paused reading for backpressure, the
      // silence is ours, not the peer's.
      if (this.processing || this.socketPaused) {
        this.lastRecv = this.scheduler.monotonic();
        this.armIdle(limit);
        return;
      }
      const silent = this.scheduler.monotonic() - this.lastRecv;
      if (silent >= limit) this.finalize('idle');
      else this.armIdle(limit - silent);
    });
  }

  private cancelLivenessTimers(): void {
    this.keepaliveTimer?.cancel();
    this.idleTimer?.cancel();
    this.keepaliveTimer = this.idleTimer = undefined;
  }
}

function asPromise(r: void | Promise<void>): Promise<void> | undefined {
  return r instanceof Promise ? r : undefined;
}

/** Strip the IPv4-mapped IPv6 prefix so `::ffff:10.0.0.5` and `10.0.0.5` are the same source. */
export function normalizeAddress(addr: string): string {
  return addr.startsWith('::ffff:') ? addr.slice(7) : addr;
}
