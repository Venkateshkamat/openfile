// Phase 4 validation e2e: themes (dark, light, high contrast, high contrast light). Screenshots of the whole
// workbench go to OPENFILE_VAL_SHOTS and are inspected by a human/agent; legibility is also checked numerically.
// Run:  npx mocha --no-config --timeout 600000 out/test/integration/suite/validation-e2e-themes.test.js
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { cdpConnect, evalInWebview, openfileSession, sleep, until, type CdpClient } from './validation-launch';
import { addPeer, mkfiles, startRig, suite, type Rig } from './validation-fixture';

const SHOTS = process.env.OPENFILE_VAL_SHOTS || '/private/tmp/claude-501/s/335799484010/scratchpad/p4val/shots';
const THEMES: Array<[string, string, string]> = [
  ['Default Dark Modern', 'dark', 'vscode-dark'],
  ['Default Light Modern', 'light', 'vscode-light'],
  ['Default High Contrast', 'hc', 'vscode-high-contrast'],
  ['Default High Contrast Light', 'hcl', 'vscode-high-contrast-light'],
];

async function shot(c: CdpClient, file: string): Promise<void> {
  const { targetInfos } = await c.send('Target.getTargets');
  const page = (targetInfos as Array<{ type: string; targetId: string; url: string }>).find((t) => t.type === 'page' && /workbench/.test(t.url));
  assert.ok(page, 'workbench page target');
  const { sessionId } = await c.send('Target.attachToTarget', { targetId: page.targetId, flatten: true });
  const r = await c.send('Page.captureScreenshot', { format: 'png' }, sessionId);
  fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
  await c.send('Target.detachFromTarget', { sessionId }).catch(() => undefined);
}

/** WCAG contrast of every visible text node against its composited background (solid colours only). */
const CONTRAST_JS = `
const parse = (c) => { const m = c.match(/rgba?\\(([^)]+)\\)/); if (!m) return null; const p = m[1].split(/[ ,\\/]+/).filter(Boolean).map(Number); return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 }; };
const lum = ({ r, g, b }) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
const over = (fg, bg) => ({ r: fg.r * fg.a + bg.r * (1 - fg.a), g: fg.g * fg.a + bg.g * (1 - fg.a), b: fg.b * fg.a + bg.b * (1 - fg.a), a: 1 });
const bodyBg = parse(W.getComputedStyle(D.body).backgroundColor);
const editorBg = (() => { const v = W.getComputedStyle(D.documentElement).getPropertyValue('--vscode-sideBar-background') || W.getComputedStyle(D.documentElement).getPropertyValue('--vscode-editor-background'); const t = D.createElement('i'); t.style.color = v; D.body.appendChild(t); const c = parse(W.getComputedStyle(t).color); t.remove(); return c || { r: 0, g: 0, b: 0, a: 1 }; })();
const effBg = (el) => { const chain = []; for (let e = el; e && e.nodeType === 1; e = e.parentElement) chain.push(e); let bg = { ...editorBg, a: 1 }; let gradient = false; for (const e of chain.reverse()) { const cs = W.getComputedStyle(e); if (cs.backgroundImage && cs.backgroundImage !== 'none') gradient = true; const c = parse(cs.backgroundColor); if (c && c.a > 0) bg = over(c, bg); } return { bg, gradient }; };
const out = [];
const walker = D.createTreeWalker(D.getElementById('scroller'), NodeFilter.SHOW_TEXT);
const seen = new Set();
for (let n; (n = walker.nextNode()); ) {
  const t = n.textContent.trim(); if (!t) continue; const el = n.parentElement; if (seen.has(el)) continue; seen.add(el);
  const cs = W.getComputedStyle(el); if (cs.visibility === 'hidden' || cs.display === 'none') continue; const r = el.getBoundingClientRect(); if (r.width === 0 || r.height === 0) continue;
  const fg = parse(cs.color); if (!fg) continue; const { bg, gradient } = effBg(el); const f = over(fg, bg);
  const L1 = lum(f), L2 = lum(bg); const ratio = (Math.max(L1, L2) + 0.05) / (Math.min(L1, L2) + 0.05);
  out.push({ text: t.slice(0, 30), ratio: Math.round(ratio * 100) / 100, size: parseFloat(cs.fontSize), gradient, cls: el.className });
}
return out;`;

suite('p4 validation e2e: themes (VS Code)', function () {
  this.timeout(600_000);
  let rig: Rig;
  let c: CdpClient;
  let s: string;

  before(async () => {
    fs.mkdirSync(SHOTS, { recursive: true });
    rig = await startRig({ name: '' });
    c = await cdpConnect(rig.ed.cdpPort);
    s = await openfileSession(c);
  });
  after(async () => {
    c?.close();
    await rig?.stop();
  });

  const setTheme = async (name: string, cls: string): Promise<void> => {
    await rig.w.eval(`await vscode.workspace.getConfiguration('workbench').update('colorTheme', ${JSON.stringify(name)}, vscode.ConfigurationTarget.Global); return 1;`);
    await until(async () => {
      const d = await rig.w.describe(false);
      return d.theme === (cls === 'vscode-dark' ? 'dark' : cls === 'vscode-light' ? 'light' : cls === 'vscode-high-contrast' ? 'high-contrast' : 'high-contrast-light');
    }, `theme ${name}`, 20_000);
    await sleep(800);
  };

  it('[themes] name card in every theme: screenshots + contrast', async () => {
    for (const [name, tag, cls] of THEMES) {
      await setTheme(name, cls);
      await shot(c, path.join(SHOTS, `p4-namecard-${tag}.png`));
      const rows = await evalInWebview<Array<{ text: string; ratio: number; size: number; gradient: boolean }>>(c, s, CONTRAST_JS);
      const low = rows.filter((r) => r.ratio < (r.size >= 18 ? 3 : 4.5) && !r.gradient);
      if (tag === 'hc' || tag === 'hcl') assert.deepEqual(low.map((r) => `${r.text} ${r.ratio}`), [], `${name}: text below WCAG AA`);
      else if (low.length) console.log(`[note] ${name} name card low-contrast text: ${low.map((r) => `${r.text} ${r.ratio}`).join('; ')}`);
    }
  });

  it('[themes] main layout with peers, staged files and an incoming request in every theme: screenshots + contrast + focus ring', async () => {
    assert.equal((await rig.w.cmd<{ ok: boolean }>('openfile.test.setName', 'Tester')).ok, true);
    await until(async () => (await rig.w.engine()).online, 'online');
    const alex = await addPeer(rig, 'Alex Rivera', { computerName: 'Alexs-MacBook-Pro', policy: { prompt: 'ignore', confirm: 'yes' } });
    await addPeer(rig, 'Priya', { computerName: 'Priya-ThinkPad', editor: 'VS Code' });
    await rig.w.cmd('openfile.test.stageDropped', [{ path: 'Design/spec.md', text: 'hello' }, { path: 'Design/empty', dir: true }, { path: 'notes.txt', size: 120_000 }]);
    await until(async () => (await rig.w.describe(false)).staged, 'staged files');
    // an incoming request from Alex (first contact: needs verification, banner with warning-less code)
    const f = path.join(rig.tmp, 'incoming.txt');
    fs.writeFileSync(f, 'hi');
    const mine = (await rig.w.engine()).self.id as string;
    const started = await alex.api.send(mine, { kind: 'paths', paths: [f] });
    assert.equal(started.ok, true);
    await until(async () => (await rig.w.describe(false)).banners.some((b: any) => b.kind === 'request'), 'the request banner', 30_000);
    for (const [name, tag, cls] of THEMES) {
      await setTheme(name, cls);
      await shot(c, path.join(SHOTS, `p4-main-${tag}.png`));
      // keyboard focus ring on the first button
      await evalInWebview(c, s, `D.querySelector('button[data-act="decline"]').focus(); return 1;`);
      await c.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16 }, s);
      await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16 }, s);
      await shot(c, path.join(SHOTS, `p4-main-${tag}-focus.png`));
      const rows = await evalInWebview<Array<{ text: string; ratio: number; size: number; gradient: boolean }>>(c, s, CONTRAST_JS);
      const low = rows.filter((r) => r.ratio < (r.size >= 18 ? 3 : 4.5) && !r.gradient);
      if (tag === 'hc' || tag === 'hcl') assert.deepEqual(low.map((r) => `${r.text} ${r.ratio}`), [], `${name}: text below WCAG AA`);
      else if (low.length) console.log(`[note] ${name} main low-contrast text: ${low.map((r) => `${r.text} ${r.ratio}`).join('; ')}`);
      const ring = await evalInWebview<{ style: string; width: number; color: string; shadow: string }>(c, s, `const e = D.querySelector('button[data-act="decline"]'); const cs = W.getComputedStyle(e); return { style: cs.outlineStyle, width: parseFloat(cs.outlineWidth), color: cs.outlineColor, shadow: cs.boxShadow };`);
      assert.ok(ring.style !== 'none' && ring.width >= 1, `${name}: focused Decline button has no outline: ${JSON.stringify(ring)}`);
    }
    await rig.w.cmd('openfile.test.click', { act: 'decline' });
  });
});
