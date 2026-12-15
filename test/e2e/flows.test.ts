// e2e: transfer flows through the UI: cancel at every stage (sender and receiver), decline +
// cooldown wording, withdrawal when the sender cancels, "That request is no longer pending.", expiry.
// Run:  npm run test:e2e -- flows
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { HeadlessPeer } from '../peer/peer';
import { samePath, sleep, until } from './launch';
import { addPeer, sparse, startRig, suite, type Rig } from './fixture';

const names = (d: string): string[] => (fs.existsSync(d) ? fs.readdirSync(d) : []);

suite('e2e: transfer flows (UI)', function () {
  this.timeout(900_000);
  let rig: Rig;
  let fresh: HeadlessPeer;
  let pin: HeadlessPeer;
  let freshId = '';
  let pinId = '';
  let me = '';
  const ui = <T,>(js: string): Promise<T> => rig.w.eval<T>(js);
  const note = async (re: RegExp): Promise<string> => {
    const d = await until(async () => {
      const x = await rig.w.describe(false);
      return [...x.errors, ...x.peers.map((p: any) => p.transferText)].find((t: string) => re.test(t)) as string | undefined;
    }, `UI text ${re}`, 15_000);
    return d;
  };
  /** A headless peer has no refresh of its own: re-query the editor so its peer table (60 s expiry) lists it. */
  const see = async (p: HeadlessPeer): Promise<void> => {
    await p.api.refresh();
    await p.waitFor((st) => st.peers.some((x) => x.id === me && !x.stale), 'the peer to see the editor', 15_000);
  };
  const stageSynthetic = async (): Promise<void> => {
    await rig.w.cmd('openfile.test.stageDropped', [{ path: 'one.txt', text: 'one' }]);
    await until(async () => (await rig.w.describe(false)).staged, 'staged');
  };

  before(async () => {
    rig = await startRig({ cdp: false });
    fresh = await addPeer(rig, 'Fresh', { policy: { prompt: 'ignore', confirm: 'yes' } });
    pin = await addPeer(rig, 'Pin', { policy: { prompt: 'accept', confirm: 'yes' } });
    freshId = fresh.id;
    pinId = pin.id;
    me = (await rig.w.engine()).self.id;
  });
  after(async () => rig?.stop());

  it('sender cancels at the code-confirmation stage with the × in the peer row; the receiver never sees a request', async () => {
    await stageSynthetic();
    await rig.w.cmd('openfile.test.click', { act: 'send', peer: freshId });
    const t = await until(async () => (await rig.w.engine()).transfers.find((x: any) => x.state === 'confirm'), 'confirm stage', 20_000);
    const d = await rig.w.describe(false);
    assert.match(d.banners.find((b: any) => b.kind === 'confirm-code')?.text ?? '', /Does Fresh.s screen show \d{3} \d{3}\?/);
    assert.equal((await rig.w.cmd<{ clicked: boolean }>('openfile.test.click', { act: 'cancel-transfer', peer: t.id })).clicked, true);
    await until(async () => (await rig.w.engine()).transfers.length === 0, 'transfer gone');
    await sleep(500);
    assert.equal(fresh.snapshot().prompts.length, 0);
    assert.equal(fresh.snapshot().connecting.length, 0, 'the "is connecting" banner on the receiver is withdrawn');
    const after = await rig.w.describe(false);
    assert.equal(after.peers.find((p: any) => p.id === freshId).transferText, 'Cancelled.');
  });

  it('sender cancels while waiting for the receiver to accept; the receiver\'s request disappears', async () => {
    await stageSynthetic();
    await rig.w.cmd('openfile.test.click', { act: 'send', peer: freshId });
    await until(async () => (await rig.w.engine()).transfers.find((x: any) => x.state === 'confirm'), 'confirm', 20_000);
    await rig.w.cmd('openfile.test.click', { act: 'confirm-yes' });
    const t = await until(async () => (await rig.w.engine()).transfers.find((x: any) => x.state === 'waiting'), 'waiting stage', 20_000);
    const d = await rig.w.describe(false);
    assert.match(d.peers.find((p: any) => p.id === freshId).transferText, /Waiting for Fresh to accept… Code \d{3} \d{3}/);
    await until(() => fresh.snapshot().prompts.length === 1, 'the receiver sees the request', 15_000);
    await rig.w.cmd('openfile.test.click', { act: 'cancel-transfer', peer: t.id });
    await until(() => fresh.snapshot().prompts.length === 0, 'the receiver\'s request to be withdrawn', 15_000);
    await until(async () => (await rig.w.engine()).transfers.length === 0, 'sender transfer gone');
  });

  it('[BUG][low] (spec section 2.4) the spinner runs ONLY while discovering: no .spin while a transfer is merely waiting for the receiver', async () => {
    await stageSynthetic();
    await rig.w.cmd('openfile.test.click', { act: 'send', peer: freshId });
    await until(async () => (await rig.w.engine()).transfers.find((x: any) => x.state === 'confirm'), 'confirm', 20_000);
    await rig.w.cmd('openfile.test.click', { act: 'confirm-yes' });
    const t = await until(async () => (await rig.w.engine()).transfers.find((x: any) => x.state === 'waiting'), 'waiting stage', 20_000);
    await until(async () => (await rig.w.engine()).discovery.roundSettled, 'discovery settled', 10_000);
    const d = await rig.w.describe(false);
    try {
      assert.equal(d.spinner, false, 'an infinitely rotating .spin is on screen while waiting for the receiver, not discovering');
    } finally {
      await rig.w.cmd('openfile.test.click', { act: 'cancel-transfer', peer: t.id });
      await until(async () => (await rig.w.engine()).transfers.length === 0, 'cancelled');
    }
  });

  it('declined by the receiver: "Fresh declined." in the row; an immediate retry is answered "busy" (30 s cooldown) with the specified wording', async () => {
    fresh.auto.setPolicy({ prompt: 'decline' });
    await stageSynthetic();
    await rig.w.cmd('openfile.test.click', { act: 'send', peer: freshId });
    await until(async () => (await rig.w.engine()).transfers.length === 1, 'transfer', 15_000);
    // already verified in the previous test? (pin happens only on completion) -> the confirm may come again
    const maybe = await until(async () => (await rig.w.engine()).transfers.find((x: any) => x.state === 'confirm'), 'confirm', 8000).catch(() => undefined);
    if (maybe) await rig.w.cmd('openfile.test.click', { act: 'confirm-yes' });
    assert.match(await note(/Fresh declined\./), /Fresh declined\./);
    // second attempt right away
    await stageSynthetic();
    await rig.w.cmd('openfile.test.click', { act: 'send', peer: freshId });
    const m = await until(async () => {
      const t = (await rig.w.engine()).transfers.find((x: any) => x.state === 'confirm');
      if (t) await rig.w.cmd('openfile.test.click', { act: 'confirm-yes' });
      return (await rig.w.describe(false)).errors.find((e: string) => /busy/.test(e));
    }, 'the busy message', 20_000);
    assert.match(m, /Fresh is busy right now\. Try again in a moment\./);
    fresh.auto.setPolicy({ prompt: 'ignore' });
  });

  it('first full transfer pins both sides; later requests from a pinned sender show a plain "Accept"', async () => {
    await rig.w.cmd('openfile.test.click', { act: 'clear-staged' }).catch(() => undefined);
    const f = path.join(rig.tmp, 'pin1.txt');
    fs.writeFileSync(f, 'pin');
    await see(pin);
    const r = await pin.api.send(me, { kind: 'paths', paths: [f] });
    assert.equal(r.ok, true);
    const p1 = await until(async () => (await rig.w.engine()).prompts[0], 'request from Pin', 20_000);
    assert.equal(p1.needsVerification, true);
    assert.equal(p1.acceptLabel, 'Accept · code matches');
    const first = (await rig.w.describe(false)).banners.find((b: any) => b.kind === 'request');
    assert.match(first.text, new RegExp(`Check their screen shows ${p1.sas}`), 'first contact: the code is on the banner');
    await rig.w.cmd('openfile.test.click', { act: 'accept-verified' });
    await until(() => fs.existsSync(path.join(rig.saved, 'pin1.txt')), 'received', 30_000);
    await until(async () => (await rig.w.engine()).peers.find((p: any) => p.id === pinId)?.trust === 'pinned', 'Pin pinned', 15_000);
  });

  it('receiver accepts a pinned sender\'s request, then cancels with the × on the receiving row: the sender is told, nothing remains on disk', async () => {
    const big = sparse(path.join(rig.tmp, 'cancel-recv.bin'), 1_500_000_000);
    await see(pin);
    const r = await pin.api.send(me, { kind: 'paths', paths: [big] });
    assert.equal(r.ok, true);
    const p = await until(async () => (await rig.w.engine()).prompts[0], 'request', 20_000);
    assert.equal(p.needsVerification, false);
    const d = await rig.w.describe(false);
    const known = d.banners.find((b: any) => b.kind === 'request');
    assert.deepEqual(known.buttons.map((b: any) => b.label), ['Decline', 'Accept']);
    assert.ok(!known.text.includes(p.sas), 'a remembered device shows no code');
    assert.match(known.text, /Known device/);
    await rig.w.cmd('openfile.test.click', { act: 'accept' });
    const t = await until(async () => (await rig.w.engine()).transfers.find((x: any) => x.direction === 'receive' && x.bytes > 50_000_000), 'receiving with progress', 30_000);
    const bar = await rig.w.cmd<any>('openfile.test.statusBar');
    assert.equal(bar.progress.visible, true, 'status bar transfer item while receiving');
    assert.match(bar.progress.text, /^\$\(cloud-download\) \d+%$/);
    assert.equal((await rig.w.cmd<{ clicked: boolean }>('openfile.test.click', { act: 'cancel-transfer', peer: t.id })).clicked, true);
    const res = await pin.waitResult(r.ok ? r.transferId : '', 30_000);
    assert.equal(res.ok, false);
    await until(async () => (await rig.w.engine()).transfers.length === 0, 'receive row gone');
    assert.deepEqual(names(rig.saved).filter((n) => n !== 'pin1.txt'), [], 'no partial file / temp dir left in the save folder');
    assert.equal((await rig.w.describe(false)).staged, null);
    fs.rmSync(big, { force: true });
  });

  it('sender cancels mid-send with the × in the peer row; the receiver keeps nothing', async () => {
    const big = sparse(path.join(rig.tmp, 'cancel-send.bin'), 1_800_000_000);
    pin.auto.setPolicy({ prompt: 'accept', confirm: 'yes' });
    const r = await rig.w.cmd<{ ok: boolean; transferId: string }>('openfile.test.sendPaths', pinId, [big]);
    assert.equal(r.ok, true, JSON.stringify(r));
    const t = await until(async () => (await rig.w.engine()).transfers.find((x: any) => x.state === 'sending' && x.bytes > 50_000_000), 'sending with progress', 40_000);
    const d = await rig.w.describe(false);
    const row = d.peers.find((p: any) => p.id === pinId);
    assert.equal(row.transfer, 'sending');
    assert.match(row.progressWidth ?? '', /%$/);
    const bar = await rig.w.cmd<any>('openfile.test.statusBar');
    assert.equal(bar.progress.visible, true, 'status bar transfer item while sending');
    assert.match(bar.progress.text, /^\$\(cloud-upload\) \d+%$/);
    await rig.w.cmd('openfile.test.click', { act: 'cancel-transfer', peer: t.id });
    await until(async () => (await rig.w.engine()).transfers.length === 0, 'transfer gone', 20_000);
    await sleep(1500);
    assert.deepEqual(names(pin.opts.saveLocation!), [], 'receiver left with a partial file or temp dir');
    await until(async () => !(await rig.w.cmd<any>('openfile.test.statusBar')).progress.visible, 'the transfer status item to disappear', 10_000);
    const hist = (await rig.w.engine()).history[0];
    assert.equal(hist.status, 'cancelled');
    fs.rmSync(big, { force: true });
  });

  it('receiver declines from the banner with Decline; the sender sees "declined" and the banner is gone', async () => {
    const f = path.join(rig.tmp, 'decl.txt');
    fs.writeFileSync(f, 'x');
    await see(pin);
    const r = await pin.api.send(me, { kind: 'paths', paths: [f] });
    assert.equal(r.ok, true);
    await until(async () => (await rig.w.engine()).prompts.length === 1, 'request');
    await rig.w.cmd('openfile.test.click', { act: 'decline' });
    const res = await pin.waitResult(r.ok ? r.transferId : '');
    assert.equal(res.ok, false);
    assert.match(res.message, /declined/i);
    await until(async () => (await rig.w.engine()).prompts.length === 0, 'banner gone');
    assert.equal((await rig.w.cmd<any>('openfile.test.statusBar')).request.visible, false);
    await sleep(31_000); // the 30 s cooldown after a decline (spec section 1)
  });

  it('sender cancels while the banner is up: banner and status bar item are withdrawn; a late toast button says "That request is no longer pending."', async () => {
    const f = path.join(rig.tmp, 'wd.txt');
    fs.writeFileSync(f, 'x');
    // panel hidden for this window: the request is announced with a native toast
    await rig.w.cmd('openfile.test.setVisible', false, true);
    await see(pin);
    const r = await pin.api.send(me, { kind: 'paths', paths: [f] });
    assert.equal(r.ok, true);
    const toast = await until(async () => (await rig.w.cmd<any[]>('openfile.test.notifications')).find((n) => /wants to send you/.test(n.message) && n.answered === undefined), 'the toast', 20_000);
    assert.deepEqual(toast.buttons, ['Accept', 'Decline', 'Details']);
    assert.equal((await rig.w.cmd<any>('openfile.test.statusBar')).request.visible, true);
    await pin.api.cancelTransfer(r.ok ? r.transferId : '');
    await until(async () => (await rig.w.engine()).prompts.length === 0, 'prompt withdrawn', 15_000);
    await until(async () => !(await rig.w.cmd<any>('openfile.test.statusBar')).request.visible, 'status bar item gone');
    const before = (await ui<any[]>(`return globalThis.__val.msgs.map(m => m.message)`)).length;
    assert.equal(await rig.w.cmd('openfile.test.pressNotification', toast.id, 'Accept'), true);
    const m = await until(async () => (await ui<string[]>(`return globalThis.__val.msgs.map(m => m.message)`)).slice(before).find((x) => x === 'That request is no longer pending.'), 'the "no longer pending" message', 10_000);
    assert.equal(m, 'That request is no longer pending.');
    assert.equal((await rig.w.engine()).transfers.length, 0, 'pressing Accept late must not start anything');
    await rig.w.cmd('openfile.test.setVisible', true, true);
  });

  it('a toast answered after the request was resolved ELSEWHERE (Decline in the panel) also says it is no longer pending', async () => {
    const f = path.join(rig.tmp, 'late.txt');
    fs.writeFileSync(f, 'x');
    await rig.w.cmd('openfile.test.setVisible', false, true);
    await see(pin);
    const r = await pin.api.send(me, { kind: 'paths', paths: [f] });
    assert.equal(r.ok, true);
    const toast = await until(async () => (await rig.w.cmd<any[]>('openfile.test.notifications')).filter((n) => /wants to send you 1 item \(1 B\)/.test(n.message) && n.answered === undefined).pop(), 'the toast', 20_000);
    await rig.w.cmd('openfile.test.answerPrompt', 'decline');
    await until(async () => (await rig.w.engine()).prompts.length === 0, 'resolved');
    const before = (await ui<any[]>(`return globalThis.__val.msgs`)).length;
    await rig.w.cmd('openfile.test.pressNotification', toast.id, 'Details');
    await sleep(500);
    const msgs = (await ui<Array<{ message: string }>>(`return globalThis.__val.msgs`)).slice(before).map((x) => x.message);
    assert.ok(msgs.includes('That request is no longer pending.'), `Details on a resolved request: ${JSON.stringify(msgs)}`);
    await rig.w.cmd('openfile.test.setVisible', true, true);
  });

  it('receiver cancels the "<name> is connecting" banner (sender has not confirmed the code yet): the sender is told, nothing is asked', async () => {
    await sleep(31_000); // Fresh declined earlier: wait out any cooldown for this device
    fresh.auto.setPolicy({ prompt: 'ignore', confirm: 'ignore' });
    await see(fresh);
    const f = path.join(rig.tmp, 'conn.txt');
    fs.writeFileSync(f, 'x');
    const r = await fresh.api.send(me, { kind: 'paths', paths: [f] });
    assert.equal(r.ok, true, JSON.stringify(r));
    const c = await until(async () => (await rig.w.engine()).connecting[0], 'the connecting entry', 20_000);
    const d = await rig.w.describe(false);
    const ban = d.banners.find((b: any) => b.kind === 'connecting');
    assert.match(ban.text, /Fresh is connecting/);
    assert.match(ban.text, /\d{3} \d{3}/);
    assert.equal((await rig.w.cmd<{ clicked: boolean }>('openfile.test.click', { act: 'cancel-transfer', peer: c.id })).clicked, true);
    await until(async () => (await rig.w.engine()).connecting.length === 0, 'banner gone', 10_000);
    const res = await fresh.waitResult(r.ok ? r.transferId : '', 20_000);
    assert.equal(res.ok, false);
    fresh.auto.setPolicy({ prompt: 'ignore', confirm: 'yes' });
  });

  it('[recent] "Open" in Recent opens the received file in the EDITOR (by history id); Forget device returns the person to "New device"', async () => {
    const d0 = await rig.w.describe(false);
    const row = d0.recent.find((r: any) => r.title === 'pin1.txt');
    assert.ok(row, `Recent lists pin1.txt: ${JSON.stringify(d0.recent.map((r: any) => r.title))}`);
    assert.equal((await rig.w.cmd<{ clicked: boolean }>('openfile.test.click', { act: 'history-open', peer: row.id })).clicked, true);
    const open = (await until(async () => ui<string | null>(`return vscode.window.activeTextEditor ? vscode.window.activeTextEditor.document.uri.fsPath : null`), 'the editor to open the file', 10_000)) as string;
    assert.ok(samePath(open, path.join(rig.saved, 'pin1.txt')), `the editor opened ${open}`);
    // Forget device through the ... menu
    await rig.w.cmd('openfile.test.click', { act: 'peer-menu', peer: pinId });
    const menu = await until(async () => (await rig.w.describe(false)).peers.find((p: any) => p.id === pinId && p.menuOpen), 'menu open');
    assert.ok(menu);
    assert.equal((await rig.w.cmd<{ clicked: boolean }>('openfile.test.click', { act: 'forget', peer: pinId })).clicked, true);
    await until(async () => (await rig.w.describe(false)).peers.find((p: any) => p.id === pinId)?.badges.includes('New'), 'the person to be a new device again', 10_000);
  });

  it('[restart] name, identity and history survive an editor restart on the same profile', async () => {
    const before = await rig.w.engine();
    rig.w = await rig.ed.restart();
    await until(async () => (await rig.w.info()).phase === 'running', 'engine after restart', 60_000);
    await until(async () => (await rig.w.engine()).self.id, 'identity after restart', 30_000);
    const after = await rig.w.engine();
    assert.equal(after.self.name, before.self.name);
    assert.equal(after.self.id, before.self.id, 'same device id after restart (key persisted)');
    assert.ok(after.history.some((h: any) => h.names?.includes('pin1.txt')), 'history persisted');
    assert.equal(after.onboardingNeeded, false);
  });
});
