// Phase 4 validation: webview security (spec section 8 "Webview security"). Renders every UI state through the
// real render.ts with hostile strings everywhere untrusted text can land, then parses the HTML with a small
// strict tokenizer: only allow-listed tags and attributes may exist, no inline style / event handler / URL.
import assert from 'node:assert/strict';
import { describe, it } from 'mocha';
import { renderAll, initialUi, type StagedView, type UiState } from '../../../src/webview/render';
import { buildCsp, buildHtml, nonceFromBytes } from '../../../src/host/html';
import { esc } from '../../../src/webview/esc';
import { history, peer, prompt, snap, transfer } from '../p4/fixtures';
import type { EngineSnapshot } from '../../../src/core/engine/types';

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
];

const ALLOWED_TAGS = new Set(['div', 'span', 'button', 'input', 'svg', 'path', 'circle', 'rect', 'text', 'b', 'p', 'i', 'h2']);
const ALLOWED_ATTR = /^(class|id|type|role|title|value|placeholder|maxlength|autocomplete|spellcheck|inputmode|disabled|focusable|viewbox|fill|stroke|stroke-width|stroke-linecap|stroke-linejoin|stroke-dasharray|text-anchor|d|cx|cy|r|x|y|width|height|rx|data-[a-z-]+|aria-[a-z]+)$/i;

interface Tag {
  name: string;
  attrs: Array<[string, string | null]>;
}

/** A strict tokenizer for the markup render.ts builds: fails on anything it cannot classify. */
function tokenize(html: string): { tags: Tag[]; text: string[] } {
  const tags: Tag[] = [];
  const text: string[] = [];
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
        const q = html[j];
        assert.ok(q === '"', `attribute ${am[0]} value is not double quoted: ${JSON.stringify(html.slice(j, j + 40))}`);
        const end = html.indexOf('"', j + 1);
        assert.ok(end !== -1, 'unterminated attribute');
        val = html.slice(j + 1, end);
        assert.ok(!/[<>]/.test(val), `raw angle bracket inside attribute ${am[0]}`);
        j = end + 1;
      }
      attrs.push([am[0], val]);
    }
    if (!m[1]) tags.push({ name: m[2]!.toLowerCase(), attrs });
    i = j;
  }
  return { tags, text };
}

function audit(html: string, where: string): void {
  const { tags, text } = tokenize(html);
  for (const t of tags) {
    assert.ok(ALLOWED_TAGS.has(t.name), `${where}: unexpected <${t.name}>`);
    for (const [a, v] of t.attrs) {
      assert.ok(ALLOWED_ATTR.test(a), `${where}: unexpected attribute ${a} on <${t.name}>`);
      assert.ok(!/^on/i.test(a), `${where}: event handler ${a}`);
      assert.notEqual(a.toLowerCase(), 'style', `${where}: inline style`);
      if (v !== null) assert.ok(!/javascript:/i.test(v) || a.startsWith('data-') || a === 'aria-label' || a === 'title' || a === 'value', `${where}: javascript: url in ${a}`);
    }
  }
  for (const s of text) assert.ok(!/[<>]/.test(s), `${where}: raw angle bracket in text`);
}

const CTX = { now: 1_700_000_000_000, windowId: 'a'.repeat(32), platform: 'darwin' as const };

function everyState(h: string): Array<[string, EngineSnapshot, StagedView | null, Partial<UiState>]> {
  const p = peer('a1f3', h, { host: h, editor: h, badge: h, note: h, trust: 'flagged', label: h, fingerprint: '#a1f3' });
  const staged: StagedView = {
    kind: 'dropped',
    items: [{ index: 0, name: h, kind: 'dir', size: 5 }],
    itemCount: 1,
    totalBytes: 5,
    entryCount: 3,
    skipped: { symlinks: 1, special: 2 },
    overLimit: 'size',
    canRemove: true,
    unreadable: 2,
  };
  const pr = prompt({ peerName: h, peerLabel: h, device: h, badge: h, warning: `⚠ ${h}`, items: [{ name: h, kind: 'file', size: 3 }], needsVerification: true, acceptLabel: 'Accept · code matches', trust: 'flagged' });
  const full = snap({
    self: { id: 'f'.repeat(32), name: h, host: h, editor: h, os: h, label: h, fingerprint: '#ffff' },
    peers: [p, peer('b2b2', h, { stale: true, addedByIp: true })],
    prompts: [pr],
    queued: 2,
    connecting: [{ id: h, peerId: 'c'.repeat(32), peerLabel: h, device: h, sas: '123 456', badge: h }],
    transfers: [
      transfer({ id: h, peerId: p.id, peerLabel: h, state: 'confirm', sas: '482 913' }),
      transfer({ id: 't2', direction: 'receive', peerId: 'c'.repeat(32), peerLabel: h, state: 'receiving' }),
    ],
    history: [history({ id: h, peerName: h, names: [h, h], items: 2 })],
    warnings: [{ code: 'save-location', message: h, at: 1 }],
    discovery: { ...snap().discovery, suspect: true, hint: h, sendError: { code: 'EPERM', class: 'permission', message: h }, manual: [{ ip: h, port: 41917 }], ownIps: [h] },
  });
  const ui: Partial<UiState> = { helpOpen: true, ipError: h, ipInfo: h, ipDraft: h, nameDraft: h, nameError: h, menuPeerId: p.id, notes: [{ id: 1, text: h, tone: 'error', expires: CTX.now + 1000 }, { id: 2, text: h, tone: 'ok', expires: CTX.now + 1000, peerId: p.id }], explorerHint: true, replacedNote: true };
  return [
    ['full main', full, staged, ui],
    ['name card', snap({ onboardingNeeded: true, self: { ...full.self, name: null } }), null, ui],
    ['renaming', full, null, { ...ui, renaming: true }],
    ['problem state-error', snap({ offlineReason: 'state-error', problem: h }), null, ui],
    ['problem lost', snap({ link: { role: 'client', hubId: 'x', status: 'lost', coordinationProblem: false } }), null, ui],
    ['key failed', snap({ key: { state: 'failed', message: h }, online: false }), null, ui],
    ['listen failed', snap({ offlineReason: 'listen-failed', problem: h, online: false }), null, ui],
    ['off', snap({ discoverable: false, online: false }), null, ui],
    ['unavailable discovery', snap({ peers: [], discovery: { ...snap().discovery, state: 'unavailable', message: h } }), null, ui],
  ];
}

describe('p4 validation: no markup injection through any untrusted string (spec section 8)', () => {
  for (const h of HOSTILE) {
    it(`renders ${JSON.stringify(h.slice(0, 30))} inertly in every state`, () => {
      for (const [name, s, staged, over] of everyState(h)) {
        const ui = { ...initialUi(), ...over };
        const out = renderAll(s, ui, staged, CTX);
        for (const [sec, html] of Object.entries(out.sections)) audit(html, `${name}/${sec}`);
      }
    });
  }

  it('esc() output never contains a raw quote, angle bracket or backtick, and is idempotent-safe', () => {
    for (const h of HOSTILE) assert.ok(!/["'<>`]/.test(esc(h)));
    assert.equal(esc(undefined), '');
    assert.equal(esc(null), '');
    assert.equal(esc({ toString: () => '<x>' }), '&lt;x&gt;');
  });

  it('negative control: the auditor rejects handlers, inline styles, unknown tags and unquoted attributes', () => {
    for (const bad of ['<img src="x">', '<div onclick="x"></div>', '<div style="color:red"></div>', '<div class=a></div>', '<script>x</script>', '<div>a<b</div>', '<a href="javascript:1">x</a>']) assert.throws(() => audit(bad, 'control'), /./, bad);
    assert.doesNotThrow(() => audit('<div class="a" data-x="1"><b>ok</b></div>', 'control'));
  });

  it('a peer whose name is a bidi override stays one inert text node (engine sanitizes; the webview must not add markup)', () => {
    const s = snap({ peers: [peer('a1f3', '‮txt.exe')] });
    const html = renderAll(s, initialUi(), null, CTX).sections.nearby;
    audit(html, 'bidi');
  });
});

describe('p4 validation: the document and its CSP (spec section 8)', () => {
  const SRC = 'https://file+.vscode-resource.vscode-cdn.net';

  it('the CSP is exactly the spec string', () => {
    assert.equal(buildCsp(SRC, 'N0nce'), `default-src 'none'; style-src ${SRC}; script-src 'nonce-N0nce'; img-src ${SRC} data:; font-src ${SRC}`);
  });

  it('has no unsafe-inline / unsafe-eval / wildcard / http(s) source / connect-src', () => {
    const csp = buildCsp(SRC, 'abc');
    assert.ok(!/unsafe-|\*|http:|connect-src|frame-src|object-src|worker-src/.test(csp.replace(SRC, '')));
  });

  it('the document carries exactly one script (with the nonce, external src) and no inline script/style/handlers', () => {
    const html = buildHtml({ cspSource: SRC, nonce: 'AbC123', scriptUri: `${SRC}/panel.js`, styleUri: `${SRC}/panel.css` });
    assert.equal((html.match(/<script/g) ?? []).length, 1);
    assert.match(html, /<script nonce="AbC123" src="[^"]+"><\/script>/);
    assert.ok(!/<style|\sstyle=|\son[a-z]+=|javascript:/i.test(html));
    assert.equal((html.match(/Content-Security-Policy/g) ?? []).length, 1);
  });

  it('hostile URIs cannot break out of their attribute', () => {
    const html = buildHtml({ cspSource: SRC, nonce: 'n', scriptUri: 'x"><script>alert(1)</script>', styleUri: 'y" onload="z' });
    assert.equal((html.match(/<script/g) ?? []).length, 1);
    assert.ok(!/" onload="/.test(html));
  });

  it('nonces: only [A-Za-z0-9], one char per byte, 24 bytes of crypto randomness give a fresh nonce each load', () => {
    const { randomBytes } = require('node:crypto') as typeof import('node:crypto');
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const n = nonceFromBytes(randomBytes(24));
      assert.match(n, /^[A-Za-z0-9]{24}$/);
      seen.add(n);
    }
    assert.equal(seen.size, 200);
  });
});
