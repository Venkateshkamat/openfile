// vscode adapters for the dialogs and file actions the engine's answers lead to. Thin on purpose.

import * as vscode from 'vscode';
import type { HostUi } from './actions';
import { needsKindChoice, REMOTE_REFUSAL } from './command-logic';
import type { Platform } from './protocol';

export const platform: Platform = process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux';

/**
 * The open dialog for files and folders. macOS can pick both in one dialog; elsewhere a quick pick asks first
 * (spec §8). Returns local absolute paths, or undefined when cancelled. Non-`file:` results (remote or virtual
 * windows) are refused with a message.
 */
export async function pickPaths(): Promise<string[] | undefined> {
  let canSelectFiles = true;
  let canSelectFolders = true;
  if (needsKindChoice(platform)) {
    const choice = await vscode.window.showQuickPick(
      [
        { label: '$(file) Files', description: 'Pick one or more files', folders: false },
        { label: '$(folder) Folder', description: 'Pick a folder to send with everything inside it', folders: true },
      ],
      { title: 'Send with OpenFile', placeHolder: 'What do you want to send?' },
    );
    if (!choice) return undefined;
    canSelectFiles = !choice.folders;
    canSelectFolders = choice.folders;
  }
  const uris = await vscode.window.showOpenDialog({
    canSelectFiles,
    canSelectFolders,
    canSelectMany: true,
    openLabel: 'Choose',
    title: 'Choose what to send',
  });
  if (!uris || uris.length === 0) return undefined;
  if (uris.some((u) => u.scheme !== 'file')) {
    void vscode.window.showWarningMessage(REMOTE_REFUSAL);
    return undefined;
  }
  return uris.map((u) => u.fsPath);
}

export function createHostUi(): HostUi {
  return {
    chooseFiles: pickPaths,
    async reveal(p) {
      await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(p));
    },
    async open(p) {
      await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(p));
    },
    async openSettings() {
      await vscode.commands.executeCommand('workbench.action.openSettings', 'openfile');
    },
  };
}
