// Public types of the engine (spec §3, §5, §7, §8). This file is the contract the UI layer (Phase 4)
// builds on: `EngineApi` is implemented by BOTH the local engine window handle (leader and standalone
// windows) and the RPC proxy (client windows), so the UI is identical in every role.
//
// Everything here is plain JSON-serializable data (snapshots and events cross the IPC boundary),
// except the `pull` callback of a dropped-items source, which never leaves the window that owns it.
//
// Contract notes for the host / UI:
//   * Every `error` / `problem` / `message` string is a short human sentence (§8 style). Raw errno text only
//     ever goes to the engine's log.
//   * Notices are BROADCAST to every window. A notice that names a `windowId` is meant for that window only:
//     the UI must filter on its own `windowId` before showing a notification.
//   * The host must call `onFocus()` once at activation when the window is already focused (and again on
//     every focus gain), so prompts and the first-run notification route to the window the user is looking at.
//   * `snapshot.rev` is stamped by the controller and never goes backwards, also across role changes.

import type { RawEntry } from '../paths';
import type { PullFn } from '../transfer';

export interface Disposable {
  dispose(): void;
}

// ---------------------------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------------------------

export type ErrorCode =
  | 'bad-request' // malformed input
  | 'invalid-name'
  | 'invalid-address'
  | 'not-online' // unnamed, discoverable off, key pending/failed, or stopped
  | 'unavailable' // the engine is not reachable / not ready (also: this window was detached)
  | 'unknown-peer' // the device is no longer nearby
  | 'busy' // already sending to that device
  | 'limit'
  | 'forbidden' // this window may not do that (e.g. answering another window's code question)
  | 'not-found' // the prompt / transfer / history entry no longer exists
  | 'source' // the files cannot be sent (too large, vanished, ...)
  | 'cancelled'
  | 'unsupported'
  | 'link-lost' // the leader went away while the call was in flight
  | 'failed';

export type CommandResult = { ok: true } | { ok: false; code: ErrorCode; error: string };
export type ScanResult =
  | {
      ok: true;
      /** Top-level items (what the staged list shows). When `overLimit` is set this is a lower bound (0). */
      itemCount: number;
      /** Every file and folder entry found. */
      entryCount: number;
      totalBytes: number;
      /** At most 50, in offer order. Empty when over a limit. */
      topLevel: Array<{ name: string; kind: 'file' | 'dir'; size: number }>;
      skipped: { symlinks: number; special: number };
      /** The walk stopped early: more than 10,000 entries ('count') or more than 2 GB ('size'). */
      overLimit: null | 'count' | 'size';
    }
  | { ok: false; code: ErrorCode; error: string };

export type ConnectByIpResult = { ok: true; ip: string; port: number } | { ok: false; code: ErrorCode; error: string };
export type SendStartResult = { ok: true; transferId: string } | { ok: false; code: ErrorCode; error: string };
/** The path a host may reveal / open. Always one of the paths recorded in a history entry. */
export type PathResult = { ok: true; path: string; isFile: boolean } | { ok: false; code: ErrorCode; error: string };

// ---------------------------------------------------------------------------------------------
// Send sources
// ---------------------------------------------------------------------------------------------

/**
 * What to send. `paths`: absolute disk paths, read by the leader directly. `pulled`: dropped items
 * whose bytes live in the requesting window; `items` is the entry list the webview built and `pull`
 * answers the leader's pull requests (the RPC proxy ships them over IPC: <= 4 outstanding, 1 MiB
 * chunks, 30 s timeout, AbortSignal honoured).
 */
/** The answer to a request prompt. 'accept-verified' is "Accept · code matches"; 'accept' is the plain button. */
export type PromptAnswer = 'accept-verified' | 'accept' | 'decline';

export type SendSource = { kind: 'paths'; paths: string[] } | { kind: 'pulled'; items: RawEntry[]; pull: PullFn };

// ---------------------------------------------------------------------------------------------
// Snapshot sections
// ---------------------------------------------------------------------------------------------

export type OfflineReason =
  | 'stopped'
  | 'starting'
  | 'state-error' // state.json could not be read
  | 'key-pending' // SecretStorage did not answer in time (Retry)
  | 'key-failed'
  | 'unnamed' // onboarding: pick a name first
  | 'discoverable-off'
  | 'listen-failed'; // the transfer port could not be opened

export type LinkRole = 'leader' | 'client' | 'standalone';

/** Where this window's engine lives. Filled by the engine controller / the RPC proxy. */
export interface LinkView {
  role: LinkRole;
  hubId: string;
  /** client: 'connecting' while re-electing, 'lost' when no engine could be reached. */
  status: 'ok' | 'connecting' | 'lost';
  /** standalone: show "Coordination unavailable — this window runs separately." with Retry. */
  coordinationProblem: boolean;
}

export interface SelfView {
  /** Device id, once the key is ready. */
  id?: string;
  /** null while unnamed (onboarding). */
  name: string | null;
  host: string;
  editor: string;
  os: string;
  /** "Sams-ThinkPad · Cursor" */
  label: string;
  /** "#a1f3", once the key is ready. */
  fingerprint?: string;
}

export interface KeyView {
  state: 'ready' | 'pending' | 'failed';
  store?: 'secret' | 'file';
  reason?: 'timeout' | 'secret-error' | 'corrupt' | 'io';
  message?: string;
}

export interface DiscoveryView {
  state: 'stopped' | 'starting' | 'running' | 'unavailable';
  reason?: 'port-in-use' | 'bind-failed';
  /** "Discovery unavailable on this computer (port 41917 in use)" when unavailable. */
  message?: string;
  port: number;
  refreshActive: boolean;
  roundSettled: boolean;
  /** undefined until the first self-loopback check finished. */
  loopbackOk?: boolean;
  sendError?: { code: string; class: 'permission' | 'unreachable' | 'other'; message: string };
  /** Expand the "Can't see someone?" section softly (spec §6 health hint). */
  suspect: boolean;
  /** Platform hint text for the suspect case. */
  hint?: string;
  /** Connect-by-IP addresses being re-queried. */
  manual: Array<{ ip: string; port: number }>;
  /** This computer's own IPv4 addresses ("Can't see someone?"). */
  ownIps: string[];
}

export type TrustStatus = 'pinned' | 'new' | 'flagged';

export interface PeerView {
  id: string;
  name: string;
  /** name, plus " #a1f3" when another visible peer shares the name. */
  label: string;
  fingerprint: string;
  host: string;
  editor: string;
  os: string;
  trust: TrustStatus;
  /** 'New device' | '⚠ New identity' | undefined (pinned). */
  badge?: string;
  /** Soft note for a pinned id whose name/host changed: "was <old name>". */
  note?: string;
  addedByIp: boolean;
  /** Dimmed. Only ever true once the latest query round has settled. */
  stale: boolean;
  /** The active send to this peer, if any. */
  transferId?: string;
}

export type TransferState =
  | 'preparing' // scanning disk paths
  | 'connecting'
  | 'confirm' // "Does Sam's screen show 482 913?" — answered with confirmCode()
  | 'waiting' // waiting for the receiver to accept
  | 'sending'
  | 'finishing'
  | 'receiving';

export interface TransferView {
  id: string;
  direction: 'send' | 'receive';
  peerId: string;
  peerLabel: string;
  state: TransferState;
  /** "482 913" once known. */
  sas?: string;
  bytes: number;
  totalBytes: number;
  items: number;
  startedAt: number;
  /** send: the window that started it and must answer the code question. receive: the window the prompt was routed to. */
  windowId: string;
  /** connecting: attempt n of m. */
  attempt?: { n: number; of: number };
  /** send only: symlinks / special files left out ("tell the user how many were skipped"), and names changed to be safe. */
  skipped?: { symlinks: number; special: number };
  renamed?: number;
}

export interface PromptItem {
  name: string;
  kind: 'file' | 'dir';
  size: number;
}

/** An incoming request (the banner). Shown one at a time; `queued` more are waiting behind it. */
export interface PromptView {
  id: string;
  peerId: string;
  peerName: string;
  peerLabel: string;
  /** "Sams-ThinkPad · Cursor" */
  device: string;
  fingerprint: string;
  trust: TrustStatus;
  badge?: string;
  itemCount: number;
  totalBytes: number;
  /** First 5 top-level items. */
  items: PromptItem[];
  moreCount: number;
  /** "482 913" */
  sas: string;
  /** The button reads "Accept · code matches" and the code must be compared. */
  needsVerification: boolean;
  acceptLabel: 'Accept' | 'Accept · code matches';
  /** Loud text for a flagged sender. */
  warning?: string;
  /** Wall-clock ms. */
  receivedAt: number;
  expiresAt: number;
  /** The most recently focused window when the request arrived (native notification goes there). */
  targetWindowId: string;
}

/** "Alex is connecting · code 482 913" (the sender is still verifying; no file names yet). */
export interface ConnectingView {
  id: string;
  peerId: string;
  peerLabel: string;
  device: string;
  sas: string;
  badge?: string;
}

export interface HistoryView {
  id: string;
  direction: 'sent' | 'received';
  at: number;
  peerId: string;
  peerName: string;
  peerHost: string;
  items: number;
  bytes: number;
  names: string[];
  status: 'completed' | 'failed' | 'cancelled' | 'declined';
  detail?: string;
  /** Received with delivered paths: the Reveal action works (looked up by history id). */
  canReveal: boolean;
  /** A single received file: Open (in the editor) works. */
  canOpen: boolean;
}

export interface WarningView {
  code: NoticeWarning;
  message: string;
  /** Wall-clock ms. */
  at: number;
}

export interface EngineSnapshot {
  /** Bumped on every emitted state event. */
  rev: number;
  link: LinkView;
  phase: 'new' | 'starting' | 'running' | 'stopping' | 'stopped';
  self: SelfView;
  /** No name yet: show the name card. Nothing is announced until the user picks one. */
  onboardingNeeded: boolean;
  discoverable: boolean;
  /** The transfer server listens and discovery runs. */
  online: boolean;
  offlineReason?: OfflineReason;
  /** state-error / listen-failed text. */
  problem?: string;
  key: KeyView;
  discovery: DiscoveryView;
  settings: { discoverable: boolean; saveLocation: string };
  peers: PeerView[];
  transfers: TransferView[];
  prompts: PromptView[];
  /** Requests waiting behind the shown one. */
  queued: number;
  connecting: ConnectingView[];
  /** Last 20, newest first. */
  history: HistoryView[];
  /** Standing warnings (key regenerated, key file, state recovered, save location fallback). Dismiss with dismissWarning(). */
  warnings: WarningView[];
}

/** The top-level keys of a snapshot that travel as independently diffed sections over RPC. */
export const SNAPSHOT_SECTIONS = [
  'phase',
  'self',
  'onboardingNeeded',
  'discoverable',
  'online',
  'offlineReason',
  'problem',
  'key',
  'discovery',
  'settings',
  'peers',
  'transfers',
  'prompts',
  'queued',
  'connecting',
  'history',
  'warnings',
] as const;

// ---------------------------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------------------------

export type NoticeWarning =
  | 'key-regenerated' // everyone who pinned this device will see "New identity"
  | 'key-file' // SecretStorage failed: the key lives in a 0600 file
  | 'state-recovered' // state.json was unreadable and reset
  | 'save-location' // saveLocation unusable: Downloads is used
  | 'mark-failed';

export type Notice =
  /** Show the one-time "Set your name to start sharing" notification, in this window only. */
  | { kind: 'first-run'; windowId: string }
  /** `windowId`: the window to tell (the most recently focused one, the same rule prompts use). Absent when no window is attached yet. */
  | { kind: 'warning'; code: NoticeWarning; message: string; windowId?: string }
  /** A new request: show the banner / native notification in `windowId` (panel not visible there). */
  | { kind: 'incoming'; promptId: string; windowId: string }
  /** The request was answered, expired, or its sender left: clear it everywhere. */
  | { kind: 'incoming-withdrawn'; promptId: string; reason: 'answered' | 'expired' | 'closed' | 'cancelled' | 'shutdown' | 'no-window' }
  /** Final outcome of a transfer. `windowId` is the window to tell (send: the originator; receive: the routed window). */
  | {
      kind: 'transfer-result';
      direction: 'send' | 'receive';
      transferId: string;
      ok: boolean;
      /** completed | declined | cancelled | failed | busy | ... */
      status: string;
      /** Short human sentence: "Sam declined." / "Sent" / ... */
      message: string;
      peerId: string;
      peerLabel: string;
      windowId: string;
      historyId?: string;
      /** receive: delivered top-level names, failures, and whether Open applies (single file). */
      names?: string[];
      failed?: Array<{ name: string; reason: string }>;
      itemCount?: number;
      totalBytes?: number;
      canOpen?: boolean;
      /** send: symlinks / special files that were left out, and names that had to be changed. */
      skipped?: { symlinks: number; special: number };
      renamed?: number;
    };

export type EngineEvent =
  /** Full snapshot (throttled to <= 10/s). */
  | { type: 'state'; snapshot: EngineSnapshot }
  /** Per-transfer progress (throttled to <= 10/s per transfer, plus a final one). Does not bump `rev`. */
  | { type: 'progress'; transferId: string; bytes: number; totalBytes: number }
  | { type: 'notice'; notice: Notice };

// ---------------------------------------------------------------------------------------------
// The API every window talks to
// ---------------------------------------------------------------------------------------------

export interface EngineApi {
  /** This window's id (chosen by the host; unique per window). */
  readonly windowId: string;

  // --- state ---
  getSnapshot(): EngineSnapshot;
  onEvent(listener: (event: EngineEvent) => void): Disposable;

  // --- window lifecycle (no polling: the host calls these on events) ---
  /** The panel in this window became visible / hidden, and whether the window has focus. */
  setPanelVisible(visible: boolean, focused: boolean): void;
  /** This window gained focus (network refresh, deadline re-check, key retry). Also marks it most-recently focused. */
  onFocus(): void;
  /** Re-query the network now (the `Send Files…` quick pick opens, the user pressed refresh). */
  refresh(): Promise<void>;

  // --- commands ---
  setName(name: string): Promise<CommandResult>;
  setDiscoverable(discoverable: boolean): Promise<CommandResult>;
  connectByIp(text: string): Promise<ConnectByIpResult>;
  forgetDevice(deviceId: string): Promise<CommandResult>;
  clearHistory(): Promise<CommandResult>;
  /** Retry whatever is blocking OpenFile: the saved-state load, the identity key, or (standalone) the hub election. */
  retry(): Promise<CommandResult>;
  /** Dismiss a standing warning from the snapshot. */
  dismissWarning(code: NoticeWarning): Promise<CommandResult>;

  /** Read-only look at disk paths for the staged state (counts, sizes, limits). The result is not kept: send() scans again. */
  scanPaths(paths: string[]): Promise<ScanResult>;
  send(peerId: string, source: SendSource): Promise<SendStartResult>;
  /** Answer "Does Sam's screen show 482 913?". Only the window that started the send may. */
  confirmCode(transferId: string, matches: boolean): Promise<CommandResult>;
  cancelTransfer(transferId: string): Promise<CommandResult>;
  /**
   * Answer the shown request. When it `needsVerification` only 'accept-verified' (the "Accept · code matches"
   * button) or 'decline' is allowed: plain 'accept' is refused with `bad-request`, so a UI bug can never pin
   * a device silently. When it does not need verification 'accept' is right, and 'accept-verified' is treated the same.
   */
  answerPrompt(promptId: string, answer: PromptAnswer): Promise<CommandResult>;
  /**
   * Validate a Reveal / Open request: the path must belong to the history entry, and Open only applies
   * to a single received file. The HOST performs the action on the returned path.
   */
  resolveHistoryPath(historyId: string, action: 'reveal' | 'open', index?: number): Promise<PathResult>;

  /** Detach this window (the window closed). Idempotent. */
  dispose(): void;
}
