// Redesign validation (p5): the schematic sidebar rendered with hostile and extreme input. Every string that can reach an SVG
// <text> node, a title or an aria-label is escaped; no inline style appears anywhere; the schematic is capped; progress never
// changes markup; the Shift hint follows the platform.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'mocha';
import { initialUi, renderAll, SECTIONS, type RenderCtx, type StagedView, type UiState } from '../../../src/webview/render';
import type { EngineSnapshot } from '../../../src/core/engine/types';
import { history, peer, prompt, snap, transfer } from '../p4/fixtures';

const CTX: RenderCtx = { now: 1_700_000_000_000, windowId: 'a'.repeat(32), platform: 'darwin' };

// The 13 hostile strings of p4-webview-security plus the cases the schematic adds: it puts names inside SVG <text>.
const HOSTILE = [
  '<img src=x onerror=alert(1)>',
  '"><script>alert(1)</script>',
  "' onmouseover='alert(1)",
  '" autofocus onfocus="alert(1)',
  '`onerror=alert(1)`',
  '</div><svg onload=alert(1)>',
  '&lt;b&gt;&amp;#x3C;',
  '‮gpj.exe',
  'a​b‎c﻿d',
  '${alert(1)}',
  '{{constructor.constructor("alert(1)")()}}',
  'javascript:alert(1)',
  'A'.repeat(5000),
  // schematic-specific
  ']]>',
  '</text></svg><script>alert(1)</script>',
  '</text><text x="0" y="0" onclick="x">',
  '<![CDATA[ ]]> <!-- --> <style>*{display:none}</style>',
  '&#60;script&#62;alert(1)&#60;/script&#62; &#x3c;b&#x3e;',
  '&amp;amp;&amp;lt;',
  'שלום עולם مرحبا بالعالم',
  '‮‭‏‎⁦⁧⁨⁩ mixed ‪bidi‬',
  '\u0000\u0001\u0008\u000b nul',
  'line1\nline2\r\n\ttab',
  '日本語の名前がとても長いです日本語の名前がとても長いです',
  '👨‍👩‍👧‍👦👨‍👩‍👧‍👦👨‍👩‍👧‍👦👨‍👩‍👧‍👦👨‍👩‍👧‍👦👨‍👩‍👧‍👦',
  '\ud800 lone surrogate \udc00',
  '"x" y=\'z\' `w` <>&',
];

const ALLOWED_TAGS = new Set(['div', 'span', 'button', 'input', 'svg', 'path', 'circle', 'rect', 'text', 'b', 'p', 'i', 'h2']);
const ALLOWED_ATTR = /^(class|id|type|role|title|value|placeholder|maxlength|autocomplete|spellcheck|inputmode|disabled|focusable|viewbox|fill|stroke|stroke-width|stroke-linecap|stroke-linejoin|stroke-dasharray|text-anchor|d|cx|cy|r|x|y|width|height|rx|data-[a-z-]+|aria-[a-z]+)$/i;
const KNOWN_ENTITY = /&(?:amp|lt|gt|quot|#39|#96);/y;

interface Tag {
  name: string;
  attrs: Array<[string, string | null]>;
}

function tokenize(html: string): { tags: Tag[]; text: string[]; attrValues: string[] } {
  const tags: Tag[] = [];
  const text: string[] = [];
  const attrValues: string[] = [];
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt === -1) {
      text.push(html.slice(i));
      break;
    }
    if (lt > i) text.push(html.slice(i, lt));
    const m = /^<(\/?)([a-zA-Z][a-zA-Z0-9]*)/.exec(html.slice(lt, lt + 40));
    assert.ok(m, `a '<' that does not start a tag at ${lt}: ${JSON.stringify(html.slice(lt, lt + 60))}`);
    let j = lt + m[0].length;
    const attrs: Array<[string, string | null]> = [];
    for (;;) {
      while (/\s/.test(html[j] ?? '')) j++;
      const c = html[j];
      assert.ok(c !== undefined, 'unterminated tag');
      if (c === '>') {
        j++;
        break;
      }
      if (c === '/' && html[j + 1] === '>') {
        j += 2;
        break;
      }
      const am = /^[^\s=>/"'<]+/.exec(html.slice(j));
      assert.ok(am, `bad attribute start ${JSON.stringify(html.slice(j, j + 40))}`);
      j += am[0].length;
      let val: string | null = null;
      if (html[j] === '=') {
        j++;
        assert.equal(html[j], '"', `attribute ${am[0]} not double quoted`);
        const end = html.indexOf('"', j + 1);
        assert.ok(end !== -1, 'unterminated attribute');
        val = html.slice(j + 1, end);
        attrValues.push(val);
        assert.ok(!/[<>"'`]/.test(val), `raw special character inside attribute ${am[0]}: ${val.slice(0, 80)}`);
        j = end + 1;
      }
      attrs.push([am[0], val]);
    }
    if (!m[1]) tags.push({ name: m[2]!.toLowerCase(), attrs });
    i = j;
  }
  return { tags, text, attrValues };
}

function noBareAmp(s: string, where: string): void {
  for (let k = s.indexOf('&'); k !== -1; k = s.indexOf('&', k + 1)) {
    KNOWN_ENTITY.lastIndex = k;
    assert.ok(KNOWN_ENTITY.test(s), `${where}: a bare "&" (an unescaped entity start): ${JSON.stringify(s.slice(k, k + 20))}`);
  }
}

function audit(html: string, where: string): void {
  const { tags, text, attrValues } = tokenize(html);
  for (const t of tags) {
    assert.ok(ALLOWED_TAGS.has(t.name), `${where}: unexpected <${t.name}>`);
    for (const [a] of t.attrs) {
      assert.ok(ALLOWED_ATTR.test(a), `${where}: unexpected attribute ${a} on <${t.name}>`);
      assert.ok(!/^on/i.test(a), `${where}: event handler ${a}`);
      assert.notEqual(a.toLowerCase(), 'style', `${where}: inline style`);
    }
  }
  for (const s of text) {
    assert.ok(!/[<>]/.test(s), `${where}: raw angle bracket in text`);
    noBareAmp(s, `${where} text`);
  }
  for (const v of attrValues) noBareAmp(v, `${where} attr`);
  assert.ok(!/\sstyle\s*=/i.test(html), `${where}: style attribute`);
  assert.ok(!/<style|<script|<foreignObject|<use|<image|<a[\s>]|<iframe|<link|<meta/i.test(html), `${where}: dangerous element`);
}

const ui = (o: Partial<UiState> = {}): UiState => ({ ...initialUi(), ...o });
const staged = (name: string): StagedView => ({ kind: 'dropped', items: [{ index: 0, name, kind: 'file', size: 5 }], itemCount: 1, totalBytes: 5, entryCount: 1, skipped: { symlinks: 0, special: 0 }, overLimit: null, canRemove: true, unreadable: 0 });

function states(h: string): Array<[string, EngineSnapshot, StagedView | null, Partial<UiState>]> {
  const ids = ['a1f3', 'b2b2', 'c3c3', 'd4d4', 'e5e5', 'f6f6', '0707', '0808', '0909'];
  const peers = ids.map((id, i) =>
    peer(id, h, { host: h, editor: h, label: h, badge: i % 2 ? h : undefined, note: i % 3 === 0 ? h : undefined, trust: (['pinned', 'new', 'flagged'] as const)[i % 3], stale: i === 4, fingerprint: '#ab12' }),
  );
  const tr = [
    transfer({ id: h, peerId: peers[0]!.id, peerLabel: h, state: 'sending', sas: '482 913' }),
    transfer({ id: `${h}2`, peerId: peers[1]!.id, peerLabel: h, state: 'confirm', sas: '482 913' }),
    transfer({ id: 't3', peerId: peers[2]!.id, peerLabel: h, state: 'waiting', sas: '482 913' }),
    transfer({ id: h, direction: 'receive', peerId: peers[3]!.id, peerLabel: h, state: 'receiving' }),
    transfer({ id: 't5', peerId: 'gone'.padEnd(32, '0'), peerLabel: h, state: 'sending' }),
  ];
  const pr = [
    prompt({ id: h, peerName: h, peerLabel: h, device: h, badge: h, warning: `⚠ ${h}`, items: [{ name: h, kind: 'file', size: 3 }], needsVerification: true, acceptLabel: 'Accept · code matches', trust: 'flagged' }),
    prompt({ id: `${h}k`, peerName: h, peerLabel: h, device: h, items: [{ name: h, kind: 'dir', size: 3 }] }),
  ];
  const full = snap({
    self: { id: 'f'.repeat(32), name: h, host: h, editor: h, os: h, label: h, fingerprint: '#ffff' },
    peers,
    prompts: pr,
    queued: 2,
    connecting: [{ id: h, peerId: 'c'.repeat(32), peerLabel: h, device: h, sas: '123 456', badge: h }, { id: `${h}2`, peerId: 'd'.repeat(32), peerLabel: h, device: h, sas: '123 456' }],
    transfers: tr,
    history: [history({ id: h, peerName: h, names: [h, h], items: 2 }), history({ id: `${h}x`, direction: 'sent', peerName: h, names: [h], status: 'failed' })],
    warnings: [{ code: 'save-location', message: h, at: 1 }],
    discovery: { ...snap().discovery, roundSettled: false, suspect: true, hint: h, sendError: { code: 'EPERM', class: 'permission', message: h }, manual: [{ ip: h, port: 41917 }], ownIps: [h] },
  });
  const u: Partial<UiState> = {
    helpOpen: true,
    ipError: h,
    ipInfo: h,
    ipDraft: h,
    nameDraft: h,
    nameError: h,
    menuPeerId: peers[1]!.id,
    notes: [
      { id: 1, text: h, tone: 'error', expires: CTX.now + 1000 },
      { id: 2, text: h, tone: 'ok', expires: CTX.now + 1000, peerId: peers[2]!.id },
      { id: 3, text: h, tone: 'info', expires: CTX.now + 1000, peerId: peers[4]!.id },
    ],
    explorerHint: true,
    replacedNote: true,
  };
  const one = snap({ peers: [peers[0]!], transfers: [tr[0]!] });
  const six = snap({ peers: peers.slice(0, 6) });
  return [
    ['full 9 peers', full, staged(h), u],
    ['full 9 peers, no staged', full, null, u],
    ['one peer sending', one, null, u],
    ['six peers', six, staged(h), u],
    ['name card', snap({ onboardingNeeded: true, self: { ...full.self, name: null } }), null, u],
    ['renaming', full, null, { ...u, renaming: true }],
    ['problem', snap({ offlineReason: 'state-error', problem: h }), null, u],
    ['key failed', snap({ key: { state: 'failed', message: h }, online: false }), null, u],
    ['key pending', snap({ key: { state: 'pending' }, online: false }), null, u],
    ['off', snap({ discoverable: false, online: false }), null, u],
    ['unavailable', snap({ discovery: { ...snap().discovery, state: 'unavailable', message: h } }), null, u],
  ];
}

describe('p5 redesign: hostile strings are inert in every section, including the SVG schematic', () => {
  for (const [i, h] of HOSTILE.entries()) {
    it(`#${i} ${JSON.stringify(h.slice(0, 28))}`, () => {
      for (const platform of ['darwin', 'win32', 'linux'] as const) {
        for (const [name, s, st, over] of states(h)) {
          const out = renderAll(s, ui(over), st, { ...CTX, platform });
          for (const [sec, html] of Object.entries(out.sections)) audit(html, `${name}/${platform}/${sec}`);
        }
      }
    });
  }

  it('the schematic names are the truncated, escaped text of the peer (decoded they equal the original prefix)', () => {
    const dec = (s: string): string => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&#96;/g, '`').replace(/&amp;/g, '&');
    for (const h of HOSTILE) {
      const html = renderAll(snap({ peers: [peer('a1f3', h)] }), ui(), null, CTX).sections.nearby;
      const m = /<text class="sch-name"[^>]*>([^<]*)<\/text>/.exec(html);
      assert.ok(m, 'a name node');
      const shown = dec(m[1]!);
      const cps = Array.from(h);
      const expected = cps.length > 16 ? `${cps.slice(0, 15).join('')}…` : h;
      assert.equal(shown, expected);
    }
  });

  it('the SVG contains only svg, circle, path and text elements, and no markup inside <text>', () => {
    const s = states('x<y>&"z')[0]![1];
    const svg = /<svg class="sch"[\s\S]*?<\/svg>/.exec(renderAll(s, ui(), null, CTX).sections.nearby)![0];
    for (const m of svg.matchAll(/<text\b([^>]*)>([\s\S]*?)<\/text>/g)) assert.ok(!/</.test(m[2]!), 'no markup inside <text>');
    assert.ok(!/<(?!\/?(?:svg|circle|path|text)\b)/.test(svg), 'only svg, circle, path and text inside the schematic');
  });
});

describe('p5 redesign: schematic limits and efficiency', () => {
  const nearby = (n: number, o: Partial<EngineSnapshot> = {}): string =>
    renderAll(snap({ peers: Array.from({ length: n }, (_, i) => peer(i.toString(16).padStart(4, '0'), `Person ${i}`)), ...o }), ui(), null, CTX).sections.nearby;

  it('0, 1, 6, 7 and 50 peers: nodes are capped at 6 plus "+N"', () => {
    assert.ok(!/<svg/.test(nearby(0)));
    for (const [n, shown, extra] of [[1, 1, 0], [2, 2, 0], [6, 6, 0], [7, 6, 1], [9, 6, 3], [50, 6, 44]] as const) {
      const html = nearby(n);
      assert.equal((html.match(/class="sch-node /g) ?? []).length, shown, `${n} peers`);
      const more = /class="sch-more"[^>]*>\+(\d+)</.exec(html);
      assert.equal(more ? Number(more[1]) : 0, extra);
      assert.equal((html.match(/class="row peer/g) ?? []).length, n, 'the list still has everyone');
      const vb = /viewBox="0 0 (\d+) (\d+)"/.exec(html)!;
      assert.ok(Number(vb[2]) <= 190, `the SVG height stays bounded: ${vb[2]}`);
    }
  });

  it('every SVG shape lies inside its viewBox', () => {
    for (const n of [1, 2, 3, 6, 9, 50]) {
      const html = nearby(n);
      const vb = /viewBox="0 0 (\d+) (\d+)"/.exec(html)!;
      const W = Number(vb[1]);
      const H = Number(vb[2]);
      for (const m of html.matchAll(/<circle\b[^>]*?\bcx="(-?\d+)"[^>]*?\bcy="(-?\d+)"/g)) {
        assert.ok(Number(m[1]) >= 0 && Number(m[1]) <= W && Number(m[2]) >= 0 && Number(m[2]) <= H, `${n} peers: ${m[0]}`);
      }
      for (const m of html.matchAll(/<text\b[^>]*\bx="(-?\d+)"[^>]*\by="(-?\d+)"/g)) assert.ok(Number(m[2]) <= H, `${n} peers: text baseline ${m[2]} outside height ${H}`);
    }
  });

  it('50 and 500 peers render fast and produce a bounded schematic', () => {
    const t0 = process.hrtime.bigint();
    const html = nearby(500);
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    assert.ok(ms < 500, `500 peers took ${ms} ms`);
    assert.equal((html.match(/class="sch-node /g) ?? []).length, 6);
  });

  it('a transfer that only changes byte counts changes no markup (progress never re-renders a section)', () => {
    const base = (bytes: number): EngineSnapshot => {
      const p = peer('a1f3', 'Priya');
      return snap({ peers: [p, peer('b2b2', 'Sam')], transfers: [transfer({ id: 't1', peerId: p.id, state: 'sending', bytes, totalBytes: 100 }), transfer({ id: 'r1', direction: 'receive', peerId: 'b2b2'.padEnd(32, '0'), state: 'receiving', bytes, totalBytes: 100 })] });
    };
    const a = renderAll(base(0), ui(), null, CTX).sections;
    const b = renderAll(base(87), ui(), null, CTX).sections;
    for (const id of SECTIONS) assert.equal(a[id], b[id], `${id} changed with progress`);
    assert.match(a.nearby, /<text class="sch-pct"[^>]*data-pct="t1"><\/text>/, 'the percentage node starts empty and is filled by panel.ts');
  });

  it('[BUG][low] an active transfer to a peer beyond the cap of 6 is not shown in the schematic', () => {
    const peers = Array.from({ length: 9 }, (_, i) => peer(i.toString(16).padStart(4, '0'), `P${i}`));
    const html = renderAll(snap({ peers, transfers: [transfer({ id: 'tt', peerId: peers[8]!.id, state: 'sending' })] }), ui(), null, CTX).sections.nearby;
    assert.ok(/data-progress="tt"/.test(html), 'the row shows progress');
    assert.ok(/data-pct="tt"/.test(html), 'the schematic should draw the peer that is being sent to, whatever its position');
  });

  it('the header spinner exists only while discovering, nowhere else', () => {
    const quiet = renderAll(snap(), ui(), null, CTX);
    const searching = renderAll(snap({ discovery: { ...snap().discovery, roundSettled: false } }), ui(), null, CTX);
    const off = renderAll(snap({ discoverable: false, online: false }), ui(), null, CTX);
    const nameCard = renderAll(snap({ onboardingNeeded: true }), ui(), null, CTX);
    const key = renderAll(snap({ key: { state: 'pending' }, online: false, discovery: { ...snap().discovery, roundSettled: false } }), ui(), null, CTX);
    assert.ok(!/spin/.test(Object.values(quiet.sections).join('')));
    assert.ok(/class="spin"/.test(searching.sections.header));
    assert.ok(!/spin/.test(Object.values(off.sections).join('')));
    assert.ok(!/spin/.test(Object.values(nameCard.sections).join('')));
    assert.ok(!/spin/.test(Object.values(key.sections).join('')), 'no spinner while the key is pending');
    assert.equal((Object.values(searching.sections).join('').match(/class="spin"/g) ?? []).length, 1);
  });
});

describe('p5 redesign: the Shift hint and the stylesheet', () => {
  it('⇧ appears on macOS only; Windows and Linux say "hold Shift while dropping"', () => {
    const hint = (platform: 'darwin' | 'win32' | 'linux'): string => renderAll(snap(), ui(), null, { ...CTX, platform }).sections.drop;
    assert.match(hint('darwin'), /hold ⇧ Shift while dropping/);
    for (const p of ['win32', 'linux'] as const) {
      assert.match(hint(p), /hold Shift while dropping/);
      assert.ok(!hint(p).includes('⇧'));
    }
  });

  it('the staged state does not repeat the hint', () => {
    const r = renderAll(snap(), ui(), staged('a.txt'), CTX);
    assert.ok(!/Shift/.test(r.sections.drop));
  });

  it('the stylesheet has no url(), @import or @font-face', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', '..', '..', '..', 'src', 'webview', 'panel.css'), 'utf8');
    assert.ok(!/@import|@font-face|url\(/.test(css));
  });
});
