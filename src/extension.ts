import type * as vscode from 'vscode';
import { Host } from './host/host';

// Wiring only (spec §4). Activation registers everything synchronously and boots the engine in the background,
// so it stays cheap (spec §2.5).
let host: Host | undefined;

export function activate(context: vscode.ExtensionContext): void {
  host = new Host(context);
  host.activate();
}

export async function deactivate(): Promise<void> {
  const h = host;
  host = undefined;
  await h?.dispose();
}
