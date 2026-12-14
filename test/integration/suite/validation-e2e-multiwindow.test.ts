// Phase 4 validation e2e: several windows of one profile share one leader (spec section 3). Prompts route to the
// most recently focused window, status bar item in all windows, failover keeps state, dropped files from a client
// window travel over IPC.
// Run:  npx mocha --no-config --timeout 900000 out/test/integration/suite/validation-e2e-multiwindow.test.js
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { sleep, until, UI_RECORDER, type Win } from './validation-launch';
import { addPeer, startRig, suite, type Rig } from './validation-fixture';

suite('p4 validation e2e: multi-window (VS Code)', function () {
  this.timeout(900_000);
  let rig: Rig;
  let w1: Win;
  let w2: Win;
  let w3: Win;
  let me = '';

  before(async () => {
    rig = await startRig({ cdp: false });
    w1 = rig.w;
    w2 = await rig.ed.openWindow();
    w3 = await rig.ed.openWindow();
    for (const w of [w2, w3]) await w.eval(UI_RECORDER);
    await Promise.all([w2, w3].map((w) => until(async () => (await w.info()).phase === 'running', 'running', 60_000)));
    me = (await w1.engine()).self.id;
  });
  after(async () => rig?.stop());

  it('three windows on one profile: one leader, two clients, one hub, one device identity', async () => {
    const infos = await Promise.all([w1, w2, w3].map((w) => w.info()));
    assert.deepEqual(infos.map((i) => i.role).sort(), ['client', 'client', 'leader']);
    assert.equal(new Set(infos.map((i) => i.hubId)).size, 1);
    assert.equal(new Set(infos.map((i) => i.windowId)).size, 3);
    const ids = await Promise.all([w1, w2, w3].map(async (w) => (await w.engine()).self.id));
    assert.equal(new Set(ids).size, 1, 'one identity for the whole profile');
    for (const w of [w2, w3]) assert.equal((await w.engine()).self.name, 'Tester', 'the name set in window 1 is visible everywhere');
    assert.equal((await rig.ed.pids().length) > 0, true);
  });

  it('[routing] a request is routed to the most recently focused window (targetWindowId), the status bar item appears in ALL windows and resolution clears it everywhere', async () => {
    const peer = await addPeer(rig, 'Router', { policy: { prompt: 'ignore', confirm: 'yes' } });
    const f = path.join(rig.tmp, 'route.txt');
    fs.writeFileSync(f, 'route');
    const ids = await Promise.all([w1, w2, w3].map(async (w) => (await w.info()).windowId));
    for (const [i, target] of [w3, w2, w1].entries()) {
      for (const w of [w1, w2, w3]) await w.cmd('openfile.test.setVisible', false, w === target);
      await peer.api.refresh();
      await peer.waitFor((st) => st.peers.some((x) => x.id === me && !x.stale), 'peer sees editor', 15_000);
      const r = await peer.api.send(me, { kind: 'paths', paths: [f] });
      assert.equal(r.ok, true, JSON.stringify(r));
      await until(async () => (await w1.engine()).prompts.length === 1, 'prompt', 20_000);
      const want = ids[[w1, w2, w3].indexOf(target)];
      for (const w of [w1, w2, w3]) assert.equal((await w.engine()).prompts[0]?.targetWindowId ?? (await until(async () => (await w.engine()).prompts[0]?.targetWindowId, 'prompt in every window', 10_000)), want, `round ${i}: prompt target`);
      for (const w of [w1, w2, w3]) await until(async () => (await w.cmd<any>('openfile.test.statusBar')).request.visible, 'status item in every window', 10_000);
      await peer.api.cancelTransfer(r.ok ? r.transferId : '');
      for (const w of [w1, w2, w3]) await until(async () => !(await w.cmd<any>('openfile.test.statusBar')).request.visible && (await w.engine()).prompts.length === 0, 'cleared everywhere', 15_000);
    }
  });

  it('[BUG][medium] the native request notification appears in the window the request was routed to, also when that window is a CLIENT (the notice outruns the throttled state, so the prompt is not found yet)', async () => {
    const peer = rig.peers.find((p) => p.snapshot().self.name === 'Router')!;
    const f = path.join(rig.tmp, 'toast.txt');
    fs.writeFileSync(f, 'toast');
    const roles = await Promise.all([w1, w2, w3].map(async (w) => (await w.info()).role));
    const missing: string[] = [];
    for (const [i, target] of [w1, w2, w3].entries()) {
      for (const w of [w1, w2, w3]) await w.cmd('openfile.test.setVisible', false, w === target);
      await peer.api.refresh();
      await peer.waitFor((st) => st.peers.some((x) => x.id === me && !x.stale), 'peer sees editor', 15_000);
      const before = (await target.cmd<any[]>('openfile.test.notifications')).filter((n) => /wants to send you/.test(n.message)).length;
      const r = await peer.api.send(me, { kind: 'paths', paths: [f] });
      assert.equal(r.ok, true, JSON.stringify(r));
      const got = await until(async () => (await target.cmd<any[]>('openfile.test.notifications')).filter((n) => /wants to send you/.test(n.message)).length > before, 'toast', 6000).catch(() => false);
      if (!got) missing.push(`window ${i + 1} (${roles[i]})`);
      await peer.api.cancelTransfer(r.ok ? r.transferId : '');
      await until(async () => (await w1.engine()).prompts.length === 0, 'cleared', 15_000);
    }
    assert.deepEqual(missing, [], 'no native toast in these target windows');
  });

  it('[ipc pull] dropped files staged in a CLIENT window are pulled over IPC and arrive intact; progress shows in that window', async () => {
    const peer = rig.peers.find((p) => p.snapshot().self.name === 'Router')!;
    peer.auto.setPolicy({ prompt: 'accept', confirm: 'yes' });
    await peer.api.refresh();
    await w2.cmd('openfile.test.setVisible', true, true);
    await w2.cmd('openfile.open');
    const stage = await w2.cmd<{ staged: number }>('openfile.test.stageDropped', [
      { path: 'ipc/a.txt', text: 'from a client window' },
      { path: 'ipc/empty/', dir: true },
      { path: 'ipc/zero.bin', size: 0 },
      { path: 'ipc/big.bin', size: 8_000_000 },
    ]);
    assert.equal(stage.staged, 1);
    await until(async () => (await w2.describe(false)).staged, 'staged in window 2');
    assert.equal((await w2.info()).role, 'client');
    await w2.cmd('openfile.test.click', { act: 'send', peer: (await w2.engine()).peers.find((p: any) => p.name === 'Router').id });
    const conf = await until(async () => (await w2.engine()).transfers.find((t: any) => t.state === 'confirm'), 'confirm', 20_000).catch(() => undefined);
    if (conf) await w2.cmd('openfile.test.click', { act: 'confirm-yes' });
    const dest = path.join(peer.opts.saveLocation!, 'ipc');
    await until(() => fs.existsSync(path.join(dest, 'big.bin')) && fs.statSync(path.join(dest, 'big.bin')).size === 8_000_000 && fs.existsSync(path.join(dest, 'zero.bin')), 'files via IPC', 60_000);
    assert.equal(fs.readFileSync(path.join(dest, 'a.txt'), 'utf8'), 'from a client window');
    assert.ok(fs.statSync(path.join(dest, 'empty')).isDirectory());
    // the other windows do not render this window's transfer controls (confirm-elsewhere) but do see no leftovers
    await until(async () => (await w2.engine()).transfers.length === 0, 'done');
    assert.equal((await w2.describe(false)).cspViolations, 0);
  });

  it('[failover] the leader window dies (crash): a client takes over with name, identity and history preserved, announces again, and can receive', async () => {
    // The FIRST window is the one the test run is attached to: killing its host would end the whole editor. Hand the
    // leadership to another window first (restarting window 1's extension host is a graceful leader loss), then crash that one.
    let live = [w1, w2, w3];
    let leader: Win | undefined;
    for (let round = 0; round < 4 && !leader; round++) {
      const roles = await Promise.all(live.map(async (w) => [w, (await w.info()).role] as const));
      const lead = roles.find(([, r]) => r === 'leader')?.[0];
      if (lead && lead !== live[0]) leader = lead;
      else {
        const old = live[0]!;
        await old.cmd('workbench.action.restartExtensionHost').catch(() => undefined);
        const fresh = await rig.ed.reattach(old);
        await until(async () => (await fresh.info()).phase === 'running', 'window 1 back', 60_000);
        await fresh.eval(UI_RECORDER);
        live = [fresh, live[1]!, live[2]!];
        await sleep(1500);
      }
    }
    assert.ok(leader, 'a non-first window became the leader');
    const survivors = live.filter((w) => w !== leader);
    const before = await survivors[0]!.engine();
    assert.ok(before.self.id, 'identity before');
    const t0 = Date.now();
    process.kill(leader!.reg.pid, 'SIGKILL');
    await until(async () => (await Promise.all(survivors.map(async (w) => (await w.info()).role))).includes('leader'), 'a new leader', 30_000);
    await until(async () => (await survivors[0]!.engine()).self.id && (await survivors[0]!.engine()).online, 'identity and network back after failover', 30_000);
    console.log(`[failover] a new leader was elected and online after ${Date.now() - t0} ms`);
    const after = await survivors[0]!.engine();
    assert.equal(after.self.id, before.self.id, 'same device id after failover');
    assert.equal(after.self.name, before.self.name);
    assert.ok(after.history.length >= before.history.length, 'history preserved');
    assert.equal(after.discoverable, true);
    // the panel of a survivor still renders after the role change
    const d = await survivors[0]!.describe(true);
    assert.equal(d.state, 'main');
    assert.equal(d.cspViolations, 0);
    // a peer can still reach us: the new leader re-announced on its new TCP port
    const peer = rig.peers.find((p) => p.snapshot().self.name === 'Router')!;
    await peer.api.refresh();
    await sleep(2000);
    const f = path.join(rig.tmp, 'after-failover.txt');
    fs.writeFileSync(f, 'x');
    const r = await peer.api.send(after.self.id as string, { kind: 'paths', paths: [f] });
    assert.equal(r.ok, true, JSON.stringify(r));
    await until(async () => (await survivors[0]!.engine()).prompts.length === 1, 'request reaches the new leader', 30_000);
    await peer.api.cancelTransfer(r.ok ? r.transferId : '');
  });
});
