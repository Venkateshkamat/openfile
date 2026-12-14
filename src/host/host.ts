// The extension host's wiring (spec §3, §8): hub + engine controller lifecycle, the secrets adapter, the settings
// source, the panel, notifications, status bar and commands. `activate()` registers everything synchronously and
// starts the (slow) election in the background; nothing here blocks activation (spec §2.5).

import { createHash, randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import { Engine, placeholderSnapshot, type EngineApi, type EngineEvent, type EngineSettings, type EngineSnapshot, type Notice } from '../core/engine';
import { EngineController } from '../core/rpc/controller';
import type { Limits } from '../core/limits';
import { editorLabel } from '../core/platform';
import { RealScheduler } from '../core/scheduler';
import { createHub, type HubHandle } from '../hub';
import { Actions } from './actions';
import { COMMANDS, registerCommands, type CommandHost } from './commands';
import { Notifications, type NotificationHost } from './notifications';
import { PanelProvider, VIEW_ID, type PanelHost } from './panel';
import { PullServicer } from './pull';
import { DiskStaging } from './staging';
import { StatusBars } from './statusbar';
import { discoveryLimits, isTestMode } from './testmode';
import { registerTestHooks } from './testhooks';
import { createHostUi, platform } from './ui';

export class Host implements PanelHost, NotificationHost, CommandHost {
  readonly windowId = randomBytes(16).toString('hex');
  readonly testMode: boolean;
  readonly actions: Actions;
  readonly pull: PullServicer;
  readonly staging: DiskStaging;
  readonly panel: PanelProvider;
  readonly notifications: Notifications;
  readonly statusBars: StatusBars;
  readonly log: vscode.LogOutputChannel;

  hub: HubHandle | undefined;
  controller: EngineController | undefined;

  private readonly limits: Limits;
  private readonly scheduler = new RealScheduler();
  private readonly disposables: vscode.Disposable[] = [];
  private readonly listeners = new Set<(e: EngineEvent) => void>();
  private panelIsVisible = false;
  private focused = vscode.window.state.focused;
  private pendingEditName = false;
  private overrideSettings: Partial<EngineSettings> | undefined;
  private disposed = false;
  private disposing: Promise<void> | undefined;
  private booted: Promise<void> = Promise.resolve();
  private readonly warnedHub = new Set<string>();
  private lastProgress = new Map<string, { bytes: number; totalBytes: number }>();

  constructor(private readonly context: vscode.ExtensionContext) {
    this.testMode = isTestMode();
    this.limits = discoveryLimits();
    this.log = vscode.window.createOutputChannel('OpenFile', { log: true });
    this.statusBars = new StatusBars(this.windowId, COMMANDS.open);
    this.staging = new DiskStaging({ scanPaths: (p) => this.engine()?.scanPaths(p) ?? Promise.resolve({ ok: false as const, code: 'unavailable' as const, error: 'OpenFile is still starting. Try again in a moment.' }) }, this.limits);
    this.pull = new PullServicer({ scheduler: this.scheduler, post: (m) => this.panel.post(m), limits: this.limits, log: (m) => this.log.debug(m) });
    this.actions = new Actions({
      engine: () => this.engine(),
      ui: createHostUi(),
      staging: this.staging,
      pull: this.pull,
      post: (m) => void this.panel.post(m),
      log: (m) => this.log.warn(m),
    });
    this.panel = new PanelProvider(context.extensionUri, this);
    this.notifications = new Notifications(this);
  }

  // ---- lifecycle -------------------------------------------------------------------------------------

  /** Synchronous and cheap: registers contributions, then boots the engine in the background. */
  activate(): void {
    const ctx = this.context;
    this.disposables.push(
      this.log,
      this.statusBars,
      this.panel,
      vscode.window.registerWebviewViewProvider(VIEW_ID, this.panel, { webviewOptions: { retainContextWhenHidden: true } }),
      ...registerCommands(this),
      vscode.window.onDidChangeWindowState((e) => this.onWindowState(e.focused)),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (!e.affectsConfiguration('openfile')) return;
        this.overrideSettings = undefined;
        this.controller?.engine?.settingsChanged();
      }),
    );
    if (this.testMode) this.disposables.push(...registerTestHooks(this));
    ctx.subscriptions.push({ dispose: () => void this.dispose() });
    this.booted = this.boot().catch((e) => this.log.error(`OpenFile could not start: ${String(e)}`));
  }

  /** Resolves when the hub election and the controller are up (tests). */
  whenBooted(): Promise<void> {
    return this.booted;
  }

  private async boot(): Promise<void> {
    const ctx = this.context;
    const seedSource = ctx.storageUri?.fsPath ?? vscode.env.sessionId;
    const { hub, ready } = createHub({
      appName: vscode.env.appName,
      globalStoragePath: ctx.globalStorageUri.fsPath,
      standaloneSeed: createHash('sha256').update(seedSource).digest('hex'),
      limits: this.limits,
      scheduler: this.scheduler,
      log: (m) => this.log.debug(`hub: ${m}`),
    });
    this.hub = hub;
    if (this.disposed) {
      await hub.dispose();
      return;
    }
    this.disposables.push(
      hub.onWarning((w) => {
        if (this.warnedHub.has(w.kind)) return;
        this.warnedHub.add(w.kind);
        this.log.warn(`hub warning (${w.kind}): ${w.message}`);
        if (w.kind !== 'standalone') void vscode.window.showWarningMessage(w.message);
      }),
    );
    await ready;
    if (this.disposed) return;

    const secrets = { get: (k: string): Promise<string | undefined> => Promise.resolve(ctx.secrets.get(k)), store: (k: string, v: string): Promise<void> => Promise.resolve(ctx.secrets.store(k, v)) };
    const controller = new EngineController({
      hub,
      globalStoragePath: ctx.globalStorageUri.fsPath,
      windowId: this.windowId,
      limits: this.limits,
      log: (m) => this.log.debug(`controller: ${m}`),
      createEngine: (c) =>
        new Engine({
          hubId: c.hubId,
          storageDir: c.storageDir,
          link: c.link,
          initialName: c.initialName,
          scheduler: this.scheduler,
          secrets,
          settings: { get: () => this.readSettings(), write: (p) => this.writeSettings(p) },
          editor: editorLabel(vscode.env.appName),
          limits: this.limits,
          log: (level, message, error) => {
            const text = error === undefined ? message : `${message}: ${String(error)}`;
            if (level === 'warn') this.log.warn(text);
            else if (level === 'info') this.log.info(text);
            else this.log.debug(text);
          },
        }),
    });
    this.controller = controller;
    controller.onEvent((e) => this.dispatch(e));
    controller.start();
    controller.setPanelVisible(this.panelIsVisible, this.focused);
    if (this.focused) controller.onFocus();
    // Whatever the panel showed while we were electing is replaced by the real snapshot now.
    this.panel.onEvent({ type: 'state', snapshot: controller.getSnapshot() });
  }

  dispose(): Promise<void> {
    return (this.disposing ??= this.doDispose());
  }

  private async doDispose(): Promise<void> {
    this.disposed = true;
    this.actions.reset();
    for (const d of this.disposables.splice(0)) {
      try {
        d.dispose();
      } catch {
        /* keep going */
      }
    }
    try {
      await this.controller?.stop();
    } finally {
      await this.hub?.dispose().catch(() => undefined);
    }
  }

  // ---- settings (spec §3.5) ----------------------------------------------------------------------------

  private readSettings(): EngineSettings {
    const cfg = vscode.workspace.getConfiguration('openfile');
    const d = cfg.get<unknown>('discoverable', true);
    const s = cfg.get<unknown>('saveLocation', '');
    const base: EngineSettings = { discoverable: typeof d === 'boolean' ? d : true, saveLocation: typeof s === 'string' ? s : '' };
    return { ...base, ...this.overrideSettings };
  }

  private async writeSettings(patch: Partial<EngineSettings>): Promise<void> {
    const cfg = vscode.workspace.getConfiguration('openfile');
    // Until the change event arrives, reads see the new value even if the configuration cache lags.
    this.overrideSettings = { ...this.overrideSettings, ...patch };
    if (patch.discoverable !== undefined) await cfg.update('discoverable', patch.discoverable, vscode.ConfigurationTarget.Global);
    if (patch.saveLocation !== undefined) await cfg.update('saveLocation', patch.saveLocation, vscode.ConfigurationTarget.Global);
  }

  // ---- events --------------------------------------------------------------------------------------------

  private dispatch(e: EngineEvent): void {
    if (this.disposed) return;
    if (e.type === 'progress') this.lastProgress.set(e.transferId, { bytes: e.bytes, totalBytes: e.totalBytes });
    if (e.type === 'state') {
      const live = new Set(e.snapshot.transfers.map((t) => t.id));
      for (const id of [...this.lastProgress.keys()]) if (!live.has(id)) this.lastProgress.delete(id);
      this.actions.onSnapshot(e.snapshot);
    }
    this.panel.onEvent(e);
    this.statusBars.onEvent(e);
    this.notifications.onEvent(e);
    for (const l of [...this.listeners]) {
      try {
        l(e);
      } catch (ex) {
        this.log.warn(`listener failed: ${String(ex)}`);
      }
    }
  }

  onEvent(listener: (e: EngineEvent) => void): vscode.Disposable {
    this.listeners.add(listener);
    return { dispose: () => void this.listeners.delete(listener) };
  }

  // ---- focus / visibility ---------------------------------------------------------------------------

  private onWindowState(focused: boolean): void {
    this.focused = focused;
    this.controller?.setPanelVisible(this.panelIsVisible, focused);
    if (focused) this.controller?.onFocus();
  }

  onPanelVisible(visible: boolean): void {
    if (this.panelIsVisible === visible) return;
    this.panelIsVisible = visible;
    this.controller?.setPanelVisible(visible, this.focused);
  }

  /** Test hook: pretend the panel is visible / the window focused without touching the real UI. */
  simulateVisibility(visible: boolean, focused: boolean): void {
    this.panelIsVisible = visible;
    this.focused = focused;
    this.controller?.setPanelVisible(visible, focused);
    if (focused) this.controller?.onFocus();
  }

  panelVisible(): boolean {
    return this.panelIsVisible;
  }

  runsEngine(): boolean {
    return this.controller?.engine !== undefined;
  }

  windowFocused(): boolean {
    return this.focused;
  }

  // ---- accessors for the shared interfaces ------------------------------------------------------------

  engine(): EngineApi | undefined {
    return this.controller;
  }

  snapshot(): EngineSnapshot {
    if (this.controller) return this.controller.getSnapshot();
    return placeholderSnapshot({ role: 'client', hubId: this.hub?.hubId ?? '', status: 'connecting', coordinationProblem: false }, 0, this.limits);
  }

  async openPanel(): Promise<void> {
    await vscode.commands.executeCommand(`${VIEW_ID}.focus`);
  }

  async editName(): Promise<void> {
    const ready = this.panel.resolved;
    if (!ready) this.pendingEditName = true;
    await this.openPanel();
    if (ready) this.panel.post({ type: 'edit-name' });
  }

  logWarn(message: string): void {
    this.log.warn(message);
  }

  takePendingEditName(): boolean {
    const p = this.pendingEditName;
    this.pendingEditName = false;
    return p;
  }

  async openSettings(): Promise<void> {
    await vscode.commands.executeCommand('workbench.action.openSettings', 'openfile');
  }

  async reveal(path: string): Promise<void> {
    await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(path));
  }

  async open(path: string): Promise<void> {
    await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(path));
  }

  sendOutcome(n: Extract<Notice, { kind: 'transfer-result' }>): void {
    this.panel.post({ type: 'outcome', direction: n.direction, ok: n.ok, status: n.status, transferId: n.transferId, peerId: n.peerId, message: n.message });
  }

  transferEnded(transferId: string): void {
    this.actions.transferEnded(transferId);
  }
}
