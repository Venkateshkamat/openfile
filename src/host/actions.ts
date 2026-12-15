// Webview requests -> engine / host calls (spec §8). Everything the webview asks for lands here AFTER
// parseWebviewMessage validated it; nothing in a request is ever a filesystem path. vscode-free: the dialogs
// and reveal/open go through the injected HostUi, so this is unit-tested with fakes.

import type { EngineApi, EngineSnapshot, SendSource } from '../core/engine/types';
import type { PullServicer } from './pull';
import type { HostMessage, Request, ResultData, StagedDiskView } from './protocol';
import type { DiskStaging } from './staging';

export interface HostUi {
  /** The open dialog (files + folders). Resolves with absolute local paths, or undefined when cancelled / refused. */
  chooseFiles(): Promise<string[] | undefined>;
  reveal(path: string): Promise<void>;
  open(path: string): Promise<void>;
  openSettings(): Promise<void>;
}

export interface ActionsDeps {
  engine(): EngineApi | undefined;
  ui: HostUi;
  staging: DiskStaging;
  pull: PullServicer;
  post(msg: HostMessage): void;
  log?(message: string): void;
}

export type ActionResult = { ok: true; data?: ResultData } | { ok: false; error: string };

export const STARTING = 'OpenFile is still starting. Try again in a moment.';

export class Actions {
  private readonly deps: ActionsDeps;
  /** transferId -> the dropped selection feeding it. */
  private readonly sources = new Map<string, { srcId: number; seen: boolean }>();

  constructor(deps: ActionsDeps) {
    this.deps = deps;
  }

  async handle(req: Request): Promise<ActionResult> {
    const engine = this.deps.engine();
    try {
      switch (req.type) {
        case 'choose-files':
          return await this.chooseFiles();
        case 'remove-staged':
          return this.staged(await this.deps.staging.remove(req.index));
        case 'clear-staged':
          return this.staged(this.deps.staging.clear());
        case 'open-settings':
          await this.deps.ui.openSettings();
          return { ok: true };
        default:
          break;
      }
      if (!engine) return { ok: false, error: STARTING };

      switch (req.type) {
        case 'set-name':
          return plain(await engine.setName(req.name));
        case 'set-discoverable':
          return plain(await engine.setDiscoverable(req.on));
        case 'retry':
          return plain(await engine.retry());
        case 'refresh':
          await engine.refresh();
          return { ok: true };
        case 'dismiss-warning':
          return plain(await engine.dismissWarning(req.code));
        case 'forget-device':
          return plain(await engine.forgetDevice(req.deviceId));
        case 'clear-history':
          return plain(await engine.clearHistory());
        case 'connect-ip': {
          const r = await engine.connectByIp(req.text);
          return r.ok ? { ok: true, data: { ip: r.ip, port: r.port } } : { ok: false, error: r.error };
        }
        case 'confirm-code':
          return plain(await engine.confirmCode(req.transferId, req.matches));
        case 'cancel-transfer':
          return plain(await engine.cancelTransfer(req.transferId));
        case 'answer-prompt':
          return plain(await engine.answerPrompt(req.promptId, req.answer));
        case 'history-action':
          return await this.historyAction(engine, req.historyId, req.action);
        case 'send':
          return await this.send(engine, req);
        default:
          return { ok: false, error: 'Unknown request.' };
      }
    } catch (e) {
      this.deps.log?.(`request ${req.type} failed: ${String(e)}`);
      return { ok: false, error: 'Something went wrong. Please try again.' };
    }
  }

  private staged(r: { ok: true; view: StagedDiskView | null } | { ok: false; error: string }): ActionResult {
    if (!r.ok) return { ok: false, error: r.error };
    this.deps.post({ type: 'staged', staged: r.view });
    return { ok: true, data: { staged: r.view } };
  }

  private async chooseFiles(): Promise<ActionResult> {
    const paths = await this.deps.ui.chooseFiles();
    if (!paths || paths.length === 0) return { ok: true, data: { cancelled: true } };
    if (!this.deps.engine()) return { ok: false, error: STARTING };
    return this.staged(await this.deps.staging.add(paths));
  }

  private async historyAction(engine: EngineApi, historyId: string, action: 'reveal' | 'open'): Promise<ActionResult> {
    const r = await engine.resolveHistoryPath(historyId, action);
    if (!r.ok) return { ok: false, error: r.error };
    if (action === 'open') {
      if (!r.isFile) return { ok: false, error: 'Only a single file can be opened.' };
      await this.deps.ui.open(r.path);
    } else {
      await this.deps.ui.reveal(r.path);
    }
    return { ok: true };
  }

  private async send(engine: EngineApi, req: Extract<Request, { type: 'send' }>): Promise<ActionResult> {
    if (req.source.kind === 'disk') {
      const paths = [...this.deps.staging.stagedPaths];
      if (paths.length === 0) return { ok: false, error: 'Choose files first.' };
      const r = await engine.send(req.peerId, { kind: 'paths', paths });
      if (!r.ok) return { ok: false, error: r.error };
      this.staged(this.deps.staging.clear());
      return { ok: true, data: { transferId: r.transferId } };
    }
    const { srcId, items } = req.source;
    const source: SendSource = { kind: 'pulled', items: items.map((i) => ({ segments: i.segments, kind: i.kind, size: i.size })), pull: this.deps.pull.pullFn(srcId) };
    const r = await engine.send(req.peerId, source);
    if (!r.ok) {
      this.deps.pull.closeSource(srcId);
      return { ok: false, error: r.error };
    }
    this.sources.set(r.transferId, { srcId, seen: false });
    return { ok: true, data: { transferId: r.transferId } };
  }

  /** A transfer finished (a `transfer-result` notice for this window): its dropped selection can go. */
  transferEnded(transferId: string): void {
    const s = this.sources.get(transferId);
    if (!s) return;
    this.sources.delete(transferId);
    this.deps.pull.closeSource(s.srcId);
  }

  /** Backstop: a tracked transfer that was in the snapshot and no longer is (leader lost, window re-attached). */
  onSnapshot(snap: EngineSnapshot): void {
    if (this.sources.size === 0) return;
    const live = new Set(snap.transfers.map((t) => t.id));
    for (const [id, s] of [...this.sources]) {
      if (live.has(id)) s.seen = true;
      else if (s.seen) this.transferEnded(id);
    }
  }

  /** The webview went away: nothing it held can be read any more. */
  reset(): void {
    this.sources.clear();
    this.deps.staging.clear(); // the host-held disk selection belonged to the document that is gone
    this.deps.pull.closeAll();
  }

  get trackedSources(): number {
    return this.sources.size;
  }
}

function plain(r: { ok: true } | { ok: false; error: string }): ActionResult {
  return r.ok ? { ok: true } : { ok: false, error: r.error };
}
