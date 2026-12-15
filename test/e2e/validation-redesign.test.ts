// Redesign validation (e2e, real VS Code over CDP): the schematic sidebar in four themes and many states, measured and photographed;
// the code rule in the real DOM; animation, mutation and keyboard behaviour; the Activity Bar icon.
// Screenshots: <OPENFILE_E2E_OUT>/redesign/*.png, findings: <OPENFILE_E2E_OUT>/redesign/findings.json.
//   OPENFILE_E2E_OUT=... npm run test:e2e -- validation-redesign
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { cdpConnect, evalInWebview, openfileSession, sleep, until, type CdpClient } from './launch';
import { ARTIFACTS, addPeer, cdpSuite, startRig, type Rig } from './fixture';

const OUT = path.join(ARTIFACTS, 'redesign');
const THEMES: Array<[string, string, string]> = [
  ['Default Dark Modern', 'dark', 'vscode-dark'],
  ['Default Light Modern', 'light', 'vscode-light'],
  ['Default High Contrast', 'hc', 'vscode-high-contrast'],
  ['Default High Contrast Light', 'hcl', 'vscode-high-contrast-light'],
];
const FINDINGS: Record<string, any> = {};
const save = (): void => {
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, 'findings.json'), JSON.stringify(FINDINGS, null, 2));
};

const hex = (i: number): string => i.toString(16).padStart(4, '0').padEnd(32, '0');
const mkPeer = (i: number, name: string, over: Record<string, unknown> = {}): any => ({
  id: hex(i + 1),
  name,
  label: name,
  fingerprint: `#${(i + 1).toString(16).padStart(4, '0')}`,
  host: `${name.replace(/\s/g, '-').slice(0, 24)}-Mac`,
  editor: i % 2 ? 'VS Code' : 'Cursor',
  os: 'macOS',
  trust: 'new',
  badge: 'New device',
  addedByIp: false,
  stale: false,
  ...over,
});
const known = (p: any): any => ({ ...p, trust: 'pinned', badge: undefined });

const NAMES = ['Alex Rivera', 'Priya', 'Sam Okonkwo', 'Maya Chen', 'Jordan', 'Riley', 'Quinn Abernathy-Smythe', 'Zed', 'Nia'];
const LONG = [
  'Wolfeschlegelsteinhausenbergerdorff Jr.',
  'WWWWWWWWWWWWWWWWWWWW',
  '日本語の名前がとても長いです日本語',
  'שלום עולם مرحبا بالعالم שלום',
  '👨‍👩‍👧‍👦 Family 👨‍👩‍👧‍👦 Laptop',
  'iiiiiiiiiiiiiiiiiiiiiiii',
];

const MEASURE = `
const parse = (c) => { const m = c && c.match(/rgba?\\(([^)]+)\\)/); if (!m) return null; const p = m[1].split(/[ ,\\/]+/).filter(Boolean).map(Number); return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 }; };
const lum = ({ r, g, b }) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
const over = (fg, bg) => ({ r: fg.r * fg.a + bg.r * (1 - fg.a), g: fg.g * fg.a + bg.g * (1 - fg.a), b: fg.b * fg.a + bg.b * (1 - fg.a), a: 1 });
const ratio = (a, b) => { const x = lum(a), y = lum(b); return Math.round(((Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05)) * 100) / 100; };
const sc = D.getElementById('scroller'); const pane = D.getElementById('pane');
const effBg = (el) => { const chain = []; for (let e = el; e && e.nodeType === 1; e = e.parentElement) chain.push(e); let bg = { r: 0, g: 0, b: 0, a: 1 }; for (const e of chain.reverse()) { const c = parse(W.getComputedStyle(e).backgroundColor); if (c && c.a > 0) bg = over(c, bg); } return bg; };
const gridC = parse((() => { const t = D.createElement('i'); t.style.color = W.getComputedStyle(pane).getPropertyValue('--grid') || 'transparent'; D.body.appendChild(t); const c = W.getComputedStyle(t).color; t.remove(); return c; })());
const text = []; const out = { low: [], small: [], clippedSvg: [], overflowX: [], truncatedNames: [], scrollerOverflowX: sc.scrollWidth > sc.clientWidth + 1, width: sc.clientWidth, height: sc.scrollHeight, anim: [], transitions: [], cspViolations: 0 };
for (const el of sc.querySelectorAll('*')) {
  const own = [...el.childNodes].filter((n) => n.nodeType === 3 && n.textContent.trim()).map((n) => n.textContent.trim()).join(' ');
  if (!own && el.tagName !== 'INPUT') continue;
  const cs = W.getComputedStyle(el); if (cs.display === 'none' || cs.visibility === 'hidden') continue;
  const r = el.getBoundingClientRect(); if (!r.width || !r.height) continue;
  const isSvg = el instanceof SVGElement;
  const fg = parse(isSvg ? cs.fill : cs.color); if (!fg) continue;
  const bg = effBg(el); const f = over(fg, bg);
  const rt = ratio(f, bg);
  const onDots = !el.closest('.card,.banner,.alert,.drop,.onb-card,.flist,.field,.btn,.warnline');
  const rtDots = onDots && gridC ? ratio(f, over(gridC, bg)) : null;
  let px = parseFloat(cs.fontSize);
  if (isSvg) { const svg = el.ownerSVGElement; const vb = svg.viewBox.baseVal; px = px * (svg.getBoundingClientRect().width / vb.width); }
  const dis = !!el.closest('button:disabled');
  const rec = { text: (own || el.value || el.placeholder || '').slice(0, 28), ratio: rt, ratioDots: rtDots, px: Math.round(px * 10) / 10, disabled: dis, cls: String(el.className && el.className.baseVal !== undefined ? el.className.baseVal : el.className) };
  if (rt < 4.5 && !dis) out.low.push(rec);
  if (px < 9) out.small.push(rec);
}
for (const t of sc.querySelectorAll('svg.sch text')) {
  const svg = t.ownerSVGElement; const vb = svg.viewBox.baseVal; const bb = t.getBBox();
  if (bb.x < -0.5 || bb.x + bb.width > vb.width + 0.5 || bb.y + bb.height > vb.height + 0.5) out.clippedSvg.push({ text: t.textContent, right: Math.round(bb.x + bb.width), vbW: vb.width, bottom: Math.round(bb.y + bb.height), vbH: vb.height });
}
const pr = pane.getBoundingClientRect();
for (const el of sc.querySelectorAll('*')) { const r = el.getBoundingClientRect(); if (r.width && r.right > pr.right + 0.5 && !el.closest('.slist')) out.overflowX.push(el.tagName + '.' + String(el.className.baseVal ?? el.className).slice(0, 30) + ' ' + Math.round(r.right - pr.right)); if (out.overflowX.length > 8) break; }
for (const n of sc.querySelectorAll('[data-name]')) if (n.scrollWidth > n.clientWidth + 1) out.truncatedNames.push({ text: n.textContent, shownPx: n.clientWidth, needPx: n.scrollWidth });
out.anim = D.getAnimations().map((a) => ({ name: a.animationName || a.transitionProperty, state: a.playState }));
for (const el of D.querySelectorAll('*')) { const cs = W.getComputedStyle(el); if (cs.transitionDuration && !/^0s(, 0s)*$/.test(cs.transitionDuration)) out.transitions.push(el.tagName + '.' + String(el.className.baseVal ?? el.className)); }
out.noInlineStyleAttr = [...sc.querySelectorAll('[style]')].map((e) => e.tagName + '.' + String(e.className.baseVal ?? e.className) + ' ' + e.getAttribute('style'));
return out;`;

cdpSuite('e2e: redesign validation (VS Code)', function () {
  this.timeout(1_800_000);
  let rig: Rig;
  let c: CdpClient;
  let s: string;
  let page: string;
  let base: any;

  const wv = <T = unknown>(js: string): Promise<T> => evalInWebview<T>(c, s, js);
  const post = async (msg: Record<string, unknown>, wait = 200): Promise<void> => {
    await wv(`W.postMessage(${JSON.stringify({ ...msg, __inj: true })}, '*'); await new Promise((r) => setTimeout(r, ${wait})); return 1;`);
  };
  const inject = async (over: Record<string, unknown>): Promise<void> => post({ type: 'state', snapshot: { ...JSON.parse(JSON.stringify(base)), ...over } });
  /**
   * Hold back the editor's own pushes (state, progress, visibility) so an injected snapshot stays what the panel shows: the
   * engine keeps emitting real states (discovery rounds settling, a peer expiring) and each would repaint over the scene.
   * A capture-phase listener cannot do it: Chromium runs the listeners of `window` in registration order, so the panel's own
   * (registered first) would see the message before it. Instead the `data` getter of MessageEvent hands the panel an inert
   * message while frozen. Injected messages carry `__inj` and pass. W.__seen lists what arrived: `*` injected, `~` not held.
   */
  const freeze = (on: boolean): Promise<unknown> =>
    wv(`if (!W.__fz) { W.__fz = { on: false }; W.__seen = []; const proto = W.MessageEvent.prototype; const desc = Object.getOwnPropertyDescriptor(proto, 'data'); const logged = new WeakSet(); Object.defineProperty(proto, 'data', { configurable: true, enumerable: desc.enumerable, get() { const d = desc.get.call(this); const held = !!(W.__fz.on && d && !d.__inj && (d.type === 'state' || d.type === 'progress' || d.type === 'visibility')); if (!logged.has(this)) { logged.add(this); W.__seen.push((d && d.type) + (d && d.__inj ? '*' : '') + (W.__fz.on ? '' : '~')); if (W.__seen.length > 400) W.__seen.shift(); } return held ? { type: '__held' } : d; } }); } W.__fz.on = ${on}; return 1;`);

  const shot = async (file: string, selector = '.part.sidebar', pad = 0): Promise<void> => {
    const r = await c.send('Runtime.evaluate', { expression: `(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })()`, returnByValue: true }, page);
    const rect = r.result.value;
    assert.ok(rect, `no ${selector}`);
    if (selector === '.part.sidebar') {
      const bottom = await wv<number>(`let b = 0; for (const e of D.querySelectorAll('#scroller > .sec')) { const r = e.getBoundingClientRect(); if (r.height) b = Math.max(b, r.bottom); } return b;`).catch(() => 0);
      if (bottom > 0) rect.height = Math.min(rect.height, bottom + 80);
    }
    const shotR = await c.send('Page.captureScreenshot', { format: 'png', clip: { x: Math.max(0, rect.x - pad), y: Math.max(0, rect.y - pad), width: rect.width + 2 * pad, height: rect.height + 2 * pad, scale: pad ? 4 : 2 } }, page);
    fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(path.join(OUT, file), Buffer.from(shotR.data, 'base64'));
  };

  const setTheme = async (name: string, cls: string): Promise<void> => {
    await rig.w.eval(`await vscode.workspace.getConfiguration('workbench').update('colorTheme', ${JSON.stringify(name)}, vscode.ConfigurationTarget.Global); return 1;`);
    await until(async () => {
      const d = await rig.w.describe(false);
      return d.theme === (cls === 'vscode-dark' ? 'dark' : cls === 'vscode-light' ? 'light' : cls === 'vscode-high-contrast' ? 'high-contrast' : 'high-contrast-light');
    }, `theme ${name}`, 20_000);
    await sleep(700);
  };

  before(async () => {
    fs.mkdirSync(OUT, { recursive: true });
    rig = await startRig({ name: '' });
    c = await cdpConnect(rig.ed.cdpPort);
    s = await openfileSession(c);
    const { targetInfos } = await c.send('Target.getTargets');
    const p = (targetInfos as Array<{ type: string; targetId: string; url: string }>).find((t) => t.type === 'page' && /workbench/.test(t.url));
    assert.ok(p);
    page = (await c.send('Target.attachToTarget', { targetId: p.targetId, flatten: true })).sessionId;
    // A tall window so the whole sidebar is visible in one picture.
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1100, height: 2300, deviceScaleFactor: 1, mobile: false }, page).catch(() => undefined);
    await sleep(800);
    assert.equal((await rig.w.cmd<{ ok: boolean }>('openfile.test.setName', 'Tester')).ok, true);
    await until(async () => (await rig.w.engine()).online, 'online');
    // The snapshot every test builds on. The tests inject snapshots into the webview, so what they exercise is the panel's
    // response to a given state, not whatever the editor's own engine happens to report when it is read: on a CI runner that
    // can still be mid-start (discovery 'starting', no multicast route) a moment after it went online. Pin the "running,
    // named, discoverable, key ready" facts; each scene overrides the ones it is about.
    const real = await rig.w.engine();
    base = {
      ...real,
      phase: 'running',
      link: { ...real.link, status: 'ok' },
      onboardingNeeded: false,
      discoverable: true,
      online: true,
      key: { state: 'ready', store: real.key?.store ?? 'file' },
      discovery: { ...real.discovery, state: 'running' },
    };
    delete base.offlineReason;
    delete base.problem;
  });
  after(async () => {
    save();
    c?.close();
    await rig?.stop();
  });

  // -------------------------------------------------------------------------------------------------------------
  it('[scenes] every state in every theme: screenshots, contrast, clipping, truncation, animations', async () => {
    const six = [0, 1, 2, 3, 4, 5].map((i) => (i % 2 ? known(mkPeer(i, NAMES[i]!)) : mkPeer(i, NAMES[i]!, i === 4 ? { addedByIp: true } : {})));
    const nine = NAMES.map((n, i) => (i % 3 === 1 ? known(mkPeer(i, n)) : mkPeer(i, n)));
    const fifty = Array.from({ length: 50 }, (_, i) => mkPeer(i, `Person ${i + 1}`, i % 4 === 0 ? { trust: 'pinned', badge: undefined } : {}));
    const long = LONG.map((n, i) => mkPeer(i, n, { host: `${n}-host-with-a-long-computer-name`.slice(0, 60), trust: i % 2 ? 'pinned' : 'new', badge: i % 2 ? undefined : 'New device' }));
    const items = [
      { name: 'Brand guidelines final v12 (really final).pdf', kind: 'file', size: 4_800_000 },
      { name: 'Photos', kind: 'dir', size: 5_800_000 },
    ];
    const promptNew = { id: 'p1', peerId: hex(40), peerName: 'Alex Rivera', peerLabel: 'Alex Rivera', device: 'Alexs-MacBook-Pro · Cursor', fingerprint: '#0040', trust: 'new', badge: 'New device', itemCount: 2, totalBytes: 10_600_000, items, moreCount: 0, sas: '936 832', needsVerification: true, acceptLabel: 'Accept · code matches', receivedAt: Date.now(), expiresAt: Date.now() + 300_000, targetWindowId: 'x', warning: null };
    const promptKnown = { ...promptNew, id: 'p2', trust: 'pinned', badge: null, needsVerification: false, acceptLabel: 'Accept', peerName: 'Maya Chen', peerLabel: 'Maya Chen', device: 'Mayas-MacBook-Air · VS Code' };
    const promptFlag = { ...promptNew, id: 'p3', trust: 'flagged', badge: '⚠ New identity', warning: '⚠ Someone named Alex Rivera on Alexs-MacBook-Pro used a different key before. Only accept if you expected this.', moreCount: 4, itemCount: 6 };
    const promptLong = { ...promptNew, id: 'p4', peerName: LONG[0], peerLabel: LONG[0], device: `${LONG[0]} · Cursor`, items: [{ name: 'a'.repeat(120) + '.txt', kind: 'file', size: 1 }, { name: LONG[2], kind: 'dir', size: 2 }] };
    const tr = (over: Record<string, unknown>): any => ({ id: 't1', direction: 'send', peerId: hex(2), peerLabel: 'Priya', state: 'sending', sas: '482 913', bytes: 0, totalBytes: 1_950_000_000, items: 2, startedAt: Date.now(), windowId: '', ...over });
    const hist = [
      { id: 'h1', direction: 'received', at: Date.now() - 60_000, peerId: hex(3), peerName: 'Sam Okonkwo', peerHost: 'x', items: 3, bytes: 12_000, names: ['notes.md', 'b', 'c'], status: 'completed', canReveal: true, canOpen: false },
      { id: 'h2', direction: 'sent', at: Date.now() - 3_600_000, peerId: hex(2), peerName: 'Priya', peerHost: 'x', items: 1, bytes: 90_000_000, names: ['design-spec-final-final-v3.pdf'], status: 'declined', canReveal: false, canOpen: false },
      { id: 'h3', direction: 'sent', at: Date.now() - 7_200_000, peerId: hex(2), peerName: 'Priya', peerHost: 'x', items: 1, bytes: 90, names: ['x.txt'], status: 'failed', canReveal: false, canOpen: false },
    ];
    const winId = (await rig.w.info()).windowId;
    const scenes: Array<{ id: string; over: Record<string, unknown>; before?: () => Promise<void>; after?: () => Promise<void>; width?: number }> = [
      { id: '01-empty', over: { peers: [], history: [] } },
      { id: '02-one-peer', over: { peers: [known(mkPeer(0, 'Alex Rivera'))], history: hist } },
      { id: '03-six', over: { peers: six, history: hist } },
      { id: '04-six-narrow220', over: { peers: six }, width: 220 },
      { id: '05-nine', over: { peers: nine } },
      { id: '06-fifty', over: { peers: fifty } },
      { id: '07-long-names', over: { peers: long, history: hist } },
      { id: '08-request-new', over: { peers: six.slice(0, 3), prompts: [promptNew] } },
      { id: '09-request-known', over: { peers: six.slice(0, 3), prompts: [promptKnown] } },
      { id: '10-request-flagged', over: { peers: six.slice(0, 3), prompts: [promptFlag], queued: 2 } },
      { id: '11-request-long', over: { peers: six.slice(0, 3), prompts: [promptLong] } },
      { id: '12-connecting', over: { peers: six.slice(0, 3), connecting: [{ id: 'c1', peerId: hex(41), peerLabel: 'Quinn', device: 'Quinns-Mac · Cursor', sas: '771 305', badge: 'New device' }] } },
      { id: '13-send-confirm', over: { peers: six.slice(0, 3), transfers: [tr({ state: 'confirm', windowId: winId, peerId: six[1].id, peerLabel: six[1].name })] } },
      { id: '14-send-waiting', over: { peers: six.slice(0, 3), transfers: [tr({ state: 'waiting', windowId: winId, peerId: six[1].id, peerLabel: six[1].name })] } },
      { id: '15-sending-progress', over: { peers: six.slice(0, 4), transfers: [tr({ state: 'sending', windowId: winId, peerId: six[2].id, peerLabel: six[2].name })] } },
      { id: '16-receiving', over: { peers: six.slice(0, 3), transfers: [tr({ id: 'r1', direction: 'receive', state: 'receiving', windowId: winId, peerId: six[0].id, peerLabel: six[0].name })] } },
      { id: '17-off', over: { discoverable: false, online: false, offlineReason: 'discoverable-off', peers: [], history: hist } },
      { id: '18-key-pending', over: { online: false, key: { state: 'pending', store: null } } },
      { id: '19-key-failed', over: { online: false, key: { state: 'failed', message: 'OpenFile could not load its identity key.' } } },
      { id: '20-warnings', over: { peers: six.slice(0, 2), warnings: [{ code: 'save-location', message: 'The save location is not writable, so files go to Downloads.', at: 1 }, { code: 'key-regenerated', message: 'OpenFile created a new identity key. People who remembered this device will see New identity.', at: 2 }] } },
      { id: '21-unnamed', over: { onboardingNeeded: true, online: false, self: { ...base.self, name: null, label: '' } } },
      { id: '22-problem', over: { offlineReason: 'state-error', online: false, problem: 'OpenFile could not read its saved settings.' } },
      { id: '23-searching', over: { peers: six.slice(0, 2), discovery: { ...base.discovery, roundSettled: false } } },
    ];
    const results: Record<string, any> = {};
    await freeze(true);
    for (const [name, tag, cls] of THEMES) {
      await setTheme(name, cls);
      for (const sc of scenes) {
        await freeze(true);
        await inject(sc.over);
        await wv(`D.body.style.width = ${sc.width ? `'${sc.width}px'` : `''`}; D.getElementById('scroller').scrollTop = 0; return 1;`);
        await sleep(150);
        if (sc.id === '15-sending-progress') await post({ type: 'progress', items: [{ transferId: 't1', bytes: 570_000_000, totalBytes: 1_950_000_000 }] }, 250);
        if (sc.id === '16-receiving') await post({ type: 'progress', items: [{ transferId: 'r1', bytes: 1_100_000_000, totalBytes: 1_950_000_000 }] }, 250);
        await shot(`${sc.id}-${tag}.png`);
        const m = await wv<any>(MEASURE);
        results[`${tag}/${sc.id}`] = m;
        await wv(`D.body.style.width = ''; return 1;`);
      }
      // "Can't see someone?" opened, and the staged list
      await inject({ peers: six.slice(0, 3), history: hist });
      await rig.w.cmd('openfile.test.click', { act: 'toggle-help' });
      await sleep(200);
      await shot(`24-help-open-${tag}.png`);
      results[`${tag}/24-help-open`] = await wv<any>(MEASURE);
      await rig.w.cmd('openfile.test.click', { act: 'toggle-help' });
      await rig.w.cmd('openfile.test.stageDropped', [{ path: 'Design/spec.md', text: 'hello' }, { path: 'Design/empty', dir: true }, { path: 'a-really-long-file-name-that-goes-on-and-on-and-on-forever-and-ever.txt', size: 120_000 }]);
      await until(async () => (await rig.w.describe(false)).staged, 'staged');
      await inject({ peers: six.slice(0, 3), history: hist });
      await shot(`25-staged-${tag}.png`);
      results[`${tag}/25-staged`] = await wv<any>(MEASURE);
      await rig.w.cmd('openfile.test.click', { act: 'clear-staged' });
    }
    await freeze(false);
    FINDINGS.scenes = results;
    save();
    // Hard assertions (soft findings are reported in findings.json and in the report).
    for (const [k, m] of Object.entries(results)) {
      assert.equal(m.noInlineStyleAttr.filter((x: string) => !/data-bar|^I\./.test(x)).length, 0, `${k}: inline style attributes ${JSON.stringify(m.noInlineStyleAttr)}`);
      assert.deepEqual(m.transitions, [], `${k}: transitions`);
    }
  });

  it('[BUG][low] a name with a NEW and an "added by IP" badge is cut to a few characters at the default sidebar width', () => {
    const m = FINDINGS.scenes['dark/03-six'];
    assert.ok(m, 'the scenes ran');
    const cut = (m.truncatedNames as Array<{ text: string; shownPx: number; needPx: number }>).filter((n) => Array.from(n.text).length <= 12);
    assert.deepEqual(cut, [], 'names of 12 characters or fewer should be readable in full at 297 px');
  });

  it('[BUG][low] wide characters (CJK) in a peer name run past the schematic viewBox and are clipped', () => {
    const m = FINDINGS.scenes['dark/07-long-names'];
    assert.deepEqual(m.clippedSvg, [], 'every schematic label must fit its 280-unit viewBox');
  });

  it('[BUG][medium] at a narrow sidebar (220 px, VS Code allows 170) the peer rows overflow: buttons cut off and a name gets 0 px', () => {
    const m = FINDINGS.scenes['dark/04-six-narrow220'];
    assert.equal(m.scrollerOverflowX, false, 'content wider than the pane');
    assert.deepEqual((m.truncatedNames as Array<{ shownPx: number }>).filter((n) => n.shownPx < 24), [], 'a name with no room at all');
  });

  // -------------------------------------------------------------------------------------------------------------
  it('[animation] the spinner runs only while discovering; hidden = no animation; reduced motion = none; no other animation anywhere', async () => {
    await setTheme('Default Dark Modern', 'vscode-dark');
    await freeze(true);
    const searching = { discovery: { ...base.discovery, roundSettled: false }, peers: [mkPeer(0, 'Alex')] };
    const settled = { discovery: { ...base.discovery, roundSettled: true }, peers: [mkPeer(0, 'Alex')] };
    const anims = () => wv<Array<{ name: string; state: string }>>(`return D.getAnimations().map((a) => ({ name: a.animationName, state: a.playState }));`);
    // CI machines often run with OS animations off (Windows Server, hosted macOS images), which Chromium reports as
    // prefers-reduced-motion: reduce, and the panel then rightly shows no spinner. Record what the OS says, and state the
    // preference explicitly so this test checks the panel, not the machine.
    const osReducedMotion = await wv<boolean>(`return W.matchMedia('(prefers-reduced-motion: reduce)').matches;`);
    await c.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] }, s);
    // The panel is visible for this part (a real "visibility" message is held back by freeze, so say it ourselves).
    await post({ type: 'visibility', visible: true });
    await inject(settled);
    const a0 = await anims();
    await inject(searching);
    // The spinner's animation is created by the next style update, which a loaded runner can delay: wait for it to exist
    // (the assertion below still requires exactly the spinner, running).
    await until(async () => (await anims()).length > 0, 'the spinner animation to start', 10_000).catch(() => undefined);
    const a1 = await anims();
    // a transfer in flight does not animate anything either
    await inject({ ...settled, transfers: [{ id: 't1', direction: 'send', peerId: hex(1), peerLabel: 'Alex', state: 'waiting', sas: '111 222', bytes: 0, totalBytes: 10, items: 1, startedAt: 0, windowId: '' }] });
    const a2 = await anims();
    await inject(searching);
    await post({ type: 'visibility', visible: false });
    await inject(searching);
    const hidden = await wv<any>(`const s = D.querySelector('.spin'); return { paused: D.getElementById('pane').classList.contains('paused'), spinDisplay: s ? W.getComputedStyle(s).display : 'absent', anims: D.getAnimations().length };`);
    await post({ type: 'visibility', visible: true });
    await inject(searching);
    await c.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] }, s);
    await sleep(200);
    const reduced = await anims();
    await c.send('Emulation.setEmulatedMedia', { features: [] }, s);
    await freeze(false);
    FINDINGS.animation = { osReducedMotion, settled: a0, searching: a1, waiting: a2, hidden, reduced };
    save();
    assert.deepEqual(a0, [], 'settled: no animation');
    assert.deepEqual(a1.map((x) => `${x.name}:${x.state}`), ['rot:running'], 'discovering: only the spinner');
    assert.deepEqual(a2, [], 'a waiting transfer animates nothing');
    assert.equal(hidden.paused, true);
    assert.equal(hidden.anims, 0);
    assert.deepEqual(reduced, [], 'prefers-reduced-motion: no animation');
  });

  // -------------------------------------------------------------------------------------------------------------
  it('[progress] 300 progress messages in one second touch only the bar, its text and the schematic label; never a section', async () => {
    await freeze(true);
    const peers = [mkPeer(0, 'Alex'), mkPeer(1, 'Priya')];
    const winId = (await rig.w.info()).windowId;
    await inject({ peers, transfers: [{ id: 't1', direction: 'send', peerId: peers[0].id, peerLabel: 'Alex', state: 'sending', sas: '1', bytes: 0, totalBytes: 300_000, items: 1, startedAt: 0, windowId: winId }] });
    await post({ type: 'visibility', visible: true });
    // The bar must be in the DOM before the burst starts (and the burst is only meaningful then).
    await until(async () => (await wv<boolean>(`return D.querySelector('i[data-bar]') !== null;`)) === true, 'the progress bar to be rendered', 10_000);
    const r = await wv<any>(`
      const sc = D.getElementById('scroller'); const muts = [];
      const mo = new W.MutationObserver((l) => { for (const m of l) { const host = m.target.nodeType === 1 ? m.target : m.target.parentElement; const kind = host.matches('text[data-pct]') ? 'pct' : host.matches('[data-ptext]') ? 'ptext' : host.matches('i[data-bar]') ? 'bar' : host.matches('.bar') ? 'track' : 'OTHER:' + host.tagName + '.' + String(host.className.baseVal ?? host.className) + '#' + (host.id || ''); muts.push({ type: m.type, kind, attr: m.attributeName }); } });
      mo.observe(sc, { subtree: true, childList: true, attributes: true, characterData: true });
      const t0 = performance.now();
      for (let i = 1; i <= 300; i++) { W.postMessage({ type: 'progress', items: [{ transferId: 't1', bytes: i * 1000, totalBytes: 300000 }], __inj: true }, '*'); await new Promise((r) => setTimeout(r, 3)); }
      // The last update is applied by a throttled timer (about 110 ms later); on a loaded runner give it up to 3 s to land.
      await new Promise((r) => setTimeout(r, 300));
      for (let k = 0; k < 27; k++) { const b = D.querySelector('i[data-bar]'); if (b && b.style.width === '100%') break; await new Promise((r) => setTimeout(r, 100)); }
      mo.disconnect();
      const bar = D.querySelector('i[data-bar]'); const pct = D.querySelector('text[data-pct]');
      return { ms: Math.round(performance.now() - t0), n: muts.length, kinds: Object.entries(muts.reduce((a, m) => { const k = m.type + ':' + m.kind + ':' + (m.attr || ''); a[k] = (a[k] || 0) + 1; return a; }, {})), barW: bar && bar.style.width, pct: pct && pct.textContent, seen: W.__seen.filter((x) => !/^progress\\*$/.test(x)).slice(-30), html: D.getElementById('sec-nearby').innerHTML.slice(0, 300) };`);
    await freeze(false);
    FINDINGS.progress = r;
    save();
    assert.equal(r.barW, '100%');
    assert.equal(r.pct, '100%');
    const sectionMut = r.kinds.filter(([k]: [string, number]) => /OTHER/.test(k));
    assert.deepEqual(sectionMut, [], `only bar / text mutations: ${JSON.stringify(r.kinds)}`);
    const perSec = r.kinds.filter(([k]: [string, number]) => /style/.test(k)).reduce((a: number, [, n]: [string, number]) => a + n, 0) / (r.ms / 1000);
    assert.ok(perSec <= 12, `bar updates per second: ${perSec}`);
  });

  // -------------------------------------------------------------------------------------------------------------
  it('[hostile] hostile names in the real DOM: inert, no script, schematic text equals the escaped prefix', async () => {
    await freeze(true);
    const H = ['<img src=x onerror="window.__pwn=1">', '</text><script>window.__pwn=2</script>', ']]>&amp;&lt;', '"><svg onload=window.__pwn=3>', 'שלום ‮gpj.exe', 'A'.repeat(300)];
    await inject({ peers: H.map((n, i) => mkPeer(i, n, { host: n, editor: n })), prompts: [{ id: 'p1', peerId: hex(40), peerName: H[0], peerLabel: H[0], device: H[1], fingerprint: '#1', trust: 'new', badge: H[2], itemCount: 1, totalBytes: 1, items: [{ name: H[3], kind: 'file', size: 1 }], moreCount: 0, sas: '111 222', needsVerification: true, acceptLabel: 'Accept · code matches', receivedAt: 0, expiresAt: 1, targetWindowId: 'x', warning: null }] });
    await sleep(300);
    const r = await wv<any>(`return { pwn: W.__pwn ?? null, bad: D.querySelectorAll('#scroller script, #scroller img, #scroller style, #scroller [onerror], #scroller [onload], #scroller [onclick]').length, svgText: [...D.querySelectorAll('svg.sch text.sch-name')].map((t) => t.textContent), csp: 0 };`);
    await freeze(false);
    assert.equal(r.pwn, null);
    assert.equal(r.bad, 0);
    assert.equal(r.svgText.length, 6);
    assert.equal(r.svgText[0], '<img src=x oner…');
    assert.equal((await rig.w.describe(false)).cspViolations, 0);
    await shot('26-hostile-dark.png');
  });

  // -------------------------------------------------------------------------------------------------------------
  it('[keyboard] every control is reachable by Tab, in order, with a visible focus ring', async () => {
    await setTheme('Default Dark Modern', 'vscode-dark');
    await freeze(true);
    const six = [0, 1, 2].map((i) => (i % 2 ? known(mkPeer(i, NAMES[i]!)) : mkPeer(i, NAMES[i]!)));
    await rig.w.cmd('openfile.test.stageDropped', [{ path: 'a.txt', text: 'x' }]);
    await inject({ peers: six, prompts: [{ id: 'p1', peerId: hex(40), peerName: 'Alex', peerLabel: 'Alex', device: 'Mac', fingerprint: '#1', trust: 'new', badge: 'New device', itemCount: 1, totalBytes: 1, items: [{ name: 'a', kind: 'file', size: 1 }], moreCount: 0, sas: '111 222', needsVerification: true, acceptLabel: 'Accept · code matches', receivedAt: 0, expiresAt: 1, targetWindowId: 'x', warning: null }], history: [{ id: 'h1', direction: 'received', at: Date.now(), peerId: hex(1), peerName: 'Sam', peerHost: 'x', items: 1, bytes: 1, names: ['a'], status: 'completed', canReveal: true, canOpen: true }] });
    const expected = await wv<string[]>(`const out = []; for (const e of D.querySelectorAll('button, input, [tabindex]')) { if (e.disabled || e.tabIndex < 0) continue; out.push((e.getAttribute('data-act') || e.id || e.tagName) + '|' + (e.getAttribute('aria-label') || e.textContent.trim()).slice(0, 30)); } return out;`);
    await wv(`D.body.focus(); (D.querySelector('button, input')).focus(); D.activeElement.blur(); return 1;`);
    const seq: Array<{ id: string; ring: any }> = [];
    for (let i = 0; i < expected.length + 2; i++) {
      await c.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 }, s);
      await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 }, s);
      const cur = await wv<any>(`const e = D.activeElement; if (!e || e === D.body) return null; const cs = W.getComputedStyle(e); const r = e.getBoundingClientRect(); return { id: (e.getAttribute('data-act') || e.id || e.tagName) + '|' + (e.getAttribute('aria-label') || e.textContent.trim()).slice(0, 30), outline: cs.outlineStyle + ' ' + cs.outlineWidth + ' ' + cs.outlineColor, w: r.width, h: r.height, visible: r.width > 0 && r.height > 0 };`);
      if (cur) seq.push({ id: cur.id, ring: cur });
    }
    await wv(`D.activeElement && D.activeElement.blur(); return 1;`);
    await rig.w.cmd('openfile.test.click', { act: 'clear-staged' });
    await freeze(false);
    FINDINGS.keyboard = { expected, reached: seq.map((x) => x.id), noRing: seq.filter((x) => !/solid [1-9]/.test(x.ring.outline)).map((x) => x.id) };
    save();
    const reached = new Set(seq.map((x) => x.id));
    const missing = expected.filter((e) => !reached.has(e));
    assert.deepEqual(missing, [], 'controls not reached by Tab');
    assert.deepEqual(FINDINGS.keyboard.noRing, [], 'a focused control without an outline');
  });

  // -------------------------------------------------------------------------------------------------------------
  it('[code-rule] real DOM: new device shows the code; known device none; the forgotten sender sees the code on the receiver; flagged shows it', async () => {
    await freeze(false);
    await sleep(500);
    base = await rig.w.engine();
    const alex = await addPeer(rig, 'Alex Rivera', { computerName: 'Alexs-MacBook-Pro', policy: { prompt: 'ignore', confirm: 'yes' } });
    const f = path.join(rig.tmp, 'incoming.txt');
    fs.writeFileSync(f, 'hi');
    const mine = (await rig.w.engine()).self.id as string;
    // 1. first contact
    assert.equal((await alex.api.send(mine, { kind: 'paths', paths: [f] })).ok, true);
    const p1 = await until(async () => (await rig.w.engine()).prompts[0], 'request 1', 30_000);
    assert.equal(p1.needsVerification, true);
    let d = await rig.w.describe(false);
    let banner = d.banners.find((b: any) => b.kind === 'request');
    assert.ok(banner.text.includes(p1.sas), banner.text);
    assert.deepEqual(banner.buttons.map((b: any) => b.label), ['Decline', 'Accept · code matches']);
    await rig.w.cmd('openfile.test.click', { act: 'accept-verified' });
    await until(async () => (await rig.w.engine()).peers.find((p: any) => p.id === alex.id)?.trust === 'pinned', 'pinned', 30_000);
    await until(async () => (await rig.w.engine()).prompts.length === 0 && (await rig.w.engine()).transfers.length === 0, 'idle', 30_000);
    // 2. known device: no code anywhere
    await sleep(1200);
    assert.equal((await alex.api.send(mine, { kind: 'paths', paths: [f] })).ok, true);
    const p2 = await until(async () => (await rig.w.engine()).prompts[0], 'request 2', 30_000);
    assert.equal(p2.needsVerification, false);
    d = await rig.w.describe(false);
    banner = d.banners.find((b: any) => b.kind === 'request');
    assert.ok(!banner.text.includes(p2.sas) && !/\d{3} \d{3}/.test(banner.text.replace(/\d+ items/, '')), banner.text);
    assert.match(banner.text, /Known device · no code needed/);
    assert.deepEqual(banner.buttons.map((b: any) => b.label), ['Decline', 'Accept']);
    await shot('30-real-known-request.png');
    // the native notification follows the same rule
    const notes = await rig.w.cmd<any[]>('openfile.test.notifications');
    FINDINGS.notifications = notes;
    await rig.w.cmd('openfile.test.click', { act: 'accept' });
    await until(async () => (await rig.w.engine()).prompts.length === 0 && (await rig.w.engine()).transfers.length === 0, 'idle 2', 30_000);
    // 3. the sender forgot the receiver (Alex forgets the editor); the editor still pins Alex
    await alex.waitFor((x) => x.transfers.length === 0, 'Alex finished its own send', 10_000);
    await sleep(500);
    assert.equal((await alex.api.forgetDevice(mine)).ok, true);
    await alex.waitFor((x) => x.peers.find((p) => p.id === mine && p.trust !== 'pinned'), 'the editor forgotten on Alex', 10_000);
    const trustA = alex.findPeer(mine)?.trust;
    await sleep(1500);
    const trustB = alex.findPeer(mine)?.trust;
    FINDINGS.forgetDiag = { trustA, trustB, pinned: alex.engine.debug().pinned };
    save();
    alex.auto.setPolicy({ confirm: 'ignore' });
    const st = await alex.api.send(mine, { kind: 'paths', paths: [f] });
    assert.equal(st.ok, true);
    const t = await alex.waitFor((x) => x.transfers.find((y) => y.state === 'confirm'), 'Alex asked to confirm', 8_000).catch((e) => {
      throw new Error(`${e.message}; alex transfers ${JSON.stringify(alex.snapshot().transfers)}; notices ${JSON.stringify(alex.notices.slice(-3))}; alex peers ${JSON.stringify(alex.snapshot().peers.map((p) => [p.name, p.trust]))}`);
    });
    const conn = await until(async () => (await rig.w.engine()).connecting[0], 'the editor shows "is connecting"', 20_000);
    assert.equal(conn.sas, t.sas);
    d = await rig.w.describe(false);
    banner = d.banners.find((b: any) => b.kind === 'connecting');
    assert.ok(banner && banner.text.includes(t.sas), `the code must be on the receiver's screen: ${banner?.text}`);
    await shot('31-real-connecting-sender-forgot.png');
    await alex.api.confirmCode(t.id, true);
    const p3 = await until(async () => (await rig.w.engine()).prompts[0], 'request 3', 30_000);
    assert.equal(p3.needsVerification, false);
    await rig.w.cmd('openfile.test.click', { act: 'accept' });
    await until(async () => (await rig.w.engine()).prompts.length === 0 && (await rig.w.engine()).transfers.length === 0, 'idle 3', 30_000);
  });

  // -------------------------------------------------------------------------------------------------------------
  it('[icon] the Activity Bar icon in dark and light themes (screenshots)', async () => {
    for (const [name, tag, cls] of THEMES.slice(0, 2)) {
      await setTheme(name, cls);
      await shot(`40-activitybar-${tag}.png`, '.part.activitybar');
      const r = await c.send('Runtime.evaluate', { expression: `(() => { const e = [...document.querySelectorAll('.activitybar .action-label')].find((x) => /OpenFile/.test(x.getAttribute('aria-label') || '')); if (!e) return null; e.setAttribute('data-ofv', '1'); return true; })()`, returnByValue: true }, page);
      if (r.result.value) await shot(`41-activity-icon-zoom-${tag}.png`, '[data-ofv="1"]', 14);
    }
  });
});
