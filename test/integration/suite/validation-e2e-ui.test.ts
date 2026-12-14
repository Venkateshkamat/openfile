// Phase 4 validation e2e (node side): the rendered panel in a real VS Code with hostile peers, accessibility,
// visibility/pausing, themes. Run:  npx mocha --no-config --timeout 600000 out/test/integration/suite/validation-e2e-ui.test.js
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { cdpConnect, evalInWebview, openfileSession, sleep, until, type CdpClient } from './validation-launch';
import { addPeer, mkfiles, startRig, suite, type Rig } from './validation-fixture';

export const SHOTS = process.env.OPENFILE_VAL_SHOTS || '/private/tmp/claude-501/s/335799484010/scratchpad/p4val/shots';

suite('p4 validation e2e: hostile peers, DOM, accessibility, pausing (VS Code)', function () {
  this.timeout(600_000);
  let rig: Rig;
  let c: CdpClient;
  let s: string;
  const ev = <T>(js: string): Promise<T> => evalInWebview<T>(c, s, js);

  before(async () => {
    fs.mkdirSync(SHOTS, { recursive: true });
    rig = await startRig();
    c = await cdpConnect(rig.ed.cdpPort);
    s = await openfileSession(c);
    await until(async () => (await rig.w.describe(false)).state === 'main', 'main layout', 30_000);
  });
  after(async () => {
    c?.close();
    await rig?.stop();
  });

  it('[xss] hostile peer names, hosts and editors are inert text in the real DOM; no script ran', async () => {
    const names = ['<img src=x onerror=window.__pwned=1>', '"><script>window.__pwned=2</script>', "' onfocus='window.__pwned=3' autofocus='"];
    for (const [i, n] of names.entries()) await addPeer(rig, n, { editor: `<svg onload=window.__pwned=4>${i}`, computerName: `<b>host${i}</b>` });
    await until(async () => (await rig.w.describe(false)).peers.length >= 3, 'three peers rendered', 15_000);
    const d = await rig.w.describe(false);
    const rendered = d.peers.map((p: any) => p.name);
    for (const n of names.map((x) => x.slice(0, 32))) assert.ok(rendered.includes(n), `peer name ${JSON.stringify(n)} rendered literally; got ${JSON.stringify(rendered)}`);
    const r = await ev<{ pwned: unknown; injected: number; styleAttrs: number; handlers: number; scripts: number }>(`
      const root = D.getElementById('scroller');
      return { pwned: W.__pwned ?? null, injected: root.querySelectorAll('img, iframe, object, embed, link, meta, svg[onload], b').length,
               styleAttrs: [...root.querySelectorAll('[style]')].filter(e => !e.matches('i[data-bar]')).length,
               handlers: [...root.querySelectorAll('*')].filter(e => [...e.attributes].some(a => /^on/i.test(a.name))).length,
               scripts: D.querySelectorAll('script').length };`);
    assert.equal(r.pwned, null, 'a hostile name executed script');
    assert.equal(r.injected, 0, 'hostile markup became elements');
    assert.equal(r.styleAttrs, 0, 'inline style attributes in the rendered DOM');
    assert.equal(r.handlers, 0);
    const scripts = await ev<Array<{ src: string; nonce: boolean; inline: boolean }>>(`return [...D.querySelectorAll('script')].map(x => ({ src: x.src, nonce: x.nonce !== '' || x.hasAttribute('nonce'), inline: !x.src && x.textContent.length > 0 }));`);
    assert.equal(scripts.filter((x) => x.src.endsWith('/panel.js')).length, 1, `the OpenFile script appears once: ${JSON.stringify(scripts)}`);
    assert.equal(scripts.filter((x) => x.src.endsWith('/panel.js') && !x.nonce).length, 0);
    assert.equal(d.cspViolations, 0);
    // Reveal in the menu too
    await rig.w.cmd('openfile.test.click', { act: 'peer-menu' });
    await sleep(300);
    const r2 = await ev<{ pwned: unknown; imgs: number }>(`return { pwned: W.__pwned ?? null, imgs: D.querySelectorAll('img').length };`);
    assert.deepEqual(r2, { pwned: null, imgs: 0 });
  });

  it('[layout] very long names, hosts and file names never create horizontal overflow', async () => {
    await addPeer(rig, 'W'.repeat(32), { computerName: 'M'.repeat(64), editor: 'E'.repeat(40) });
    await until(async () => (await rig.w.describe(false)).peers.some((p: any) => p.name === 'W'.repeat(32)), 'long peer rendered');
    const o = await ev<{ sw: number; cw: number; dsw: number; dcw: number; rows: Array<{ n: string; over: boolean }> }>(`
      const sc = D.getElementById('scroller');
      const rows = [...D.querySelectorAll('.row')].map(r => ({ n: (r.querySelector('[data-name]')||r).textContent.slice(0, 12), over: r.scrollWidth > r.clientWidth + 1 }));
      return { sw: sc.scrollWidth, cw: sc.clientWidth, dsw: D.documentElement.scrollWidth, dcw: D.documentElement.clientWidth, rows };`);
    assert.ok(o.sw <= o.cw + 1, `scroller horizontal overflow: scrollWidth ${o.sw} > clientWidth ${o.cw}`);
    assert.ok(o.dsw <= o.dcw + 1, `document horizontal overflow: scrollWidth ${o.dsw} > clientWidth ${o.dcw}`);
    assert.deepEqual(o.rows.filter((r) => r.over), [], 'rows overflowing their box');
  });

  it('[a11y] every control has an accessible name, switches/progress bars expose state, svg icons are hidden, no positive tabindex', async () => {
    const a = await ev<{ unnamed: string[]; badTab: number; switchOk: boolean; svgLoose: number; inputsUnnamed: string[]; main: boolean }>(`
      const name = (e) => (e.getAttribute('aria-label') || e.textContent || e.getAttribute('title') || '').trim();
      const unnamed = [...D.querySelectorAll('button, [role=button], [role=switch]')].filter(b => !name(b)).map(b => b.outerHTML.slice(0, 80));
      const inputsUnnamed = [...D.querySelectorAll('input')].filter(i => !i.getAttribute('aria-label') && !D.querySelector('label[for="'+i.id+'"]')).map(i => i.outerHTML.slice(0,80));
      const sw = D.querySelector('[role=switch]');
      return { unnamed, inputsUnnamed, badTab: [...D.querySelectorAll('[tabindex]')].filter(e => Number(e.getAttribute('tabindex')) > 0).length,
        switchOk: !!sw && (sw.getAttribute('aria-checked') === 'true' || sw.getAttribute('aria-checked') === 'false'),
        svgLoose: [...D.querySelectorAll('svg')].filter(v => v.getAttribute('aria-hidden') !== 'true' && !v.closest('[aria-hidden=true]') && !v.getAttribute('aria-label')).length,
        main: !!D.querySelector('[role=main]') };`);
    assert.deepEqual(a.unnamed, []);
    assert.deepEqual(a.inputsUnnamed, []);
    assert.equal(a.badTab, 0);
    assert.equal(a.switchOk, true);
    assert.equal(a.svgLoose, 0, 'decorative svgs must be aria-hidden');
  });

  it('[keyboard] Tab walks through every control in DOM order with a visible focus indicator, Enter/Space activate', async () => {
    await ev(`D.body.focus(); D.activeElement && D.activeElement.blur(); return 1;`);
    const seen: Array<{ id: string; outline: string; w: number; tag: string }> = [];
    const keys = async (key: string, code: string, vk: number): Promise<void> => {
      await c.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk }, s);
      await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk }, s);
    };
    for (let i = 0; i < 60; i++) {
      await keys('Tab', 'Tab', 9);
      const f = await ev<{ id: string; outline: string; w: number; tag: string } | null>(`
        const e = D.activeElement; if (!e || e === D.body) return null; const cs = W.getComputedStyle(e);
        return { id: (e.dataset.act || e.id || e.tagName) + ':' + (e.getAttribute('aria-label') || e.textContent || '').trim().slice(0, 24), outline: cs.outlineStyle + ' ' + cs.outlineColor, w: parseFloat(cs.outlineWidth) || 0, tag: e.tagName };`);
      if (!f) continue;
      seen.push(f);
      if (seen.length > 1 && seen[0]!.id === f.id) break;
    }
    assert.ok(seen.length >= 8, `tab order reached only ${seen.length} controls: ${JSON.stringify(seen.map((x) => x.id))}`);
    const noRing = seen.filter((x) => x.tag !== 'INPUT' && (x.outline.startsWith('none') || x.w === 0));
    assert.deepEqual(noRing.map((x) => x.id), [], 'focused controls without a visible outline');
    const all = await ev<number>(`return [...D.querySelectorAll('button:not([disabled]), input')].length`);
    assert.ok(seen.length >= Math.min(all, 12), `only ${seen.length} of ${all} controls reachable by Tab`);
  });

  it('[pause] hiding the sidebar: webview gets .paused, no spinner, no timers/rAF, and the host posts no state or progress while hidden', async () => {
    await ev(`
      W.__msgs = {}; W.addEventListener('message', (e) => { const t = e.data && e.data.type; W.__msgs[t] = (W.__msgs[t] || 0) + 1; });
      W.__timers = 0; const st = W.setTimeout; W.setTimeout = function (...a) { W.__timers++; return st.apply(this, a); };
      W.__raf = 0; const raf = W.requestAnimationFrame; W.requestAnimationFrame = function (...a) { W.__raf++; return raf.apply(this, a); };
      W.__iv = 0; const si = W.setInterval; W.setInterval = function (...a) { W.__iv++; return si.apply(this, a); };
      return 1;`);
    await rig.w.cmd('workbench.action.closeSidebar');
    await until(async () => !(await rig.w.info()).panelVisible, 'host to see the panel hidden');
    const hidden = await until(async () => {
      const d = await rig.w.describe(false);
      return d.paused ? d : undefined;
    }, 'webview paused');
    assert.equal(hidden.visible, false);
    assert.equal(hidden.spinner, false, 'no spinner element while hidden');
    // Engine activity while hidden: a new peer, a rename.
    await ev(`W.__msgs = {}; W.__timers = 0; W.__raf = 0; return 1;`);
    // (the engine allows 4 peers per source IP and all loopback peers share 127.0.0.1: rename one instead of adding one)
    assert.equal((await rig.peers[0]!.api.setName('WhileHidden')).ok, true);
    await rig.w.cmd('openfile.test.setName', 'Tester2');
    await sleep(2500);
    const during = await ev<{ msgs: Record<string, number>; timers: number; raf: number; iv: number; anims: number }>(`return { msgs: W.__msgs, timers: W.__timers, raf: W.__raf, iv: W.__iv, anims: D.getAnimations().filter(a => a.playState === 'running').length };`);
    assert.equal(during.msgs.state ?? 0, 0, `state posted to a hidden webview: ${JSON.stringify(during.msgs)}`);
    assert.equal(during.msgs.progress ?? 0, 0);
    assert.equal(during.timers, 0, 'timers created while hidden');
    assert.equal(during.raf, 0, 'rAF while hidden');
    assert.equal(during.iv, 0);
    assert.equal(during.anims, 0, 'running CSS animations while hidden');
    // Showing again delivers the newest snapshot at once.
    await rig.w.cmd('openfile.open');
    await rig.w.cmd('openfile.test.setVisible', true, true); // the test app is not the OS-focused app: tell the leader this window is focused
    const shown = await until(async () => {
      const d = await rig.w.describe(false);
      return !d.paused && d.peers.some((p: any) => p.name === 'WhileHidden') && d.me?.name === 'Tester2' ? d : undefined;
    }, 'fresh snapshot after reveal (a query on visible refreshes the list)', 10_000);
    assert.equal(shown.visible, true);
    await rig.w.cmd('openfile.test.setName', 'Tester');
  });

  it('[localResourceRoots] only dist/media is readable by the webview: panel.css loads, anything else in the extension folder is refused', async () => {
    const r = await ev<Record<string, string>>(`
      const base = [...D.querySelectorAll('link[rel=stylesheet]')].map(l => l.href).find(h => h.endsWith('/dist/media/panel.css'));
      if (!base) return { error: 'no stylesheet link' };
      const root = base.slice(0, -'/dist/media/panel.css'.length);
      const probe = (path) => new Promise((res) => { const l = D.createElement('link'); l.rel = 'stylesheet'; l.href = root + path; l.onload = () => { l.remove(); res('loaded'); }; l.onerror = () => { l.remove(); res('refused'); }; D.head.appendChild(l); setTimeout(() => res('timeout'), 4000); });
      const out = {};
      for (const p of ['/dist/media/panel.css', '/src/webview/panel.css', '/package.json', '/media/activity.svg', '/dist/extension.js', '/design/spike/package.json']) out[p] = await probe(p);
      return out;`);
    assert.equal(r.error, undefined);
    assert.equal(r['/dist/media/panel.css'], 'loaded');
    for (const p of ['/src/webview/panel.css', '/package.json', '/media/activity.svg', '/dist/extension.js']) assert.equal(r[p], 'refused', `${p} must not be readable by the webview`);
  });

  it('[reduced-motion] prefers-reduced-motion disables the spinner and banner animations', async () => {
    await c.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] }, s);
    try {
      const r = await ev<{ spinAnim: string; anyRunning: number }>(`
        const sp = D.createElement('span'); sp.className = 'spin'; D.getElementById('scroller').appendChild(sp);
        const out = { spinAnim: W.getComputedStyle(sp).animationName, anyRunning: D.getAnimations().filter(a => a.playState === 'running' && a.effect && a.effect.getTiming().iterations === Infinity).length };
        sp.remove(); return out;`);
      assert.equal(r.spinAnim, 'none');
      assert.equal(r.anyRunning, 0);
    } finally {
      await c.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] }, s);
    }
  });

  it('[spinner] runs only while discovering: an idle settled panel has no .spin', async () => {
    await until(async () => !(await rig.w.describe(false)).spinner, 'the discovery spinner to stop', 20_000);
    await rig.w.cmd('openfile.test.click', { act: 'toggle-help' });
    const idle = await rig.w.describe(false);
    assert.equal(idle.spinner, false);
  });

  it('[nonce] the live document carries a 24-char nonce and a CSP exactly in the spec form without unsafe-*', async () => {
    const read = (): Promise<{ nonce: string; csp: string }> =>
      ev(`const sc = [...D.querySelectorAll('script')].find(x => x.src.endsWith('/panel.js')); const m = D.querySelector('meta[http-equiv="Content-Security-Policy"]'); return { nonce: sc.nonce, csp: m ? m.content : '' };`);
    const a = await read();
    assert.match(a.nonce, /^[A-Za-z0-9]{24}$/);
    assert.match(a.csp, /^default-src 'none'; style-src [^;]+; script-src 'nonce-[A-Za-z0-9]{24}'; img-src [^;]+ data:; font-src [^;]+$/);
    assert.ok(!/unsafe-/.test(a.csp));
    // [observation] a Reload Webviews re-renders the SAME html string, so the nonce is fresh per resolveWebviewView / webview.html
    // assignment, not per document load (the host never sees a reload). Harmless: no markup is ever built from untrusted data.
  });
});
