// The sidebar webview view (spec §8). Retained when hidden (dropped files are served from it, spec §3.7),
// strict CSP with a nonce, resources limited to dist/media. Every inbound message goes through
// parseWebviewMessage before anything acts on it.

import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import type { EngineEvent, EngineSnapshot } from '../core/engine/types';
import { RealScheduler, type Scheduler } from '../core/scheduler';
import type { Actions } from './actions';
import { SnapshotForwarder } from './forwarder';
import { buildHtml, nonceFromBytes } from './html';
import { parseWebviewMessage, type HostMessage, type TestClickTarget, type TestDropFile } from './protocol';
import type { PullServicer } from './pull';
import { platform } from './ui';

export const VIEW_ID = 'openfile.panel';

export interface PanelHost {
  readonly windowId: string;
  readonly testMode: boolean;
  snapshot(): EngineSnapshot;
  readonly actions: Actions;
  readonly pull: PullServicer;
  /** The view became visible / hidden (also called once at resolve). */
  onPanelVisible(visible: boolean): void;
  /** A name-field focus was requested before the webview was ready: true once, then false. */
  takePendingEditName(): boolean;
  logWarn(message: string): void;
}

interface TestWaiter {
  resolve(v: unknown): void;
  reject(e: Error): void;
  timer: { cancel(): void };
}

export class PanelProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  private view: vscode.WebviewView | undefined;
  private forwarder: SnapshotForwarder | undefined;
  private readonly scheduler: Scheduler = new RealScheduler();
  private readonly subs: vscode.Disposable[] = [];
  private nextTestReq = 1;
  private readonly waiters = new Map<number, TestWaiter>();
  private readonly resolvedListeners = new Set<() => void>();
  private resolveCount = 0;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly host: PanelHost,
  ) {}

  get visible(): boolean {
    return this.view?.visible ?? false;
  }

  get resolved(): boolean {
    return this.view !== undefined;
  }

  get resolvedCount(): number {
    return this.resolveCount;
  }

  /** Deliver a message to the webview. Returns false when there is no webview to receive it. */
  post(msg: HostMessage): boolean {
    const v = this.view;
    if (!v) return false;
    try {
      void Promise.resolve(v.webview.postMessage(msg)).then(undefined, () => undefined);
    } catch {
      return false; // the webview was disposed under us
    }
    return true;
  }

  /** Engine events for the forwarder (state + progress only; notices go to the notification layer). */
  onEvent(e: EngineEvent): void {
    this.forwarder?.onEvent(e);
  }

  /** Make the webview show the newest snapshot now (test hook, before asking it what it renders). */
  flush(): void {
    this.forwarder?.onEvent({ type: 'state', snapshot: this.host.snapshot() });
    this.forwarder?.flush();
  }

  setVisible(visible: boolean): void {
    this.post({ type: 'visibility', visible });
    this.forwarder?.setVisible(visible);
  }

  /** Resolves when a webview exists (revealing it is the caller's job). */
  whenResolved(timeoutMs = 15_000): Promise<void> {
    if (this.view) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const t = this.scheduler.timeout(timeoutMs, () => {
        this.resolvedListeners.delete(l);
        reject(new Error('The OpenFile panel did not open.'));
      });
      const l = (): void => {
        t.cancel();
        this.resolvedListeners.delete(l);
        resolve();
      };
      this.resolvedListeners.add(l);
    });
  }

  /** Test mode: ask the webview to describe what it renders. */
  requestTestSnapshot(timeoutMs = 10_000): Promise<unknown> {
    return this.testRequest((reqId) => ({ type: 'test-snapshot', reqId }), timeoutMs);
  }

  requestTestDrop(files: TestDropFile[], timeoutMs = 20_000): Promise<unknown> {
    return this.testRequest((reqId) => ({ type: 'test-drop', reqId, files }), timeoutMs);
  }

  requestTestClick(target: TestClickTarget, timeoutMs = 10_000): Promise<unknown> {
    return this.testRequest((reqId) => ({ type: 'test-click', reqId, target }), timeoutMs);
  }

  private testRequest(make: (reqId: number) => HostMessage, timeoutMs: number): Promise<unknown> {
    if (!this.view) return Promise.reject(new Error('The OpenFile panel is not open.'));
    const reqId = this.nextTestReq++;
    return new Promise<unknown>((resolve, reject) => {
      const timer = this.scheduler.timeout(timeoutMs, () => {
        this.waiters.delete(reqId);
        reject(new Error('The panel did not answer in time.'));
      });
      this.waiters.set(reqId, { resolve, reject, timer });
      if (!this.post(make(reqId))) {
        timer.cancel();
        this.waiters.delete(reqId);
        reject(new Error('The OpenFile panel is not open.'));
      }
    });
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    // A second resolve means the previous webview was disposed: start clean.
    this.teardownView();
    this.view = view;
    this.resolveCount++;
    const mediaRoot = vscode.Uri.joinPath(this.extensionUri, 'dist', 'media');
    view.webview.options = { enableScripts: true, localResourceRoots: [mediaRoot] };
    const nonce = nonceFromBytes(randomBytes(24));
    view.webview.html = buildHtml({
      cspSource: view.webview.cspSource,
      nonce,
      scriptUri: view.webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'panel.js')).toString(),
      styleUri: view.webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'panel.css')).toString(),
    });
    this.forwarder = new SnapshotForwarder({ scheduler: this.scheduler, post: (m) => void this.post(m) });
    this.subs.push(
      view.webview.onDidReceiveMessage((raw: unknown) => this.onMessage(raw)),
      view.onDidChangeVisibility(() => {
        this.setVisible(view.visible);
        this.host.onPanelVisible(view.visible);
      }),
      view.onDidDispose(() => {
        if (this.view === view) this.teardownView();
        this.host.onPanelVisible(false);
      }),
    );
    for (const l of [...this.resolvedListeners]) l();
    this.host.onPanelVisible(view.visible);
  }

  private teardownView(): void {
    for (const s of this.subs.splice(0)) s.dispose();
    this.forwarder?.dispose();
    this.forwarder = undefined;
    this.view = undefined;
    this.host.actions.reset();
    for (const [id, w] of [...this.waiters]) {
      w.timer.cancel();
      w.reject(new Error('The OpenFile panel was closed.'));
      this.waiters.delete(id);
    }
  }

  private onMessage(raw: unknown): void {
    const parsed = parseWebviewMessage(raw);
    if (!parsed.ok) {
      this.host.logWarn(`rejected a webview message: ${parsed.reason}`);
      return;
    }
    const m = parsed.value;
    switch (m.type) {
      case 'ready':
        // A new document (first load, or Developer: Reload Webviews, which keeps this same WebviewView): everything the old one
        // held is gone with it. Its dropped-file ids restart at 1, so forget the old ones; an in-flight send from it fails
        // cleanly (its pulls are rejected) instead of poisoning the new document's first send.
        this.host.actions.reset();
        this.forwarder?.reset();
        this.post({ type: 'hello', windowId: this.host.windowId, platform, testMode: this.host.testMode, visible: this.view?.visible ?? false });
        this.forwarder?.onEvent({ type: 'state', snapshot: this.host.snapshot() });
        this.forwarder?.setVisible(false); // re-sync below so a reload while visible resends everything
        this.forwarder?.setVisible(this.view?.visible ?? false);
        // The first snapshot always goes out, even for a hidden view, so a later reveal never flashes stale UI.
        if (!(this.view?.visible ?? false)) this.forwarder?.flush();
        if (this.host.takePendingEditName()) this.post({ type: 'edit-name' });
        return;
      case 'pull-result':
        this.host.pull.handleResult(m);
        return;
      case 'pull-error':
        this.host.pull.handleError(m);
        return;
      case 'test-result': {
        if (!this.host.testMode) return;
        const w = this.waiters.get(m.reqId);
        if (!w) return;
        this.waiters.delete(m.reqId);
        w.timer.cancel();
        if (m.ok) w.resolve(m.value);
        else w.reject(new Error(m.error ?? 'The panel refused.'));
        return;
      }
      default: {
        const req = m;
        void this.host.actions.handle(req).then((r) => {
          this.post(r.ok ? { type: 'result', reqId: req.reqId, ok: true, ...(r.data ? { data: r.data } : {}) } : { type: 'result', reqId: req.reqId, ok: false, error: r.error });
        });
      }
    }
  }

  dispose(): void {
    this.teardownView();
    this.resolvedListeners.clear();
  }
}
