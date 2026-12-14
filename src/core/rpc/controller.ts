// EngineController: binds one editor window to the hub (spec §3.2 roles) and exposes ONE stable
// `EngineApi` whatever the role, so the UI layer never cares:
//
//   leader      an Engine lives here; this window uses its handle directly (no loopback peer) and an
//               RpcServer serves every client window over the hub;
//   client      a RemoteEngine proxy talks to the leader's engine;
//   standalone  an Engine of its own (window-unique hubId => its own key, its own storage dir), no RPC;
//   electing    no backing yet: a placeholder snapshot with link.status 'connecting'.
//
// Role changes (leader <-> client <-> standalone, hubId changes) tear the old backing down and build the
// new one, strictly in order: the old engine is fully stopped (bye sent, server closed, state flushed)
// before the next one starts, so two engines never share a key, a port or state.json at once.

import fsp from 'node:fs/promises';
import path from 'node:path';
import type { HubHandle, RoleChange } from '../../hub/election';
import type { Disposable as HubDisposable } from '../../hub/ipc';
import type { Engine } from '../engine/engine';
import type {
  CommandResult,
  ConnectByIpResult,
  Disposable,
  EngineApi,
  EngineEvent,
  EngineSnapshot,
  ErrorCode,
  LinkRole,
  LinkView,
  NoticeWarning,
  PathResult,
  PromptAnswer,
  ScanResult,
  SendSource,
  SendStartResult,
} from '../engine/types';
import { DEFAULT_LIMITS, type Limits } from '../limits';
import { placeholderSnapshot } from '../engine/placeholder';
import { sanitizeDisplayText } from '../paths';
import { RemoteEngine } from './client';
import { RpcServer } from './server';

export interface CreateEngineContext {
  role: 'leader' | 'standalone';
  /** Effective hub id (standalone: window-unique). Pass it as EngineOptions.hubId. */
  hubId: string;
  /** Pass as EngineOptions.storageDir: the globalStorage dir for a leader, a private sub-directory for a standalone window. */
  storageDir: string;
  /** Pass as EngineOptions.initialName. */
  initialName?: () => Promise<string | null>;
  /** Pass as EngineOptions.link. */
  link: LinkView;
}

export interface ControllerOptions {
  hub: HubHandle;
  /** context.globalStorageUri.fsPath (the same path the hub was started with). */
  globalStoragePath: string;
  /** This window's id: unique per window, [A-Za-z0-9_-]{8,64}. */
  windowId: string;
  /** Build the engine for a leader / standalone role. The constructor must do no I/O (start() does). */
  createEngine(ctx: CreateEngineContext): Engine;
  limits?: Limits;
  log?: (message: string) => void;
}

/**
 * Where a standalone window keeps its own state and key file.
 * NOTE: standalone directories (and their keys) accumulate, one per window-unique hub id. The standalone seed is
 * stable per workspace (hub.standaloneSeed), so the growth is bounded by the number of workspaces, and nothing
 * here deletes them: a profile that was once standalone keeps the same identity when it runs standalone again.
 */
export function engineStorageDir(globalStoragePath: string, role: 'leader' | 'standalone', hubId: string): string {
  return role === 'leader' ? globalStoragePath : path.join(globalStoragePath, 'standalone', hubId);
}

/** Read-only: the leader's display name, to seed a standalone window. Never writes. */
export async function readBaseName(globalStoragePath: string): Promise<string | null> {
  try {
    const parsed: unknown = JSON.parse(await fsp.readFile(path.join(globalStoragePath, 'state.json'), 'utf8'));
    const name = (parsed as { name?: unknown } | null)?.name;
    if (typeof name !== 'string') return null;
    const n = sanitizeDisplayText(name, DEFAULT_LIMITS.text.nameMaxChars);
    return n === '' ? null : n;
  } catch {
    return null;
  }
}

interface Current {
  role: LinkRole;
  hubId: string;
  api: EngineApi;
  engine?: Engine;
  rpc?: RpcServer;
  remote?: RemoteEngine;
  fwd: Disposable;
}

const unavailable = (): { ok: false; code: ErrorCode; error: string } => ({
  ok: false,
  code: 'unavailable',
  error: "OpenFile isn't connected yet. Try again in a moment.",
});

export class EngineController implements EngineApi {
  readonly windowId: string;
  private readonly hub: HubHandle;
  private readonly opts: ControllerOptions;
  private readonly limits: Limits;
  private readonly log: (m: string) => void;
  private readonly listeners = new Set<(e: EngineEvent) => void>();
  private readonly subs: HubDisposable[] = [];
  private current: Current | undefined;
  private chain: Promise<void> = Promise.resolve();
  private panel = { visible: false, focused: false };
  private disposed = false;
  private rev = 0;
  private lastRole: LinkRole | 'electing' = 'electing';
  private lastHubId: string;

  constructor(opts: ControllerOptions) {
    this.opts = opts;
    this.hub = opts.hub;
    this.windowId = opts.windowId;
    this.limits = opts.limits ?? DEFAULT_LIMITS;
    this.log = opts.log ?? (() => undefined);
    this.lastHubId = opts.hub.hubId;
  }

  /** Attach to the hub. Call once, right after the hub's first election. */
  start(): void {
    this.subs.push(this.hub.onRole((e) => this.onRole(e)));
    this.subs.push(
      this.hub.onClient((peer) => {
        const rpc = this.current?.rpc;
        if (rpc && !this.disposed) rpc.attach(peer);
        else peer.close(); // not ready to serve it: it will re-elect and reconnect
      }),
    );
    this.apply(this.hub.role, this.hub.hubId);
  }

  /** The role currently backing this window ('electing' while there is none). */
  get role(): LinkRole | 'electing' {
    return this.current?.role ?? 'electing';
  }

  /** The engine, when this window is the leader or standalone (tests and the host's deactivate). */
  get engine(): Engine | undefined {
    return this.current?.engine;
  }

  get rpc(): RpcServer | undefined {
    return this.current?.rpc;
  }

  get remote(): RemoteEngine | undefined {
    return this.current?.remote;
  }

  /** Resolves when every queued role transition has finished. */
  settled(): Promise<void> {
    return this.chain;
  }

  // ---- role handling -------------------------------------------------------------------------------

  private onRole(e: RoleChange): void {
    if (this.disposed) return;
    this.apply(e.role, e.hubId);
  }

  private apply(role: RoleChange['role'], hubId: string): void {
    const prev = this.current;
    this.current = undefined;
    this.lastRole = role === 'electing' ? 'electing' : role;
    this.lastHubId = hubId;
    this.chain = this.chain.then(() => this.teardown(prev));

    let next: Current | undefined;
    if (role === 'leader' || role === 'standalone') {
      const storageDir = engineStorageDir(this.opts.globalStoragePath, role, hubId);
      const link: LinkView = { role, hubId, status: 'ok', coordinationProblem: role === 'standalone' };
      const engine = this.opts.createEngine({
        role,
        hubId,
        storageDir,
        link,
        ...(role === 'standalone' ? { initialName: () => readBaseName(this.opts.globalStoragePath) } : {}),
      });
      const rpc = role === 'leader' ? new RpcServer({ engine, limits: this.limits, log: this.log }) : undefined;
      const api = engine.window(this.windowId);
      next = { role, hubId, api, engine, rpc, fwd: { dispose: () => undefined } };
      this.chain = this.chain.then(() => engine.start()).catch((e) => this.log(`engine start failed: ${String(e)}`));
    } else if (role === 'client') {
      const link = this.hub.link;
      if (link) {
        const remote = new RemoteEngine({ link, windowId: this.windowId, hubId, limits: this.limits, log: this.log });
        next = { role: 'client', hubId, api: remote, remote, fwd: { dispose: () => undefined } };
        this.chain = this.chain
          .then(() => remote.connect())
          .catch((e) => {
            this.log(`could not reach the leader: ${String(e)}`);
            remote.setLinkStatus('lost');
          });
      }
    }
    if (next) {
      next.fwd = next.api.onEvent((ev) => this.emit(ev));
      this.current = next;
      next.api.setPanelVisible(this.panel.visible, this.panel.focused);
    }
    this.emit({ type: 'state', snapshot: this.getSnapshot() });
  }

  private async teardown(c: Current | undefined): Promise<void> {
    if (!c) return;
    c.remote?.abandon(); // idempotent: fails any transfer still open, while events are still forwarded
    c.fwd.dispose();
    c.api.dispose();
    c.rpc?.dispose();
    if (c.engine) {
      try {
        await c.engine.stop();
      } catch (e) {
        this.log(`stopping the engine failed: ${String(e)}`);
      }
    }
  }

  /** Stop everything this window owns (deactivate). Does NOT dispose the hub. */
  async stop(): Promise<void> {
    if (this.disposed) return this.chain;
    this.disposed = true;
    for (const s of this.subs.splice(0)) s.dispose();
    const prev = this.current;
    this.current = undefined;
    this.chain = this.chain.then(() => this.teardown(prev));
    await this.chain;
    this.listeners.clear();
  }

  // ---- EngineApi -------------------------------------------------------------------------------------

  private placeholder(): EngineSnapshot {
    const role: LinkRole = this.lastRole === 'electing' ? 'client' : this.lastRole;
    return placeholderSnapshot({ role, hubId: this.lastHubId, status: 'connecting', coordinationProblem: false }, this.rev, this.limits);
  }

  /**
   * The controller owns the revision counter: every state event it emits carries the next number, so `rev` only
   * ever grows, also when the engine behind it changes (client -> leader after a failover). A snapshot read
   * between events carries the revision of the last emitted one.
   */
  getSnapshot(): EngineSnapshot {
    return this.current ? { ...this.current.api.getSnapshot(), rev: this.rev } : this.placeholder();
  }

  onEvent(listener: (event: EngineEvent) => void): Disposable {
    this.listeners.add(listener);
    return { dispose: () => void this.listeners.delete(listener) };
  }

  private emit(e: EngineEvent): void {
    if (e.type === 'state') e = { type: 'state', snapshot: { ...e.snapshot, rev: ++this.rev } };
    for (const l of [...this.listeners]) {
      try {
        l(e);
      } catch (ex) {
        this.log(`event listener threw: ${String(ex)}`);
      }
    }
  }

  setPanelVisible(visible: boolean, focused: boolean): void {
    this.panel = { visible, focused };
    this.current?.api.setPanelVisible(visible, focused);
    if (visible) void this.hub.verify().catch(() => undefined);
  }

  onFocus(): void {
    this.current?.api.onFocus();
    // Doc'd hub use: verify() (leader) and retry() (standalone) on focus; both are cheap no-ops otherwise.
    void this.hub.verify().catch(() => undefined);
    void this.hub.retry().catch(() => undefined);
  }

  async refresh(): Promise<void> {
    await this.current?.api.refresh();
  }

  private async via<T>(fn: (api: EngineApi) => Promise<T>): Promise<T | { ok: false; code: ErrorCode; error: string }> {
    const c = this.current;
    if (!c) return unavailable();
    return fn(c.api);
  }

  setName(name: string): Promise<CommandResult> {
    return this.via((a) => a.setName(name));
  }
  setDiscoverable(d: boolean): Promise<CommandResult> {
    return this.via((a) => a.setDiscoverable(d));
  }
  connectByIp(text: string): Promise<ConnectByIpResult> {
    return this.via((a) => a.connectByIp(text));
  }
  forgetDevice(id: string): Promise<CommandResult> {
    return this.via((a) => a.forgetDevice(id));
  }
  clearHistory(): Promise<CommandResult> {
    return this.via((a) => a.clearHistory());
  }
  /** Retries the hub election (when standalone) and whatever else blocks the engine behind this window. */
  async retry(): Promise<CommandResult> {
    try {
      await this.hub.retry();
    } catch (e) {
      this.log(`retry failed: ${String(e)}`);
    }
    return this.via((a) => a.retry());
  }
  dismissWarning(code: NoticeWarning): Promise<CommandResult> {
    return this.via((a) => a.dismissWarning(code));
  }
  scanPaths(paths: string[]): Promise<ScanResult> {
    return this.via((a) => a.scanPaths(paths));
  }
  send(peerId: string, source: SendSource): Promise<SendStartResult> {
    return this.via((a) => a.send(peerId, source));
  }
  confirmCode(transferId: string, matches: boolean): Promise<CommandResult> {
    return this.via((a) => a.confirmCode(transferId, matches));
  }
  cancelTransfer(transferId: string): Promise<CommandResult> {
    return this.via((a) => a.cancelTransfer(transferId));
  }
  answerPrompt(promptId: string, answer: PromptAnswer): Promise<CommandResult> {
    return this.via((a) => a.answerPrompt(promptId, answer));
  }
  resolveHistoryPath(historyId: string, action: 'reveal' | 'open', index?: number): Promise<PathResult> {
    return this.via((a) => a.resolveHistoryPath(historyId, action, index));
  }

  /** Same as stop(); the EngineApi contract wants a synchronous dispose. */
  dispose(): void {
    void this.stop();
  }
}
