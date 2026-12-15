// Status bar items (spec §8 item 7-8). `$(bell) OpenFile request` in EVERY window while a request is pending;
// `$(cloud-upload|cloud-download) NN%` only while this window has a transfer in flight. Items are created
// lazily and only touched when their text actually changes.

import * as vscode from 'vscode';
import type { EngineEvent, EngineSnapshot } from '../core/engine/types';
import { REQUEST_TEXT, progressItem, requestItemVisible, type ProgressMap } from './status-logic';

export interface StatusView {
  request: { visible: boolean; text: string; warning: boolean };
  progress: { visible: boolean; text: string; tooltip: string };
}

export class StatusBars implements vscode.Disposable {
  private requestItem: vscode.StatusBarItem | undefined;
  private progressItem: vscode.StatusBarItem | undefined;
  private requestShown = false;
  private progressText = '';
  private readonly progress = new Map<string, { bytes: number; totalBytes: number }>();
  private snapshot: EngineSnapshot | undefined;

  constructor(
    private readonly windowId: string,
    private readonly openCommand: string,
  ) {}

  /** For the test hook. */
  view(): StatusView {
    const s = this.snapshot;
    const p = s ? progressItem(s, this.progress as ProgressMap, this.windowId) : { visible: false, text: '', tooltip: '' };
    return {
      request: { visible: this.requestShown, text: REQUEST_TEXT, warning: this.requestShown },
      progress: { visible: p.visible, text: p.text, tooltip: p.tooltip },
    };
  }

  onEvent(e: EngineEvent): void {
    if (e.type === 'state') {
      this.snapshot = e.snapshot;
      const live = new Set(e.snapshot.transfers.map((t) => t.id));
      for (const id of [...this.progress.keys()]) if (!live.has(id)) this.progress.delete(id);
      this.update();
    } else if (e.type === 'progress') {
      this.progress.set(e.transferId, { bytes: e.bytes, totalBytes: e.totalBytes });
      this.update();
    }
  }

  private update(): void {
    const s = this.snapshot;
    if (!s) return;
    this.updateRequest(requestItemVisible(s));
    const p = progressItem(s, this.progress as ProgressMap, this.windowId);
    if (!p.visible) {
      if (this.progressText !== '') {
        this.progressText = '';
        this.progressItem?.hide();
      }
      return;
    }
    if (p.text === this.progressText) return; // the integer percent did not move
    this.progressText = p.text;
    const item = (this.progressItem ??= this.make('openfile.progress', 99));
    item.text = p.text;
    item.tooltip = p.tooltip;
    item.show();
  }

  private updateRequest(visible: boolean): void {
    if (visible === this.requestShown) return;
    this.requestShown = visible;
    if (!visible) {
      this.requestItem?.hide();
      return;
    }
    const item = (this.requestItem ??= this.make('openfile.request', 100));
    item.text = REQUEST_TEXT;
    item.tooltip = 'Someone wants to send you files. Click to review the request.';
    item.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
    item.show();
  }

  private make(id: string, priority: number): vscode.StatusBarItem {
    const item = vscode.window.createStatusBarItem(id, vscode.StatusBarAlignment.Right, priority);
    item.name = id === 'openfile.request' ? 'OpenFile request' : 'OpenFile transfer';
    item.command = this.openCommand;
    item.accessibilityInformation = { label: item.name, role: 'button' };
    return item;
  }

  dispose(): void {
    this.requestItem?.dispose();
    this.progressItem?.dispose();
  }
}
