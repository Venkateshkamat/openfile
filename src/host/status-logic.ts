// Status bar logic (spec §8 item 7-8). Pure: statusbar.ts applies the result to vscode status bar items.

import type { EngineSnapshot } from '../core/engine/types';
import { formatBytes, percent } from './format';

export const REQUEST_TEXT = '$(bell) OpenFile request';

/** The "OpenFile request" item shows in EVERY window while at least one request is pending. */
export function requestItemVisible(s: Pick<EngineSnapshot, 'prompts'>): boolean {
  return s.prompts.length > 0;
}

export interface ProgressItemState {
  visible: boolean;
  text: string;
  tooltip: string;
  percent: number;
}

export type ProgressMap = ReadonlyMap<string, { bytes: number; totalBytes: number }>;

const ACTIVE = new Set(['sending', 'receiving', 'finishing']);

/**
 * `$(cloud-upload) 62%` / `$(cloud-download) 62%`, only while this window has a transfer in flight. With several
 * transfers the percentage is over all their bytes; the icon follows the first one.
 */
export function progressItem(s: Pick<EngineSnapshot, 'transfers'>, progress: ProgressMap, windowId: string): ProgressItemState {
  // SPEC-QUESTION: §8.8 does not say which window shows the transfer item. Conservative reading: only the window that owns the
  // transfer (the sender's window, the receive's routed window), so other windows are not woken ten times a second.
  const mine = s.transfers.filter((t) => t.windowId === windowId && ACTIVE.has(t.state));
  if (mine.length === 0) return { visible: false, text: '', tooltip: '', percent: 0 };
  let bytes = 0;
  let total = 0;
  for (const t of mine) {
    const p = progress.get(t.id);
    bytes += p ? p.bytes : t.bytes;
    total += p ? p.totalBytes : t.totalBytes;
  }
  const pc = percent(bytes, total);
  const first = mine[0]!;
  const icon = first.direction === 'send' ? 'cloud-upload' : 'cloud-download';
  const verb = first.direction === 'send' ? 'Sending to' : 'Receiving from';
  const who = mine.length === 1 ? first.peerLabel : `${mine.length} people`;
  return { visible: true, text: `$(${icon}) ${pc}%`, tooltip: `${verb} ${who}: ${formatBytes(bytes)} of ${formatBytes(total)}`, percent: pc };
}
