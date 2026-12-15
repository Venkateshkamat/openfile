// e2e: real OS drops through CDP (the spike recipe), limits, sends of dropped selections,
// cancel at every stage, withdrawal, hiding / reloading the webview mid-transfer. VS Code only (needs CDP).
// Run:  npm run test:e2e -- drop
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { cdpConnect, dragDrop, evalInWebview, openfileSession, sleep, until, type CdpClient } from './launch';
import { addPeer, cdpSuite, mkfiles, noteSkip, sparse as makeSparse, startRig, tree, type Rig } from './fixture';

cdpSuite('e2e: dropping real files (CDP, VS Code)', function () {
  this.timeout(900_000);
  let rig: Rig;
  let c: CdpClient;
  let s: string;
  let fx: string;
  const ev = <T>(js: string): Promise<T> => evalInWebview<T>(c, s, js);

  const target = async (): Promise<{ x: number; y: number }> => {
    // The panel may still be rendering (after the previous test reset it) on a slow runner: wait for the drop zone to exist.
    return until(
      async () => (await ev<{ x: number; y: number } | null>(`const d = D.querySelector('.drop') || D.getElementById('scroller'); if (!d) return null; const b = d.getBoundingClientRect(); return b.width && b.height ? { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) } : null;`)) ?? undefined,
      'the drop zone',
      20_000,
    );
  };
  const drop = async (...files: string[]): Promise<void> => {
    const t = await target();
    await dragDrop(c, s, t.x, t.y, files);
  };
  const staged = async (): Promise<any> => (await rig.w.describe(false)).staged;
  /** Click Send for `peerId` and answer the code question if it is asked, until the transfer is past verification. */
  const sendAndConfirm = async (peerId: string, state = 'sending'): Promise<any> => {
    await rig.w.cmd('openfile.test.click', { act: 'send', peer: peerId });
    return until(async () => {
      const e = await rig.w.engine();
      if (e.transfers.some((t: any) => t.state === 'confirm')) await rig.w.cmd('openfile.test.click', { act: 'confirm-yes' });
      return e.transfers.find((t: any) => t.state === state && (state !== 'sending' || t.bytes > 0));
    }, `transfer state ${state} (engine: ${'see snapshot'})`, 40_000, 200);
  };
  const clear = async (): Promise<void> => {
    await rig.w.cmd('openfile.test.click', { act: 'clear-staged' }).catch(() => undefined);
    await until(async () => !(await staged()), 'staging cleared', 10_000);
  };

  before(async () => {
    rig = await startRig();
    c = await cdpConnect(rig.ed.cdpPort);
    s = await openfileSession(c);
    fx = path.join(rig.tmp, 'fx');
    fs.mkdirSync(fx);
    await addPeer(rig, 'Dest', { policy: { prompt: 'accept', confirm: 'yes' } });
  });
  after(async () => {
    c?.close();
    await rig?.stop();
  });

  it('a folder with nested empty dirs, unicode names, 0-byte files and awkward names is staged, sent and arrives byte-identical (structure incl. empty dirs)', async () => {
    const root = path.join(fx, 'proj');
    if (process.platform === 'win32') noteSkip('drop: folder tree', 'the file name with " < > cannot exist on Windows, so the sanitizer case is not part of the tree here');
    mkfiles(root, {
      'a/b/c/': null,
      'empty/': null,
      'zero.bin': 0,
      '日本語/ファイル.txt': 'konnichiwa',
      'émoji-😀.txt': 'emoji',
      'a b.txt': 'space',
      '.hidden': 'dot',
      // Windows cannot create a file name with " < > (it is the receiver's sanitizer that is under test, on every OS it runs on).
      ...(process.platform === 'win32' ? {} : { 'weird "quote" & <tag>.txt': 'weird' }),
      'deep/x/y/z/leaf.txt': 'leaf',
      'big.bin': 3_000_000,
    });
    const lone = path.join(fx, 'lone.txt');
    fs.writeFileSync(lone, 'lone file');
    await drop(root, lone);
    const st = await until(async () => staged(), 'the staged list', 20_000);
    assert.deepEqual(st.items.map((i: any) => i.name).sort(), ['lone.txt', 'proj']);
    assert.equal(st.error, null);
    // Send
    const dest = rig.peers[0]!;
    await rig.w.cmd('openfile.test.click', { act: 'send', peer: dest.id });
    const conf = await until(async () => (await rig.w.engine()).transfers.find((t: any) => t.state === 'confirm'), 'confirm state', 20_000).catch(() => undefined);
    if (conf) await rig.w.cmd('openfile.test.click', { act: 'confirm-yes' });
    const recv = dest.opts.saveLocation!;
    await until(() => fs.existsSync(path.join(recv, 'lone.txt')) && fs.existsSync(path.join(recv, 'proj', 'big.bin')), 'files to arrive', 60_000);
    await until(async () => (await rig.w.engine()).transfers.length === 0, 'transfer to finish', 30_000);
    const want: Record<string, string> = {};
    // names with " < > are replaced by _ by the sender's cross-platform sanitizer (spec section 5: same on every OS)
    for (const [k, v] of Object.entries(tree(root))) want[`proj/${k}`.replace('weird "quote" & <tag>.txt', 'weird _quote_ & _tag_.txt')] = v;
    const got = tree(recv);
    assert.equal(got['lone.txt'], tree(fx)['lone.txt']);
    const gotProj: Record<string, string> = {};
    for (const [k, v] of Object.entries(got)) if (k.startsWith('proj/') && k !== 'proj/') gotProj[k] = v;
    assert.deepEqual(gotProj, want, 'received tree differs from the dropped tree (empty dirs, unicode, zero-byte, dotfiles)');
    for (const e of ['proj/a/b/c/', 'proj/empty/']) assert.equal(gotProj[e], 'dir', `empty dir ${e} was recreated`);
  });

  it('[limits] more than 10,000 entries: inline over-limit error, Send disabled, nothing is sent', async () => {
    const many = path.join(fx, 'many');
    fs.mkdirSync(many);
    for (let i = 0; i < 10_001; i++) fs.writeFileSync(path.join(many, `f${i}`), '');
    await clear();
    await drop(many);
    const st = await until(async () => staged(), 'staged list for the huge folder', 60_000);
    assert.match(st.error ?? '', /more than 10,000 items/);
    const d = await rig.w.describe(false);
    const sendBtns = d.buttons.filter((b: any) => b.act === 'send');
    assert.ok(sendBtns.length > 0 && sendBtns.every((b: any) => !b.enabled), `Send must be disabled: ${JSON.stringify(sendBtns)}`);
    assert.equal((await rig.w.cmd<{ clicked: boolean }>('openfile.test.click', { act: 'send' })).clicked, false);
    await clear();
  });

  it('[limits] more than 2 GB (sparse files): inline over-limit error, Send disabled; exactly 2,000,000,000 bytes is allowed', async () => {
    const big = path.join(fx, 'big');
    fs.mkdirSync(big);
    const sparse = (p: string, n: number): void => void makeSparse(p, n);
    sparse(path.join(big, 'a.bin'), 1_500_000_000);
    sparse(path.join(big, 'b.bin'), 600_000_000);
    await clear();
    await drop(big);
    const st = await until(async () => staged(), 'staged list for the >2 GB folder', 30_000);
    assert.match(st.error ?? '', /more than 2 GB/);
    const d = await rig.w.describe(false);
    assert.ok(d.buttons.filter((b: any) => b.act === 'send').every((b: any) => !b.enabled));
    await clear();
    const exact = path.join(fx, 'exact.bin');
    sparse(exact, 2_000_000_000);
    await drop(exact);
    const st2 = await until(async () => staged(), 'staged exactly 2 GB', 20_000);
    assert.equal(st2.error, null, 'exactly 2,000,000,000 bytes is within the limit');
    await clear();
    const over = path.join(fx, 'over.bin');
    sparse(over, 2_000_000_001);
    await drop(over);
    const st3 = await until(async () => staged(), 'staged 2 GB + 1', 20_000);
    assert.match(st3.error ?? '', /more than 2 GB/);
    await clear();
  });

  it('[drag state] a file drag over the panel shows the dragging state; a drag that is not files does not', async () => {
    const t = await target();
    const data = { items: [], files: [path.join(fx, 'lone.txt')], dragOperationsMask: 1 };
    await c.send('Input.dispatchDragEvent', { type: 'dragEnter', x: t.x, y: t.y, data }, s);
    await c.send('Input.dispatchDragEvent', { type: 'dragOver', x: t.x, y: t.y, data }, s);
    await sleep(200);
    assert.equal(await ev<boolean>(`return D.getElementById('pane').classList.contains('dragging')`), true);
    // (CDP's dragCancel does not synthesise the dragleave a real Esc / leaving the view produces, so "clears afterwards" is not asserted here)
    await c.send('Input.dispatchDragEvent', { type: 'dragCancel', x: t.x, y: t.y, data }, s);
  });

  it('[progress rate] at most 10 progress messages / bar updates per second reach the webview during a fast send', async function () {
    await clear();
    const f = path.join(fx, 'rate.bin');
    makeSparse(f, 1_200_000_000);
    await drop(f);
    await until(async () => staged(), 'staged');
    // (one listener and one observer at a time: a retried attempt must not count its own earlier listeners again)
    await ev(`if (W.__rate) { W.removeEventListener('message', W.__rate.h); W.__rate.mo.disconnect(); }
      W.__t = []; W.__mut = [];
      const h = (e) => { if (e.data && e.data.type === 'progress') W.__t.push(performance.now()); };
      W.addEventListener('message', h);
      const mo = new MutationObserver(() => W.__mut.push(performance.now()));
      mo.observe(D.getElementById('scroller'), { subtree: true, attributes: true, attributeFilter: ['style'] });
      W.__rate = { h, mo }; return 1;`);
    const dest = rig.peers[0]!;
    const tr = await sendAndConfirm(dest.id);
    try {
      await sleep(3000);
      const r = await ev<{ t: number[]; mut: number[] }>(`return { t: W.__t, mut: W.__mut };`);
      const peak = (a: number[]): number => Math.max(0, ...a.map((x) => a.filter((y) => y >= x && y < x + 1000).length));
      console.log(`[progress rate] ${r.t.length} progress messages, peak ${peak(r.t)}/s; ${r.mut.length} bar mutations, peak ${peak(r.mut)}/s`);
      assert.ok(r.t.length > 5, `expected progress messages while sending, got ${r.t.length}`);
      // Spec §2.5 limits RENDERS to 10/s: the webview's own throttle enforces that, so the bar-mutation peak is strict.
      // Messages are posted >= 110 ms apart, but the editor delivers them to the webview in small clumps, so their ARRIVAL
      // times can put 11 in one sliding second: the arrival average must be <= 10/s, the arrival peak may carry jitter (<= 12).
      const span = r.t.length > 1 ? (r.t[r.t.length - 1]! - r.t[0]!) / 1000 : 1;
      assert.ok((r.t.length - 1) / span <= 10, `average progress messages per second: ${((r.t.length - 1) / span).toFixed(2)}`);
      assert.ok(peak(r.t) <= 12, `progress messages in one second: ${peak(r.t)}`);
      assert.ok(peak(r.mut) <= 10, `bar style mutations in one second: ${peak(r.mut)}`);
    } finally {
      // Always stop the transfer: a failed attempt must not leave a 1.2 GB send running into the next test.
      await rig.w.cmd('openfile.test.click', { act: 'cancel-transfer', peer: tr.id }).catch(() => undefined);
      await until(async () => (await rig.w.engine()).transfers.length === 0, 'cancelled');
      await sleep(500);
      await clear();
    }
  });

  it('[hidden mid-send] hiding the panel mid-transfer does not stop a dropped-file send; progress resumes when shown', async () => {
    await clear();
    const f = path.join(fx, 'hidden.bin');
    makeSparse(f, 700_000_000);
    await drop(f);
    await until(async () => staged(), 'staged');
    const dest = rig.peers[0]!;
    await sendAndConfirm(dest.id);
    await rig.w.cmd('workbench.action.closeSidebar');
    await until(async () => !(await rig.w.info()).panelVisible, 'panel hidden');
    const recv = path.join(dest.opts.saveLocation!, 'hidden.bin');
    await until(() => fs.existsSync(recv) && fs.statSync(recv).size === 700_000_000, 'the whole file to arrive while hidden', 120_000);
    await rig.w.cmd('openfile.open');
    await until(async () => (await rig.w.engine()).transfers.length === 0, 'transfer finished');
    const h = (await rig.w.engine()).history[0];
    assert.equal(h.status, 'completed');
    fs.rmSync(recv, { force: true });
  });

  it('[BUG][medium] [webview reload mid-send] Developer: Reload Webviews while a dropped-file send runs: the transfer ends cleanly, the panel recovers, nothing is left behind', async () => {
    await clear();
    const f = path.join(fx, 'reload.bin');
    makeSparse(f, 1_500_000_000);
    await drop(f);
    await until(async () => staged(), 'staged');
    const dest = rig.peers[0]!;
    await sendAndConfirm(dest.id);
    await rig.w.cmd('workbench.action.webview.reloadWebviewAction');
    await until(async () => (await rig.w.engine()).transfers.length === 0, 'the transfer to end after the reload', 90_000);
    s = await until(async () => openfileSession(c).catch(() => undefined), 'new webview target', 15_000);
    const d = await until(async () => {
      const x = await rig.w.describe(false).catch(() => undefined);
      return x && x.state === 'main' ? x : undefined;
    }, 'the panel to render again', 30_000);
    assert.equal(d.staged, null);
    assert.equal(d.peers.every((p: any) => p.transfer === null || p.transfer === 'outcome'), true, `no stuck transfer row: ${JSON.stringify(d.peers.map((p: any) => [p.transfer, p.transferText]))}`);
    assert.equal(d.cspViolations, 0);
    const leftovers = fs.existsSync(dest.opts.saveLocation!) ? fs.readdirSync(dest.opts.saveLocation!).filter((n) => n.startsWith('.openfile-') || n === 'reload.bin') : [];
    assert.deepEqual(leftovers, [], 'the receiver must not keep a partial file or temp dir');
    // and the panel can send again
    await clear();
    const small = path.join(fx, 'after-reload.txt');
    fs.writeFileSync(small, 'again');
    await drop(small);
    await until(async () => staged(), 'staged after reload');
    await rig.w.cmd('openfile.test.click', { act: 'send', peer: dest.id });
    await until(async () => {
      if ((await rig.w.engine()).transfers.some((t: any) => t.state === 'confirm')) await rig.w.cmd('openfile.test.click', { act: 'confirm-yes' });
      return fs.existsSync(path.join(dest.opts.saveLocation!, 'after-reload.txt'));
    }, 'the post-reload send to arrive', 40_000, 250);
  });
});

cdpSuite('e2e: drop while unnamed or off (CDP, VS Code)', function () {
  this.timeout(300_000);

  it('[BUG][low] dropping while OFF shows the note "Set your name and turn on Discoverable to share files." and stages nothing; while UNNAMED nothing is staged', async () => {
    const rig = await startRig();
    const c = await cdpConnect(rig.ed.cdpPort);
    try {
      const s = await openfileSession(c);
      const f = path.join(rig.tmp, 'x.txt');
      fs.writeFileSync(f, 'x');
      await rig.w.cmd('openfile.test.setDiscoverable', false);
      await until(async () => (await rig.w.describe(false)).state === 'off', 'off');
      await evalInWebview(c, s, `W.__drops = 0; W.__effects = []; D.addEventListener('drop', () => W.__drops++); D.addEventListener('dragover', (e) => W.__effects.push(e.dataTransfer.dropEffect), true); return 1;`);
      await dragDrop(c, s, 150, 200, [f]);
      const d = await until(async () => {
        const x = await rig.w.describe(false);
        return x.banners.find((b: any) => b.kind === 'note');
      }, 'the note', 6000).catch(async (e: Error) => {
        const info = await evalInWebview<{ drops: number; effects: string[] }>(c, s, `return { drops: W.__drops, effects: [...new Set(W.__effects)] };`);
        throw new Error(`${e.message} (drop events delivered to the page: ${info.drops}; panel.ts dragover sets dropEffect='none' while not ready, so the browser never fires drop and the note in handleDrop is dead code; initial effects ${JSON.stringify(info.effects)})`);
      });
      assert.match(d.text, /Set your name and turn on Discoverable/);
      assert.equal((await rig.w.describe(false)).staged, null);
      assert.equal((await rig.w.engine()).transfers.length, 0);
    } finally {
      c.close();
      await rig.stop();
    }
    const rig2 = await startRig({ name: '' });
    const c2 = await cdpConnect(rig2.ed.cdpPort);
    try {
      const s = await openfileSession(c2);
      const f = path.join(rig2.tmp, 'x.txt');
      fs.writeFileSync(f, 'x');
      await dragDrop(c2, s, 150, 200, [f]);
      await sleep(1500);
      const d = await rig2.w.describe(false);
      assert.equal(d.state, 'name-card');
      assert.equal(d.staged, null);
      assert.equal(d.cspViolations, 0);
    } finally {
      c2.close();
      await rig2.stop();
    }
  });
});
