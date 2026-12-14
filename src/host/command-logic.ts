// Decisions behind the commands (spec §8 "Commands"): what blocks them, what the quick pick lists, how input is
// validated. Pure and vscode-free; commands.ts does the prompting.

import { parseConnectInput } from '../core/discovery';
import type { EngineSnapshot, PeerView } from '../core/engine/types';
import type { Platform } from './protocol';

export type FixAction = 'set-name' | 'turn-on' | 'retry' | 'open-panel';

export interface Blocked {
  message: string;
  /** The button offered next to the explanation; its action fixes (or at least shows) the problem. */
  fix?: { label: string; action: FixAction };
}

/** Why a command that needs the network cannot run right now, or undefined when OpenFile is ready. */
export function blockedReason(s: EngineSnapshot): Blocked | undefined {
  if (s.link.status === 'lost') {
    return { message: 'OpenFile lost its connection to the window that runs it.', fix: { label: 'Retry', action: 'retry' } };
  }
  if (s.phase === 'new' || s.phase === 'starting' || s.link.status === 'connecting') {
    return { message: 'OpenFile is still starting. Try again in a moment.' };
  }
  if (s.onboardingNeeded) {
    return { message: 'Set your name first. OpenFile stays invisible on the network until you do.', fix: { label: 'Set Name', action: 'set-name' } };
  }
  if (!s.discoverable) {
    return {
      message: 'OpenFile is off. Turn on Discoverable to see people nearby, send and receive files.',
      fix: { label: 'Turn On', action: 'turn-on' },
    };
  }
  if (s.key.state === 'pending') {
    return { message: 'OpenFile is still unlocking this profile’s identity key. It will retry when you focus the window.', fix: { label: 'Retry', action: 'retry' } };
  }
  if (s.key.state === 'failed') {
    return { message: s.key.message ?? 'OpenFile could not load its identity key.', fix: { label: 'Retry', action: 'retry' } };
  }
  if (s.offlineReason === 'state-error' || s.offlineReason === 'listen-failed') {
    return { message: s.problem ?? 'OpenFile could not start.', fix: { label: 'Retry', action: 'retry' } };
  }
  if (!s.online) {
    return { message: 'OpenFile is not online yet.', fix: { label: 'Open OpenFile', action: 'open-panel' } };
  }
  if (s.discovery.state === 'unavailable') {
    return { message: s.discovery.message ?? 'Discovery is unavailable on this computer.' };
  }
  return undefined;
}

export interface PeerPick {
  label: string;
  description: string;
  detail?: string;
  peerId: string;
  stale: boolean;
}

/** People for the quick pick: live ones first (by name), stale ones after and marked. */
export function peerPicks(s: Pick<EngineSnapshot, 'peers'>): PeerPick[] {
  const mk = (p: PeerView): PeerPick => {
    const badges = [p.badge, p.addedByIp ? 'added by IP' : undefined, p.note].filter((x): x is string => !!x);
    return {
      label: p.label,
      description: `${p.host} · ${p.editor}`,
      ...(badges.length > 0 || p.stale ? { detail: [...badges, ...(p.stale ? ['not seen recently'] : [])].join(' · ') } : {}),
      peerId: p.id,
      stale: p.stale,
    };
  };
  const live = s.peers.filter((p) => !p.stale).map(mk);
  const stale = s.peers.filter((p) => p.stale).map(mk);
  const byName = (a: PeerPick, b: PeerPick): number => a.label.localeCompare(b.label);
  return [...live.sort(byName), ...stale.sort(byName)];
}

/** One dialog can pick both files and folders only on macOS; elsewhere ask first (spec §8 Send Files…). */
export function needsKindChoice(platform: Platform): boolean {
  return platform !== 'darwin';
}

/** Validation message for the Connect-by-IP input box (undefined = valid). */
export function validateIpInput(text: string): string | undefined {
  if (text.trim() === '') return 'Enter the other computer’s IPv4 address, for example 192.168.1.20.';
  if (text.length > 64) return 'That is too long for an address.';
  const r = parseConnectInput(text);
  if (r.ok) return undefined;
  return r.reason === 'invalid-port' ? 'The port must be a number from 1 to 65535.' : 'Enter an IPv4 address such as 192.168.1.20, optionally followed by :port.';
}

export interface UriLike {
  scheme: string;
  fsPath: string;
}

export const REMOTE_REFUSAL = 'OpenFile can only send files from this computer. Files in remote or virtual workspaces can’t be sent.';

/**
 * The Explorer passes (clicked, selected[]). Use the selection when it contains the clicked item, else the clicked
 * one. Only `file:` resources count: anything else refuses the whole request (never a partial surprise).
 */
export function explorerTargets(clicked: unknown, selected: unknown): { ok: true; paths: string[] } | { ok: false; message: string } {
  const isUri = (u: unknown): u is UriLike => typeof u === 'object' && u !== null && typeof (u as UriLike).scheme === 'string' && typeof (u as UriLike).fsPath === 'string';
  let list: UriLike[] = [];
  if (Array.isArray(selected) && selected.length > 0 && selected.every(isUri)) {
    list = selected;
    if (isUri(clicked) && !list.some((u) => u.fsPath === clicked.fsPath && u.scheme === clicked.scheme)) list = [clicked];
  } else if (isUri(clicked)) list = [clicked];
  if (list.length === 0) return { ok: false, message: 'Pick one or more files or folders in the Explorer first.' };
  if (list.some((u) => u.scheme !== 'file')) return { ok: false, message: REMOTE_REFUSAL };
  const seen = new Set<string>();
  const paths: string[] = [];
  for (const u of list) {
    if (!seen.has(u.fsPath)) {
      seen.add(u.fsPath);
      paths.push(u.fsPath);
    }
  }
  return { ok: true, paths };
}
