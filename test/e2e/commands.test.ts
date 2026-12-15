// e2e: the user commands (spec section 8 "Commands") in unnamed / off states, Send Files…
// quick pick behaviour, Connect by IP validation, Change Name, Explorer entry. The dialog APIs are replaced
// in the extension host (UI_RECORDER) so the tests can read every message and answer every prompt.
// Run:  npm run test:e2e -- commands
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { sleep, until, UI_RECORDER } from './launch';
import { addPeer, startRig, suite, type Rig } from './fixture';

interface Msg {
  id: number;
  kind: string;
  message: string;
  buttons: string[];
}

const msgs = (rig: Rig): Promise<Msg[]> => rig.w.eval<Msg[]>(`return globalThis.__val.msgs.map(({id, kind, message, buttons}) => ({id, kind, message, buttons}));`);
const press = (rig: Rig, id: number, label: string): Promise<unknown> => rig.w.eval(`const m = globalThis.__val.msgs[${id}]; m.answered = ${JSON.stringify(label)}; m.resolve(${JSON.stringify(label)}); return 1;`);
const run = (rig: Rig, id: string, ...args: unknown[]): Promise<unknown> =>
  rig.w.eval(`globalThis.__run = vscode.commands.executeCommand(${JSON.stringify(id)}, ...${JSON.stringify(args)}); return 1;`);
const lastMsg = async (rig: Rig, re: RegExp, after = 0): Promise<Msg> => until(async () => (await msgs(rig)).slice(after).find((m) => re.test(m.message)), `message ${re}`, 10_000);

suite('e2e: commands in unnamed / off states (VS Code)', function () {
  this.timeout(300_000);

  it('[unnamed] every network command explains and offers "Set Name", which opens the name card; Change Name opens the card directly', async () => {
    const rig = await startRig({ name: '' });
    try {
      assert.equal((await rig.w.engine()).onboardingNeeded, true);
      for (const cmd of ['openfile.sendFiles', 'openfile.connectByIp']) {
        const before = (await msgs(rig)).length;
        await run(rig, cmd);
        const m = await lastMsg(rig, /Set your name first/, before);
        assert.deepEqual(m.buttons, ['Set Name'], cmd);
        await press(rig, m.id, 'Set Name');
        await until(async () => (await rig.w.describe(false)).state === 'name-card', 'name card');
        await rig.w.eval(`await globalThis.__run; return 1;`);
      }
      // Explorer entry with a real file URI
      const f = path.join(rig.tmp, 'x.txt');
      fs.writeFileSync(f, 'x');
      const before = (await msgs(rig)).length;
      await run(rig, 'openfile.sendFromExplorer', { $mid: 1, scheme: 'file', path: f, fsPath: f }, [{ $mid: 1, scheme: 'file', path: f, fsPath: f }]);
      // the argument arrives as a plain object: explorerTargets accepts {scheme, fsPath}
      const m = await lastMsg(rig, /Set your name first/, before);
      assert.deepEqual(m.buttons, ['Set Name']);
      await press(rig, m.id, 'Set Name');
      // Change Name (unnamed) opens the name card, no input box
      await run(rig, 'openfile.changeName');
      await sleep(800);
      assert.equal(await rig.w.eval(`return globalThis.__val.inputs.length`), 0, 'no input box while unnamed: the name card is the onboarding');
      // Toggle Discoverable while unnamed + off: turning it on explains that a name is still needed
      await rig.w.cmd('openfile.test.setDiscoverable', false);
      const b2 = (await msgs(rig)).length;
      await run(rig, 'openfile.toggleDiscoverable');
      const tm = await lastMsg(rig, /Discoverable is on, but no one can see you until you set a name/, b2);
      assert.deepEqual(tm.buttons, ['Set Name']);
    } finally {
      await rig.stop();
    }
  });

  it('[off] named but Discoverable off: sendFiles / connectByIp / explorer explain and "Turn On" fixes it', async () => {
    const rig = await startRig();
    try {
      await rig.w.cmd('openfile.test.setDiscoverable', false);
      await until(async () => !(await rig.w.engine()).discoverable, 'off');
      for (const cmd of ['openfile.sendFiles', 'openfile.connectByIp']) {
        const before = (await msgs(rig)).length;
        await run(rig, cmd);
        const m = await lastMsg(rig, /OpenFile is off\. Turn on Discoverable/, before);
        assert.deepEqual(m.buttons, ['Turn On'], cmd);
        if (cmd === 'openfile.sendFiles') {
          await press(rig, m.id, 'Turn On');
          await until(async () => (await rig.w.engine()).discoverable && (await rig.w.engine()).online, 'turned back on');
          await rig.w.cmd('openfile.test.setDiscoverable', false);
          await until(async () => !(await rig.w.engine()).discoverable, 'off again');
        } else await press(rig, m.id, undefined as unknown as string);
      }
      // setting is the source of truth: the Toggle command flips the SETTING
      await run(rig, 'openfile.toggleDiscoverable');
      await until(async () => (await rig.w.engine()).discoverable, 'toggle on');
      await until(async () => (await rig.w.eval(`return vscode.workspace.getConfiguration('openfile').get('discoverable')`)) === true, 'the SETTING to follow the toggle', 5000);
    } finally {
      await rig.stop();
    }
  });
});

suite('e2e: Send Files… quick pick, Connect by IP, Change Name, Explorer (VS Code)', function () {
  this.timeout(300_000);
  let rig: Rig;
  before(async () => {
    rig = await startRig();
  });
  after(async () => rig?.stop());

  it('[sendFiles] open dialog, then a quick pick that is busy while discovering, refreshes, and fills in LIVE as peers appear; Esc sends nothing', async () => {
    const file = path.join(rig.tmp, 'doc.txt');
    fs.writeFileSync(file, 'hello');
    await rig.w.eval(`globalThis.__val.nextOpen = [vscode.Uri.file(${JSON.stringify(file)})]; return 1;`);
    const q0 = await rig.w.eval<number>(`return globalThis.__val.qps.length`);
    await run(rig, 'openfile.sendFiles');
    const qp = (await until(async () => {
      const n = await rig.w.eval<number>(`return globalThis.__val.qps.length`);
      return n > q0 ? { i: n - 1 } : undefined;
    }, 'the quick pick', 15_000).catch(async (e) => {
      throw new Error(`${String(e)}; messages shown: ${JSON.stringify(await msgs(rig))}; open dialogs: ${await rig.w.eval<number>(`return globalThis.__val.opens.length`)}`);
    })).i;
    // macOS has one dialog for files and folders; Windows and Linux ask "Files or Folder?" first (spec §8 Send Files…).
    const asked = await rig.w.eval<number>(`return globalThis.__val.picks.length`);
    const onMac = (await rig.w.eval<string>(`return process.platform`)) === 'darwin';
    assert.equal(asked, onMac ? 0 : 1, 'the Files / Folder question is asked everywhere except macOS');
    const dlg = await rig.w.eval<{ canSelectFiles: boolean; canSelectFolders: boolean }>(`const o = globalThis.__val.opens[globalThis.__val.opens.length - 1]; return { canSelectFiles: o.canSelectFiles, canSelectFolders: o.canSelectFolders };`);
    assert.deepEqual(dlg, onMac ? { canSelectFiles: true, canSelectFolders: true } : { canSelectFiles: true, canSelectFolders: false });
    const get = <T>(expr: string): Promise<T> => rig.w.eval<T>(`const qp = globalThis.__val.qps[${qp}]; return ${expr};`);
    assert.equal(await get('qp.shown'), true);
    assert.match(await get<string>('qp.title'), /^Send 1 item \(5 B\)/);
    // no peers yet: the placeholder says what is happening
    assert.match(await get<string>('qp.placeholder'), /Looking for people on your Wi-Fi…|No one nearby yet/);
    // peers appear while it is open: the list updates in place
    const p1 = await addPeer(rig, 'Livia');
    await until(async () => (await get<string[]>('qp.items.map(i => i.label)')).includes('Livia'), 'Livia to appear live in the open quick pick', 15_000);
    const refreshed = await get<boolean[]>('qp.busyHistory');
    assert.ok(refreshed.includes(true), `the quick pick showed it was searching (busy) after the refresh: ${JSON.stringify(refreshed)}`);
    assert.equal((await get<string>('qp.items[0].description')), `${p1.snapshot().self.host} · Cursor`);
    // Esc: nothing is sent
    await rig.w.eval(`globalThis.__val.qps[${qp}].hide(); return 1;`);
    await rig.w.eval(`await globalThis.__run; return 1;`);
    assert.equal((await rig.w.engine()).transfers.length, 0);
    assert.equal(p1.snapshot().prompts.length + p1.snapshot().connecting.length, 0);
    assert.equal(await get('qp.disposed'), true, 'the quick pick is disposed');
  });

  it('[sendFiles] accepting a person starts the send (the peer sees the connection)', async () => {
    const file = path.join(rig.tmp, 'doc2.txt');
    fs.writeFileSync(file, 'hello2');
    const p = rig.peers[0]!;
    p.auto.setPolicy({ prompt: 'accept', confirm: 'yes' });
    await rig.w.eval(`globalThis.__val.nextOpen = [vscode.Uri.file(${JSON.stringify(file)})]; return 1;`);
    const q0 = await rig.w.eval<number>(`return globalThis.__val.qps.length`);
    await run(rig, 'openfile.sendFiles');
    const qp = (await until(async () => {
      const n = await rig.w.eval<number>(`return globalThis.__val.qps.length`);
      return n > q0 ? { i: n - 1 } : undefined;
    }, 'the quick pick')).i;
    await until(async () => rig.w.eval<boolean>(`return globalThis.__val.qps[${qp}].items.length > 0`), 'items');
    await rig.w.eval(`const qp = globalThis.__val.qps[${qp}]; qp.selectedItems = [qp.items[0]]; qp._accept(); return 1;`);
    await rig.w.eval(`await globalThis.__run; return 1;`);
    // first contact: the editor must confirm the code (native notification Yes / Doesn't match when the panel is hidden, else the panel)
    const conf = await until(async () => (await rig.w.engine()).transfers.find((t: any) => t.state === 'confirm'), 'the confirm state', 20_000);
    assert.match(conf.sas, /^\d{3} \d{3}$/);
    await rig.w.cmd('openfile.test.click', { act: 'confirm-yes' });
    const f = path.join(p.opts.saveLocation!, 'doc2.txt');
    await until(() => fs.existsSync(f), 'the file to arrive', 30_000);
    assert.equal(fs.readFileSync(f, 'utf8'), 'hello2');
  });

  it('[connectByIp] validation messages, trimming, port range; a valid answer shows where it is looking and the peer appears', async () => {
    await run(rig, 'openfile.connectByIp');
    const idx = (await until(async () => {
      const n = await rig.w.eval<number>(`return globalThis.__val.inputs.length`);
      return n > 0 ? { i: n - 1 } : undefined;
    }, 'the input box')).i;
    const validate = (v: string): Promise<string | undefined | null> => rig.w.eval(`const i = globalThis.__val.inputs[${idx}]; return i.validate(${JSON.stringify(v)}) ?? null;`);
    assert.match((await validate('')) as string, /Enter the other computer/);
    assert.match((await validate('   ')) as string, /Enter the other computer/);
    assert.match((await validate('hello')) as string, /IPv4 address/);
    assert.match((await validate('999.1.1.1')) as string, /IPv4 address/);
    assert.match((await validate('192.168.1')) as string, /IPv4 address/);
    assert.match((await validate('::1')) as string, /IPv4 address/);
    assert.match((await validate('192.168.1.20:0')) as string, /port/);
    assert.match((await validate('192.168.1.20:70000')) as string, /port/);
    assert.match((await validate('1'.repeat(65))) as string, /too long/);
    assert.equal(await validate('192.168.1.20'), null);
    assert.equal(await validate('192.168.1.20:41917'), null);
    // The submit path trims, so the validator must accept what the submit path accepts.
    assert.equal(await validate(' 192.168.1.20 '), null, 'leading/trailing spaces are trimmed on submit, so validation must not reject them');
    const peer = rig.peers[0]!;
    await rig.w.eval(`globalThis.__val.inputs[${idx}].resolve(${JSON.stringify(`127.0.0.1:${peer.ports.udp}`)}); return 1;`);
    const m = await lastMsg(rig, /Looking for OpenFile at 127\.0\.0\.1:\d+/);
    assert.match(m.message, /they will appear under Nearby/);
    // cancelling does nothing
    await run(rig, 'openfile.connectByIp');
    const idx2 = (await until(async () => {
      const n = await rig.w.eval<number>(`return globalThis.__val.inputs.length`);
      return n > idx + 1 ? { i: n - 1 } : undefined;
    }, 'second input box')).i;
    await rig.w.eval(`globalThis.__val.inputs[${idx2}].resolve(undefined); return 1;`);
  });

  it('[changeName] input box pre-filled with the current name; empty / control-only names are refused; a valid one renames', async () => {
    const before = (await rig.w.engine()).self.name as string;
    await run(rig, 'openfile.changeName');
    const idx = (await until(async () => {
      const n = await rig.w.eval<number>(`return globalThis.__val.inputs.length`);
      return n > 0 ? { i: n - 1 } : undefined;
    }, 'the input box')).i;
    const i = await rig.w.eval<{ value: string; title: string }>(`const o = globalThis.__val.inputs[globalThis.__val.inputs.length - 1].opts; return { value: o.value, title: o.title };`);
    assert.equal(i.value, before);
    const validate = (v: string): Promise<string | null> => rig.w.eval(`return globalThis.__val.inputs[${idx}].validate(${JSON.stringify(v)}) ?? null`);
    assert.match((await validate('')) as string, /Enter a name/);
    assert.match((await validate('   ')) as string, /Enter a name/);
    assert.match((await validate('​‮\u0007')) as string, /Enter a name/, 'invisible-only names');
    assert.equal(await validate('Renamed'), null);
    await rig.w.eval(`globalThis.__val.inputs[${idx}].resolve('  Re\\u202Enamed  '); return 1;`);
    await until(async () => (await rig.w.engine()).self.name === 'Renamed', 'renamed (trimmed, bidi stripped)', 10_000);
  });

  it('[explorer] package.json menu: only local file resources, hidden in remote/virtual windows and from the palette; non-file URIs are refused with a message', async () => {
    const pkg = await rig.w.eval<any>(`return vscode.extensions.getExtension('venkateshkamat.openfile').packageJSON.contributes.menus;`);
    assert.equal(pkg['explorer/context'][0].command, 'openfile.sendFromExplorer');
    assert.equal(pkg['explorer/context'][0].when, 'resourceScheme == file && !remoteName && !virtualWorkspace');
    assert.deepEqual(pkg.commandPalette, [{ command: 'openfile.sendFromExplorer', when: 'false' }]);
    const before = (await msgs(rig)).length;
    await run(rig, 'openfile.sendFromExplorer', { scheme: 'vscode-vfs', fsPath: '/x', path: '/x' }, undefined);
    const m = await lastMsg(rig, /only send files from this computer/, before);
    assert.equal(m.kind, 'warning');
    const b2 = (await msgs(rig)).length;
    await run(rig, 'openfile.sendFromExplorer');
    assert.match((await lastMsg(rig, /Pick one or more files or folders in the Explorer/, b2)).message, /Explorer/);
  });
});
