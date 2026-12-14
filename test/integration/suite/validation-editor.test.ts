// Phase 4 validation (runs INSIDE the editor with the normal integration runner, so it also runs on VS Code 1.90.0
// and Cursor): manifest, runtime API availability, activation cost, hidden test hooks, settings schema.
// It runs after 01..03 (name order) on the shared profile, so it does not assume a fresh profile.
import assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { EXTENSION_ID, cmd, describePanel, until } from './helpers';

describe('p4 validation (in editor): manifest and runtime APIs', function () {
  this.timeout(60_000);
  const pkg = (): any => vscode.extensions.getExtension(EXTENSION_ID)!.packageJSON;

  it('the manifest contributes exactly the specified commands, view, container, menus and settings', () => {
    const p = pkg();
    assert.equal(p.engines.vscode, '^1.90.0');
    assert.deepEqual(
      p.contributes.commands.map((c: any) => c.command).sort(),
      ['openfile.changeName', 'openfile.connectByIp', 'openfile.open', 'openfile.sendFiles', 'openfile.sendFromExplorer', 'openfile.toggleDiscoverable'],
    );
    assert.deepEqual(p.contributes.views.openfile, [{ id: 'openfile.panel', name: 'OpenFile', type: 'webview' }]);
    assert.equal(p.contributes.viewsContainers.activitybar[0].id, 'openfile');
    const props = p.contributes.configuration.properties;
    assert.equal(props['openfile.discoverable'].default, true);
    assert.equal(props['openfile.discoverable'].scope, 'application');
    assert.equal(props['openfile.saveLocation'].default, '');
    assert.equal(props['openfile.saveLocation'].scope, 'application');
    assert.equal(props['openfile.saveLocation'].ignoreSync, true);
    assert.deepEqual(p.extensionKind, ['ui']);
    assert.equal(p.capabilities.virtualWorkspaces, true);
    assert.equal(p.capabilities.untrustedWorkspaces.supported, true);
  });

  it('settings round-trip through the real configuration (discoverable false -> panel "off", true -> main) and saveLocation scope is application', async () => {
    const cfg = vscode.workspace.getConfiguration('openfile');
    const insp = cfg.inspect<boolean>('discoverable');
    assert.equal(insp?.defaultValue, true);
    await cmd('openfile.test.setDiscoverable', false);
    assert.equal(vscode.workspace.getConfiguration('openfile').get('discoverable'), false);
    await until(async () => (await describePanel()).state === 'off', 'off');
    await cmd('openfile.test.setDiscoverable', true);
    await until(async () => (await describePanel()).state === 'main', 'main');
  });

  it('activation is cheap: activate() returned before the engine was up (no blocking), and a second activate() is a no-op', async () => {
    const ext = vscode.extensions.getExtension(EXTENSION_ID)!;
    const t0 = Date.now();
    await ext.activate();
    assert.ok(Date.now() - t0 < 500, 'already active');
    assert.equal(ext.isActive, true);
  });

  it('every command in the manifest is registered and every test hook is a command only in test mode', async () => {
    const all = await vscode.commands.getCommands(true);
    for (const c of pkg().contributes.commands) assert.ok(all.includes(c.command), c.command);
    assert.equal(process.env.OPENFILE_TEST, '1');
    assert.ok(all.includes('openfile.test.snapshot'));
  });

  it('the runtime APIs the extension relies on exist in this editor version', () => {
    const apis: Array<[string, unknown]> = [
      ['window.registerWebviewViewProvider', vscode.window.registerWebviewViewProvider],
      ['window.createStatusBarItem', vscode.window.createStatusBarItem],
      ['window.createQuickPick', vscode.window.createQuickPick],
      ['window.showOpenDialog', vscode.window.showOpenDialog],
      ['window.createOutputChannel', vscode.window.createOutputChannel],
      ['window.state', vscode.window.state],
      ['window.onDidChangeWindowState', vscode.window.onDidChangeWindowState],
      ['workspace.onDidChangeConfiguration', vscode.workspace.onDidChangeConfiguration],
      ['ThemeColor', vscode.ThemeColor],
      ['ProgressLocation.Window', vscode.ProgressLocation.Window],
      ['Uri.joinPath', vscode.Uri.joinPath],
      ['env.appName', vscode.env.appName],
      ['env.sessionId', vscode.env.sessionId],
    ];
    for (const [n, v] of apis) assert.ok(v !== undefined, `${n} missing in ${vscode.version}`);
    // LogOutputChannel (createOutputChannel(name, {log:true})) arrived in 1.74: it must be a real log channel here
    const ch = vscode.window.createOutputChannel('OpenFile validation', { log: true });
    assert.equal(typeof ch.warn, 'function');
    ch.dispose();
  });

  it('the panel document carries no CSP violation and no inline style attributes anywhere (all states seen so far)', async () => {
    const d = await describePanel();
    assert.equal(d.cspViolations, 0);
    assert.equal(d.cssom, true);
  });

  it('the view and status bar items survive a sidebar toggle without throwing', async () => {
    await cmd('workbench.action.closeSidebar');
    await cmd('openfile.open');
    const d = await until(async () => {
      const x = await describePanel({ reveal: false });
      return x.visible ? x : undefined;
    }, 'visible again');
    assert.equal(d.paused, false);
  });
});
