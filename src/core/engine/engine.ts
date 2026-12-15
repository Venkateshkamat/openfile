// The engine (spec §3): ONE per editor profile, owned by the hub leader (or by a standalone window).
// It wires the committed modules together:
//
//   StateStore (single writer, §3.5)  KeyStore (§3.6)  PinStore (§5)  Discovery (§6)
//   TransferServer (§7, a NEW instance per enable cycle)  sendTransfer / scanDiskPaths / createPulledSource
//
// and serves a window-agnostic API (`EngineApi`) to every editor window: the leader's own window uses
// `engine.window(id)` directly, client windows reach the same API through the RPC layer (src/core/rpc).
//
// Rules this file keeps:
//   * vscode-free, Node built-ins only; every timer goes through the injected Scheduler;
//   * nothing is polled: state changes are pushed (microtask when idle, ONE trailing one-shot timer
//     while changes arrive faster than stateThrottleMs);
//   * never announce without a name; discoverable off = no sockets, no server, no peer list (§1);
//   * the engine decides trust: a caller can never claim "code matches" (answerPrompt maps it).

import { constants as fsConstants } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  Discovery,
  parseConnectInput,
  type DiscoveryEvents,
  type DiscoverySnapshot,
  type NetworkInterfacesLike,
  type PeerInfo,
  type SocketFactory,
} from '../discovery';
import {
  BADGE_NEW_IDENTITY,
  PinStore,
  displayLabel,
  fingerprintsNeeded,
  shouldPinAfterReceive,
  shouldPinAfterSend,
} from '../identity';
import { isDeviceId, shortFingerprint, type Identity } from '../keys';
import { KeyStore, type KeyStatus, type SecretsAdapter } from '../keystore';
import { DEFAULT_LIMITS, type Limits } from '../limits';
import { sanitizeDisplayText, type OfferEntry } from '../paths';
import {
  editorLabel,
  freeSpaceBytes,
  getComputerName,
  getOwnIPv4s,
  markMotw,
  markQuarantine,
  osLabel,
  resolveDownloadsDir,
  resolveSaveLocation,
  type PlatformDeps,
} from '../platform';
import type { DeviceInfo } from '../protocol';
import type { Scheduler, TimerHandle } from '../scheduler';
import { StateStore, type HistoryEntry, type HistoryStatus } from '../store';
import {
  ProgressThrottle,
  TransferServer,
  createPulledSource,
  randomId,
  scanDiskPaths,
  sendTransfer,
  SourceError,
  type ByteSource,
  type Candidate,
  type ConnectingInfo,
  type Destination,
  type IncomingRequest,
  type MarkDownloadedFn,
  type PeerIdentity,
  type PlacerFs,
  type QueueEntry,
  type ReceiveResult,
  type RequestDecision,
  type SendHandle,
  type SendResult,
  type SendState,
  type StatfsFn,
} from '../transfer';
import {
  describeReceive,
  describeSendFailure,
  describeSendSuccess,
  networkHint,
  WARNING_FLAGGED,
  WARNING_KEY_FILE,
  WARNING_KEY_REGENERATED,
} from './messages';
import type {
  NoticeWarning,
  WarningView,
  PromptAnswer,
  ScanResult,
  CommandResult,
  ConnectByIpResult,
  ConnectingView,
  Disposable,
  EngineApi,
  EngineEvent,
  EngineSnapshot,
  ErrorCode,
  HistoryView,
  LinkView,
  Notice,
  OfflineReason,
  PathResult,
  PeerView,
  PromptItem,
  PromptView,
  SendSource,
  SendStartResult,
  TransferState,
  TransferView,
} from './types';
import { WindowRegistry } from './windows';

// ---------------------------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------------------------

export interface EngineSettings {
  /** `openfile.discoverable` */
  discoverable: boolean;
  /** `openfile.saveLocation`: "" means Downloads. */
  saveLocation: string;
}

/**
 * The host's view of the configuration. `get()` is read whenever the engine needs a value (saveLocation
 * is resolved per receive). `write()` is called by setDiscoverable; after a change from any source the
 * host calls `engine.settingsChanged()`.
 */
export interface SettingsSource {
  get(): EngineSettings;
  write?(patch: Partial<EngineSettings>): Promise<void> | void;
}

export type EngineLog = (level: 'debug' | 'info' | 'warn', message: string, error?: unknown) => void;

export interface EngineOptions {
  /** Effective hub id (a standalone window's id is suffixed): names the SecretStorage key and `.owner` files. */
  hubId: string;
  /** Directory for state.json and the fallback key file. A standalone engine gets its own directory. */
  storageDir: string;
  scheduler: Scheduler;
  secrets: SecretsAdapter;
  settings: SettingsSource;
  /** Editor label shown under the name, e.g. editorLabel(vscode.env.appName): "VS Code" | "Cursor". */
  editor: string;
  limits?: Limits;
  /** env, exec, fs, hostname, homedir, platform, networkInterfaces: forwarded to platform.ts. */
  platform?: PlatformDeps;
  /** Discovery sockets / interfaces / randomness (tests inject fakes). */
  discovery?: {
    createSocket?: SocketFactory;
    networkInterfaces?: () => NetworkInterfacesLike;
    randomBytes?: (n: number) => Buffer;
    randomInt?: (maxExclusive: number) => number;
  };
  /** Transfer server / sender overrides (tests). */
  transfer?: {
    host?: string;
    port?: number;
    statfs?: StatfsFn;
    fs?: Partial<PlacerFs>;
    isAlive?: (pid: number) => boolean;
    remoteAddressOf?: ConstructorParameters<typeof TransferServer>[0]['remoteAddressOf'];
    connect?: Parameters<typeof sendTransfer>[0]['connect'];
    markDownloaded?: MarkDownloadedFn;
  };
  /** Initial link description (the controller / host updates it with setLink). */
  link?: LinkView;
  /**
   * Called once at start when the profile has no name yet: a standalone window seeds its name from the
   * leader's state (read-only) so the user is not asked twice. Returns null for "no name".
   */
  initialName?: () => Promise<string | null>;
  log?: EngineLog;
}

// ---------------------------------------------------------------------------------------------
// Internal records
// ---------------------------------------------------------------------------------------------

interface PromptRec {
  id: string;
  req: IncomingRequest;
  view: PromptView;
  resolve(d: RequestDecision): void;
  /** No window left to show it in: the sender is told `busy`. */
  reject(): void;
  /** Names / counts kept for the history row. */
  names: string[];
  itemCount: number;
  target: string;
}

interface ReceiveMeta {
  /** Our user answered this request (accepted, declined or cancelled it): only then does it belong in "Recent". */
  answered?: 'accept' | 'decline' | 'cancelled';
  names: string[];
  itemCount: number;
  target: string;
  peerLabel: string;
}

interface SendRec {
  id: string;
  peerId: string;
  windowId: string;
  state: TransferState;
  sas?: string;
  bytes: number;
  totalBytes: number;
  items: number;
  names: string[];
  startedAt: number;
  attempt?: { n: number; of: number };
  handle?: SendHandle;
  cancelled: boolean;
  scanAbort?: AbortController;
  confirm?: { resolve(ok: boolean): void };
  requeryAbort?: () => void;
  progress: ProgressThrottle;
  peerName: string;
  peerHost: string;
  peerLabel: string;
  /** Dropped items: the bytes live in the originating window. */
  pulled: boolean;
  skipped: { symlinks: number; special: number };
  renamed: number;
}

interface ReceiveRec {
  id: string;
  peerId: string;
  peerLabel: string;
  windowId: string;
  bytes: number;
  totalBytes: number;
  items: number;
  startedAt: number;
  progress: ProgressThrottle;
}

interface BannerRec {
  view: ConnectingView;
  /** Verifying sessions of this device, oldest first: session id -> its code. The view shows the newest one. */
  sessions: Map<string, string>;
}

const MSG_STATE_UNREADABLE = "OpenFile couldn't read its saved settings. Check that its storage folder is readable, then try again.";
const MSG_LISTEN = "OpenFile couldn't open a port to receive files. Another program may be blocking it.";
const MSG_DISCOVERY = "OpenFile couldn't start looking for people nearby.";

/** Sentences for the identity-key problems (the keystore's own messages can carry raw errno text). */
function keyMessage(reason: KeyStatus['reason']): string {
  switch (reason) {
    case 'timeout':
      return "The system keychain didn't answer in time. Try again.";
    case 'secret-error':
      return "The system keychain isn't available, so OpenFile can't open its identity key.";
    case 'corrupt':
      return "OpenFile's saved identity key can't be read, so it was left untouched.";
    default:
      return "OpenFile couldn't read or save its identity key.";
  }
}

const ok = (): CommandResult => ({ ok: true });
const err = (code: ErrorCode, error: string): { ok: false; code: ErrorCode; error: string } => ({ ok: false, code, error });

const WINDOW_ID_RE = /^[A-Za-z0-9_-]+$/;

/** Is `id` an acceptable window id (shape only)? Shared with the RPC layer. */
export function isWindowId(id: unknown, limits: Limits = DEFAULT_LIMITS): id is string {
  return typeof id === 'string' && id.length >= limits.engine.windowIdMin && id.length <= limits.engine.windowIdMax && WINDOW_ID_RE.test(id);
}

/** Top-level items of an offer (what the prompt lists): direct children names, with summed sizes. */
export function topLevelItems(entries: readonly OfferEntry[]): PromptItem[] {
  const map = new Map<string, PromptItem>();
  for (const e of entries) {
    const slash = e.path.indexOf('/');
    const name = slash === -1 ? e.path : e.path.slice(0, slash);
    const kind: 'file' | 'dir' = slash === -1 ? e.kind : 'dir';
    const cur = map.get(name);
    if (cur) cur.size += e.size;
    else map.set(name, { name, kind, size: e.size });
  }
  return [...map.values()];
}

function addrSig(p: PeerInfo | undefined): string {
  return p ? p.addresses.map((a) => `${a.ip}:${a.port}`).join(',') : '';
}

async function listFilesRecursive(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (d: string): Promise<void> => {
    let entries;
    try {
      entries = await fsp.readdir(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.isFile()) out.push(p);
    }
  };
  await walk(dir);
  return out;
}

// ---------------------------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------------------------

export class Engine {
  readonly hubId: string;
  private readonly scheduler: Scheduler;
  private readonly limits: Limits;
  private readonly settings: SettingsSource;
  private readonly editor: string;
  private readonly pdeps: PlatformDeps;
  private readonly platform: NodeJS.Platform;
  private readonly logFn: EngineLog;

  private readonly store: StateStore;
  private readonly keystore: KeyStore;
  private readonly discovery: Discovery;
  private pins: PinStore | undefined;
  private server: TransferServer | undefined;

  private phase: EngineSnapshot['phase'] = 'new';
  private stateLoaded = false;
  private stateError: string | undefined;
  private listenError: string | undefined;
  private recovering: Promise<void> | undefined;
  private readonly warnings = new Map<string, WarningView>();
  private readonly dismissed = new Set<string>();
  private lastRefreshAt = Number.NEGATIVE_INFINITY;
  private refreshTimer: TimerHandle | undefined;
  private refreshWantsQuery = false;
  private computerName: string | undefined;
  private online = false;
  private opChain: Promise<void> = Promise.resolve();
  private stopPromise: Promise<void> | undefined;
  private firstRunDone = false;
  private ownIps: string[] = [];
  private queued = 0;
  private link: LinkView;

  private readonly windows = new WindowRegistry();
  private readonly handles = new Map<string, EngineWindow>();
  private readonly prompts = new Map<string, PromptRec>();
  private readonly receiveMeta = new Map<string, ReceiveMeta>();
  private readonly receives = new Map<string, ReceiveRec>();
  private readonly sends = new Map<string, SendRec>();
  private readonly banners = new Map<string, BannerRec>();
  private readonly scanAborts = new Map<string, Set<AbortController>>();
  private activeScans = 0;
  private readonly warned = new Set<string>();
  private readonly listeners = new Set<(e: EngineEvent) => void>();

  // state throttle
  private rev = 0;
  private dirty = false;
  private flushTimer: TimerHandle | undefined;
  private lastFlushAt = Number.NEGATIVE_INFINITY;

  constructor(private readonly opts: EngineOptions) {
    this.hubId = opts.hubId;
    this.scheduler = opts.scheduler;
    this.limits = opts.limits ?? DEFAULT_LIMITS;
    this.settings = opts.settings;
    this.editor = opts.editor;
    this.platform = opts.platform?.platform ?? process.platform;
    this.logFn = opts.log ?? (() => undefined);
    this.pdeps = {
      ...opts.platform,
      scheduler: opts.scheduler,
      now: opts.platform?.now ?? ((): number => opts.scheduler.now()),
      limits: this.limits,
      log: (m) => this.log('debug', m),
    };
    this.link = opts.link ?? { role: 'standalone', hubId: opts.hubId, status: 'ok', coordinationProblem: false };

    this.store = new StateStore({
      dir: opts.storageDir,
      scheduler: opts.scheduler,
      limits: this.limits,
      now: () => opts.scheduler.now(),
      log: (m) => this.log('debug', m),
    });
    this.keystore = new KeyStore({
      hubId: opts.hubId,
      secrets: opts.secrets,
      record: this.store,
      storageDir: opts.storageDir,
      scheduler: opts.scheduler,
      limits: this.limits,
      log: (m) => this.log('debug', m),
    });
    this.discovery = new Discovery({
      scheduler: opts.scheduler,
      limits: this.limits,
      createSocket: opts.discovery?.createSocket,
      networkInterfaces: opts.discovery?.networkInterfaces ?? opts.platform?.networkInterfaces,
      randomBytes: opts.discovery?.randomBytes,
      randomInt: opts.discovery?.randomInt,
      isPinned: (id) => this.pins?.has(id) ?? false,
      log: (m) => this.log('debug', m),
    });
    const dirty = (): void => this.markDirty();
    this.discovery.on('peers-changed', dirty);
    this.discovery.on('health-changed', dirty);
    this.discovery.on('state-changed', dirty);
    this.keystore.on('state-changed', (s) => this.onKeyChanged(s));
  }

  // =========================================================================================
  // Lifecycle
  // =========================================================================================

  /**
   * load state -> key (pending / failed / ready; regenerated -> warning) -> computer name -> start the
   * server and discovery if named and discoverable. Resolves when the first reconcile finished.
   */
  async start(): Promise<void> {
    if (this.phase !== 'new') throw new Error('Engine.start() can only be called once');
    this.phase = 'starting';
    this.markDirty();
    await this.bringUp();
  }

  /** Load state, then key + computer name, then go online if named and discoverable. Also the recovery path. */
  private async bringUp(): Promise<void> {
    if (!(await this.loadState())) {
      if (this.phase === 'starting') this.phase = 'running';
      this.markDirty();
      return;
    }
    const [status, name] = await Promise.all([this.keystore.load(), this.computerName ? Promise.resolve(this.computerName) : this.resolveComputerName()]);
    this.computerName = name;
    if (this.phase !== 'starting' && this.phase !== 'running') return; // stop() raced the start
    this.phase = 'running';
    this.keyWarnings(status);
    this.refreshOwnIps();
    this.maybeFirstRun();
    this.markDirty();
    await this.reconcile();
    void this.checkSaveLocation();
  }

  /** Read state.json (once it loaded, never again). Failures keep the engine inert with a sentence for the UI. */
  private async loadState(): Promise<boolean> {
    if (this.stateLoaded) return true;
    try {
      const lr = await this.store.load();
      this.stateLoaded = true;
      this.stateError = undefined;
      if (lr.status === 'recovered') {
        this.raiseWarning('state-recovered', "OpenFile's saved settings were unreadable, so they were reset. A copy of the old file was kept.");
      } else if (lr.status === 'repaired') {
        this.raiseWarning('state-recovered', 'Some of OpenFile\'s saved settings were invalid and were dropped. A copy of the old file was kept.');
      }
    } catch (e) {
      this.stateError = MSG_STATE_UNREADABLE;
      this.log('warn', 'state could not be loaded', e);
      return false;
    }
    if (this.store.name === null && this.opts.initialName) {
      try {
        const n = sanitizeDisplayText(await this.opts.initialName(), this.limits.text.nameMaxChars);
        if (n !== '') {
          await this.store.setName(n);
          await this.store.setFirstRunShown(true);
        }
      } catch (e) {
        this.log('debug', 'seeding the name failed', e);
      }
    }
    this.pins = new PinStore(this.store.pinned, (list) => this.store.setPinned(list), {
      now: () => this.scheduler.now(),
      limits: this.limits,
      onError: (e) => this.log('warn', 'saving pinned devices failed', e),
    });
    return true;
  }

  /** The state file could not be read at start: try again (Retry, window focus) and continue start-up if it works now. */
  private recoverState(): Promise<void> {
    this.recovering ??= (async () => {
      try {
        if (this.stateLoaded || (this.phase !== 'running' && this.phase !== 'starting')) return;
        await this.bringUp();
      } finally {
        this.recovering = undefined;
        this.markDirty();
      }
    })();
    return this.recovering;
  }

  /** bye, close everything, await placing. Idempotent. */
  stop(): Promise<void> {
    this.stopPromise ??= this.doStop();
    return this.stopPromise;
  }

  private async doStop(): Promise<void> {
    this.phase = 'stopping';
    this.markDirty();
    this.cancelAllSends();
    this.withdrawAllPrompts('shutdown');
    await this.opChain.catch(() => undefined);
    await this.goOffline();
    if (this.flushTimer) {
      this.flushTimer.cancel();
      this.flushTimer = undefined;
    }
    try {
      await this.pins?.flush();
      if (this.stateLoaded) await this.store.flush();
    } catch (e) {
      this.log('warn', 'flushing state failed', e);
    }
    this.phase = 'stopped';
    this.dirty = false;
    this.rev++;
    this.emit({ type: 'state', snapshot: this.buildSnapshot() });
    this.listeners.clear();
  }

  /** Called by the host when `openfile.discoverable` / `openfile.saveLocation` changed (any source). */
  settingsChanged(): void {
    this.markDirty();
    void this.reconcile();
    void this.checkSaveLocation();
  }

  /** Description of where this engine lives (leader / standalone); the controller keeps it current. */
  setLink(link: LinkView): void {
    this.link = { ...link };
    this.markDirty();
  }

  // =========================================================================================
  // Reconcile: go online / offline according to name, key, settings
  // =========================================================================================

  private shouldBeOnline(): boolean {
    return (
      this.phase === 'running' &&
      this.stateLoaded &&
      this.pins !== undefined &&
      this.currentName() !== null &&
      this.keystore.state === 'ready' &&
      this.settings.get().discoverable
    );
  }

  /** Serialized: transitions never interleave. */
  private reconcile(): Promise<void> {
    const run = this.opChain.then(() => this.doReconcile());
    this.opChain = run.catch((e) => this.log('warn', 'reconcile failed', e));
    return run.catch(() => undefined);
  }

  private async doReconcile(): Promise<void> {
    const want = this.shouldBeOnline();
    if (want && !this.online) await this.goOnline();
    else if (!want && this.online) await this.goOffline();
    else if (want && this.online) await this.syncSelf();
    this.markDirty();
  }

  private selfInfo(): { name: string; host: string; editor: string; os: string } {
    return { name: this.currentName() ?? '', host: this.computerName ?? 'Computer', editor: this.editor, os: osLabel(this.platform) };
  }

  private deviceInfo(): DeviceInfo {
    const s = this.selfInfo();
    return { name: s.name, host: s.host, editor: s.editor };
  }

  private async goOnline(): Promise<void> {
    const identity = this.keystore.identity;
    if (!identity || this.online) return;
    this.listenError = undefined;
    const pins = this.pins!;
    const server = new TransferServer({
      identity,
      self: () => this.deviceInfo(),
      scheduler: this.scheduler,
      hubId: this.hubId,
      limits: this.limits,
      host: this.opts.transfer?.host,
      port: this.opts.transfer?.port,
      platform: this.platform,
      statfs: this.opts.transfer?.statfs ?? this.makeStatfs(),
      fs: this.opts.transfer?.fs,
      isAlive: this.opts.transfer?.isAlive,
      remoteAddressOf: this.opts.transfer?.remoteAddressOf,
      markDownloaded: this.opts.transfer?.markDownloaded ?? this.makeMarkDownloaded(),
      isPinned: (id) => pins.has(id),
      isFlagged: (id, name, host) => pins.isFlagged({ id, name, host, editor: '' }),
      onRequest: (req) => this.onRequest(req),
      resolveDestination: () => this.resolveDestination(),
      events: {
        onConnecting: (i) => this.onConnecting(i),
        onConnectingEnded: (id) => this.onConnectingEnded(id),
        onQueueChanged: (q) => this.onQueueChanged(q),
        onRequestWithdrawn: (id, reason) => this.onWithdrawn(id, reason),
        onReceiveStarted: (i) => this.onReceiveStarted(i),
        onProgress: (p) => this.onReceiveProgress(p.requestId, p.receivedBytes, p.totalBytes),
        onFinished: (r) => this.onReceiveFinished(r),
        onLog: (level, message, error) => this.log(level, message, error),
      },
    });
    let port: number;
    try {
      port = (await server.listen()).port;
    } catch (e) {
      this.listenError = MSG_LISTEN;
      this.log('warn', 'transfer server failed to listen', e);
      await server.close().catch(() => undefined);
      return;
    }
    this.server = server;
    try {
      await this.discovery.start(this.selfInfo(), identity, port);
    } catch (e) {
      this.log('warn', 'discovery failed to start', e);
      this.listenError = MSG_DISCOVERY;
      this.server = undefined;
      await server.close().catch(() => undefined);
      await this.discovery.stop().catch(() => undefined);
      return;
    }
    this.online = true;
    this.applyRefreshRule(true);
  }

  private async goOffline(): Promise<void> {
    const server = this.server;
    const wasOnline = this.online;
    this.online = false;
    this.server = undefined;
    if (wasOnline || server) {
      this.cancelAllSends();
      this.withdrawAllPrompts('shutdown');
    }
    // bye + close sockets first (no announce after this point), then the TCP server; both awaited.
    await this.discovery.stop().catch((e) => this.log('warn', 'discovery stop failed', e));
    if (server) await server.close().catch((e) => this.log('warn', 'server close failed', e));
    this.banners.clear();
    this.queued = 0;
    this.refreshTimer?.cancel();
    this.refreshTimer = undefined;
    this.refreshWantsQuery = false;
    this.markDirty();
  }

  private async syncSelf(): Promise<void> {
    const server = this.server;
    if (!server || server.port === undefined) return;
    try {
      await this.discovery.updateSelf(this.selfInfo(), server.port);
    } catch (e) {
      this.log('warn', 'updating the announce failed', e);
    }
  }

  private async resolveComputerName(): Promise<string> {
    try {
      return await getComputerName(this.pdeps);
    } catch {
      return 'Computer';
    }
  }

  private keyWarnings(s: KeyStatus): void {
    if (s.state !== 'ready') return;
    if (s.regenerated) this.raiseWarning('key-regenerated', WARNING_KEY_REGENERATED);
    if (this.keystore.takeFileWarning()) this.raiseWarning('key-file', WARNING_KEY_FILE);
  }

  private onKeyChanged(s: KeyStatus): void {
    this.markDirty();
    this.keyWarnings(s);
    if (this.phase === 'running') void this.reconcile();
  }

  // =========================================================================================
  // Windows, visibility, focus
  // =========================================================================================

  /** Attach a window and return its API handle. Throws for a bad / duplicate id or too many windows. */
  window(windowId: string): EngineApi {
    if (!isWindowId(windowId, this.limits)) throw new Error('invalid window id');
    if (this.windows.has(windowId)) throw new Error('window id already attached');
    if (this.windows.size >= this.limits.engine.maxWindows) throw new Error('too many windows');
    this.windows.add(windowId);
    const handle = new EngineWindow(this, windowId);
    this.handles.set(windowId, handle);
    this.markDirty();
    this.maybeFirstRun();
    return handle;
  }

  hasWindow(id: string): boolean {
    return this.windows.has(id);
  }

  /** The window prompts are routed to right now (most recently focused). */
  routeTarget(): string | undefined {
    return this.windows.target();
  }

  /** @internal called by EngineWindow.dispose */
  detachWindow(id: string): void {
    if (!this.windows.remove(id)) return;
    this.handles.delete(id);
    // The window that started a send is gone: nobody can answer its code question, and a dropped-files source
    // lived in that window. Cancel those; a disk-path send that is already past the code question carries on.
    for (const s of [...this.sends.values()]) {
      if (s.windowId !== id) continue;
      if (s.pulled || s.state === 'preparing' || s.state === 'connecting' || s.state === 'confirm') this.cancelSend(s);
    }
    for (const a of this.scanAborts.get(id) ?? []) a.abort();
    this.scanAborts.delete(id);
    const next = this.windows.target();
    for (const rec of [...this.prompts.values()]) {
      if (rec.target !== id) continue;
      if (!next) {
        this.dropPrompt(rec.id, 'no-window');
        rec.reject();
        continue;
      }
      rec.target = next;
      rec.view = { ...rec.view, targetWindowId: next };
      const meta = this.receiveMeta.get(rec.id);
      if (meta) meta.target = next;
      this.notice({ kind: 'incoming', promptId: rec.id, windowId: next });
    }
    for (const r of this.receives.values()) if (r.windowId === id && next) r.windowId = next;
    this.applyRefreshRule(false);
    this.markDirty();
  }

  /** @internal */
  setPanelVisibleFor(id: string, visible: boolean, focused: boolean): void {
    const w = this.windows.get(id);
    if (!w || this.phase === 'stopped') return;
    const becameVisible = visible && !w.visible;
    w.visible = visible;
    w.focused = focused;
    if (focused) this.windows.touchFocus(id, this.scheduler.now());
    if (becameVisible) this.refreshOwnIps();
    this.applyRefreshRule(becameVisible);
    this.markDirty();
  }

  /**
   * §2.1 / Discovery docs: the repeating refresh exists only while some window has the panel visible AND
   * focused. A window that becomes visible (or the active flag turning on) re-checks the network and
   * sends one query.
   */
  private applyRefreshRule(becameVisible: boolean): void {
    if (!this.online) return;
    const active = this.windows.anyActive();
    const was = this.discovery.refreshActive;
    this.discovery.setRefreshActive(active);
    if (active && (becameVisible || !was)) void this.requestRefresh(true);
  }

  /**
   * Network re-check (+ one query when asked). Coalesced to at most one per `refreshMinIntervalMs`: the first
   * call runs at once, later ones in the window share ONE trailing run on a one-shot timer, so a window that
   * floods refresh() / focus events cannot make the leader spam the network.
   */
  private requestRefresh(query: boolean): Promise<void> {
    if (!this.online) return Promise.resolve();
    if (query) this.refreshWantsQuery = true;
    const wait = this.limits.engine.refreshMinIntervalMs - (this.scheduler.monotonic() - this.lastRefreshAt);
    if (wait <= 0) return this.runRefresh();
    this.refreshTimer ??= this.scheduler.timeout(wait, () => {
      this.refreshTimer = undefined;
      void this.runRefresh();
    });
    return Promise.resolve();
  }

  private runRefresh(): Promise<void> {
    this.lastRefreshAt = this.scheduler.monotonic();
    const q = this.refreshWantsQuery;
    this.refreshWantsQuery = false;
    if (!this.online) return Promise.resolve();
    this.refreshOwnIps();
    return this.discovery
      .refreshNetwork()
      .catch((e) => this.log('warn', 'network refresh failed', e))
      .then(() => {
        if (q && this.online) this.discovery.queryNow();
        this.markDirty();
      });
  }

  /** @internal */
  focusFor(id: string): void {
    if (!this.windows.has(id) || this.phase === 'stopped') return;
    this.windows.touchFocus(id, this.scheduler.now());
    this.server?.recheck();
    void this.requestRefresh(false);
    if (this.stateError) void this.recoverState();
    // Before the state file has loaded the keystore cannot read its record (StateStore.load() must come first). Start-up loads
    // the key right after the state, so a focus that arrives earlier has nothing to retry.
    else if (this.stateLoaded && this.keystore.state === 'pending') void this.keystore.retry().catch((e) => this.log('warn', 'key retry failed', e));
    this.maybeFirstRun();
    this.markDirty();
  }

  /** @internal */
  async refreshFor(_id: string): Promise<void> {
    await this.requestRefresh(true);
  }

  private refreshOwnIps(): void {
    try {
      this.ownIps = getOwnIPv4s({ ...this.pdeps, networkInterfaces: this.opts.discovery?.networkInterfaces ?? this.pdeps.networkInterfaces });
    } catch {
      this.ownIps = [];
    }
  }

  private maybeFirstRun(): void {
    if (this.firstRunDone || this.phase !== 'running' || !this.stateLoaded) return;
    if (this.store.name !== null || this.store.firstRunShown) {
      this.firstRunDone = true;
      return;
    }
    const target = this.windows.target();
    if (!target) return;
    this.firstRunDone = true;
    this.store.setFirstRunShown(true).catch((e) => this.log('warn', 'saving firstRunShown failed', e));
    this.notice({ kind: 'first-run', windowId: target });
  }

  // =========================================================================================
  // Commands
  // =========================================================================================

  private usable(): { ok: false; code: ErrorCode; error: string } | undefined {
    if (this.phase === 'stopped' || this.phase === 'stopping') return err('unavailable', 'OpenFile is shutting down.');
    if (this.phase !== 'running' || !this.stateLoaded) return err('unavailable', "OpenFile isn't ready yet.");
    return undefined;
  }

  private currentName(): string | null {
    return this.stateLoaded ? this.store.name : null;
  }

  async setName(text: string): Promise<CommandResult> {
    const u = this.usable();
    if (u) return u;
    const name = sanitizeDisplayText(text, this.limits.text.nameMaxChars);
    if (name === '') return err('invalid-name', 'Names must be 1 to 32 characters.');
    try {
      await this.store.setName(name);
      // Naming is the answer to the first-run prompt: it never needs to be shown again.
      if (!this.store.firstRunShown) await this.store.setFirstRunShown(true);
    } catch (e) {
      this.log('warn', 'saving the name failed', e);
      return err('failed', "OpenFile couldn't save your name.");
    }
    this.firstRunDone = true;
    this.markDirty();
    await this.reconcile();
    return ok();
  }

  async setDiscoverable(on: boolean): Promise<CommandResult> {
    const u = this.usable();
    if (u) return u;
    if (typeof on !== 'boolean') return err('bad-request', 'Expected true or false.');
    if (!this.settings.write) return err('unsupported', "This window can't change the setting.");
    try {
      await this.settings.write({ discoverable: on });
    } catch (e) {
      this.log('warn', 'writing openfile.discoverable failed', e);
      return err('failed', "OpenFile couldn't change the Discoverable setting.");
    }
    this.markDirty();
    await this.reconcile();
    return ok();
  }

  async connectByIp(text: string): Promise<ConnectByIpResult> {
    const u = this.usable();
    if (u) return u;
    if (typeof text !== 'string' || text.length > 64) return err('invalid-address', 'Enter an IPv4 address such as 192.168.1.20.');
    const parsed = parseConnectInput(text, this.limits.discovery.port);
    if (!parsed.ok) {
      return parsed.reason === 'invalid-port'
        ? err('invalid-address', 'That port is not valid.')
        : err('invalid-address', 'Enter an IPv4 address such as 192.168.1.20.');
    }
    if (!this.online) return err('not-online', 'Turn on Discoverable (and pick a name) to connect to someone.');
    const r = await this.discovery.addManual(parsed.ip, parsed.port);
    if (r.ok) {
      this.markDirty();
      return { ok: true, ip: r.ip, port: r.port };
    }
    switch (r.reason) {
      case 'invalid-ip':
        return err('invalid-address', 'Enter an IPv4 address such as 192.168.1.20.');
      case 'invalid-port':
        return err('invalid-address', 'That port is not valid.');
      case 'unavailable':
        return err('not-online', 'Discovery is not available on this computer right now.');
      case 'too-many':
        return err('limit', 'Too many addresses. Remove one first.');
      default:
        this.log('debug', `connect by IP to ${parsed.ip} failed: ${r.code ?? 'unknown'}`);
        return err('failed', `OpenFile couldn't reach ${parsed.ip}. Check the address and that you're on the same Wi-Fi.`);
    }
  }

  async forgetDevice(id: string): Promise<CommandResult> {
    const u = this.usable();
    if (u) return u;
    if (!isDeviceId(id)) return err('bad-request', 'Not a device id.');
    if (!this.pins?.forget(id)) return err('not-found', 'That device is not remembered.');
    this.markDirty();
    return ok();
  }

  async clearHistory(): Promise<CommandResult> {
    const u = this.usable();
    if (u) return u;
    try {
      await this.store.clearHistory();
    } catch (e) {
      this.log('warn', 'clearing history failed', e);
      return err('failed', "OpenFile couldn't clear the history.");
    }
    this.markDirty();
    return ok();
  }

  /** Retry whatever blocks OpenFile: the state load first, then the identity key. */
  async retry(): Promise<CommandResult> {
    if (this.phase === 'stopped' || this.phase === 'stopping') return err('unavailable', 'OpenFile is shutting down.');
    if (this.stateError || !this.stateLoaded) {
      if (this.phase === 'new') return err('unavailable', "OpenFile isn't ready yet.");
      await this.recoverState();
      if (this.stateError) return err('failed', this.stateError);
    }
    if (this.keystore.state === 'ready') {
      void this.reconcile();
      return ok();
    }
    const st = await this.keystore.retry();
    this.markDirty();
    return st.state === 'ready' ? ok() : err('failed', keyMessage(st.reason));
  }

  // ---- history paths (Reveal / Open) ----------------------------------------------------------

  async resolveHistoryPath(historyId: string, action: 'reveal' | 'open', index?: number): Promise<PathResult> {
    const u = this.usable();
    if (u) return u;
    if (typeof historyId !== 'string' || (action !== 'reveal' && action !== 'open')) return err('bad-request', 'Bad request.');
    if (index !== undefined && (!Number.isSafeInteger(index) || index < 0)) return err('bad-request', 'Bad request.');
    const h = this.store.getHistoryEntry(historyId);
    if (!h || h.direction !== 'received' || !h.paths || h.paths.length === 0) {
      return err('not-found', 'That transfer is no longer in the history.');
    }
    const i = index ?? 0;
    const p = h.paths[i];
    if (p === undefined) return err('not-found', 'That item is not part of the transfer.');
    if (action === 'open' && !(h.status === 'completed' && h.paths.length === 1 && h.items === 1)) {
      return err('forbidden', 'Open only works for a single received file.');
    }
    let st;
    try {
      st = await fsp.lstat(p);
    } catch {
      return err('not-found', "That file isn't there any more.");
    }
    if (action === 'open' && !st.isFile()) return err('forbidden', 'Open only works for a single received file.');
    return { ok: true, path: p, isFile: st.isFile() };
  }

  // =========================================================================================
  // Sending
  // =========================================================================================

  /** The same validation for send() and scanPaths(): absolute, bounded, no NUL. */
  private checkPaths(paths: unknown): { ok: false; code: ErrorCode; error: string } | undefined {
    if (!Array.isArray(paths) || paths.length === 0 || paths.length > this.limits.engine.maxRpcPaths) {
      return err('bad-request', 'There is nothing to send.');
    }
    for (const p of paths) {
      if (typeof p !== 'string' || p === '' || p.includes('\0') || !path.isAbsolute(p) || p.length > this.limits.engine.maxRpcPathChars) {
        return err('bad-request', 'Only absolute file paths can be sent.');
      }
    }
    return undefined;
  }

  /** @internal Read-only look at disk paths for the staged state; nothing is kept (send() scans again). */
  async scanFor(windowId: string, paths: string[]): Promise<ScanResult> {
    const u = this.usable();
    if (u) return u;
    const bad = this.checkPaths(paths);
    if (bad) return bad;
    if (this.activeScans >= this.limits.engine.maxScans) return err('busy', 'OpenFile is already checking other files. Try again in a moment.');
    const ac = new AbortController();
    let set = this.scanAborts.get(windowId);
    if (!set) this.scanAborts.set(windowId, (set = new Set()));
    set.add(ac);
    this.activeScans++;
    const l = this.limits.offer;
    try {
      const src = await scanDiskPaths(paths, { limits: this.limits, signal: ac.signal });
      const top = topLevelItems(src.entries);
      const result: ScanResult = {
        ok: true,
        itemCount: top.length,
        entryCount: src.entries.length,
        totalBytes: src.totalBytes,
        topLevel: top.slice(0, 50),
        skipped: { ...src.skipped },
        overLimit: null,
      };
      src.dispose();
      return result;
    } catch (e) {
      if (e instanceof SourceError) {
        // The walk stops as soon as a limit is crossed, so the numbers are the limits themselves (lower bounds).
        if (e.code === 'too-many-entries') {
          return { ok: true, itemCount: 0, entryCount: l.maxEntries, totalBytes: 0, topLevel: [], skipped: { symlinks: 0, special: 0 }, overLimit: 'count' };
        }
        if (e.code === 'too-large') {
          return { ok: true, itemCount: 0, entryCount: 0, totalBytes: l.maxTotalBytes, topLevel: [], skipped: { symlinks: 0, special: 0 }, overLimit: 'size' };
        }
        if (e.code === 'cancelled') return err('cancelled', 'Cancelled.');
        return err('source', e.message);
      }
      this.log('warn', 'scanPaths failed', e);
      return err('source', "OpenFile couldn't read those files.");
    } finally {
      this.activeScans--;
      set.delete(ac);
      if (set.size === 0) this.scanAborts.delete(windowId);
    }
  }

  async sendFor(windowId: string, peerId: string, source: SendSource): Promise<SendStartResult> {
    const u = this.usable();
    if (u) return u;
    if (!isDeviceId(peerId)) return err('bad-request', 'Not a device id.');
    if (source && source.kind === 'paths') {
      const bad = this.checkPaths(source.paths);
      if (bad) return bad;
    }
    if (!this.online || this.keystore.identity === undefined) {
      return err('not-online', 'OpenFile is off. Turn on Discoverable (and pick a name) to send files.');
    }
    const peer = this.discovery.getPeer(peerId);
    if (!peer) return err('unknown-peer', 'That device is not nearby any more.');
    for (const s of this.sends.values()) if (s.peerId === peerId) return err('busy', 'A transfer to that device is already in progress.');
    if (this.sends.size >= this.limits.engine.maxActiveSends) return err('limit', 'Too many transfers at once.');

    const peerName = sanitizeDisplayText(peer.name, this.limits.text.nameMaxChars) || 'that device';
    const id = randomId();
    const rec: SendRec = {
      id,
      peerId,
      windowId,
      state: 'preparing',
      bytes: 0,
      totalBytes: 0,
      items: 0,
      names: [],
      startedAt: this.scheduler.now(),
      cancelled: false,
      progress: new ProgressThrottle(this.scheduler, this.limits.engine.stateThrottleMs),
      peerName,
      peerHost: sanitizeDisplayText(peer.host, this.limits.text.hostMaxChars),
      peerLabel: this.labelFor(peer),
      pulled: source.kind === 'pulled',
      skipped: { symlinks: 0, special: 0 },
      renamed: 0,
    };

    // Build the source factory: a retry (ECONNREFUSED) needs a fresh source because a pulled source is single-use.
    let make: () => Promise<ByteSource>;
    if (source.kind === 'paths') {
      const paths = source.paths;
      const bad = this.checkPaths(paths);
      if (bad) return bad;
      const abort = new AbortController();
      rec.scanAbort = abort;
      make = () => scanDiskPaths(paths, { limits: this.limits, signal: abort.signal });
    } else if (source.kind === 'pulled') {
      const { items, pull } = source;
      make = async () => createPulledSource({ items, pull, limits: this.limits, scheduler: this.scheduler });
    } else {
      return err('bad-request', 'Unknown source.');
    }

    this.sends.set(id, rec);
    this.markDirty();
    let first: ByteSource;
    try {
      first = await make();
    } catch (e) {
      this.sends.delete(id);
      this.markDirty();
      if (rec.cancelled) return err('cancelled', 'Cancelled.');
      const msg = e instanceof SourceError ? e.message : 'The files could not be read.';
      return err('source', msg);
    }
    if (rec.cancelled || this.phase !== 'running' || !this.online) {
      first.dispose();
      this.sends.delete(id);
      this.markDirty();
      return err('cancelled', 'Cancelled.');
    }
    const top = topLevelItems(first.entries);
    rec.items = top.length;
    rec.names = top.slice(0, 5).map((t) => t.name);
    rec.totalBytes = first.totalBytes;
    rec.skipped = { ...first.skipped };
    rec.renamed = first.renamed;
    rec.state = 'connecting';
    rec.scanAbort = undefined;
    this.markDirty();
    void this.runSend(rec, peer, first, make);
    return { ok: true, transferId: id };
  }

  private async runSend(rec: SendRec, peer0: PeerInfo, first: ByteSource, make: () => Promise<ByteSource>): Promise<void> {
    const identity = this.keystore.identity!;
    const pins = this.pins!;
    let source: ByteSource = first;
    let result: SendResult;
    try {
      for (let attempt = 0; ; attempt++) {
        const peer = this.discovery.getPeer(rec.peerId) ?? (attempt === 0 ? peer0 : undefined);
        const candidates: Candidate[] = peer ? peer.addresses.map((a) => ({ host: a.ip, port: a.port })) : [];
        if (candidates.length === 0) {
          source.dispose();
          result = { status: 'unreachable', message: 'not reachable', sentBytes: 0 };
          break;
        }
        const handle = sendTransfer({
          identity,
          self: this.deviceInfo(),
          expectedDeviceId: rec.peerId,
          candidates,
          source,
          scheduler: this.scheduler,
          limits: this.limits,
          isPinned: (id) => pins.has(id),
          isFlagged: (id, name, host) => pins.isFlagged({ id, name, host, editor: '' }),
          confirmCode: (sas, _peer, signal) => this.askConfirm(rec, sas, signal),
          onState: (s) => this.onSendState(rec, s),
          onProgress: (p) => this.onSendProgress(rec, p.sentBytes, p.totalBytes),
          connect: this.opts.transfer?.connect,
          onLog: (level, message, error) => this.log(level, message, error),
        });
        rec.handle = handle;
        if (rec.cancelled) handle.cancel();
        result = await handle.result;
        rec.handle = undefined;
        // §3.7: a sender that hits ECONNREFUSED re-queries once (the peer may have a new leader and port).
        if (attempt === 0 && !rec.cancelled && result.status === 'unreachable' && result.errorCode === 'ECONNREFUSED' && this.online) {
          rec.state = 'connecting';
          rec.attempt = undefined;
          this.markDirty();
          await this.requery(rec);
          if (rec.cancelled || !this.online) {
            result = { status: 'cancelled', message: 'Cancelled.', sentBytes: 0 };
            break;
          }
          try {
            source = await make();
          } catch (e) {
            result = { status: 'source-error', message: e instanceof SourceError ? e.message : 'A file could not be read.', sentBytes: 0 };
            break;
          }
          continue;
        }
        break;
      }
    } catch (e) {
      this.log('warn', 'send failed unexpectedly', e);
      result = { status: 'connection-lost', message: 'The transfer failed.', sentBytes: 0 };
    }
    this.finishSend(rec, result!);
  }

  /** Re-query once and wait (bounded, in-flight work) until the peer's addresses change or the wait ends. */
  private requery(rec: SendRec): Promise<void> {
    return new Promise<void>((resolve) => {
      const before = addrSig(this.discovery.getPeer(rec.peerId));
      let done = false;
      let timer: TimerHandle | undefined;
      const onChange = (): void => {
        const p = this.discovery.getPeer(rec.peerId);
        if (!p || addrSig(p) !== before) finish();
      };
      const finish = (): void => {
        if (done) return;
        done = true;
        timer?.cancel();
        this.discovery.off('peers-changed', onChange);
        rec.requeryAbort = undefined;
        resolve();
      };
      this.discovery.on('peers-changed', onChange);
      timer = this.scheduler.timeout(this.limits.engine.requeryWaitMs, finish);
      rec.requeryAbort = finish;
      this.discovery.queryNow();
    });
  }

  private askConfirm(rec: SendRec, sas: string, signal: AbortSignal): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      if (signal.aborted || rec.cancelled) {
        resolve(false);
        return;
      }
      if (!this.windows.has(rec.windowId)) {
        // The window that started this send closed before the question arrived: nobody can answer it.
        this.cancelSend(rec);
        resolve(false);
        return;
      }
      rec.sas = sas;
      rec.state = 'confirm';
      const done = (v: boolean): void => {
        if (rec.confirm?.resolve === done) {
          rec.confirm = undefined;
          if (this.sends.has(rec.id) && rec.state === 'confirm') rec.state = 'waiting';
          this.markDirty();
        }
        resolve(v);
      };
      rec.confirm = { resolve: done };
      signal.addEventListener('abort', () => done(false), { once: true });
      this.markDirty();
    });
  }

  private onSendState(rec: SendRec, s: SendState): void {
    switch (s.kind) {
      case 'connecting':
        rec.state = 'connecting';
        rec.attempt = { n: s.attempt, of: s.of };
        break;
      case 'verifying':
        rec.state = 'confirm';
        rec.sas = s.sas;
        rec.attempt = undefined;
        break;
      case 'waiting':
        rec.state = 'waiting';
        rec.sas = s.sas;
        rec.attempt = undefined;
        break;
      case 'sending':
        rec.state = 'sending';
        rec.sas = s.sas;
        break;
      case 'finishing':
        rec.state = 'finishing';
        break;
    }
    this.markDirty();
  }

  private onSendProgress(rec: SendRec, sent: number, total: number): void {
    rec.bytes = sent;
    rec.totalBytes = total;
    rec.progress.emit(() => this.emit({ type: 'progress', transferId: rec.id, bytes: sent, totalBytes: total }), sent >= total);
  }

  private finishSend(rec: SendRec, r: SendResult): void {
    this.sends.delete(rec.id);
    const pins = this.pins;
    const peerId = rec.peerId;
    let historyId: string | undefined;
    let message: string;
    let okFlag = false;
    let status: string = r.status;
    const peer = r.peer;
    const name = peer ? sanitizeDisplayText(peer.name, this.limits.text.nameMaxChars) || rec.peerName : rec.peerName;
    const hist = (h: HistoryStatus, detail?: string, items = rec.items): void => {
      // A device that answered (handshake done) is remembered. So is an identity mismatch (a possible impostor
      // answered at the picked address): it is recorded under the device that was PICKED, with a clear detail.
      const mismatch = !peer && h === 'failed' && r.status === 'identity-mismatch';
      if (!peer && !mismatch) return; // never reached anyone: nothing worth remembering
      historyId = randomId();
      const entry: HistoryEntry = {
        id: historyId,
        direction: 'sent',
        at: this.scheduler.now(),
        peerId: peer?.deviceId ?? rec.peerId,
        peerName: peer?.name ?? rec.peerName,
        peerHost: peer?.host ?? rec.peerHost,
        items,
        bytes: rec.totalBytes,
        names: rec.names,
        status: h,
      };
      if (detail) entry.detail = detail;
      this.addHistory(entry);
    };
    if (r.status === 'delivered') {
      okFlag = true;
      status = 'completed';
      message = describeSendSuccess(name, r.failed.length);
      // A device the user forgot while this send was in flight stays forgotten (no code was compared for it).
      const forgottenMidSend = r.pinnedBefore && !!pins && !pins.has(r.peer.deviceId);
      if (
        pins &&
        !forgottenMidSend &&
        shouldPinAfterSend({ completed: true, receiverWasPinned: r.pinnedBefore, senderConfirmedCode: r.verified })
      ) {
        try {
          pins.pin({ id: r.peer.deviceId, name: r.peer.name, host: r.peer.host, editor: r.peer.editor });
        } catch (e) {
          this.log('warn', 'pinning the receiver failed', e);
        }
      }
      hist('completed', r.failed.length > 0 ? `${r.failed.length} item(s) could not be saved` : undefined);
    } else {
      message = describeSendFailure(r, name);
      const hs: HistoryStatus =
        r.status === 'declined' ? 'declined' : r.status === 'cancelled' || r.status === 'cancelled-by-peer' ? 'cancelled' : 'failed';
      hist(
        hs,
        r.status === 'identity-mismatch'
          ? `A different device answered at ${name}'s address, so nothing was sent. Make sure you're on the right network before trying again.`
          : message,
      );
    }
    this.notice({
      kind: 'transfer-result',
      direction: 'send',
      transferId: rec.id,
      ok: okFlag,
      status,
      message,
      peerId,
      peerLabel: rec.peerLabel,
      windowId: rec.windowId,
      historyId,
      names: rec.names,
      itemCount: rec.items,
      totalBytes: rec.totalBytes,
      failed: r.status === 'delivered' ? r.failed : undefined,
      skipped: { ...rec.skipped },
      renamed: rec.renamed,
    });
    this.markDirty();
  }

  /** Cancel at any stage. */
  private cancelSend(rec: SendRec): void {
    rec.cancelled = true;
    rec.scanAbort?.abort();
    rec.requeryAbort?.();
    rec.confirm?.resolve(false);
    rec.handle?.cancel();
  }

  private cancelAllSends(): void {
    for (const s of [...this.sends.values()]) this.cancelSend(s);
  }

  /** @internal */
  confirmFor(windowId: string, transferId: string, matches: boolean): CommandResult {
    const u = this.usable();
    if (u) return u;
    if (typeof transferId !== 'string' || typeof matches !== 'boolean') return err('bad-request', 'Bad request.');
    const rec = this.sends.get(transferId);
    if (!rec) return err('not-found', 'That transfer is no longer waiting.');
    // Identity comes from the connection that made the call (EngineWindow / RPC session), never from a message field.
    if (rec.windowId !== windowId) return err('forbidden', 'Only the window that started this transfer can answer.');
    if (!rec.confirm) return err('not-found', 'No code is waiting to be confirmed.');
    rec.confirm.resolve(matches);
    return ok();
  }

  /** @internal */
  cancelFor(_windowId: string, transferId: string): CommandResult {
    if (this.phase === 'stopped') return err('unavailable', 'OpenFile is shutting down.');
    if (typeof transferId !== 'string') return err('bad-request', 'Bad request.');
    const s = this.sends.get(transferId);
    if (s) {
      this.cancelSend(s);
      return ok();
    }
    // A receive at any stage (banner, request, accepted, placing): TransferServer.cancel() does the right thing
    // (a request still waiting is declined, an accepted transfer is cancelled and the sender is told).
    const meta = this.receiveMeta.get(transferId);
    if (meta) meta.answered = 'cancelled'; // our user did this: it belongs in "Recent"
    if (this.server?.cancel(transferId)) return ok();
    if (meta) meta.answered = undefined;
    return err('not-found', 'That transfer is no longer active.');
  }

  // =========================================================================================
  // Receiving
  // =========================================================================================

  private onRequest(req: IncomingRequest): Promise<RequestDecision> {
    return new Promise<RequestDecision>((resolve, reject) => {
      const target = this.windows.target();
      if (!target || this.phase !== 'running') {
        // Nowhere to show it: the sender is told `busy` (no cooldown, not its fault).
        reject(new Error('no window to show the request in'));
        return;
      }
      const top = topLevelItems(req.entries);
      const view = this.promptView(req, top, target);
      const rec: PromptRec = {
        id: req.id,
        req,
        view,
        resolve: (d) => resolve(d),
        reject: () => reject(new Error('no window to show the request in')),
        names: top.slice(0, 5).map((t) => t.name),
        itemCount: top.length,
        target,
      };
      this.prompts.set(req.id, rec);
      this.receiveMeta.set(req.id, { names: rec.names, itemCount: top.length, target, peerLabel: view.peerLabel });
      this.notice({ kind: 'incoming', promptId: req.id, windowId: target });
      this.markDirty();
    });
  }

  private promptView(req: IncomingRequest, top: PromptItem[], target: string): PromptView {
    const p = req.peer;
    const pins = this.pins!;
    const peerName = sanitizeDisplayText(p.name, this.limits.text.nameMaxChars) || 'Someone';
    const host = sanitizeDisplayText(p.host, this.limits.text.hostMaxChars);
    const editor = sanitizeDisplayText(p.editor, this.limits.text.editorMaxChars);
    const visible = this.discovery.getPeers().filter((x) => x.id !== p.deviceId).map((x) => ({ id: x.id, name: x.name }));
    const needsFp = fingerprintsNeeded([...visible, { id: p.deviceId, name: p.name }]).has(p.deviceId);
    const b = pins.badges({ id: p.deviceId, name: p.name, host: p.host, editor: p.editor });
    const max = this.limits.engine.promptItemsShown;
    const view: PromptView = {
      id: req.id,
      peerId: p.deviceId,
      peerName,
      peerLabel: displayLabel(peerName, p.deviceId, needsFp),
      device: host && editor ? `${host} · ${editor}` : host || editor,
      fingerprint: shortFingerprint(p.deviceId),
      trust: req.flagged ? 'flagged' : req.pinned ? 'pinned' : b.status,
      badge: req.flagged ? BADGE_NEW_IDENTITY : b.badge,
      itemCount: top.length,
      totalBytes: req.totalBytes,
      items: top.slice(0, max).map((t) => ({ name: sanitizeDisplayText(t.name, this.limits.text.displayMaxChars), kind: t.kind, size: t.size })),
      moreCount: Math.max(0, top.length - max),
      sas: req.sas,
      needsVerification: req.needsVerification,
      acceptLabel: req.needsVerification ? 'Accept · code matches' : 'Accept',
      receivedAt: req.receivedAt,
      expiresAt: req.expiresAt,
      targetWindowId: target,
    };
    if (req.flagged) view.warning = WARNING_FLAGGED(peerName, host);
    return view;
  }

  private resolvePrompt(rec: PromptRec, d: RequestDecision): void {
    this.prompts.delete(rec.id);
    const meta = this.receiveMeta.get(rec.id);
    if (meta) meta.answered = d === 'decline' ? 'decline' : 'accept';
    this.notice({ kind: 'incoming-withdrawn', promptId: rec.id, reason: 'answered' });
    this.markDirty();
    rec.resolve(d);
  }

  /** @internal */
  answerFor(_windowId: string, promptId: string, answer: PromptAnswer): CommandResult {
    const u = this.usable();
    if (u) return u;
    if (typeof promptId !== 'string' || (answer !== 'accept' && answer !== 'accept-verified' && answer !== 'decline')) {
      return err('bad-request', "That answer isn't valid.");
    }
    // "A resolution anywhere ... clears the prompt in all windows" (§3.7): any attached window may answer;
    // the resolver's identity is irrelevant to the outcome and is never taken from the message.
    const rec = this.prompts.get(promptId);
    if (!rec) return err('not-found', 'That request is no longer pending.');
    if (answer === 'decline') {
      this.resolvePrompt(rec, 'decline');
    } else if (rec.req.needsVerification) {
      // "Code matches" must be explicit: a plain accept never counts, so a UI bug cannot pin a device silently.
      if (answer !== 'accept-verified') return err('bad-request', 'Compare the code with the other screen, then choose "Accept · code matches".');
      this.resolvePrompt(rec, 'accept-verified');
    } else {
      this.resolvePrompt(rec, 'accept');
    }
    return ok();
  }

  private dropPrompt(id: string, reason: Extract<Notice, { kind: 'incoming-withdrawn' }>['reason']): void {
    if (!this.prompts.delete(id)) return;
    this.notice({ kind: 'incoming-withdrawn', promptId: id, reason });
    this.markDirty();
  }

  private withdrawAllPrompts(reason: Extract<Notice, { kind: 'incoming-withdrawn' }>['reason']): void {
    for (const rec of [...this.prompts.values()]) {
      // The receiver aborts the request's signal when the server closes (shutdown); nothing to resolve here.
      this.dropPrompt(rec.id, reason);
    }
  }

  private onWithdrawn(id: string, reason: 'expired' | 'closed' | 'cancelled' | 'shutdown'): void {
    this.dropPrompt(id, reason);
  }

  private onQueueChanged(q: readonly QueueEntry[]): void {
    this.queued = q.filter((e) => e.state === 'queued').length;
    this.markDirty();
  }

  // ---- "X is connecting" banner ----------------------------------------------------------------

  /**
   * A connection that is verifying always gets its code on screen: the sender is asking its user to compare that code, and for a
   * device the receiver has pinned this banner is the only place it is shown. So nothing here refuses a session: one banner per
   * device shows the NEWEST session's code, and when the cap is reached the OLDEST banner is dropped (a hostile peer can churn
   * the list, but it cannot keep a legitimate code off the screen by arriving first). The panel re-renders at most every
   * stateThrottleMs, and the transfer gate already bounds sessions per device and per address.
   */
  private onConnecting(info: ConnectingInfo): void {
    const dev = info.peer.deviceId;
    const name = sanitizeDisplayText(info.peer.name, this.limits.text.nameMaxChars) || 'Someone';
    const host = sanitizeDisplayText(info.peer.host, this.limits.text.hostMaxChars);
    const editor = sanitizeDisplayText(info.peer.editor, this.limits.text.editorMaxChars);
    const pins = this.pins!;
    const b = pins.badges({ id: dev, name: info.peer.name, host: info.peer.host, editor: info.peer.editor });
    const view: ConnectingView = {
      id: info.id,
      peerId: dev,
      peerLabel: name,
      device: host && editor ? `${host} · ${editor}` : host || editor,
      sas: info.sas,
      badge: b.badge,
    };
    const sessions = this.banners.get(dev)?.sessions ?? new Map<string, string>();
    sessions.set(info.id, info.sas);
    this.banners.delete(dev); // re-inserted as the newest
    while (this.banners.size >= Math.max(1, this.limits.engine.maxConnectingBanners)) {
      const oldest = this.banners.keys().next().value;
      if (oldest === undefined) break;
      this.banners.delete(oldest);
    }
    this.banners.set(dev, { sessions, view });
    this.markDirty();
  }

  private onConnectingEnded(sessionId: string): void {
    for (const [dev, b] of this.banners) {
      if (!b.sessions.delete(sessionId)) continue;
      if (b.sessions.size === 0) this.banners.delete(dev);
      else if (b.view.id === sessionId) {
        const [id, sas] = [...b.sessions].pop()!; // another session of this device is still verifying: show its code
        b.view = { ...b.view, id, sas };
      }
      this.markDirty();
      return;
    }
  }

  // ---- receive progress / result ----------------------------------------------------------------

  private onReceiveStarted(i: { requestId: string; peer: PeerIdentity; totalBytes: number; entries: number }): void {
    const meta = this.receiveMeta.get(i.requestId);
    const name = sanitizeDisplayText(i.peer.name, this.limits.text.nameMaxChars) || 'Someone';
    this.receives.set(i.requestId, {
      id: i.requestId,
      peerId: i.peer.deviceId,
      peerLabel: meta?.peerLabel ?? name,
      windowId: meta?.target ?? this.windows.target() ?? '',
      bytes: 0,
      totalBytes: i.totalBytes,
      items: meta?.itemCount ?? 0,
      startedAt: this.scheduler.now(),
      progress: new ProgressThrottle(this.scheduler, this.limits.engine.stateThrottleMs),
    });
    this.markDirty();
  }

  private onReceiveProgress(id: string, bytes: number, total: number): void {
    const r = this.receives.get(id);
    if (!r) return;
    r.bytes = bytes;
    r.totalBytes = total;
    r.progress.emit(() => this.emit({ type: 'progress', transferId: id, bytes, totalBytes: total }), bytes >= total);
  }

  private onReceiveFinished(r: ReceiveResult): void {
    const meta = this.receiveMeta.get(r.requestId);
    this.receiveMeta.delete(r.requestId);
    const rec = this.receives.get(r.requestId);
    this.receives.delete(r.requestId);
    this.prompts.delete(r.requestId);
    if (r.code === 'callback') {
      // The request could not be shown (no window): the user never knew about it, so there is nothing to record or announce.
      this.markDirty();
      return;
    }
    if (r.code && r.status === 'failed') this.log('debug', `receive from ${r.peer.deviceId} failed (${r.code}): ${r.message ?? ''}`);
    const peerName = sanitizeDisplayText(r.peer.name, this.limits.text.nameMaxChars) || 'Someone';
    const completed = r.status === 'completed';
    const hs: HistoryStatus =
      r.status === 'completed' ? 'completed' : r.status === 'declined' ? 'declined' : r.status === 'failed' || r.status === 'nospace' ? 'failed' : 'cancelled';
    const names = completed ? r.delivered.slice(0, 5) : (meta?.names ?? []);
    const items = completed ? r.delivered.length + r.failed.length : (meta?.itemCount ?? 0);
    const message = describeReceive(r, peerName);
    // "Recent" only holds what our user did or what really happened: a request that was withdrawn, expired or
    // cancelled by the other side before any answer is NOT recorded, so a device on the LAN can't push real rows out.
    const record = completed || r.status === 'declined' || rec !== undefined || meta?.answered !== undefined;
    const historyId = record ? randomId() : undefined;
    const entry: HistoryEntry = {
      id: historyId ?? '',
      direction: 'received',
      at: this.scheduler.now(),
      peerId: r.peer.deviceId,
      peerName: r.peer.name,
      peerHost: r.peer.host,
      items,
      bytes: r.totalBytes,
      names,
      status: hs,
    };
    if (!completed) entry.detail = message;
    else if (r.failed.length > 0) entry.detail = `${r.failed.length} item(s) could not be saved`;
    if (completed) entry.paths = r.placed.map((p) => p.path).slice(0, 20);
    if (record) this.addHistory(entry);
    // The same for a sender the user forgot while the files were arriving.
    const forgottenMidReceive = r.pinnedBefore && !!this.pins && !this.pins.has(r.peer.deviceId);
    if (
      this.pins &&
      !forgottenMidReceive &&
      shouldPinAfterReceive({ completed, senderWasPinned: r.pinnedBefore && !r.flagged, acceptedCodeMatches: r.verified })
    ) {
      try {
        this.pins.pin({ id: r.peer.deviceId, name: r.peer.name, host: r.peer.host, editor: r.peer.editor });
      } catch (e) {
        this.log('warn', 'pinning the sender failed', e);
      }
    }
    const canOpen = completed && r.placed.length === 1 && r.placed[0]!.kind === 'file' && r.failed.length === 0;
    const windowId = rec?.windowId ?? meta?.target ?? this.windows.target();
    if (!windowId) {
      this.markDirty();
      return; // no window to tell
    }
    this.notice({
      kind: 'transfer-result',
      direction: 'receive',
      transferId: r.requestId,
      ok: completed,
      status: r.status,
      message,
      peerId: r.peer.deviceId,
      peerLabel: rec?.peerLabel ?? meta?.peerLabel ?? peerName,
      windowId,
      historyId,
      names: completed ? r.delivered : names,
      failed: r.failed,
      itemCount: items,
      totalBytes: r.totalBytes,
      canOpen,
    });
    this.markDirty();
  }

  private addHistory(entry: HistoryEntry): void {
    this.store.addHistory(entry).catch((e) => this.log('warn', 'saving history failed', e));
  }

  // ---- destination, space, marking -----------------------------------------------------------------

  /** Resolved per receive (§7): saveLocation or Downloads; unusable -> Downloads with a one-time warning. */
  private async resolveDestination(): Promise<Destination> {
    try {
      const downloads = await resolveDownloadsDir(this.pdeps);
      const setting = this.settings.get().saveLocation;
      const loc = resolveSaveLocation(setting, downloads, this.pdeps);
      let dir = loc.dir;
      if (loc.fellBack && loc.warning) {
        this.raiseWarning('save-location', loc.warning);
      } else if (dir !== downloads && !(await this.writable(dir))) {
        this.raiseWarning('save-location', `openfile.saveLocation "${setting.trim()}" is not writable, so Downloads is used instead.`);
        dir = downloads;
      } else {
        this.clearWarning('save-location');
      }
      return { dir };
    } catch (e) {
      this.log('warn', 'resolving the save location failed', e);
      return { error: 'The save location could not be determined.' };
    }
  }

  /** Re-derive the save-location warning from the current setting (start, and whenever the setting changes). Writes nothing. */
  private async checkSaveLocation(): Promise<void> {
    if (this.phase !== 'running') return;
    await this.resolveDestination();
  }

  /** Nothing is created here (nothing is written before Accept): the nearest existing ancestor must be a writable directory. */
  private async writable(dir: string): Promise<boolean> {
    let cur = dir;
    for (let i = 0; i < 256; i++) {
      try {
        const st = await fsp.stat(cur);
        if (!st.isDirectory()) return false;
        await fsp.access(cur, fsConstants.W_OK);
        return true;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        const parent = path.dirname(cur);
        if ((code === 'ENOENT' || code === 'ENOTDIR') && parent !== cur) {
          cur = parent;
          continue;
        }
        return false;
      }
    }
    return false;
  }

  private makeStatfs(): StatfsFn {
    return async (dir) => {
      const free = await freeSpaceBytes(dir, this.pdeps);
      if (free === undefined) throw new Error('free space unknown');
      return { bavail: free, bsize: 1 };
    };
  }

  private makeMarkDownloaded(): MarkDownloadedFn {
    return async (dir, platform) => {
      if (platform === 'darwin') {
        const ok2 = await markQuarantine(dir, { ...this.pdeps, platform });
        if (!ok2) this.raiseWarning('mark-failed', 'OpenFile could not mark the received files as downloaded.');
      } else if (platform === 'win32') {
        await markMotw(await listFilesRecursive(dir), { ...this.pdeps, platform });
      }
    };
  }

  // =========================================================================================
  // Snapshot
  // =========================================================================================

  private labelFor(p: PeerInfo): string {
    const needs = fingerprintsNeeded(this.discovery.getPeers().map((x) => ({ id: x.id, name: x.name })));
    return displayLabel(sanitizeDisplayText(p.name, this.limits.text.nameMaxChars), p.id, needs.has(p.id));
  }

  getSnapshot(): EngineSnapshot {
    return this.buildSnapshot();
  }

  private buildSnapshot(): EngineSnapshot {
    const ds: DiscoverySnapshot = this.discovery.snapshot();
    const key = this.keystore.status;
    const identity: Identity | undefined = key.identity;
    const name = this.currentName();
    const settings = this.safeSettings();
    const unnamed = this.stateLoaded && name === null;
    const host = this.computerName ?? '';
    let reason: OfflineReason | undefined;
    if (!this.online) {
      if (this.phase === 'stopped' || this.phase === 'stopping') reason = 'stopped';
      else if (this.phase === 'new' || this.phase === 'starting') reason = 'starting';
      else if (this.stateError) reason = 'state-error';
      else if (unnamed) reason = 'unnamed';
      else if (!settings.discoverable) reason = 'discoverable-off';
      else if (key.state === 'pending') reason = 'key-pending';
      else if (key.state === 'failed') reason = 'key-failed';
      else if (this.listenError) reason = 'listen-failed';
      else reason = 'starting';
    }
    const self = {
      ...(identity ? { id: identity.deviceId, fingerprint: identity.fingerprint } : {}),
      name,
      host,
      editor: this.editor,
      os: osLabel(this.platform),
      label: host ? `${host} · ${this.editor}` : this.editor,
    };
    const peers = this.online ? this.buildPeers(ds, identity?.deviceId) : [];
    const transfers: TransferView[] = [];
    for (const s of this.sends.values()) {
      transfers.push({
        id: s.id,
        direction: 'send',
        peerId: s.peerId,
        peerLabel: s.peerLabel,
        state: s.state,
        ...(s.sas ? { sas: s.sas } : {}),
        bytes: s.bytes,
        totalBytes: s.totalBytes,
        items: s.items,
        startedAt: s.startedAt,
        windowId: s.windowId,
        ...(s.attempt ? { attempt: s.attempt } : {}),
        skipped: { ...s.skipped },
        renamed: s.renamed,
      });
    }
    for (const r of this.receives.values()) {
      transfers.push({
        id: r.id,
        direction: 'receive',
        peerId: r.peerId,
        peerLabel: r.peerLabel,
        state: 'receiving',
        bytes: r.bytes,
        totalBytes: r.totalBytes,
        items: r.items,
        startedAt: r.startedAt,
        windowId: r.windowId,
      });
    }
    transfers.sort((a, b) => a.startedAt - b.startedAt || (a.id < b.id ? -1 : 1));
    const history: HistoryView[] = this.stateLoaded
      ? this.store.history.map((h) => {
          const { paths, ...rest } = h;
          return {
            ...rest,
            canReveal: h.direction === 'received' && !!paths && paths.length > 0,
            canOpen: h.direction === 'received' && h.status === 'completed' && !!paths && paths.length === 1 && h.items === 1,
          };
        })
      : [];
    const hint = networkHint(this.platform, this.editor, ds.health);
    const snap: EngineSnapshot = {
      rev: this.rev,
      link: { ...this.link },
      phase: this.phase,
      self,
      onboardingNeeded: unnamed,
      discoverable: settings.discoverable,
      online: this.online,
      ...(reason ? { offlineReason: reason } : {}),
      ...(this.stateError ? { problem: this.stateError } : this.listenError ? { problem: this.listenError } : {}),
      key: {
        state: key.state,
        ...(key.store ? { store: key.store } : {}),
        ...(key.reason ? { reason: key.reason } : {}),
        ...(key.state !== 'ready' ? { message: keyMessage(key.reason) } : {}),
      },
      discovery: {
        state: ds.status.state,
        ...(ds.status.reason ? { reason: ds.status.reason } : {}),
        ...(ds.status.message ? { message: ds.status.message } : {}),
        port: ds.status.port,
        refreshActive: ds.refreshActive,
        roundSettled: ds.roundSettled,
        ...(ds.health.loopbackOk !== undefined ? { loopbackOk: ds.health.loopbackOk } : {}),
        ...(ds.health.lastSendError
          ? {
              sendError: {
                code: ds.health.lastSendError.code,
                class: ds.health.lastSendError.class,
                message:
                  ds.health.lastSendError.class === 'permission'
                    ? 'The system blocked OpenFile from using the local network.'
                    : ds.health.lastSendError.class === 'unreachable'
                      ? "The network isn't reachable."
                      : "OpenFile couldn't send on this network.",
              },
            }
          : {}),
        suspect: ds.health.suspect,
        ...(hint ? { hint } : {}),
        manual: ds.manual,
        ownIps: [...this.ownIps],
      },
      settings,
      peers,
      transfers,
      prompts: [...this.prompts.values()].map((p) => ({ ...p.view, items: p.view.items.map((i) => ({ ...i })) })),
      queued: this.queued,
      connecting: [...this.banners.values()].map((b) => ({ ...b.view })),
      history,
      warnings: [...this.warnings.values()].map((w) => ({ ...w })),
    };
    return snap;
  }

  private safeSettings(): EngineSettings {
    try {
      const s = this.settings.get();
      return { discoverable: s.discoverable !== false, saveLocation: typeof s.saveLocation === 'string' ? s.saveLocation : '' };
    } catch {
      return { discoverable: true, saveLocation: '' };
    }
  }

  private buildPeers(ds: DiscoverySnapshot, selfId: string | undefined): PeerView[] {
    const pins = this.pins;
    const list = ds.peers.filter((p) => p.id !== selfId);
    const fp = fingerprintsNeeded(list.map((p) => ({ id: p.id, name: p.name })));
    const activeByPeer = new Map<string, string>();
    for (const s of this.sends.values()) activeByPeer.set(s.peerId, s.id);
    const out: PeerView[] = list.map((p) => {
      const name = sanitizeDisplayText(p.name, this.limits.text.nameMaxChars);
      const b = pins?.badges({ id: p.id, name: p.name, host: p.host, editor: p.editor });
      const v: PeerView = {
        id: p.id,
        name,
        label: displayLabel(name, p.id, fp.has(p.id)),
        fingerprint: shortFingerprint(p.id),
        host: sanitizeDisplayText(p.host, this.limits.text.hostMaxChars),
        editor: sanitizeDisplayText(p.editor, this.limits.text.editorMaxChars),
        os: sanitizeDisplayText(p.os, this.limits.text.osMaxChars),
        trust: b?.status ?? 'new',
        addedByIp: p.addedByIp,
        // Dimming waits until the latest query round has settled (replies are still arriving before that).
        stale: p.stale && ds.roundSettled,
      };
      if (b?.badge) v.badge = b.badge;
      if (b?.note) v.note = b.note;
      const t = activeByPeer.get(p.id);
      if (t) v.transferId = t;
      return v;
    });
    out.sort((a, b) => a.name.localeCompare(b.name) || (a.id < b.id ? -1 : 1));
    return out;
  }

  // =========================================================================================
  // Events
  // =========================================================================================

  onEvent(listener: (e: EngineEvent) => void): Disposable {
    this.listeners.add(listener);
    return { dispose: () => void this.listeners.delete(listener) };
  }

  private emit(e: EngineEvent): void {
    for (const l of [...this.listeners]) {
      try {
        l(e);
      } catch (ex) {
        this.log('warn', 'event listener threw', ex);
      }
    }
  }

  private notice(n: Notice): void {
    this.emit({ type: 'notice', notice: n });
  }

  /**
   * A standing warning: kept in the snapshot (so a window that attaches later still sees it) and announced
   * once as a notice. Dismissed ones stay quiet until the message changes. Held in memory only.
   */
  private raiseWarning(code: NoticeWarning, message: string): void {
    if (this.dismissed.has(`${code}:${message}`)) return;
    const had = this.warnings.get(code);
    if (had && had.message === message) return;
    this.warnings.set(code, { code, message, at: this.scheduler.now() });
    const windowId = this.windows.target();
    this.notice({ kind: 'warning', code, message, ...(windowId !== undefined ? { windowId } : {}) });
    this.markDirty();
  }

  private clearWarning(code: NoticeWarning): void {
    if (this.warnings.delete(code)) this.markDirty();
  }

  /** @internal */
  dismissWarningFor(code: NoticeWarning): CommandResult {
    const w = this.warnings.get(code);
    if (!w) return err('not-found', 'That warning is already gone.');
    this.dismissed.add(`${code}:${w.message}`);
    this.warnings.delete(code);
    this.markDirty();
    return ok();
  }

  /** Coalesce changes: leading edge at once (microtask), then at most one trailing one-shot timer per window. */
  private markDirty(): void {
    if (this.dirty || this.phase === 'stopped') return;
    this.dirty = true;
    if (this.flushTimer) return;
    const wait = this.limits.engine.stateThrottleMs - (this.scheduler.monotonic() - this.lastFlushAt);
    if (wait <= 0) {
      queueMicrotask(() => this.flush());
    } else {
      this.flushTimer = this.scheduler.timeout(wait, () => {
        this.flushTimer = undefined;
        this.flush();
      });
    }
  }

  private flush(): void {
    if (!this.dirty || this.phase === 'stopped' || this.flushTimer) return;
    this.dirty = false;
    this.lastFlushAt = this.scheduler.monotonic();
    this.rev++;
    this.emit({ type: 'state', snapshot: this.buildSnapshot() });
  }

  /** Emit the pending snapshot now (tests and shutdown paths). */
  flushNow(): void {
    if (this.flushTimer) {
      this.flushTimer.cancel();
      this.flushTimer = undefined;
    }
    this.flush();
  }

  private log(level: 'debug' | 'info' | 'warn', message: string, error?: unknown): void {
    try {
      this.logFn(level, message, error);
    } catch {
      /* a logger must never break the engine */
    }
  }

  /** @internal diagnostics for tests. */
  debug(): { sends: number; prompts: number; receives: number; windows: number; online: boolean; serverPort: number | undefined; discoveryPort: number; pinned: number } {
    return {
      sends: this.sends.size,
      prompts: this.prompts.size,
      receives: this.receives.size,
      windows: this.windows.size,
      online: this.online,
      serverPort: this.server?.port,
      discoveryPort: this.discovery.port,
      pinned: this.pins?.size ?? 0,
    };
  }

  /** @internal tests: the identity once ready. */
  get identity(): Identity | undefined {
    return this.keystore.identity;
  }

  /** @internal tests: the TCP port of the current server. */
  get tcpPort(): number | undefined {
    return this.server?.port;
  }
}

// ---------------------------------------------------------------------------------------------
// Per-window handle
// ---------------------------------------------------------------------------------------------

class EngineWindow implements EngineApi {
  private disposed = false;
  private readonly subs = new Set<Disposable>();

  constructor(
    private readonly engine: Engine,
    readonly windowId: string,
  ) {}

  private gone(): { ok: false; code: ErrorCode; error: string } {
    return err('unavailable', 'This window is no longer attached to OpenFile.');
  }

  getSnapshot(): EngineSnapshot {
    return this.engine.getSnapshot();
  }

  onEvent(listener: (event: EngineEvent) => void): Disposable {
    const d = this.engine.onEvent(listener);
    const wrapped: Disposable = {
      dispose: () => {
        d.dispose();
        this.subs.delete(wrapped);
      },
    };
    this.subs.add(wrapped);
    return wrapped;
  }

  setPanelVisible(visible: boolean, focused: boolean): void {
    if (!this.disposed) this.engine.setPanelVisibleFor(this.windowId, !!visible, !!focused);
  }

  onFocus(): void {
    if (!this.disposed) this.engine.focusFor(this.windowId);
  }

  refresh(): Promise<void> {
    return this.disposed ? Promise.resolve() : this.engine.refreshFor(this.windowId);
  }

  async setName(name: string): Promise<CommandResult> {
    return this.disposed ? this.gone() : this.engine.setName(name);
  }
  async setDiscoverable(d: boolean): Promise<CommandResult> {
    return this.disposed ? this.gone() : this.engine.setDiscoverable(d);
  }
  async connectByIp(text: string): Promise<ConnectByIpResult> {
    return this.disposed ? this.gone() : this.engine.connectByIp(text);
  }
  async forgetDevice(id: string): Promise<CommandResult> {
    return this.disposed ? this.gone() : this.engine.forgetDevice(id);
  }
  async clearHistory(): Promise<CommandResult> {
    return this.disposed ? this.gone() : this.engine.clearHistory();
  }
  async retry(): Promise<CommandResult> {
    return this.disposed ? this.gone() : this.engine.retry();
  }
  async dismissWarning(code: NoticeWarning): Promise<CommandResult> {
    return this.disposed ? this.gone() : this.engine.dismissWarningFor(code);
  }
  async scanPaths(paths: string[]): Promise<ScanResult> {
    return this.disposed ? this.gone() : this.engine.scanFor(this.windowId, paths);
  }
  async send(peerId: string, source: SendSource): Promise<SendStartResult> {
    return this.disposed ? this.gone() : this.engine.sendFor(this.windowId, peerId, source);
  }
  async confirmCode(transferId: string, matches: boolean): Promise<CommandResult> {
    return this.disposed ? this.gone() : this.engine.confirmFor(this.windowId, transferId, matches);
  }
  async cancelTransfer(transferId: string): Promise<CommandResult> {
    return this.disposed ? this.gone() : this.engine.cancelFor(this.windowId, transferId);
  }
  async answerPrompt(promptId: string, answer: PromptAnswer): Promise<CommandResult> {
    return this.disposed ? this.gone() : this.engine.answerFor(this.windowId, promptId, answer);
  }
  async resolveHistoryPath(historyId: string, action: 'reveal' | 'open', index?: number): Promise<PathResult> {
    return this.disposed ? this.gone() : this.engine.resolveHistoryPath(historyId, action, index);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const s of [...this.subs]) s.dispose();
    this.engine.detachWindow(this.windowId);
  }
}
