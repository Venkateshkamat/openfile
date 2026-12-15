// Shared helpers for the integration suite (Phase 5 extends it). Everything goes through the hidden
// `openfile.test.*` commands, which exist only with OPENFILE_TEST=1.
import * as vscode from 'vscode';

export const EXTENSION_ID = 'venkateshkamat.openfile';
export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export async function until<T>(fn: () => Promise<T | undefined | false> | T | undefined | false, what: string, timeoutMs = 20_000, everyMs = 100): Promise<T> {
  const t0 = Date.now();
  let last: unknown;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      last = e;
    }
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting for ${what}${last ? `: ${String(last)}` : ''}`);
    await sleep(everyMs);
  }
}

export const cmd = <T = unknown>(id: string, ...args: unknown[]): Thenable<T> => vscode.commands.executeCommand<T>(id, ...args);

/** The webview's structured render description (see src/webview/testhook.ts). */
export interface Described {
  state: string;
  theme: string;
  visible: boolean;
  paused: boolean;
  spinner: boolean;
  sections: string[];
  me: { name: string; label: string; discoverable: boolean | null; editing: boolean } | null;
  nameCard: { inputValue: string; continueEnabled: boolean } | null;
  dropzone: { text: string } | null;
  peers: Array<{ id: string; name: string; fingerprint: string; sub: string; badges: string[]; dimmed: boolean; button: { label: string; enabled: boolean; primary: boolean; act: string } | null; transfer: string | null; transferText: string; progressWidth: string | null; menuOpen: boolean }>;
  banners: Array<{ kind: string; text: string; buttons: Array<{ label: string; enabled: boolean; act: string }>; id: string | null }>;
  buttons: Array<{ label: string; act: string; enabled: boolean; primary: boolean }>;
  staged: { kind: string; items: Array<{ name: string; size: string }>; total: string; error: string | null; notes: string[]; canRemove: boolean } | null;
  recent: Array<{ id: string; title: string; meta: string; status: string; buttons: string[] }>;
  help: { open: boolean; text: string[]; ips: string[] } | null;
  errors: string[];
  warnings: Array<{ code: string; text: string }>;
  footnote: string;
  cspViolations: number;
  cssom: boolean;
}

export const describePanel = (opts?: { reveal?: boolean }): Thenable<Described> => cmd<Described>('openfile.test.snapshot', opts);
