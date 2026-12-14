// Regenerates the README screenshots (media/screenshots/*.png) from a REAL VS Code, with the e2e harness (test/e2e) and
// headless peers with made-up names. They are for the repository README only: vsce rewrites the relative links to the GitHub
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

  // The things that get sent (real files in a temp dir).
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
  put('Launch assets/notes.md', 2_000);
  const icon = put('App icon.png', 640_000);
  const alexFiles = [put('alex/Brand guidelines.pdf', 4_800_000), put('alex/logo.svg', 9_000), path.join(files, 'alex', 'Photos')];
  put('alex/Photos/team.jpg', 3_100_000);
  put('alex/Photos/office.jpg', 2_700_000);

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
    await sleep(1000);

    // The workbench page, resized, and a capture of just the sidebar.
    const { targetInfos } = await c.send('Target.getTargets');
    const page = targetInfos.find((t) => t.type === 'page' && /workbench/.test(t.url));
    const { sessionId: ps } = await c.send('Target.attachToTarget', { targetId: page.targetId, flatten: true });
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1300, deviceScaleFactor: 1, mobile: false }, ps);
    await sleep(1500);
    // A little wider than the default 300 px (drag the sidebar's edge), so "Just now" is not cut off in the Recent rows.
    await w.cmd('workbench.view.extension.openfile');
    await sleep(500);
    const edge = (await c.send('Runtime.evaluate', { expression: `(() => { const r = document.querySelector('.part.sidebar').getBoundingClientRect(); return { x: Math.round(r.right), y: Math.round(r.top + r.height / 2) }; })()`, returnByValue: true }, ps)).result.value;
    const mouse = (type, x) => c.send('Input.dispatchMouseEvent', { type, x, y: edge.y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 }, ps);
    await mouse('mouseMoved', edge.x);
    await mouse('mousePressed', edge.x);
    for (let dx = 10; dx <= 70; dx += 10) await mouse('mouseMoved', edge.x + dx);
    await mouse('mouseReleased', edge.x + 70);
    await sleep(1000);

    const shot = async (name) => {
      // Strip the loopback-only badge and any transient result line now and after every re-render (an observer), then capture.
      await launch.evalInWebview(c, s, `
        const strip = () => { D.querySelectorAll('[data-badge]').forEach((b) => b.textContent.trim() === 'added by IP' && b.remove()); D.querySelectorAll('[data-xfer="outcome"]').forEach((b) => b.remove()); };
        if (!W.__strip) { W.__strip = new W.MutationObserver(strip); W.__strip.observe(D.body, { subtree: true, childList: true, characterData: true }); }
        strip(); return 1;`);
      await sleep(600);
      const r = await c.send('Runtime.evaluate', { expression: `(() => { const r = document.querySelector('.part.sidebar').getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })()`, returnByValue: true }, ps);
      const clip = r.result.value;
      // Only as tall as the content needs (the sidebar fills the window; the panel scrolls inside it).
      const h = await launch.evalInWebview(c, s, `const sc = D.getElementById('scroller'); const top = sc.getBoundingClientRect().top; return Math.ceil(Math.max(...[...sc.children].map((e) => e.getBoundingClientRect().bottom)) - top);`);
      const bar = await c.send('Runtime.evaluate', { expression: `document.querySelector('.part.sidebar .composite.title, .part.sidebar .title')?.getBoundingClientRect().height ?? 35`, returnByValue: true }, ps);
      const height = Math.min(clip.height, Math.ceil(bar.result.value) + h + 40);
      const img = await c.send('Page.captureScreenshot', { format: 'png', clip: { x: clip.x, y: clip.y, width: clip.width, height, scale: SCALE } }, ps);
      const file = path.join(outDir, name);
      fs.writeFileSync(file, Buffer.from(img.data, 'base64'));
      console.log(`[shots] ${path.relative(root, file)} ${Math.round(fs.statSync(file).size / 1024)} KB (${clip.width}x${height} @${SCALE}x)`);
    };

    const theme = async (name, kind) => {
      await w.eval(`await vscode.workspace.getConfiguration('workbench').update('colorTheme', ${JSON.stringify(name)}, vscode.ConfigurationTarget.Global); return 1;`);
      await until(async () => (await w.describe(false)).theme === kind, `the ${kind} theme`, 20_000);
      await sleep(1000);
    };

    await shot('main.png');

    // Light theme, with files staged and ready to send.
    await theme('Default Light Modern', 'light');
    await w.cmd('openfile.test.stageDropped', [
      { path: 'Pitch deck.key', size: 18_400_000 },
      { path: 'Screenshots/home.png', size: 1_200_000 },
      { path: 'Screenshots/settings.png', size: 900_000 },
      { path: 'notes.txt', size: 4_000 },
    ]);
    await until(async () => (await w.describe(false)).staged, 'staged files', 15_000);
    await sleep(1000);
    await shot('send-light.png');
    await w.cmd('openfile.test.click', { act: 'clear-staged' });
    await theme('Default Dark Modern', 'dark');

    // An incoming request from someone new (left pending: the editor is closed right after).
    await alex.api.send(me, { kind: 'paths', paths: alexFiles });
    await until(async () => (await w.describe(false)).banners.some((b) => b.kind === 'request'), 'the request banner', 30_000);
    await sleep(800);
    await shot('request.png');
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
