// (The peer is named differently from 02's: reusing a pinned name and host with a new key is a "New identity" warning.)
// An incoming request from a headless peer: the banner and its buttons in the panel, the native notification (when the
// panel is not visible), the status bar item, Accept · code matches, and the result notification with Open.
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as vscode from 'vscode';
import { HeadlessPeer } from '../../peer/peer';
import { cmd, describePanel, until } from './helpers';

function freeUdpPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = dgram.createSocket('udp4');
    s.once('error', reject);
    s.bind(0, '0.0.0.0', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

/** Same file as the OS sees it: real paths (native, so a Windows 8.3 name like RUNNER~1 is expanded), and case-insensitive on Windows (VS Code reports `c:\` where Node says `C:\`). */
function sameFile(a: string | undefined, b: string): boolean {
  if (!a) return false;
  const norm = (p: string): string => {
    let r = path.resolve(p);
    try {
      r = fs.realpathSync.native(r);
    } catch {
      /* not there */
    }
    return process.platform === 'win32' ? r.toLowerCase() : r;
  };
  return norm(a) === norm(b);
}

interface Recorded {
  id: number;
  severity: string;
  message: string;
  buttons: string[];
  answered?: string;
}

describe('OpenFile incoming request (headless peer)', function () {
  this.timeout(120_000);
  let peer: HeadlessPeer | undefined;
  let tmp = '';

  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'openfile-it-in-'));
    // Never write into the real Downloads folder: point the (application-scoped) setting at the temp dir.
    await vscode.workspace.getConfiguration('openfile').update('saveLocation', path.join(tmp, 'saved'), vscode.ConfigurationTarget.Global);
    peer = await HeadlessPeer.create({
      storageDir: path.join(tmp, 'peer'),
      name: 'Quinn',
      editor: 'Cursor',
      computerName: 'Quinn-Mac',
      discoveryPort: await freeUdpPort(),
      loopback: true,
      policy: { prompt: 'ignore', confirm: 'yes' },
    });
  });

  after(async () => {
    await peer?.stop();
    await vscode.workspace.getConfiguration('openfile').update('saveLocation', undefined, vscode.ConfigurationTarget.Global);
    // The editor has the received file open: close it first, or Windows will not let the folder go.
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('shows the request, answers "Accept · code matches", saves the file and offers Open', async () => {
    const p = peer!;
    await until(async () => (await cmd<{ phase: string }>('openfile.test.info')).phase === 'running', 'the engine to run');
    const me = await cmd<{ self: { id: string }; onboardingNeeded: boolean }>('openfile.test.engineSnapshot');
    if (me.onboardingNeeded) await cmd('openfile.test.setName', 'Tester');
    await cmd('openfile.test.setDiscoverable', true);
    const ours = await until(async () => (await cmd<{ self: { id?: string }; online: boolean }>('openfile.test.engineSnapshot')).self.id, 'our identity');

    // The peer needs to know us: it queries our discovery port (loopback), we answer.
    const c = await p.api.connectByIp(`127.0.0.1:${process.env.OPENFILE_DISCOVERY_PORT}`);
    assert.equal(c.ok, true, JSON.stringify(c));
    await p.waitFor((s) => s.peers.some((x) => x.id === ours), 'the peer to see us', 30_000);

    // The native notification is for a window whose panel is not visible: pretend the panel is hidden for the host.
    await cmd('openfile.test.setVisible', false, true);
    const file = path.join(tmp, 'hello.txt');
    fs.writeFileSync(file, 'hello from the peer');
    const started = await p.api.send(ours, { kind: 'paths', paths: [file] });
    assert.equal(started.ok, true, JSON.stringify(started));

    // 1. the engine snapshot has the request; the status bar item appears in this window
    const prompt = await until(async () => (await cmd<{ prompts: Array<{ id: string; needsVerification: boolean; acceptLabel: string; sas: string }> }>('openfile.test.engineSnapshot')).prompts[0], 'the request', 30_000);
    assert.equal(prompt.needsVerification, true, 'first contact: the code must be compared');
    assert.equal(prompt.acceptLabel, 'Accept · code matches');
    const bar = await until(async () => {
      const b = await cmd<{ request: { visible: boolean; text: string; warning: boolean } }>('openfile.test.statusBar');
      return b.request.visible ? b : undefined; // the item follows the throttled state event
    }, 'the status bar item');
    assert.equal(bar.request.visible, true);
    assert.equal(bar.request.text, '$(bell) OpenFile request');
    assert.equal(bar.request.warning, true);

    // 2. the native notification: [Details] [Decline] only, because accepting needs the code in the panel
    const note = await until(async () => (await cmd<Recorded[]>('openfile.test.notifications')).find((n) => /wants to send you/.test(n.message)), 'the notification');
    assert.equal(note.message, `Quinn (Quinn-Mac · Cursor) wants to send you 1 item (19 B). Code ${prompt.sas}.`);
    assert.deepEqual(note.buttons, ['Details', 'Decline']);

    // 3. "Details" opens the panel; the banner has Decline and "Accept · code matches"
    await cmd('openfile.test.setVisible', true, true);
    assert.equal(await cmd('openfile.test.pressNotification', note.id, 'Details'), true);
    const d = await until(async () => {
      const x = await describePanel();
      return x.banners.find((b) => b.kind === 'request');
    }, 'the request banner');
    assert.match(d.text, /Quinn/);
    assert.match(d.text, /hello\.txt/);
    assert.match(d.text, new RegExp(prompt.sas));
    assert.deepEqual(d.buttons.map((b) => b.label), ['Decline', 'Accept · code matches']);

    // 4. accept, as the user would, by clicking the button
    assert.equal((await cmd<{ clicked: boolean }>('openfile.test.click', { act: 'accept-verified' })).clicked, true);
    const saved = path.join(tmp, 'saved', 'hello.txt');
    await until(() => fs.existsSync(saved), 'the file to be saved', 30_000);
    assert.equal(fs.readFileSync(saved, 'utf8'), 'hello from the peer');

    // 5. the result notification offers Reveal and Open; Open shows the file in the EDITOR
    const result = await until(async () => (await cmd<Recorded[]>('openfile.test.notifications')).find((n) => /^Received from Quinn/.test(n.message)), 'the result notification');
    assert.equal(result.buttons.length, 2, 'Reveal and Open');
    assert.match(result.buttons[0]!, /^(Reveal in Finder|Show in Explorer|Show in Files)$/);
    assert.equal(result.buttons[1], 'Open');
    assert.equal(await cmd('openfile.test.pressNotification', result.id, 'Open'), true);
    await until(() => sameFile(vscode.window.activeTextEditor?.document.uri.fsPath, saved), 'the file to open in the editor');

    // 6. the status bar item is gone and the panel lists it under Recent, with Reveal and Open
    await until(async () => !(await cmd<{ request: { visible: boolean } }>('openfile.test.statusBar')).request.visible, 'the status bar item to go');
    const after = await until(async () => {
      const x = await describePanel();
      return x.recent.find((r) => r.title === 'hello.txt');
    }, 'the Recent row');
    assert.match(after.meta, /^· Quinn · 19 B/);
    assert.equal(after.buttons.length, 2);
  });
});
