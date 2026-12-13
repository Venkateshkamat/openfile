// Sender (spec section 7 "Session flow", client side).
//
//   connect (candidates in order, 5 s each) -> handshake (expected device id) ->
//   [verifying -> confirmCode (5 min) -> Yes] -> offer -> wait for the reply (5 min + 15 s) ->
//   accept: stream files in offer order as <= 64 KiB data frames with backpressure from the source
//           through the socket, then `done` -> wait for `complete`.
//
// NO offer (no file metadata at all) is sent before the user's Yes when verification is required.
// Cancel is possible at any stage. Every outcome is a typed SendResult; nothing throws.

import net from 'node:net';
import { randomBytes } from 'node:crypto';
import { ClientHandshake, CryptoError, formatSas, type HandshakeResult, type Identity } from '../crypto';
import { DEFAULT_LIMITS, type Limits } from '../limits';
import type { ControlMessage, DeviceInfo, Parsed } from '../protocol';
import type { Scheduler } from '../scheduler';
import { Connection, Deadline } from './connection';
import type { ByteSource } from './sources';
import {
  ProtocolViolation,
  SourceError,
  type Candidate,
  type CloseInfo,
  type PeerIdentity,
  type SendFailureStatus,
  type SendHandle,
  type SendProgress,
  type SendResult,
  type SendState,
  type SourceErrorCode,
} from './types';
import { ProgressThrottle } from './util';

export interface SendOptions {
  identity: Identity;
  /** What we tell the receiver about ourselves. */
  self: DeviceInfo;
  /** The device id we meant to reach. A different device answering is reported as 'identity-mismatch'. */
  expectedDeviceId: string;
  /** Addresses to try in order (most recently confirmed first), 5 s connect timeout each. */
  candidates: readonly Candidate[];
  source: ByteSource;
  scheduler: Scheduler;
  limits?: Limits;

  /** Is this device pinned? (called after the handshake with the authenticated id). */
  isPinned(deviceId: string): boolean;
  /** Does a pinned (name, host) show up with a different key? */
  isFlagged(deviceId: string, name: string, host: string): boolean;
  /**
   * Ask the user "Does <peer>'s screen show <sas>?" (sas is formatted "482 913"). Resolve true for Yes,
   * false for "Doesn't match". `signal` aborts when the transfer ends first (connection died, cancelled,
   * timed out): close the dialog then.
   */
  confirmCode(sas: string, peer: PeerIdentity, signal: AbortSignal): Promise<boolean>;

  onState?(s: SendState): void;
  /** Throttled to <= 10 per second, plus a final call. */
  onProgress?(p: SendProgress): void;
  /** TEST: create the socket for a candidate (default net.connect). */
  connect?(c: Candidate): net.Socket;
  /** TEST: fixed transfer id (16 bytes). */
  transferId?: Buffer;
  onLog?(level: 'debug' | 'info' | 'warn', message: string, error?: unknown): void;
}

/** Start a transfer. The returned handle's `result` always resolves (never rejects). */
export function sendTransfer(opts: SendOptions): SendHandle {
  const t = new OutgoingTransfer(opts);
  return { result: t.result, cancel: () => t.cancel() };
}

type Phase = 'connecting' | 'verifying' | 'waiting' | 'sending' | 'finishing' | 'settled';

const SOCKET_WRITE_BUFFER = 256 * 1024;

class OutgoingTransfer {
  readonly result: Promise<SendResult>;
  private resolveResult!: (r: SendResult) => void;
  private readonly limits: Limits;
  private readonly scheduler: Scheduler;
  private phase: Phase = 'connecting';
  private conn: Connection | undefined;
  private pendingSocket: net.Socket | undefined;
  private peer: PeerIdentity | undefined;
  private sas: string | undefined;
  private pinnedBefore = false;
  private flagged = false;
  private verified = false;
  private sent = 0;
  private cancelled = false;
  private readonly abort = new AbortController();
  private readonly confirmAbort = new AbortController();
  private confirmDeadline: Deadline | undefined;
  private confirmResolve: ((v: 'yes' | 'no' | 'timeout' | 'ended' | 'error') => void) | undefined;
  private replyDeadline: Deadline | undefined;
  private readonly progress: ProgressThrottle;

  constructor(private readonly opts: SendOptions) {
    this.limits = opts.limits ?? DEFAULT_LIMITS;
    this.scheduler = opts.scheduler;
    this.progress = new ProgressThrottle(this.scheduler, this.limits.transfer.progressMinIntervalMs);
    this.result = new Promise<SendResult>((resolve) => (this.resolveResult = resolve));
    void this.run().catch((e) => {
      this.opts.onLog?.('warn', 'sender failed unexpectedly', e);
      this.fail('connection-lost', 'The connection failed.');
    });
  }

  // -------------------------------------------------------------------------------------------
  // Outcome
  // -------------------------------------------------------------------------------------------

  /** A method (not a direct comparison) so control-flow narrowing does not assume `phase` stays put across awaits. */
  private isSettled(): boolean {
    return this.phase === 'settled';
  }

  private settle(r: SendResult): void {
    if (this.isSettled()) return;
    this.phase = 'settled';
    this.confirmDeadline?.cancel();
    this.replyDeadline?.cancel();
    this.confirmAbort.abort();
    this.abort.abort();
    this.confirmResolve?.('ended');
    this.opts.source.dispose();
    this.conn?.close('local');
    if (this.pendingSocket && !this.conn) this.pendingSocket.destroy();
    this.resolveResult(r);
  }

  private fail(status: SendFailureStatus, message: string, extra: { sourceCode?: SourceErrorCode; errorCode?: string } = {}): void {
    this.settle({ status, message, peer: this.peer, sas: this.sas, sentBytes: this.sent, ...extra });
  }

  /** Cancel at any stage. */
  cancel(): void {
    if (this.isSettled()) return;
    this.cancelled = true;
    if (this.conn?.isOpen && this.phase !== 'connecting') this.conn.sendControl({ type: 'cancel' });
    this.fail('cancelled', 'Cancelled.');
  }

  private state(s: SendState): void {
    this.hostCall('onState', () => this.opts.onState?.(s));
  }

  /** Event callbacks (onState, onProgress) are notifications: a throw is logged and ignored. */
  private hostCall(what: string, fn: () => unknown): void {
    try {
      const r = fn();
      if (r instanceof Promise) r.catch((e: unknown) => this.log(what, e));
    } catch (e) {
      this.log(what, e);
    }
  }

  private log(what: string, e: unknown): void {
    try {
      this.opts.onLog?.('warn', `${what} callback failed`, e);
    } catch {
      /* ignore */
    }
  }

  private emitProgress(force = false): void {
    this.progress.emit(
      () => this.hostCall('onProgress', () => this.opts.onProgress?.({ sentBytes: this.sent, totalBytes: this.opts.source.totalBytes })),
      force,
    );
  }

  // -------------------------------------------------------------------------------------------
  // Flow
  // -------------------------------------------------------------------------------------------

  private async run(): Promise<void> {
    const connected = await this.connectAny();
    if (!connected || this.isSettled()) return;
    const { conn, hs } = connected;
    this.conn = conn;
    conn.sessionReached();
    this.peer = hs.peer;
    this.sas = formatSas(hs.sas);
    try {
      this.pinnedBefore = this.opts.isPinned(hs.peer.deviceId);
      this.flagged = this.opts.isFlagged(hs.peer.deviceId, hs.peer.name, hs.peer.host);
    } catch (e) {
      // A decision callback failed: stop this one transfer cleanly (the peer is told `cancel`).
      this.log('isPinned/isFlagged', e);
      conn.start({ onControl: () => undefined, onData: () => undefined });
      conn.sendControl({ type: 'cancel' });
      this.fail('cancelled', 'The transfer could not be started.');
      return;
    }
    const needsVerification = !this.pinnedBefore || this.flagged;
    // Until the offer is accepted only tiny replies (accept/decline/busy/...) are legal.
    conn.setRecvLimit(this.limits.frame.dataBody);
    conn.start({
      onControl: (m) => this.onControl(m),
      onData: () => {
        throw new ProtocolViolation('data from the receiver');
      },
      onTick: () => {
        this.confirmDeadline?.check();
        this.replyDeadline?.check();
      },
    });
    void conn.closed.then((info) => this.onClosed(info));
    if (this.isSettled()) return;

    if (needsVerification) {
      this.phase = 'verifying';
      this.state({ kind: 'verifying', peer: hs.peer, sas: this.sas });
      conn.sendControl({ type: 'verifying' });
      const answer = await this.confirm();
      if (this.isSettled()) return;
      if (answer === 'no') {
        conn.sendControl({ type: 'cancel' });
        this.fail('code-mismatch', "Transfer cancelled: the code didn't match.");
        return;
      }
      if (answer === 'timeout') {
        conn.sendControl({ type: 'cancel' });
        this.fail('confirm-timeout', 'The code was not confirmed in time.');
        return;
      }
      if (answer === 'error') {
        // The host failed to ask the user: cancel this transfer, do not pretend the user said No.
        conn.sendControl({ type: 'cancel' });
        this.fail('cancelled', 'The code could not be confirmed.');
        return;
      }
      if (answer === 'ended') return;
      this.verified = true;
    }

    // Only now, after Yes (or when pinned), does any file metadata leave this machine.
    const src = this.opts.source;
    this.phase = 'waiting';
    this.state({ kind: 'waiting', peer: hs.peer, sas: this.sas });
    this.replyDeadline = new Deadline(this.scheduler, this.limits.session.replyWaitMs, () => {
      if (this.phase === 'waiting') {
        conn.sendControl({ type: 'cancel' });
        this.fail('no-reply', 'No response.');
      }
    });
    conn.sendControl({
      type: 'offer',
      transferId: this.opts.transferId ?? randomBytes(16),
      entries: [...src.entries],
      totalBytes: src.totalBytes,
    });
  }

  private confirm(): Promise<'yes' | 'no' | 'timeout' | 'ended' | 'error'> {
    return new Promise((resolve) => {
      this.confirmResolve = resolve;
      this.confirmDeadline = new Deadline(this.scheduler, this.limits.session.confirmTimeoutMs, () => resolve('timeout'));
      let p: Promise<boolean>;
      try {
        p = Promise.resolve(this.opts.confirmCode(this.sas!, this.peer!, this.confirmAbort.signal));
      } catch (e) {
        p = Promise.reject(e);
      }
      p.then(
        (ok) => resolve(ok ? 'yes' : 'no'),
        (e) => {
          this.log('confirmCode', e);
          resolve('error');
        },
      );
    });
  }

  private async connectAny(): Promise<{ conn: Connection; hs: HandshakeResult } | undefined> {
    const cands = this.opts.candidates;
    let mismatch = false;
    let lastCode: string | undefined;
    for (let i = 0; i < cands.length; i++) {
      if (this.isSettled()) return undefined;
      this.state({ kind: 'connecting', attempt: i + 1, of: cands.length });
      let socket: net.Socket;
      try {
        socket = await this.tcpConnect(cands[i]!);
      } catch (e) {
        lastCode = errCode(e) ?? 'ECONNFAILED';
        continue;
      }
      if (this.isSettled()) {
        socket.destroy();
        return undefined;
      }
      const conn = new Connection({ socket, scheduler: this.scheduler, limits: this.limits });
      this.conn = conn;
      const hs = new ClientHandshake({
        identity: this.opts.identity,
        self: this.opts.self,
        expectedDeviceId: this.opts.expectedDeviceId,
        limits: this.limits,
      });
      try {
        const result = await conn.handshake(hs, hs.start());
        return { conn, hs: result };
      } catch (e) {
        this.conn = undefined;
        conn.destroy('crypto');
        if (e instanceof CryptoError && e.code === 'identity-mismatch') mismatch = true;
        lastCode = errCode(e) ?? 'EHANDSHAKE';
      }
    }
    if (this.isSettled()) return undefined;
    if (mismatch) this.fail('identity-mismatch', "Identity mismatch: this isn't the device you picked.");
    else this.fail('unreachable', "The device isn't reachable. Are you both on the same Wi-Fi?", { errorCode: lastCode });
    return undefined;
  }

  private tcpConnect(c: Candidate): Promise<net.Socket> {
    return new Promise<net.Socket>((resolve, reject) => {
      const socket = this.opts.connect
        ? this.opts.connect(c)
        : net.connect({ host: c.host, port: c.port, writableHighWaterMark: SOCKET_WRITE_BUFFER } as net.NetConnectOpts);
      this.pendingSocket = socket;
      let done = false;
      const timer = this.scheduler.timeout(this.limits.discovery.connectTimeoutMs, () =>
        finish(() => {
          socket.destroy();
          reject(Object.assign(new Error('connect timeout'), { code: 'ETIMEDOUT' }));
        }),
      );
      const finish = (fn: () => void): void => {
        if (done) return;
        done = true;
        timer.cancel();
        socket.off('connect', onConnect);
        socket.off('close', onClose);
        fn();
      };
      const onConnect = (): void =>
        finish(() => {
          this.pendingSocket = undefined;
          resolve(socket);
        });
      const onError = (e: Error): void =>
        finish(() => {
          socket.destroy();
          reject(e);
        });
      const onClose = (): void => finish(() => reject(Object.assign(new Error('closed'), { code: 'ECONNABORTED' })));
      socket.once('connect', onConnect);
      socket.once('close', onClose);
      // Stays attached (a noop) so an error between connect and Connection setup is never unhandled.
      socket.on('error', (e) => onError(e));
    });
  }

  // -------------------------------------------------------------------------------------------
  // Frames from the receiver
  // -------------------------------------------------------------------------------------------

  private onControl(parsed: Parsed<ControlMessage>): void {
    if (this.isSettled()) return;
    if (!parsed.ok) throw new ProtocolViolation('bad control message');
    const msg = parsed.value;
    const t = msg.type;
    if (t === 'cancel') {
      this.fail('cancelled-by-peer', 'The other side cancelled.');
      return;
    }
    switch (this.phase) {
      case 'verifying':
        // Before our offer the receiver may only turn us away (cooldown / bounds) or reject us.
        if (t === 'busy') return this.fail('busy', 'The device is busy right now.');
        if (t === 'invalid') return this.fail('invalid', 'The device rejected the request.');
        throw new ProtocolViolation('unexpected reply while verifying');
      case 'waiting':
        this.replyDeadline?.cancel();
        if (t === 'accept') {
          void this.stream();
          return;
        }
        if (t === 'decline') return this.fail('declined', 'Declined.');
        if (t === 'busy') return this.fail('busy', 'The device is busy right now.');
        if (t === 'expired') return this.fail('expired', 'The request expired.');
        if (t === 'nospace') return this.fail('nospace', 'Not enough space on the other device.');
        if (t === 'invalid') return this.fail('invalid', 'The device rejected the transfer.');
        throw new ProtocolViolation('unexpected reply');
      case 'finishing':
        if (msg.type === 'complete') return this.complete(msg.delivered, msg.failed);
        throw new ProtocolViolation('unexpected message while finishing');
      default:
        throw new ProtocolViolation('unexpected message');
    }
  }

  private complete(delivered: string[], failed: { name: string; reason: string }[]): void {
    this.emitProgress(true);
    this.settle({
      status: 'delivered',
      delivered,
      failed,
      peer: this.peer!,
      sas: this.sas!,
      verified: this.verified,
      pinnedBefore: this.pinnedBefore,
      shouldPin: (this.pinnedBefore && !this.flagged) || this.verified,
      sentBytes: this.sent,
    });
  }

  private onClosed(info: CloseInfo): void {
    if (this.isSettled()) return;
    if (info.reason === 'protocol') {
      // The other device sent something that is not part of the protocol (unknown or out-of-place
      // message, oversized frame). Distinct from a dropped or tampered connection.
      this.fail('protocol-error', 'The other device sent an unexpected message.');
      return;
    }
    const msg = info.reason === 'idle' ? 'The connection timed out.' : 'The connection was lost.';
    this.fail('connection-lost', msg);
  }

  // -------------------------------------------------------------------------------------------
  // Data
  // -------------------------------------------------------------------------------------------

  private async stream(): Promise<void> {
    const conn = this.conn!;
    const src = this.opts.source;
    this.phase = 'sending';
    this.state({ kind: 'sending', peer: this.peer!, sas: this.sas! });
    try {
      for await (const chunk of src.chunks(this.abort.signal)) {
        if (this.phase !== 'sending') break;
        const ok = conn.sendData(chunk.data);
        this.sent += chunk.data.length;
        this.emitProgress();
        if (!ok) await conn.drain();
      }
    } catch (e) {
      if (this.phase !== 'sending') return;
      if (e instanceof SourceError) {
        if (e.code === 'cancelled') return;
        conn.sendControl({ type: 'cancel' });
        this.fail('source-error', e.message, { sourceCode: e.code });
        return;
      }
      conn.sendControl({ type: 'cancel' });
      this.fail('source-error', 'A file could not be read.', { sourceCode: 'unreadable' });
      return;
    }
    if (this.phase !== 'sending') return;
    if (this.sent !== src.totalBytes) {
      // The source produced a different amount than it promised: never send a wrong stream.
      conn.sendControl({ type: 'cancel' });
      this.fail('source-error', 'A file changed while sending.', { sourceCode: 'changed' });
      return;
    }
    this.phase = 'finishing';
    conn.setRecvLimit(this.limits.frame.controlBody); // `complete` may list up to 10,000 names
    this.state({ kind: 'finishing', peer: this.peer!, sas: this.sas! });
    this.emitProgress(true);
    conn.sendControl({ type: 'done' });
  }
}

function errCode(e: unknown): string | undefined {
  return typeof e === 'object' && e !== null && 'code' in e ? String((e as { code: unknown }).code) : undefined;
}
