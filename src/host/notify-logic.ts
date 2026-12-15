// Which native notifications to show, with which buttons (spec §1 "After receive", §8 items 7-8). Pure: the
// vscode calls live in notifications.ts. Notices are BROADCAST to every window, so every decision starts
// with "is this notice for my window?".

import type { Notice, NoticeWarning, PromptAnswer, PromptView } from '../core/engine/types';
import { formatBytes, itemsLabel } from './format';
import type { Platform } from './protocol';

export interface NotificationSpec {
  severity: 'info' | 'warning';
  message: string;
  buttons: string[];
}

export const NO_LONGER_PENDING = 'That request is no longer pending.';
export const BTN_ACCEPT = 'Accept';
export const BTN_DECLINE = 'Decline';
export const BTN_DETAILS = 'Details';
export const BTN_OPEN = 'Open';
export const BTN_SET_NAME = 'Set Name';

export function revealLabel(platform: Platform): string {
  return platform === 'darwin' ? 'Reveal in Finder' : platform === 'win32' ? 'Show in Explorer' : 'Show in Files';
}

/** The incoming-request notification. Unverified senders can only be compared in the panel, so no Accept there. */
export function incomingNotification(p: PromptView): NotificationSpec {
  // A remembered (pinned) sender has no code to compare, so none is shown; the code is only for a new or flagged device.
  const code = p.needsVerification ? ` Code ${p.sas}.` : '';
  const message = `${p.peerLabel} (${p.device}) wants to send you ${itemsLabel(p.itemCount)} (${formatBytes(p.totalBytes)}).${code}`;
  return {
    severity: p.trust === 'flagged' ? 'warning' : 'info',
    message: p.warning ? `${message} ${p.warning}` : message,
    buttons: p.needsVerification ? [BTN_DETAILS, BTN_DECLINE] : [BTN_ACCEPT, BTN_DECLINE, BTN_DETAILS],
  };
}

// SPEC-QUESTION: "panel is not visible" is read as the view's visibility, whatever the window focus (a visible banner needs no toast).
/** Show it only in the window the request was routed to, and only when the panel is not already showing the banner. */
export function shouldNotifyIncoming(a: { noticeWindowId: string; ownWindowId: string; panelVisible: boolean; pending: boolean }): boolean {
  return a.noticeWindowId === a.ownWindowId && !a.panelVisible && a.pending;
}

export type IncomingAction = { kind: 'details' } | { kind: 'answer'; answer: PromptAnswer } | { kind: 'none' };

export function incomingAction(button: string | undefined, p: PromptView): IncomingAction {
  if (button === BTN_DETAILS) return { kind: 'details' };
  if (button === BTN_DECLINE) return { kind: 'answer', answer: 'decline' };
  // Accept only exists for pinned senders; it answers the plain 'accept'. Never 'accept-verified' from a toast.
  if (button === BTN_ACCEPT && !p.needsVerification) return { kind: 'answer', answer: 'accept' };
  return { kind: 'none' };
}

export function firstRunNotification(): NotificationSpec {
  return { severity: 'info', message: 'Set your name to start sharing', buttons: [BTN_SET_NAME] };
}

export function warningNotification(w: { code: NoticeWarning; message: string }): NotificationSpec {
  return { severity: 'warning', message: w.message, buttons: w.code === 'save-location' ? ['Open Settings'] : [] };
}

type TransferResult = Extract<Notice, { kind: 'transfer-result' }>;

/**
 * The outcome notification, or undefined when none is due. Receives always tell (with Reveal / Open); a send
 * only tells natively when the panel is not showing the inline result; things the user did themselves stay quiet.
 */
export function resultNotification(n: TransferResult, ctx: { platform: Platform; panelVisible: boolean }): NotificationSpec | undefined {
  if (n.direction === 'receive') {
    if (n.ok) {
      const failed = n.failed ?? [];
      const buttons: string[] = [];
      if (n.historyId && (n.names?.length ?? 0) > 0) buttons.push(revealLabel(ctx.platform));
      if (n.historyId && n.canOpen) buttons.push(BTN_OPEN);
      if (failed.length > 0) {
        const shown = failed.slice(0, 3).map((f) => `${f.name} (${f.reason})`).join(', ');
        const more = failed.length > 3 ? ` and ${failed.length - 3} more` : '';
        return { severity: 'warning', message: `${n.message} Not saved: ${shown}${more}.`, buttons };
      }
      return { severity: 'info', message: n.message, buttons };
    }
    if (n.status === 'declined') return undefined; // our own click
    if (n.status === 'cancelled' && n.message.startsWith('You ')) return undefined;
    return { severity: 'warning', message: n.message, buttons: [] };
  }
  // send
  if (n.status === 'cancelled' && !n.ok) return undefined;
  if (ctx.panelVisible) return undefined;
  if (n.ok) return { severity: 'info', message: n.message, buttons: [] };
  return { severity: 'warning', message: n.message, buttons: [] };
}

/** Does this result belong to this window? (Notices are broadcast.) */
export function isForWindow(n: { windowId: string }, ownWindowId: string): boolean {
  return n.windowId === ownWindowId;
}
