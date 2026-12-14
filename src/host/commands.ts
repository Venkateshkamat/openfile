// The user-facing commands (spec §8 "Commands"). Each one explains, and offers a fix, when OpenFile is unnamed,
// off, or waiting for its identity key. The decisions are in command-logic.ts; this file does the prompting.

import * as vscode from 'vscode';
import type { EngineApi, EngineEvent, EngineSnapshot, ScanResult } from '../core/engine/types';
import { sanitizeDisplayText } from '../core/paths';
import {
  blockedReason,
  explorerTargets,
  peerPicks,
  validateIpInput,
  type FixAction,
} from './command-logic';
import { formatBytes, itemsLabel } from './format';
import { pickPaths } from './ui';

export interface CommandHost {
  readonly testMode: boolean;
  engine(): EngineApi | undefined;
  snapshot(): EngineSnapshot;
  openPanel(): Promise<void>;
  /** Focus the name field in the panel. */
  editName(): Promise<void>;
  onEvent(listener: (e: EngineEvent) => void): vscode.Disposable;
}

export const COMMANDS = {
  open: 'openfile.open',
  sendFiles: 'openfile.sendFiles',
  changeName: 'openfile.changeName',
  toggleDiscoverable: 'openfile.toggleDiscoverable',
  connectByIp: 'openfile.connectByIp',
  sendFromExplorer: 'openfile.sendFromExplorer',
} as const;

export function registerCommands(host: CommandHost): vscode.Disposable[] {
  const c = new Commands(host);
  const reg = (id: string, fn: (...a: unknown[]) => unknown): vscode.Disposable => vscode.commands.registerCommand(id, fn);
  return [
    reg(COMMANDS.open, () => host.openPanel()),
    reg(COMMANDS.sendFiles, () => c.sendFiles()),
    reg(COMMANDS.changeName, () => c.changeName()),
    reg(COMMANDS.toggleDiscoverable, () => c.toggleDiscoverable()),
    reg(COMMANDS.connectByIp, () => c.connectByIp()),
    reg(COMMANDS.sendFromExplorer, (clicked, selected) => c.sendFromExplorer(clicked, selected)),
  ];
}

export class Commands {
  constructor(private readonly host: CommandHost) {}

  /** Explain why the command cannot run and offer the fix. Returns true when OpenFile is ready. */
  async ensureReady(): Promise<boolean> {
    const s = this.host.snapshot();
    const blocked = blockedReason(s);
    if (!blocked) return true;
    const picked = blocked.fix ? await vscode.window.showInformationMessage(blocked.message, blocked.fix.label) : await vscode.window.showInformationMessage(blocked.message);
    if (blocked.fix && picked === blocked.fix.label) await this.runFix(blocked.fix.action);
    return false;
  }

  private async runFix(action: FixAction): Promise<void> {
    const engine = this.host.engine();
    switch (action) {
      case 'set-name':
        await this.host.editName();
        return;
      case 'open-panel':
        await this.host.openPanel();
        return;
      case 'turn-on': {
        const r = await engine?.setDiscoverable(true);
        if (r && !r.ok) void vscode.window.showWarningMessage(r.error);
        return;
      }
      case 'retry': {
        const r = await engine?.retry();
        if (r && !r.ok) void vscode.window.showWarningMessage(r.error);
        return;
      }
    }
  }

  // ---- Change Name ---------------------------------------------------------------------------------

  async changeName(): Promise<void> {
    const s = this.host.snapshot();
    if (s.phase === 'new' || s.phase === 'starting') {
      void vscode.window.showInformationMessage('OpenFile is still starting. Try again in a moment.');
      return;
    }
    // SPEC-QUESTION: Change Name asks in an input box when a name exists, and opens the panel's name card (the onboarding) when it does not.
    if (s.onboardingNeeded) {
      await this.host.editName(); // the name card in the panel is the onboarding
      return;
    }
    const value = await vscode.window.showInputBox({
      title: 'OpenFile: Change Name',
      prompt: 'What should people call you? They see this on the same Wi-Fi.',
      value: s.self.name ?? '',
      validateInput: (v) => (sanitizeDisplayText(v, 32) === '' ? 'Enter a name (up to 32 characters).' : undefined),
    });
    if (value === undefined) return;
    const engine = this.host.engine();
    const r = await engine?.setName(value);
    if (!r) void vscode.window.showInformationMessage('OpenFile is still starting. Try again in a moment.');
    else if (!r.ok) void vscode.window.showWarningMessage(r.error);
  }

  // ---- Toggle Discoverable -----------------------------------------------------------------------------

  async toggleDiscoverable(): Promise<void> {
    const engine = this.host.engine();
    const s = this.host.snapshot();
    if (!engine || s.phase === 'new' || s.phase === 'starting') {
      void vscode.window.showInformationMessage('OpenFile is still starting. Try again in a moment.');
      return;
    }
    const next = !s.discoverable;
    const r = await engine.setDiscoverable(next);
    if (!r.ok) {
      void vscode.window.showWarningMessage(r.error);
      return;
    }
    if (next && s.onboardingNeeded) {
      const b = await vscode.window.showInformationMessage('Discoverable is on, but no one can see you until you set a name.', 'Set Name');
      if (b === 'Set Name') await this.host.editName();
      return;
    }
    vscode.window.setStatusBarMessage(next ? 'OpenFile: Discoverable is on' : 'OpenFile: Discoverable is off', 3000);
  }

  // ---- Connect by IP ------------------------------------------------------------------------------------

  async connectByIp(): Promise<void> {
    if (!(await this.ensureReady())) return;
    const text = await vscode.window.showInputBox({
      title: 'OpenFile: Connect by IP',
      prompt: 'The other computer’s IPv4 address, for example 192.168.1.20 (add :port if it is not 41917).',
      placeHolder: '192.168.1.20',
      validateInput: validateIpInput,
    });
    if (text === undefined) return;
    const engine = this.host.engine();
    const r = await engine?.connectByIp(text.trim());
    if (!r) return;
    if (!r.ok) void vscode.window.showWarningMessage(r.error);
    else void vscode.window.showInformationMessage(`Looking for OpenFile at ${r.ip}:${r.port}. If they have it open on this network, they will appear under Nearby.`);
  }

  // ---- Send Files… / Explorer -------------------------------------------------------------------------

  async sendFiles(): Promise<void> {
    if (!(await this.ensureReady())) return;
    const paths = await pickPaths();
    if (!paths || paths.length === 0) return;
    await this.sendPaths(paths);
  }

  async sendFromExplorer(clicked: unknown, selected: unknown): Promise<void> {
    const t = explorerTargets(clicked, selected);
    if (!t.ok) {
      void vscode.window.showWarningMessage(t.message);
      return;
    }
    if (!(await this.ensureReady())) return;
    await this.sendPaths(t.paths);
  }

  private async sendPaths(paths: string[]): Promise<void> {
    const engine = this.host.engine();
    if (!engine) return;
    const scan = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'OpenFile: checking files…' }, () => engine.scanPaths(paths));
    const problem = scanProblem(scan);
    if (problem) {
      void vscode.window.showWarningMessage(problem);
      return;
    }
    if (!scan.ok) return;
    const peerId = await this.pickPerson(scan);
    if (!peerId) return;
    const r = await engine.send(peerId, { kind: 'paths', paths });
    if (!r.ok) {
      void vscode.window.showWarningMessage(r.error);
      return;
    }
    const name = this.host.snapshot().peers.find((p) => p.id === peerId)?.label ?? 'them';
    vscode.window.setStatusBarMessage(`OpenFile: sending to ${name}…`, 4000);
  }

  /** The "Send to…" quick pick, live-populated from snapshots after one fresh query. */
  private pickPerson(scan: Extract<ScanResult, { ok: true }>): Promise<string | undefined> {
    return new Promise<string | undefined>((resolve) => {
      const qp = vscode.window.createQuickPick<vscode.QuickPickItem & { peerId: string }>();
      const skipped = scan.skipped.symlinks + scan.skipped.special;
      qp.title = `Send ${itemsLabel(scan.itemCount)} (${formatBytes(scan.totalBytes)})${skipped > 0 ? ` · ${skipped} skipped` : ''}`;
      qp.matchOnDescription = true;
      qp.ignoreFocusOut = false;
      let lastKey = '';
      let chosen: string | undefined;
      const apply = (s: EngineSnapshot): void => {
        const picks = peerPicks(s);
        const searching = s.discovery.state === 'running' && !s.discovery.roundSettled;
        qp.busy = searching;
        qp.placeholder = picks.length > 0 ? 'Choose who to send to' : searching ? 'Looking for people on your Wi-Fi…' : 'No one nearby yet. Make sure they have OpenFile open on the same Wi-Fi.';
        const key = JSON.stringify(picks);
        if (key === lastKey) return;
        lastKey = key;
        const active = qp.activeItems[0]?.peerId;
        const items = picks.map((p) => ({ label: p.label, description: p.description, ...(p.detail ? { detail: p.detail } : {}), peerId: p.peerId }));
        qp.items = items;
        const keep = items.find((i) => i.peerId === active);
        if (keep) qp.activeItems = [keep];
      };
      const sub = this.host.onEvent((e) => {
        if (e.type === 'state') apply(e.snapshot);
      });
      qp.onDidAccept(() => {
        chosen = qp.selectedItems[0]?.peerId;
        qp.hide();
      });
      qp.onDidHide(() => {
        sub.dispose();
        qp.dispose();
        resolve(chosen);
      });
      apply(this.host.snapshot());
      qp.show();
      void this.host.engine()?.refresh();
    });
  }
}

/** The sentence for a scan that cannot be sent, or undefined when it can. */
export function scanProblem(scan: ScanResult): string | undefined {
  if (!scan.ok) return scan.error;
  if (scan.overLimit === 'size') return 'That is more than 2 GB. OpenFile sends up to 2 GB at a time.';
  if (scan.overLimit === 'count') return 'That is more than 10,000 items. OpenFile sends up to 10,000 items at a time.';
  if (scan.itemCount === 0) return 'There is nothing to send in that selection.';
  return undefined;
}
