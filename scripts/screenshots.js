// Regenerates the README screenshot (media/screenshots/sidebar.png) from a REAL VS Code in the dark theme, with the e2e harness
// (test/e2e) and headless peers with made-up names. One image, cropped to sections 01 to 04: you, a pending request from a new
// device, the drop zone, and the schematic with three people nearby and one send in progress. They are for the repository README only: vsce rewrites the relative links to the GitHub
// repository, and the `files` allow-list in package.json keeps the images out of the .vsix.
//
//   npm run compile && npm run build:tests && node scripts/screenshots.js
//
// Needs a VS Code that offers CDP (not Cursor): OPENFILE_EDITOR / OPENFILE_VSCODE_VERSION / an installed VS Code, as for
// `npm run test:e2e`. Nothing touches the real discovery port (41917) or the real Downloads folder: the editor gets a free
// OPENFILE_DISCOVERY_PORT and openfile.saveLocation in a temp dir, and every temp dir lives under one directory this script
// removes at the end (any editor still running from it is killed).
//
// On macOS the editor's computer name comes from `scutil`, so a stand-in `scutil` is put first on PATH to show a made-up one
// instead of this computer's name. Elsewhere the real host name would show: run it on macOS.
//
// The peers are loopback engines the editor learns by Connect by IP, so the "added by IP" badge is removed from the page
// just before each capture (a real network discovers people by multicast and shows no such badge).
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { locateEditor } = require('../test/support/editor');

const root = path.resolve(__dirname, '..');
const compiled = path.join(root, 'out', 'test', 'e2e');
const outDir = path.join(root, 'media', 'screenshots');
const OUT_NAME = 'sidebar.png';
const SCALE = 2;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  if (!fs.existsSync(path.join(compiled, 'launch.js'))) {
    console.error('Compile first: npm run compile && npm run build:tests');
    return 2;
  }
  if (process.platform !== 'darwin') console.warn('[shots] not macOS: the real computer name will show in the "me" card.');
  const located = await locateEditor('shots');
  if (/cursor/i.test(path.basename(located.exe))) {
    console.error('[shots] Cursor has no CDP; use VS Code.');
    return 2;
  }
  process.env.OPENFILE_EDITOR = located.exe;
  delete process.env.OPENFILE_VAL_EXE;

  const base = process.platform !== 'win32' && os.tmpdir().length + 48 > 100 && fs.existsSync('/tmp') ? '/tmp' : os.tmpdir();
  const tmp = fs.mkdtempSync(path.join(base, 'ofe-'));
  process.env.OPENFILE_E2E_TMP = tmp;
  process.env.OPENFILE_E2E_OUT = path.join(tmp, 'out');

  const launch = require(path.join(compiled, 'launch.js'));
  const fixture = require(path.join(compiled, 'fixture.js'));

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try {
      launch.killAllEditors();
      launch.killMatching(tmp);
    } catch {
      /* best effort */
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  };
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(sig, () => {
      cleanup();
      process.exit(130);
    });
  }
  process.on('exit', cleanup);

  // A made-up computer name for the "me" card.
  const bin = path.join(tmp, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'scutil'), '#!/bin/sh\necho "Riley’s MacBook Air"\n', { mode: 0o755 });

  // The things that get sent (real files in a temp dir; the big one is sparse and only there to keep a send in progress).
  const files = path.join(tmp, 'files');
  const put = (rel, bytes) => {
    const p = path.join(files, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, Buffer.alloc(bytes, 0x5a));
    return p;
  };
  const report = put('Quarterly report.pdf', 2_400_000);
  const roadmap = put('Roadmap.pptx', 8_100_000);
  const assets = path.join(files, 'Launch assets');
  put('Launch assets/hero.png', 1_300_000);
  put('Launch assets/icon.svg', 6_000);
  const icon = put('App icon.png', 640_000);
  const alexFiles = [put('alex/Brand guidelines.pdf', 4_800_000), path.join(files, 'alex', 'Photos')];
  put('alex/Photos/team.jpg', 3_100_000);
  put('alex/Photos/office.jpg', 2_700_000);
  const big = path.join(files, 'Demo recording.mov');
  const fd = fs.openSync(big, 'w');
  fs.ftruncateSync(fd, 1_950_000_000);
  fs.closeSync(fd);

  fs.mkdirSync(outDir, { recursive: true });
  const rig = await fixture.startRig({
    name: 'Riley',
    cdp: true,
    // VSCODE_CLI=1 tells VS Code the environment is already resolved, so it keeps this PATH (with the stand-in scutil first).
    env: { PATH: `${bin}${path.delimiter}${process.env.PATH}`, VSCODE_CLI: '1' },
    settings: { 'workbench.colorTheme': 'Default Dark Modern' },
  });
  let c;
  try {
    c = await launch.cdpConnect(rig.ed.cdpPort);
    const s = await launch.openfileSession(c);
    const until = launch.until;
    const w = rig.w;
    const me = (await w.engine()).self.id;

    const maya = await fixture.addPeer(rig, 'Maya', { computerName: 'Maya’s MacBook Air', editor: 'VS Code', policy: { prompt: 'accept', confirm: 'yes' } });
    const sam = await fixture.addPeer(rig, 'Sam', { computerName: 'Sam’s MacBook Pro', editor: 'Cursor', policy: { prompt: 'accept', confirm: 'yes' } });
    const alex = await fixture.addPeer(rig, 'Alex', { computerName: 'Alex’s Mac mini', editor: 'VS Code', policy: { prompt: 'ignore', confirm: 'yes' } });

    const received = (n) => until(async () => (await w.engine()).history.filter((h) => h.status === 'completed').length >= n, `${n} finished transfers`, 60_000);

    // 1. Maya sends a report (first contact: Riley compares the code and accepts), so both pin each other.
    await maya.api.send(me, { kind: 'paths', paths: [report] });
    await until(async () => (await w.engine()).prompts[0], 'the request from Maya', 30_000);
    await w.cmd('openfile.test.click', { act: 'accept-verified' });
    await received(1);
    // 2. Riley sends a folder and a deck to Sam (first contact: Riley confirms the code, Sam accepts).
    await w.cmd('openfile.test.sendPaths', sam.id, [assets, roadmap]);
    await until(async () => (await w.engine()).transfers.find((t) => t.state === 'confirm'), 'the code question', 30_000);
    await w.cmd('openfile.test.click', { act: 'confirm-yes' });
    await received(2);
    // 3. Maya sends again: a pinned sender, a plain Accept.
    await maya.api.send(me, { kind: 'paths', paths: [icon] });
    await until(async () => (await w.engine()).prompts[0], 'the second request from Maya', 30_000);
    await w.cmd('openfile.test.click', { act: 'accept' });
    await received(3);

    // Everyone fresh in the Nearby list, and the discovery spinner gone.
    await w.cmd('openfile.test.setVisible', true, true);
    for (const p of [maya, sam, alex]) await p.api.refresh();
    await until(async () => {
      const e = await w.engine();
      return e.discovery.roundSettled && e.peers.length === 3 && e.peers.every((p) => !p.stale);
    }, 'a settled Nearby list', 30_000);

    // The workbench page, resized, and a capture of just the sidebar.
    const { targetInfos } = await c.send('Target.getTargets');
    const page = targetInfos.find((t) => t.type === 'page' && /workbench/.test(t.url));
    const { sessionId: ps } = await c.send('Target.attachToTarget', { targetId: page.targetId, flatten: true });
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1300, deviceScaleFactor: 1, mobile: false }, ps);
    await sleep(1500);
    // A little wider than the default 300 px (drag the sidebar's edge): fewer wrapped lines, so the image stays short.
    await w.cmd('workbench.view.extension.openfile');
    await sleep(500);
    const edge = (await c.send('Runtime.evaluate', { expression: `(() => { const r = document.querySelector('.part.sidebar').getBoundingClientRect(); return { x: Math.round(r.right), y: Math.round(r.top + r.height / 2) }; })()`, returnByValue: true }, ps)).result.value;
    const mouse = (type, x) => c.send('Input.dispatchMouseEvent', { type, x, y: edge.y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 }, ps);
    await mouse('mouseMoved', edge.x);
    await mouse('mousePressed', edge.x);
    for (let dx = 10; dx <= 90; dx += 10) await mouse('mouseMoved', edge.x + dx);
    await mouse('mouseReleased', edge.x + 90);
    await sleep(1000);

    // An incoming request from someone new (left pending: the editor is closed right after), then a long send to Maya.
    await alex.api.send(me, { kind: 'paths', paths: alexFiles });
    await until(async () => (await w.describe(false)).banners.some((b) => b.kind === 'request'), 'the request banner', 30_000);
    await w.cmd('openfile.test.sendPaths', maya.id, [big]);
    await until(async () => (await w.engine()).transfers.find((t) => t.direction === 'send' && t.state === 'sending' && t.bytes > 0.3 * t.totalBytes), 'a send well under way', 60_000);

    // Strip the loopback-only badge and any transient result line (an observer, so a re-render cannot bring them back).
    await launch.evalInWebview(c, s, `
      const strip = () => { D.querySelectorAll('[data-badge]').forEach((b) => b.textContent.trim() === 'added by IP' && b.remove()); D.querySelectorAll('[data-xfer="outcome"]').forEach((b) => b.remove()); };
      if (!W.__strip) { W.__strip = new W.MutationObserver(strip); W.__strip.observe(D.body, { subtree: true, childList: true, characterData: true }); }
      strip(); return 1;`);
    // Crop: the panel (the webview) from its top to the bottom of section 04; the editor's own title bar, the Recent list and the
    // help below are left out.
    const bottom = await launch.evalInWebview(c, s, `return Math.ceil(D.getElementById('sec-nearby').getBoundingClientRect().bottom);`);
    const frame = (await c.send('Runtime.evaluate', { expression: `(() => { const sb = document.querySelector('.part.sidebar').getBoundingClientRect(); const r = [...document.querySelectorAll('iframe')].map((f) => f.getBoundingClientRect()).find((b) => b.width > 100 && b.height > 100 && b.left >= sb.left - 1 && b.right <= sb.right + 1 && b.top >= sb.top); return { x: r.x, y: r.y, width: r.width, height: r.height }; })()`, returnByValue: true }, ps)).result.value;
    const clip = { x: frame.x, y: frame.y, width: frame.width, height: Math.min(frame.height, bottom + 14) };
    const height = clip.height;
    const img = await c.send('Page.captureScreenshot', { format: 'png', clip: { ...clip, scale: SCALE } }, ps);
    const file = path.join(outDir, OUT_NAME);
    fs.writeFileSync(file, Buffer.from(img.data, 'base64'));
    console.log(`[shots] ${path.relative(root, file)} ${Math.round(fs.statSync(file).size / 1024)} KB (${Math.round(clip.width)}x${Math.round(height)} @${SCALE}x)`);
    await c.send('Emulation.clearDeviceMetricsOverride', {}, ps).catch(() => undefined);
  } finally {
    try {
      c?.close();
    } catch {
      /* closed */
    }
    await rig.stop().catch(() => undefined);
  }
  return 0;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error('[shots] failed:', e && e.stack ? e.stack : e);
    process.exit(1);
  },
);
