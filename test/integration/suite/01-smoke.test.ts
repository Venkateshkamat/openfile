// Phase 4 smoke test: the extension activates, registers its commands, and the sidebar renders the name card on a
// fresh profile (checked through the webview's test hook, so it works in every editor).
import assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { EXTENSION_ID, cmd, describePanel, until } from './helpers';

describe('OpenFile smoke (fresh profile)', function () {
  this.timeout(90_000);

  it('activates without blocking, in test mode', async () => {
    const ext = vscode.extensions.getExtension(EXTENSION_ID);
    assert.ok(ext, 'the extension is installed (development path)');
    await ext.activate();
    assert.equal(ext.isActive, true);
    assert.equal(process.env.OPENFILE_TEST, '1');
  });

  it('registers every user command and the hidden test hooks', async () => {
    const all = await vscode.commands.getCommands(true);
    for (const id of ['openfile.open', 'openfile.sendFiles', 'openfile.changeName', 'openfile.toggleDiscoverable', 'openfile.connectByIp', 'openfile.sendFromExplorer']) {
      assert.ok(all.includes(id), `${id} is registered`);
    }
    for (const id of ['openfile.test.snapshot', 'openfile.test.engineSnapshot', 'openfile.test.setVisible', 'openfile.test.answerPrompt', 'openfile.test.windowId']) {
      assert.ok(all.includes(id), `${id} is registered in test mode`);
    }
    const pkg = vscode.extensions.getExtension(EXTENSION_ID)!.packageJSON as { contributes: { commands: Array<{ command: string; category: string }> } };
    assert.ok(pkg.contributes.commands.every((c) => c.category === 'OpenFile'));
    assert.ok(!pkg.contributes.commands.some((c) => c.command.startsWith('openfile.test.')), 'test hooks are not contributed');
  });

  it('boots an engine for this window and reports its id', async () => {
    const info = await until(async () => {
      const i = await cmd<{ role: string; windowId: string; phase: string }>('openfile.test.info');
      return i.phase === 'running' ? i : undefined;
    }, 'the engine to start');
    assert.match(info.windowId, /^[0-9a-f]{32}$/);
    assert.ok(['leader', 'standalone'].includes(info.role), `role ${info.role}`);
    assert.equal(await cmd('openfile.test.windowId'), info.windowId);
  });

  it('renders the name card on a fresh profile', async () => {
    const d = await until(async () => {
      const x = await describePanel();
      return x.state === 'name-card' ? x : undefined;
    }, 'the name card');
    assert.equal(d.state, 'name-card');
    assert.ok(d.nameCard, 'name input is present');
    assert.equal(d.nameCard.inputValue, '');
    assert.ok(d.buttons.some((b) => b.label === 'Continue' && b.enabled));
    assert.ok(d.banners.some((b) => b.kind === 'name-card' && /What should people call you\?/.test(b.text)));
    assert.equal(d.me, null, 'no Me card before a name exists');
    assert.equal(d.peers.length, 0);
    assert.equal(d.cspViolations, 0, 'no CSP violations');
    assert.equal(d.cssom, true, 'CSSOM styling (progress widths) works under the CSP');
    assert.ok(['dark', 'light', 'high-contrast', 'high-contrast-light'].includes(d.theme), `theme ${d.theme}`);
  });

  it('shows the main layout once a name is set, and the off state when Discoverable is off', async () => {
    const r = await cmd<{ ok: boolean; error?: string }>('openfile.test.setName', 'Tester');
    assert.equal(r.ok, true, JSON.stringify(r));
    const main = await until(async () => {
      const x = await describePanel();
      return x.state === 'main' ? x : undefined;
    }, 'the main layout');
    assert.equal(main.me?.name, 'Tester');
    assert.equal(main.me?.discoverable, true);
    assert.ok(main.dropzone && /Drop files to share/.test(main.dropzone.text));
    assert.match(main.footnote, /Everyone on this Wi-Fi can see you/);
    assert.equal(main.cspViolations, 0);

    const off = await cmd<{ ok: boolean }>('openfile.test.setDiscoverable', false);
    assert.equal(off.ok, true);
    const d = await until(async () => {
      const x = await describePanel();
      return x.state === 'off' ? x : undefined;
    }, 'the off state');
    assert.match(d.footnote, /OpenFile is off\. Turn on Discoverable/);
    assert.equal(d.dropzone, null);
    await cmd('openfile.test.setDiscoverable', true);

    // The command flips it too (the setting is the source of truth) and the panel follows.
    await cmd('openfile.toggleDiscoverable');
    await until(async () => (await describePanel()).state === 'off', 'the toggle command to turn it off');
    await cmd('openfile.toggleDiscoverable');
    const on = await until(async () => {
      const x = await describePanel();
      return x.state === 'main' ? x : undefined;
    }, 'the toggle command to turn it back on');
    assert.equal(on.me?.discoverable, true);
    assert.equal(vscode.workspace.getConfiguration('openfile').get('discoverable'), true);
  });

  it('the panel pauses when the sidebar is hidden (no timers, no spinner) and resumes when it is shown', async () => {
    await cmd('workbench.action.closeSidebar');
    await until(async () => !(await cmd<{ panelVisible: boolean }>('openfile.test.info')).panelVisible, 'the panel to be reported hidden');
    const hidden = await until(async () => {
      const d = await describePanel({ reveal: false });
      return d.paused ? d : undefined;
    }, 'the webview to pause');
    assert.equal(hidden.visible, false);
    assert.equal(hidden.paused, true);
    await cmd('openfile.open');
    const shown = await until(async () => {
      const d = await describePanel({ reveal: false });
      return d.visible && !d.paused ? d : undefined;
    }, 'the webview to resume');
    assert.equal(shown.paused, false);
  });
});
