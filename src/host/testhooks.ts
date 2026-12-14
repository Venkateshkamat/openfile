// Test-mode commands (env OPENFILE_TEST=1), for the Phase 5 integration tests. They are registered ONLY in test
// mode and are not declared in package.json, so they never show up for users. Cursor's production build refuses
// CDP, so these (plus the webview's render description) are how every editor is driven and inspected.
//
//   openfile.test.snapshot({reveal?})  -> the webview's structured render description (see webview/testhook.ts).
//                                       reveal:false does not open the panel (it must already exist): use it to look at a hidden panel.
//   openfile.test.engineSnapshot      -> the engine snapshot as JSON
//   openfile.test.setVisible(v, f?)   -> simulate panel visibility / window focus (no real UI involved)
//   openfile.test.answerPrompt(answer, promptId?)
//   openfile.test.windowId            -> this window's id
//   openfile.test.info                -> { role, hubId, windowId, panelVisible, focused, resolveCount }
//   openfile.test.setName(name) / setDiscoverable(on) / connectByIp(text) / sendPaths(peerId, paths)
//   openfile.test.stageDropped(files) -> stage synthetic in-memory files in the webview as if dropped
//   openfile.test.click({act?, peer?, label?}) -> click a button in the webview
//   openfile.test.notifications / pressNotification(id, label)
//   openfile.test.statusBar           -> { request, progress } as the status bar items show them

import * as vscode from 'vscode';
import type { Host } from './host';
import type { PromptAnswer } from '../core/engine';
import type { TestClickTarget, TestDropFile } from './protocol';

export const TEST_COMMANDS = [
  'openfile.test.snapshot',
  'openfile.test.engineSnapshot',
  'openfile.test.setVisible',
  'openfile.test.answerPrompt',
  'openfile.test.windowId',
  'openfile.test.info',
  'openfile.test.setName',
  'openfile.test.setDiscoverable',
  'openfile.test.connectByIp',
  'openfile.test.sendPaths',
  'openfile.test.stageDropped',
  'openfile.test.click',
  'openfile.test.notifications',
  'openfile.test.pressNotification',
  'openfile.test.statusBar',
] as const;

const NOT_READY = { ok: false, code: 'unavailable', error: 'OpenFile is not ready.' } as const;

export function registerTestHooks(host: Host): vscode.Disposable[] {
  const reg = (id: (typeof TEST_COMMANDS)[number], fn: (...a: any[]) => unknown): vscode.Disposable => vscode.commands.registerCommand(id, fn);

  const withPanel = async <T>(fn: () => Promise<T>): Promise<T> => {
    await host.whenBooted();
    await host.openPanel();
    await host.panel.whenResolved();
    host.panel.flush();
    return fn();
  };

  return [
    reg('openfile.test.snapshot', async (opts?: { reveal?: boolean }) => {
      if (opts?.reveal === false) {
        await host.whenBooted();
        await host.panel.whenResolved();
        host.panel.flush();
        return host.panel.requestTestSnapshot();
      }
      return withPanel(() => host.panel.requestTestSnapshot());
    }),
    reg('openfile.test.engineSnapshot', async () => {
      await host.whenBooted();
      return JSON.parse(JSON.stringify(host.snapshot())) as unknown;
    }),
    reg('openfile.test.setVisible', (visible: boolean, focused?: boolean) => {
      host.simulateVisibility(!!visible, focused === undefined ? true : !!focused);
      return true;
    }),
    reg('openfile.test.answerPrompt', async (answer: PromptAnswer, promptId?: string) => {
      const e = host.engine();
      const id = promptId ?? host.snapshot().prompts[0]?.id;
      if (!e || !id) return { ok: false, code: 'not-found', error: 'No pending request.' };
      return e.answerPrompt(id, answer);
    }),
    reg('openfile.test.windowId', () => host.windowId),
    reg('openfile.test.info', async () => {
      await host.whenBooted();
      const s = host.snapshot();
      return {
        role: s.link.role,
        hubId: s.link.hubId,
        windowId: host.windowId,
        panelVisible: host.panelVisible(),
        focused: host.windowFocused(),
        resolveCount: host.panel.resolvedCount,
        online: s.online,
        phase: s.phase,
      };
    }),
    reg('openfile.test.setName', async (name: string) => (await host.engine()?.setName(name)) ?? NOT_READY),
    reg('openfile.test.setDiscoverable', async (on: boolean) => (await host.engine()?.setDiscoverable(!!on)) ?? NOT_READY),
    reg('openfile.test.connectByIp', async (text: string) => (await host.engine()?.connectByIp(String(text))) ?? NOT_READY),
    reg('openfile.test.sendPaths', async (peerId: string, paths: string[]) => (await host.engine()?.send(peerId, { kind: 'paths', paths })) ?? NOT_READY),
    reg('openfile.test.stageDropped', (files: TestDropFile[]) => withPanel(() => host.panel.requestTestDrop(files))),
    reg('openfile.test.click', (target: TestClickTarget) => withPanel(() => host.panel.requestTestClick(target))),
    reg('openfile.test.notifications', () => host.notifications.log.map((n) => ({ ...n }))),
    reg('openfile.test.pressNotification', (id: number, label: string) => host.notifications.press(id, label)),
    reg('openfile.test.statusBar', () => host.statusBars.view()),
  ];
}
