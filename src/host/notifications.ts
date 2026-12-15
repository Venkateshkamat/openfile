// Native notifications (spec §1 "After receive", §8 items 7-8). The decisions live in notify-logic.ts; this
// file turns them into vscode calls and keeps a record in test mode so Phase 5 can inspect and "click" them.

import * as vscode from 'vscode';
import { RealScheduler, type TimerHandle } from '../core/scheduler';
import type { EngineApi, EngineEvent, EngineSnapshot, Notice, PromptView, TransferView } from '../core/engine/types';
import type { NotificationSpec } from './notify-logic';
import {
  BTN_OPEN,
  BTN_SET_NAME,
  NO_LONGER_PENDING,
  firstRunNotification,
  incomingAction,
  incomingNotification,
  resultNotification,
  revealLabel,
  shouldNotifyIncoming,
  warningNotification,
} from './notify-logic';
import { platform } from './ui';

/** How long an announced request may take to show up in this window's snapshot before the toast is given up. */
const AWAIT_PROMPT_MS = 2000;

export interface NotificationHost {
  readonly windowId: string;
  readonly testMode: boolean;
  engine(): EngineApi | undefined;
  snapshot(): EngineSnapshot;
  panelVisible(): boolean;
  windowFocused(): boolean;
  /** This window is the leader (or standalone): it owns the engine. */
  runsEngine(): boolean;
  /** Show the panel (Details, Set Name). */
  openPanel(): Promise<void>;
  /** Focus the name card / rename field. */
  editName(): Promise<void>;
  openSettings(): Promise<void>;
  reveal(path: string): Promise<void>;
  open(path: string): Promise<void>;
  /** The panel could not take an `outcome` message: a send result for the inline row. */
  sendOutcome(n: Extract<Notice, { kind: 'transfer-result' }>): void;
  /** A window-addressed notice for this window was handled (the host clears the dropped selection). */
  transferEnded(transferId: string): void;
}

export interface RecordedNotification {
  id: number;
  severity: 'info' | 'warning';
  message: string;
  buttons: string[];
  /** The label that was pressed, once answered (test hook or the user). */
  answered?: string;
}

export class Notifications {
  private readonly recorded: RecordedNotification[] = [];
  private readonly testResolvers = new Map<number, (label: string | undefined) => void>();
  private nextId = 1;
  private readonly confirmAsked = new Set<string>();
  private readonly scheduler = new RealScheduler();
  /** Requests announced to this window whose prompt is not in this window's snapshot yet (a client's state lags the notice). */
  private readonly awaiting = new Map<string, TimerHandle>();

  constructor(private readonly host: NotificationHost) {}

  /** Test mode: what was shown so far. */
  get log(): readonly RecordedNotification[] {
    return this.recorded;
  }

  /** Test mode: act as if the user pressed `label` on notification `id`. */
  press(id: number, label: string): boolean {
    const r = this.testResolvers.get(id);
    if (!r) return false;
    this.testResolvers.delete(id);
    r(label);
    return true;
  }

  onEvent(e: EngineEvent): void {
    if (e.type === 'notice') this.onNotice(e.notice);
    else if (e.type === 'state') this.onState(e.snapshot);
  }

  // ---- notices -----------------------------------------------------------------------------------

  private onNotice(n: Notice): void {
    const own = this.host.windowId;
    switch (n.kind) {
      case 'first-run':
        if (n.windowId === own) void this.firstRun();
        return;
      case 'incoming':
        if (n.windowId === own) this.incoming(n.promptId);
        return;
      case 'incoming-withdrawn':
        this.stopAwaiting(n.promptId); // the banner and the status item follow the snapshot; a toast cannot be recalled
        return;
      case 'transfer-result':
        if (n.windowId !== own) return;
        this.host.transferEnded(n.transferId);
        this.host.sendOutcome(n);
        void this.transferResult(n);
        return;
      case 'warning':
        // The engine addresses a warning to the most recently focused window (the prompt rule), also when no window has OS
        // focus right now. One not addressed (no window had attached yet) goes to the window that runs the engine.
        // The panel keeps the standing warning (dismissible) in every window.
        if (n.windowId === own || (n.windowId === undefined && this.host.runsEngine())) void this.show(warningNotification(n)).then((b) => (b === 'Open Settings' ? this.host.openSettings() : undefined));
        return;
    }
  }

  private async firstRun(): Promise<void> {
    const b = await this.show(firstRunNotification());
    if (b === BTN_SET_NAME) await this.host.editName();
  }

  private findPrompt(id: string): PromptView | undefined {
    return this.host.snapshot().prompts.find((p) => p.id === id);
  }

  private incoming(promptId: string): void {
    const p = this.findPrompt(promptId);
    if (!p) {
      // Defensive: a client window's snapshot may not hold the prompt yet. Wait for it for a moment (dropped on withdrawal).
      this.stopAwaiting(promptId);
      this.awaiting.set(promptId, this.scheduler.timeout(AWAIT_PROMPT_MS, () => void this.awaiting.delete(promptId)));
      return;
    }
    this.announce(p);
  }

  private stopAwaiting(promptId: string): void {
    this.awaiting.get(promptId)?.cancel();
    this.awaiting.delete(promptId);
  }

  private announce(p: PromptView): void {
    if (!shouldNotifyIncoming({ noticeWindowId: this.host.windowId, ownWindowId: this.host.windowId, panelVisible: this.host.panelVisible(), pending: true })) return;
    void this.show(incomingNotification(p)).then((button) => this.onIncomingButton(p.id, p, button));
  }

  private async onIncomingButton(promptId: string, shown: PromptView, button: string | undefined): Promise<void> {
    if (button === undefined) return;
    const action = incomingAction(button, shown);
    if (action.kind === 'none') return;
    // Re-check: it may have been answered, expired or withdrawn while the toast was up.
    const current = this.findPrompt(promptId);
    if (!current) {
      void vscode.window.showInformationMessage(NO_LONGER_PENDING);
      return;
    }
    if (action.kind === 'details') {
      await this.host.openPanel();
      return;
    }
    const engine = this.host.engine();
    const r = engine ? await engine.answerPrompt(promptId, action.answer) : undefined;
    if (!r || (!r.ok && r.code === 'not-found')) void vscode.window.showInformationMessage(NO_LONGER_PENDING);
    else if (!r.ok) void vscode.window.showWarningMessage(r.error);
  }

  private async transferResult(n: Extract<Notice, { kind: 'transfer-result' }>): Promise<void> {
    const spec = resultNotification(n, { platform, panelVisible: this.host.panelVisible() });
    if (!spec) return;
    const button = await this.show(spec);
    if (!button || !n.historyId) return;
    const engine = this.host.engine();
    if (!engine) return;
    const action = button === revealLabel(platform) ? 'reveal' : button === BTN_OPEN ? 'open' : undefined;
    if (!action) return;
    const r = await engine.resolveHistoryPath(n.historyId, action);
    if (!r.ok) {
      void vscode.window.showWarningMessage(r.error);
      return;
    }
    if (action === 'open') await (r.isFile ? this.host.open(r.path) : this.host.reveal(r.path));
    else await this.host.reveal(r.path);
  }

  // ---- "Does Sam's screen show 482 913?" when the panel is not there to ask ----------------------

  // SPEC-QUESTION: §7 asks the sender to confirm the code in the panel; a send started from a command or the Explorer may have no
  // visible panel, so the same question is asked in a native notification ([Yes] [Doesn't match]) when the panel is not visible.
  private onState(s: EngineSnapshot): void {
    for (const p of s.prompts) {
      if (this.awaiting.has(p.id)) {
        this.stopAwaiting(p.id);
        this.announce(p);
      }
    }
    if (this.host.panelVisible()) return;
    for (const t of s.transfers) {
      if (t.state === 'confirm' && t.direction === 'send' && t.windowId === this.host.windowId && t.sas && !this.confirmAsked.has(t.id)) {
        this.confirmAsked.add(t.id);
        void this.askConfirm(t);
      }
    }
    if (this.confirmAsked.size > 50) {
      const live = new Set(s.transfers.map((t) => t.id));
      for (const id of [...this.confirmAsked]) if (!live.has(id)) this.confirmAsked.delete(id);
    }
  }

  private async askConfirm(t: TransferView): Promise<void> {
    const yes = 'Yes';
    const no = "Doesn't match";
    const b = await this.show({ severity: 'info', message: `Does ${t.peerLabel}'s screen show ${t.sas}?`, buttons: [yes, no] });
    if (b !== yes && b !== no) return;
    const engine = this.host.engine();
    if (!engine) return;
    const r = await engine.confirmCode(t.id, b === yes);
    if (!r.ok && r.code !== 'not-found') void vscode.window.showWarningMessage(r.error);
  }

  // ---- display ---------------------------------------------------------------------------------------

  private show(spec: NotificationSpec): Promise<string | undefined> {
    const real = spec.severity === 'warning' ? vscode.window.showWarningMessage(spec.message, ...spec.buttons) : vscode.window.showInformationMessage(spec.message, ...spec.buttons);
    if (!this.host.testMode) return Promise.resolve(real);
    const rec: RecordedNotification = { id: this.nextId++, severity: spec.severity, message: spec.message, buttons: [...spec.buttons] };
    this.recorded.push(rec);
    if (this.recorded.length > 200) this.recorded.shift();
    return new Promise<string | undefined>((resolve) => {
      this.testResolvers.set(rec.id, (label) => {
        rec.answered = label;
        resolve(label);
      });
      void Promise.resolve(real).then((label) => {
        if (rec.answered === undefined) {
          rec.answered = label;
          this.testResolvers.delete(rec.id);
          resolve(label);
        }
      });
    });
  }
}
