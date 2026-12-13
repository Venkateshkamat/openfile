// Shared types for the transfer engine (spec section 7). vscode-free, timers only via Scheduler.
//
// The engine integration phase wires these callbacks/interfaces to the UI, the identity/pin store and
// the platform helpers. Nothing in src/core/transfer decides trust or UI: it asks through these.

import type { PeerIdentity } from '../crypto';
import type { OfferEntry } from '../paths';
import type { FailedItem } from '../protocol';

export type { FailedItem, OfferEntry, PeerIdentity };

// ---------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------

/** The peer broke the protocol. Always handled by closing the connection WITHOUT telling the peer why. */
export class ProtocolViolation extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProtocolViolation';
  }
}

export type SourceErrorCode =
  | 'too-many-entries'
  | 'too-large'
  | 'empty'
  | 'unreadable'
  | 'changed'
  | 'not-found'
  | 'invalid-path' // a path is too long / too deep / otherwise cannot be offered
  | 'cancelled';

/** A problem with the data being sent (disk walk limits, file changed or vanished while sending). */
export class SourceError extends Error {
  readonly code: SourceErrorCode;
  constructor(code: SourceErrorCode, message: string) {
    super(message);
    this.name = 'SourceError';
    this.code = code;
  }
}

export type PlacerErrorCode = 'path-too-long' | 'destination' | 'temp' | 'write' | 'violation';

export class PlacerError extends Error {
  readonly code: PlacerErrorCode;
  constructor(code: PlacerErrorCode, message: string) {
    super(message);
    this.name = 'PlacerError';
    this.code = code;
  }
}

// ---------------------------------------------------------------------------------------------
// Connection-level
// ---------------------------------------------------------------------------------------------

export type CloseReason =
  | 'local' // we closed it on purpose (graceful)
  | 'remote' // the peer closed it
  | 'protocol' // framing / state violation
  | 'crypto' // AEAD or handshake failure
  | 'handshake-timeout' // 3 s first frame or 10 s total
  | 'idle' // 30 s without receiving a frame
  | 'error' // socket error
  | 'evicted' // pre-auth slot eviction
  | 'rate-limited' // handshake rate limit
  | 'shutdown'; // server/engine shutting down

export interface CloseInfo {
  reason: CloseReason;
  /** Local diagnostics only. Never sent to the peer. */
  error?: unknown;
}

// ---------------------------------------------------------------------------------------------
// Receiver side: callbacks and results
// ---------------------------------------------------------------------------------------------

/** The receiver's answer to an incoming request. */
export type RequestDecision = 'accept-verified' | 'accept' | 'decline';

export interface IncomingRequest {
  /** Local id, unique per request. Use it to correlate queue/withdrawn/progress/finished events. */
  id: string;
  peer: PeerIdentity;
  /** The source IP (as seen by the server; injectable for tests). */
  remoteAddress: string;
  /** Verification code, formatted "482 913". */
  sas: string;
  /** base64 of the 16-byte transfer id from the offer. */
  transferId: string;
  /** Validated entries (sanitized, deduped, bounded). */
  entries: readonly OfferEntry[];
  totalBytes: number;
  /** isPinned(peer.deviceId). */
  pinned: boolean;
  /** isFlagged(peer.deviceId, peer.name, peer.host): a pinned (name, host) shows up with a new key. */
  flagged: boolean;
  /** true when the Accept button must read "Accept · code matches" (not pinned, or flagged). */
  needsVerification: boolean;
  /** Wall-clock ms when the offer arrived / when the request expires (5 min later). */
  receivedAt: number;
  expiresAt: number;
  /** Aborts when the request is withdrawn (expired, connection died, sender cancelled, shutdown). */
  signal: AbortSignal;
}

export type WithdrawReason = 'expired' | 'closed' | 'cancelled' | 'shutdown';

export interface ConnectingInfo {
  id: string;
  peer: PeerIdentity;
  remoteAddress: string;
  /** "482 913" */
  sas: string;
}

export interface QueueEntry {
  id: string;
  peer: PeerIdentity;
  remoteAddress: string;
  pinned: boolean;
  needsVerification: boolean;
  entryCount: number;
  totalBytes: number;
  receivedAt: number;
  expiresAt: number;
  /** 'active' is the one currently shown (onRequest in progress); the rest wait, pinned first. */
  state: 'active' | 'queued';
}

export type Destination = { dir: string } | { error: string };

/** Subset of fs.StatsFs we need. */
export interface StatfsResult {
  bavail: number | bigint;
  bsize: number | bigint;
}
export type StatfsFn = (dir: string) => Promise<StatfsResult>;

/** Platform marking (macOS quarantine / Windows Mark-of-the-Web). Written by the platform module. */
export type MarkDownloadedFn = (path: string, platform: NodeJS.Platform) => Promise<void>;

export interface ReceiveProgress {
  requestId: string;
  receivedBytes: number;
  totalBytes: number;
}

export type ReceiveStatus =
  | 'completed' // complete sent; see delivered/failed
  | 'declined'
  | 'expired'
  | 'nospace'
  | 'cancelled' // the sender cancelled or the connection died before completion
  | 'failed'; // local failure (destination, path length, disk write, protocol violation mid-transfer)

export interface PlacedItem {
  /** Top-level name as offered (what `delivered` and `failed` use). */
  name: string;
  kind: 'file' | 'dir';
  /** Absolute final path on this machine (after collision suffixing). */
  path: string;
}

export interface ReceiveResult {
  requestId: string;
  transferId: string;
  peer: PeerIdentity;
  remoteAddress: string;
  status: ReceiveStatus;
  /** Machine-readable detail for 'failed' (e.g. 'path-too-long', 'destination', 'write', 'protocol'). */
  code?: string;
  /** Short human text for 'failed' (never contains remote data beyond sanitized names). */
  message?: string;
  delivered: string[];
  failed: FailedItem[];
  placed: PlacedItem[];
  /** Auto-suffix mappings applied inside the temp dir (sanitization collisions), offered -> physical. */
  renamed: { from: string; to: string }[];
  destination?: string;
  totalBytes: number;
  receivedBytes: number;
  /** The receiver chose "Accept · code matches". With pinnedBefore, this is the receiver-side pin rule. */
  verified: boolean;
  pinnedBefore: boolean;
  flagged: boolean;
  /**
   * Spec section 5 receiver-side pin rule: the transfer completed and the sender was already pinned
   * (and not flagged) or the receiver accepted with "Accept · code matches".
   */
  shouldPin: boolean;
}

export interface ReceiverEvents {
  /** Sender sent `verifying`: show "<name> is connecting · code 482 913". */
  onConnecting?(info: ConnectingInfo): void;
  /** That banner is over (offer arrived, sender cancelled, connection closed, busy). */
  onConnectingEnded?(id: string, reason: 'offer' | 'cancelled' | 'closed' | 'busy'): void;
  /** Queue order changed. Entry [0] is the one being shown (state 'active'), the rest wait, pinned first. */
  onQueueChanged?(queue: readonly QueueEntry[]): void;
  /** A request (queued or active) is withdrawn: clear its prompt everywhere. Also aborts request.signal. */
  onRequestWithdrawn?(requestId: string, reason: WithdrawReason): void;
  /** Transfer accepted and data may now flow. */
  onReceiveStarted?(info: { requestId: string; peer: PeerIdentity; totalBytes: number; entries: number }): void;
  /** Throttled to <= 10 per second (plus one final call). */
  onProgress?(p: ReceiveProgress): void;
  onFinished?(result: ReceiveResult): void;
  onLog?(level: 'debug' | 'info' | 'warn', message: string, error?: unknown): void;
}

// ---------------------------------------------------------------------------------------------
// Sender side
// ---------------------------------------------------------------------------------------------

export interface Candidate {
  host: string;
  port: number;
}

export type SendState =
  | { kind: 'connecting'; attempt: number; of: number }
  /** Waiting for the user to compare codes. Resolved through the injected confirmCode. */
  | { kind: 'verifying'; peer: PeerIdentity; sas: string }
  /** Offer sent; waiting for the receiver to accept. */
  | { kind: 'waiting'; peer: PeerIdentity; sas: string }
  | { kind: 'sending'; peer: PeerIdentity; sas: string }
  /** All data and `done` sent; waiting for `complete`. */
  | { kind: 'finishing'; peer: PeerIdentity; sas: string };

export interface SendProgress {
  sentBytes: number;
  totalBytes: number;
}

export type SendFailureStatus =
  | 'declined'
  | 'busy'
  | 'expired'
  | 'nospace'
  | 'invalid' // the receiver rejected the offer or could not accept it
  | 'cancelled' // cancelled locally (handle.cancel())
  | 'cancelled-by-peer'
  | 'code-mismatch' // the user answered "Doesn't match"
  | 'confirm-timeout' // 5 min without an answer to the code question
  | 'no-reply' // 5 min + 15 s without accept/decline
  | 'identity-mismatch' // the device that answered is not the one picked
  | 'unreachable' // no candidate address worked
  | 'connection-lost' // closed / timed out / tampered after connecting
  | 'source-error' // a file changed or vanished, or limits exceeded (see `message`/`sourceCode`)
  | 'protocol-error';

export type SendResult =
  | {
      status: 'delivered';
      delivered: string[];
      failed: FailedItem[];
      peer: PeerIdentity;
      /** Formatted "482 913". */
      sas: string;
      /** This side confirmed the code (answered Yes). With pinnedBefore this is the sender-side pin rule. */
      verified: boolean;
      pinnedBefore: boolean;
      /** Spec section 5 sender-side pin rule: the receiver was already pinned (not flagged) or this side confirmed the code. */
      shouldPin: boolean;
      sentBytes: number;
    }
  | {
      status: SendFailureStatus;
      message: string;
      peer?: PeerIdentity;
      sas?: string;
      /** For 'source-error'. */
      sourceCode?: SourceErrorCode;
      /** For 'unreachable': the last socket error code (e.g. ECONNREFUSED) so the engine can re-query once. */
      errorCode?: string;
      sentBytes: number;
    };

export interface SendHandle {
  readonly result: Promise<SendResult>;
  /** Cancel at any stage. Idempotent. */
  cancel(): void;
}
