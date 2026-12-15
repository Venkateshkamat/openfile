// Receiver session (spec section 7 "Session flow", receiver side): one ReceiveSession per
// authenticated incoming connection.
//
//   first        -> `verifying` (banner) or `offer`
//   verifying    -> waiting for the sender's user to confirm the code, then `offer` (or `cancel`)
//   checking     -> offer validated by parseControl; busy/cooldown/bounds, statfs space check
//   queued       -> waiting its turn in the prompt queue (pinned first, one shown at a time)
//   prompting    -> injected onRequest is showing it (5 min expiry, wall + monotonic)
//   accepting    -> destination resolved, Windows path check, temp dir created, `accept` sent
//   receiving    -> data frames written to the temp dir with exact size enforcement
//   placing      -> `done` received; mark, place, send `complete`
//
// Policy comes from the injected ReceiverHost; nothing here knows about the UI or the pin store.
// Protocol violations close the connection WITHOUT telling the peer why.

import path from 'node:path';
import { formatSas, type HandshakeResult } from '../crypto';
import type { Limits } from '../limits';
import type { OfferEntry } from '../paths';
import type { ControlMessage, Parsed } from '../protocol';
import type { Scheduler } from '../scheduler';
import { Connection, Deadline } from './connection';
import { PromptQueue, RequestGate, type QueueItem } from './gate';
import { AsyncMutex, Placer, type PlaceOutcome, type PlacerFs } from './placer';
import {
  PlacerError,
  ProtocolViolation,
  type CloseInfo,
  type Destination,
  type IncomingRequest,
  type MarkDownloadedFn,
  type PeerIdentity,
  type ReceiveResult,
  type ReceiveStatus,
  type ReceiverEvents,
  type RequestDecision,
  type StatfsFn,
  type WithdrawReason,
} from './types';
import { ProgressThrottle, randomId } from './util';

export interface ReceiverHost {
  scheduler: Scheduler;
  limits: Limits;
  platform: NodeJS.Platform;
  hubId: string;
  gate: RequestGate;
  queue: PromptQueue<ReceiveSession>;
  mutex: AsyncMutex;
  isPinned(deviceId: string): boolean;
  isFlagged(deviceId: string, name: string, host: string): boolean;
  onRequest(req: IncomingRequest): Promise<RequestDecision>;
  resolveDestination(): Promise<Destination>;
  statfs: StatfsFn;
  markDownloaded?: MarkDownloadedFn;
  events: ReceiverEvents;
  fs?: Partial<PlacerFs>;
  isAlive?: (pid: number) => boolean;
  /** `verifying`/`offer` arrived: the pre-auth slot is no longer needed. */
  sessionReached(s: ReceiveSession): void;
  /** The sender started with `verifying` (it counts as a free handshake until an offer follows). */
  sessionVerifying(s: ReceiveSession): void;
  /** An offer arrived on a connection that had sent `verifying`: no longer a free handshake. */
  sessionOffered(s: ReceiveSession): void;
  /** The request was answered `busy` (cooldown or bounds): counts toward the handshake rate limit. */
  sessionBusy(s: ReceiveSession): void;
  /** The connection is closed AND its result has been reported and its temp dir removed. */
  sessionEnded(s: ReceiveSession): void;
}

type State =
  | 'first'
  | 'verifying'
  | 'checking'
  | 'queued'
  | 'prompting'
  | 'accepting'
  | 'receiving'
  | 'placing'
  | 'done'
  | 'closed';

export class ReceiveSession implements QueueItem {
  readonly id = randomId();
  readonly peer: PeerIdentity;
  /** "482 913" */
  readonly sas: string;
  readonly pinned: boolean;
  readonly flagged: boolean;
  readonly remoteAddress: string;

  private state: State = 'first';
  private offer: { transferId: Buffer; entries: OfferEntry[]; totalBytes: number } | undefined;
  private receivedAt = 0;
  private expiresAt = 0;
  private expiry: Deadline | undefined;
  private verifyDeadline: Deadline | undefined;
  private readonly aborter = new AbortController();
  private placer: Placer | undefined;
  private decision: RequestDecision | undefined;
  private destination: string | undefined;
  private peerCancelled = false;
  private violation = false;
  private finished = false;
  private requestSeen = false;
  private connectingShown = false;
  private pending = false; // an undecided request (checking, queued or prompting)
  private shutdownRequested = false;
  private cancelDuringPlacing = false;
  /** cancelLocal() arrived while the destination / temp dir was still being prepared. */
  private localCancelRequested = false;
  private localCancelled = false;
  private lifecycleDone = false;
  private resolveLifecycle!: () => void;
  /** Resolves when the result has been reported (or there was none) and nothing is left on disk. */
  private readonly lifecycle = new Promise<void>((r) => (this.resolveLifecycle = r));
  private finalizing = false;
  private outcome: PlaceOutcome | undefined;
  private readonly progress: ProgressThrottle;
  private readonly host: ReceiverHost;
  private readonly conn: Connection;

  constructor(conn: Connection, hs: HandshakeResult, host: ReceiverHost) {
    this.conn = conn;
    this.host = host;
    this.peer = hs.peer;
    this.sas = formatSas(hs.sas);
    this.remoteAddress = conn.remoteAddress;
    this.pinned = host.isPinned(hs.peer.deviceId);
    this.flagged = host.isFlagged(hs.peer.deviceId, hs.peer.name, hs.peer.host);
    this.progress = new ProgressThrottle(host.scheduler, host.limits.transfer.progressMinIntervalMs);
  }

  get needsVerification(): boolean {
    return !this.pinned || this.flagged;
  }

  /** Public snapshot used by the server for the queue callbacks. */
  get info(): { offer: { totalBytes: number; entryCount: number }; receivedAt: number; expiresAt: number } {
    return {
      offer: { totalBytes: this.offer?.totalBytes ?? 0, entryCount: this.offer?.entries.length ?? 0 },
      receivedAt: this.receivedAt,
      expiresAt: this.expiresAt,
    };
  }

  start(): void {
    this.conn.start({
      onControl: (m) => this.onControl(m),
      onData: (p) => this.onData(p),
      onTick: () => this.recheck(),
    });
    void this.conn.closed.then((info) => {
      try {
        this.onClosed(info);
      } catch (e) {
        this.host.events.onLog?.('warn', 'closing a session failed', e);
        this.markLifecycleDone();
      }
    });
    // The session is over only when the socket is closed AND its result is out and its temp dir gone.
    void Promise.all([this.conn.closed, this.lifecycle]).then(() => this.host.sessionEnded(this));
  }

  private markLifecycleDone(): void {
    if (this.lifecycleDone) return;
    this.lifecycleDone = true;
    this.resolveLifecycle();
  }

  /** An unexpected internal failure in an async path: fail this one session cleanly. */
  private crash(e: unknown): void {
    this.host.events.onLog?.('warn', 'receive session failed', e);
    if (this.state !== 'done' && this.state !== 'closed') {
      this.state = 'done';
      const cleaned = this.placer ? this.placer.abort() : Promise.resolve();
      this.pending = false;
      this.aborter.abort('closed');
      this.host.gate.release(this.id);
      this.host.queue.remove(this.id);
      this.endConnecting('closed');
      void cleaned.then(() => this.finish('failed', 'internal', 'The transfer failed unexpectedly.'));
    }
    this.conn.destroy('error', e);
  }

  /** Re-check the wall-clock deadlines (call on wake/focus). */
  recheck(): void {
    this.expiry?.check();
    this.verifyDeadline?.check();
  }

  /**
   * The local user cancels this session (the engine's Cancel button), whatever stage it is in:
   *   verifying           -> `cancel` to the sender, banner cleared, connection closed
   *   checking/queued/prompting -> same as Decline (with the 30 s cooldown); the prompt is withdrawn
   *   accepting/receiving -> `cancel` to the sender, temp dir removed, result 'cancelled' (code 'local')
   *   placing             -> `cancel` to the sender; items already placed stay, the rest are cancelled
   * Returns false when there is nothing left to cancel (finished, or not yet a request).
   */
  cancelLocal(): boolean {
    switch (this.state) {
      case 'verifying':
        this.state = 'done';
        this.peerCancelled = true; // reported to the banner as 'cancelled'
        this.endConnecting('cancelled');
        this.conn.sendControl({ type: 'cancel' });
        this.conn.close('local');
        return true;
      case 'checking':
      case 'queued':
      case 'prompting':
        this.state = 'done';
        this.host.gate.release(this.id);
        this.host.gate.startCooldown(this.peer.deviceId);
        this.withdraw('cancelled');
        this.conn.sendControl({ type: 'decline' });
        this.finish('declined');
        this.conn.close('local');
        return true;
      case 'accepting':
        this.localCancelRequested = true; // accept() notices at its next step
        return true;
      case 'receiving':
        this.cancelTransfer();
        return true;
      case 'placing':
        if (this.cancelDuringPlacing || this.localCancelled) return false;
        this.localCancelled = true;
        this.cancelDuringPlacing = true;
        this.conn.sendControl({ type: 'cancel' });
        void this.placer?.abort(); // already placed items stay; the rest are reported as cancelled
        this.conn.close('local');
        return true;
      default:
        return false;
    }
  }

  private cancelTransfer(): void {
    this.localCancelled = true;
    this.state = 'done';
    this.conn.sendControl({ type: 'cancel' });
    this.conn.close('local');
    const cleaned = this.placer ? this.placer.abort() : Promise.resolve();
    void cleaned.then(() => this.finish('cancelled', 'local', 'Cancelled.'));
  }

  /**
   * Server shutdown / deactivate: withdraw the prompt, stop any placement, drop the connection, and
   * resolve only when the result has been reported and the temp dir is gone.
   */
  async shutdown(): Promise<void> {
    this.shutdownRequested = true;
    this.withdraw('shutdown');
    if (this.state === 'placing') await this.placer?.abort();
    this.conn.destroy('shutdown');
    await Promise.all([this.conn.closed, this.lifecycle]);
    await this.placer?.abort();
  }

  // -------------------------------------------------------------------------------------------
  // Frames
  // -------------------------------------------------------------------------------------------

  private onControl(parsed: Parsed<ControlMessage>): void | Promise<void> {
    if (!parsed.ok) {
      if (this.state === 'first' || this.state === 'verifying') return this.rejectInvalid();
      throw new ProtocolViolation('bad control message');
    }
    const msg = parsed.value;
    switch (this.state) {
      case 'first':
        return this.onFirst(msg);
      case 'verifying':
        if (msg.type === 'offer') {
          this.endConnecting('offer');
          this.host.sessionOffered(this);
          return this.onOffer(msg);
        }
        if (msg.type === 'cancel') return this.onPeerCancel();
        throw new ProtocolViolation('unexpected message while verifying');
      case 'checking':
      case 'queued':
      case 'prompting':
      case 'accepting':
        if (msg.type === 'cancel') return this.onPeerCancel();
        throw new ProtocolViolation('unexpected message while waiting for the receiver');
      case 'receiving':
        if (msg.type === 'cancel') return this.onPeerCancel();
        if (msg.type === 'done') return this.onDone();
        throw new ProtocolViolation('unexpected message while receiving');
      case 'placing':
        // A cancel while the receiver is placing is just that: a cancel, not a protocol violation.
        if (msg.type === 'cancel') return this.onPlacingCancel();
        throw new ProtocolViolation('frame after done');
      default:
        // done / closed: nothing but keepalives may follow `done`.
        throw new ProtocolViolation('frame after done');
    }
  }

  private onData(payload: Buffer): void | Promise<void> {
    if (this.state !== 'receiving' || !this.placer) throw new ProtocolViolation('data frame outside a transfer');
    const placer = this.placer;
    return placer.write(payload).then(
      () => {
        const total = this.offer!.totalBytes;
        this.progress.emit(() => this.host.events.onProgress?.({ requestId: this.id, receivedBytes: placer.receivedBytes, totalBytes: total }));
      },
      (e: unknown) => {
        if (e instanceof ProtocolViolation) throw e;
        this.failLocal('write', e instanceof Error ? e.message : 'Could not write the file.');
      },
    );
  }

  private onPeerCancel(): void {
    this.peerCancelled = true;
    this.conn.close('remote');
  }

  private onPlacingCancel(): void {
    this.peerCancelled = true;
    this.cancelDuringPlacing = true;
    void this.placer?.abort(); // the items not placed yet are reported as cancelled
    this.conn.close('remote');
  }

  private rejectInvalid(): void {
    // Not marked as reaching the session: a handshake that ends in garbage still counts against the
    // handshake rate limit.
    this.conn.sendControl({ type: 'invalid' });
    this.endConnecting('closed');
    this.conn.close('protocol');
  }

  private reachSession(): void {
    this.host.sessionReached(this);
    this.conn.sessionReached();
  }

  // -------------------------------------------------------------------------------------------
  // verifying / offer
  // -------------------------------------------------------------------------------------------

  private onFirst(msg: ControlMessage): void | Promise<void> {
    if (msg.type === 'cancel') {
      this.conn.close('remote');
      return;
    }
    if (msg.type !== 'verifying' && msg.type !== 'offer') throw new ProtocolViolation('first message must be verifying or offer');
    this.reachSession();
    // Cooldown and bounds answer `busy`, whether the sender starts with `verifying` or `offer`.
    const cooling = this.host.gate.inCooldown(this.peer.deviceId);
    if (cooling || !this.host.gate.tryReserve(this.id, this.peer.deviceId, this.remoteAddress)) {
      // Say why in the log: "busy" alone cannot be told apart from the sender's side.
      const why = cooling ? 'this device is on its 30 s cooldown after a declined, expired or cancelled request' : `a pending-request limit was reached (${this.host.gate.describe(this.peer.deviceId, this.remoteAddress)})`;
      this.host.events.onLog?.('info', `request from device ${this.peer.deviceId.slice(0, 8)} answered busy: ${why}`);
      this.host.sessionBusy(this);
      this.conn.sendControl({ type: 'busy' });
      this.conn.close('local');
      return;
    }
    if (msg.type === 'verifying') {
      this.host.sessionVerifying(this);
      this.state = 'verifying';
      this.connectingShown = true;
      this.host.events.onConnecting?.({ id: this.id, peer: this.peer, remoteAddress: this.remoteAddress, sas: this.sas });
      // The sender gives up after 5 min; a little longer here so a stuck sender cannot hold a slot forever.
      this.verifyDeadline = new Deadline(this.host.scheduler, this.host.limits.session.confirmTimeoutMs + 15_000, () => {
        if (this.state === 'verifying') {
          this.endConnecting('closed');
          this.conn.close('idle');
        }
      });
      return;
    }
    if (msg.type !== 'offer') throw new ProtocolViolation('first message must be verifying or offer');
    return this.onOffer(msg);
  }

  private endConnecting(reason: 'offer' | 'cancelled' | 'closed' | 'busy'): void {
    this.verifyDeadline?.cancel();
    this.verifyDeadline = undefined;
    if (this.connectingShown) {
      this.connectingShown = false;
      this.host.events.onConnectingEnded?.(this.id, reason);
    }
  }

  private async onOffer(msg: Extract<ControlMessage, { type: 'offer' }>): Promise<void> {
    const h = this.host;
    this.state = 'checking';
    this.requestSeen = true;
    this.pending = true;
    this.offer = { transferId: msg.transferId, entries: msg.entries, totalBytes: msg.totalBytes };
    // After the offer only keepalives, `cancel` and (later) data/`done` are legal: small frames only.
    this.conn.setRecvLimit(h.limits.frame.dataBody);
    this.receivedAt = h.scheduler.now();
    this.expiresAt = this.receivedAt + h.limits.session.requestExpiryMs;
    this.expiry = new Deadline(h.scheduler, h.limits.session.requestExpiryMs, () => this.onExpired());

    const free = await this.freeBytes();
    if (this.state !== 'checking') return; // expired or closed meanwhile
    if (free !== undefined && free < msg.totalBytes + h.limits.offer.spaceMarginBytes) {
      this.pending = false;
      this.expiry?.cancel();
      h.gate.release(this.id);
      this.conn.sendControl({ type: 'nospace' });
      this.finish('nospace');
      this.state = 'done';
      this.conn.close('local');
      return;
    }
    this.state = 'queued';
    h.queue.add(this); // may call showPrompt() right away
  }

  /** Free bytes at the destination, or undefined when unknown (statfs failure means proceed). */
  private async freeBytes(): Promise<number | undefined> {
    let dest: Destination;
    try {
      dest = await this.host.resolveDestination();
    } catch {
      return undefined;
    }
    if ('error' in dest) return undefined;
    let dir = path.resolve(dest.dir);
    for (let i = 0; i < 64; i++) {
      try {
        const s = await this.host.statfs(dir);
        return Number(s.bavail) * Number(s.bsize);
      } catch {
        const parent = path.dirname(dir);
        if (parent === dir) return undefined;
        dir = parent; // the folder may not exist yet: ask about the closest existing ancestor
      }
    }
    return undefined;
  }

  // -------------------------------------------------------------------------------------------
  // prompt
  // -------------------------------------------------------------------------------------------

  /** Called by the prompt queue when this request becomes the one shown. */
  showPrompt(): void {
    if (this.state !== 'queued') return;
    if (this.expiry?.expired) {
      // Its own 5 minutes ran out while it waited: never show a dead request.
      this.onExpired();
      return;
    }
    this.state = 'prompting';
    const o = this.offer!;
    const req: IncomingRequest = {
      id: this.id,
      peer: this.peer,
      remoteAddress: this.remoteAddress,
      sas: this.sas,
      transferId: o.transferId.toString('base64'),
      entries: o.entries,
      totalBytes: o.totalBytes,
      pinned: this.pinned,
      flagged: this.flagged,
      needsVerification: this.needsVerification,
      receivedAt: this.receivedAt,
      expiresAt: this.expiresAt,
      signal: this.aborter.signal,
    };
    let p: Promise<RequestDecision>;
    try {
      p = Promise.resolve(this.host.onRequest(req));
    } catch (e) {
      p = Promise.reject(e);
    }
    void p.then(
      (d) => this.onDecision(d).catch((e) => this.crash(e)),
      (e) => this.onRequestFailed(e),
    );
  }

  private async onDecision(d: RequestDecision): Promise<void> {
    if (this.state !== 'prompting') return; // withdrawn (expired / cancelled / closed) before the answer
    if (this.expiry?.expired) {
      this.onExpired();
      return;
    }
    const h = this.host;
    this.pending = false;
    this.expiry?.cancel();
    h.gate.release(this.id);
    h.queue.remove(this.id); // the next request may be shown from here on
    this.decision = d === 'accept-verified' || d === 'accept' ? d : 'decline';
    if (this.decision === 'decline') {
      this.state = 'done';
      this.conn.sendControl({ type: 'decline' });
      h.gate.startCooldown(this.peer.deviceId);
      this.finish('declined');
      this.conn.close('local');
      return;
    }
    await this.accept();
  }

  /** The UI callback threw: this request is turned away as `busy` (no cooldown, it was not the sender's doing). */
  private onRequestFailed(e: unknown): void {
    this.host.events.onLog?.('warn', 'onRequest failed; answering busy', e);
    if (this.state !== 'prompting') return;
    this.state = 'done';
    this.pending = false;
    this.expiry?.cancel();
    this.host.gate.release(this.id);
    this.host.queue.remove(this.id);
    this.conn.sendControl({ type: 'busy' });
    this.finish('failed', 'callback', 'The request could not be shown.');
    this.conn.close('local');
  }

  private onExpired(): void {
    const st = this.state;
    if (st !== 'checking' && st !== 'queued' && st !== 'prompting') return;
    this.state = 'done';
    this.host.gate.startCooldown(this.peer.deviceId);
    this.host.gate.release(this.id);
    this.conn.sendControl({ type: 'expired' });
    this.withdraw('expired');
    this.finish('expired');
    this.conn.close('local');
  }

  /** Clear the prompt everywhere: abort the request signal, drop it from the queue, tell the engine. */
  private withdraw(reason: WithdrawReason): void {
    if (!this.pending) return;
    this.pending = false;
    this.expiry?.cancel();
    this.aborter.abort(reason);
    this.host.queue.remove(this.id);
    this.host.events.onRequestWithdrawn?.(this.id, reason);
  }

  // -------------------------------------------------------------------------------------------
  // accept -> receive
  // -------------------------------------------------------------------------------------------

  private async accept(): Promise<void> {
    const h = this.host;
    this.state = 'accepting';
    let dest: Destination;
    try {
      dest = await h.resolveDestination();
    } catch {
      dest = { error: 'The save location could not be determined.' };
    }
    if (this.conn.isClosing) return;
    if (this.localCancelRequested) {
      this.cancelTransfer();
      return;
    }
    if ('error' in dest) {
      this.failBeforeData('destination', dest.error);
      return;
    }
    this.destination = dest.dir;
    const placer = new Placer({
      destDir: dest.dir,
      scheduler: h.scheduler,
      hubId: h.hubId,
      limits: h.limits,
      platform: h.platform,
      markDownloaded: h.markDownloaded,
      mutex: h.mutex,
      fs: h.fs,
      isAlive: h.isAlive,
      log: h.events.onLog,
    });
    this.placer = placer;
    try {
      await placer.begin(this.offer!.entries);
    } catch (e) {
      await placer.abort();
      if (this.conn.isClosing) return;
      if (this.localCancelRequested) {
        this.cancelTransfer();
        return;
      }
      const code = e instanceof PlacerError ? e.code : 'temp';
      this.failBeforeData(code, e instanceof Error ? e.message : 'Could not prepare to receive.');
      return;
    }
    if (this.conn.isClosing) {
      await placer.abort();
      return;
    }
    if (this.localCancelRequested) {
      this.cancelTransfer();
      return;
    }
    this.state = 'receiving';
    this.conn.setRecvLimit(h.limits.frame.dataBody);
    this.conn.sendControl({ type: 'accept' });
    h.events.onReceiveStarted?.({
      requestId: this.id,
      peer: this.peer,
      totalBytes: this.offer!.totalBytes,
      entries: this.offer!.entries.length,
    });
  }

  /** Cannot accept (destination unusable, path too long, temp dir failed): tell the sender `invalid`. */
  private failBeforeData(code: string, message: string): void {
    this.state = 'done';
    this.conn.sendControl({ type: 'invalid' });
    this.finish('failed', code, message);
    this.conn.close('local');
  }

  /** Local failure mid-transfer (disk full, ...): `cancel` to the sender, clean up. */
  private failLocal(code: string, message: string): void {
    if (this.state === 'done' || this.state === 'closed') return;
    this.state = 'done';
    this.conn.sendControl({ type: 'cancel' });
    this.conn.close('local');
    const cleaned = this.placer ? this.placer.abort() : Promise.resolve();
    void cleaned.then(() => this.finish('failed', code, message));
  }

  private async onDone(): Promise<void> {
    const placer = this.placer!;
    // Early done (or extra data earlier) is a protocol violation: the connection is closed.
    await placer.finishData();
    this.state = 'placing';
    const total = this.offer!.totalBytes;
    this.progress.emit(() => this.host.events.onProgress?.({ requestId: this.id, receivedBytes: total, totalBytes: total }), true);
    // Place only once every frame that arrived with `done` has been judged (frames after done abort).
    this.conn.afterInput(() => void this.finalize());
  }

  private async finalize(): Promise<void> {
    if (this.finalizing) return;
    this.finalizing = true;
    try {
      await this.finalizeInner();
    } catch (e) {
      this.crash(e);
    }
  }

  private async finalizeInner(): Promise<void> {
    const placer = this.placer!;
    if (this.violation || this.shutdownRequested || this.cancelDuringPlacing) {
      await placer.abort();
      this.state = 'done';
      if (this.violation) this.finish('failed', 'protocol', 'The sender broke the protocol.');
      else this.finish('cancelled', this.localCancelled ? 'local' : undefined);
      return;
    }
    try {
      this.outcome = await placer.place();
    } catch (e) {
      this.state = 'done';
      this.finish('failed', 'place', e instanceof Error ? e.message : 'Could not save the files.');
      this.conn.sendControl({ type: 'cancel' });
      this.conn.close('local');
      return;
    }
    const o = this.outcome;
    this.state = 'done';
    if (this.violation) {
      this.finish('failed', 'protocol', 'The sender broke the protocol.');
    } else if (this.cancelDuringPlacing || this.shutdownRequested) {
      this.finish('cancelled', this.localCancelled ? 'local' : undefined);
    } else {
      this.conn.sendControl({ type: 'complete', delivered: o.delivered, failed: o.failed });
      this.finish('completed');
    }
    this.conn.close('local');
  }

  // -------------------------------------------------------------------------------------------
  // Teardown
  // -------------------------------------------------------------------------------------------

  private onClosed(info: CloseInfo): void {
    this.expiry?.cancel();
    this.verifyDeadline?.cancel();
    this.host.gate.release(this.id);
    const st = this.state;
    switch (st) {
      case 'verifying':
        this.endConnecting(this.peerCancelled ? 'cancelled' : 'closed');
        break;
      case 'checking':
      case 'queued':
      case 'prompting':
        this.withdraw(this.peerCancelled ? 'cancelled' : info.reason === 'shutdown' ? 'shutdown' : 'closed');
        this.finish('cancelled');
        break;
      case 'accepting':
      case 'receiving': {
        // Report only after the temp dir is gone, so a finished result means nothing is left behind.
        const cleaned = this.placer ? this.placer.abort() : Promise.resolve();
        const peerGone = this.peerCancelled || info.reason === 'remote' || info.reason === 'shutdown';
        void cleaned.then(() => {
          if (peerGone) this.finish('cancelled');
          else this.finish('failed', info.reason === 'idle' ? 'timeout' : 'protocol', 'The connection was lost or the sender broke the protocol.');
        });
        break;
      }
      case 'placing':
        // A violation after `done` aborts placement. A plain disconnect does not: the data was fully and
        // legitimately received, so the files are still saved (the `complete` message just has nobody to read it).
        if (info.reason === 'protocol' || info.reason === 'crypto') {
          this.violation = true;
          void this.placer?.abort();
        }
        if (info.reason === 'remote' && this.peerCancelled) this.cancelDuringPlacing = true;
        void this.finalize();
        break;
      default:
        break;
    }
    if (this.state !== 'done') this.state = 'closed';
    if (!this.requestSeen) this.markLifecycleDone(); // nothing to report
  }

  private finish(status: ReceiveStatus, code?: string, message?: string): void {
    if (this.finished || !this.requestSeen) return;
    this.finished = true;
    const o = this.outcome;
    const verified = this.decision === 'accept-verified';
    const result: ReceiveResult = {
      requestId: this.id,
      transferId: this.offer!.transferId.toString('base64'),
      peer: this.peer,
      remoteAddress: this.remoteAddress,
      status,
      code,
      message,
      delivered: o?.delivered ?? [],
      failed: o?.failed ?? [],
      placed: o?.placed ?? [],
      renamed: this.placer?.renamed.map((r) => ({ ...r })) ?? [],
      destination: this.destination,
      totalBytes: this.offer!.totalBytes,
      receivedBytes: status === 'completed' ? this.offer!.totalBytes : (this.placer?.receivedBytes ?? 0),
      verified,
      pinnedBefore: this.pinned,
      flagged: this.flagged,
      shouldPin: status === 'completed' && ((this.pinned && !this.flagged) || verified),
    };
    try {
      this.host.events.onFinished?.(result);
    } finally {
      this.markLifecycleDone();
    }
  }
}
