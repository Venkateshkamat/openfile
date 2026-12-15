import assert from 'node:assert/strict';
import { describe, it } from 'mocha';
import { esc } from '../../../src/webview/esc';
import { initialUi, renderAll, screenOf, SECTIONS, type RenderCtx, type SectionId, type StagedView, type UiState } from '../../../src/webview/render';
import type { EngineSnapshot } from '../../../src/core/engine/types';
import { WINDOW, history, peer, prompt, snap, transfer } from './fixtures';

const NOW = 1_700_000_100_000;
const ctx: RenderCtx = { now: NOW, windowId: WINDOW, platform: 'darwin' };
const ui = (o: Partial<UiState> = {}): UiState => ({ ...initialUi(), ...o });
const render = (s: EngineSnapshot, u = ui(), staged: StagedView | null = null) => renderAll(s, u, staged, ctx);
const all = (r: ReturnType<typeof render>): string => SECTIONS.map((id) => r.sections[id]).join('\n');
const staged = (o: Partial<StagedView> = {}): StagedView => ({ kind: 'dropped', items: [{ index: 0, name: 'design-spec.pdf', kind: 'file', size: 4_200_000 }, { index: 1, name: 'shots', kind: 'dir', size: 86_000_000 }], itemCount: 2, totalBytes: 90_200_000, entryCount: 12, skipped: { symlinks: 0, special: 0 }, overLimit: null, canRemove: true, unreadable: 0, ...o });

const HOSTILE = '<img src=x onerror=alert(1)>"\'><script>alert(2)</script>&amp;`';

/** Every tag in the output, and the attribute names used: nothing unexpected may appear. */
function audit(html: string): void {
  const tags = new Set<string>();
  for (const m of html.matchAll(/<\/?([a-zA-Z][a-zA-Z0-9]*)((?:\s+[^<>]*?)?)\s*\/?>/g)) {
    tags.add(m[1]!.toLowerCase());
    // Attributes are always name="value" with the value escaped, so parse them as pairs (a hostile value that
    // merely CONTAINS text like ` src=` must not count as an attribute).
    const attrs = m[2] ?? '';
    const re = /\s*([a-zA-Z:_-][\w:.-]*)(?:="([^"]*)")?/y;
    let at = 0;
    while (at < attrs.length) {
      re.lastIndex = at;
      const a = re.exec(attrs);
      assert.ok(a && a[0].length > 0, `unparseable attributes: ${attrs.slice(at, at + 40)}`);
      const name = a[1]!.toLowerCase();
      assert.ok(!name.startsWith('on'), `event handler attribute ${name}`);
      assert.notEqual(name, 'style', 'inline style attribute');
      assert.ok(!['src', 'href', 'srcdoc', 'action', 'formaction'].includes(name), `${name} attribute`);
      at = re.lastIndex;
    }
  }
  const allowed = new Set(['div', 'span', 'button', 'p', 'h2', 'input', 'svg', 'path', 'circle', 'rect', 'text', 'i', 'b']);
  for (const t of tags) assert.ok(allowed.has(t), `unexpected tag <${t}>`);
}

describe('p4 view: which screen', () => {
  it('maps every state to a screen', () => {
    assert.equal(screenOf(snap({ phase: 'starting', online: false })), 'starting');
    assert.equal(screenOf(snap({ link: { role: 'client', hubId: 'x', status: 'connecting', coordinationProblem: false } })), 'starting');
    assert.equal(screenOf(snap({ onboardingNeeded: true })), 'name');
    assert.equal(screenOf(snap({ offlineReason: 'state-error', online: false })), 'problem');
    assert.equal(screenOf(snap({ link: { role: 'client', hubId: 'x', status: 'lost', coordinationProblem: false } })), 'problem');
    assert.equal(screenOf(snap()), 'main');
    assert.equal(screenOf(snap({ discoverable: false, online: false })), 'main');
  });
});

describe('p4 view: name card, problems, cards', () => {
  it('the name card: question, input, Continue, privacy footnote (no avatar)', () => {
    const r = render(snap({ onboardingNeeded: true, self: { ...snap().self, name: null, label: '' } }), ui({ nameDraft: 'sam lee' }));
    const c = r.sections.cards;
    assert.equal(r.screen, 'name');
    assert.match(c, /What should people call you\?/);
    assert.match(c, /People on the same Wi-Fi see this name/);
    assert.match(c, /id="namefield"[^>]*value="sam lee"[^>]*maxlength="32"/);
    assert.ok(!/class="av|initials/.test(c), 'no avatar');
    assert.match(c, /data-act="name-continue"[^>]*>Continue</);
    assert.match(c, /end-to-end encrypted\. Nothing is uploaded\./);
    assert.equal(r.sections.me + r.sections.drop + r.sections.nearby + r.sections.recent + r.sections.help, '', 'nothing else before a name exists');
    assert.match(r.sections.header, /OPENFILE/);
    assert.match(r.sections.header, /○ OFF/);
  });

  it('a name error is shown with role="alert"', () => {
    const r = render(snap({ onboardingNeeded: true }), ui({ nameError: 'Enter a name to continue.' }));
    assert.match(r.sections.cards, /role="alert" data-error="name">Enter a name to continue\./);
  });

  it('state error / lost link: a problem card with Retry', () => {
    const e = render(snap({ offlineReason: 'state-error', problem: 'OpenFile could not read its saved state.', online: false }));
    assert.match(e.sections.cards, /OpenFile could not read its saved state\./);
    assert.match(e.sections.cards, /data-act="retry"/);
    const l = render(snap({ link: { role: 'client', hubId: 'x', status: 'lost', coordinationProblem: false } }));
    assert.match(l.sections.cards, /lost its connection/);
  });

  it('identity pending: a slim card with Retry, the Me card, no sharing UI', () => {
    const r = render(snap({ online: false, key: { state: 'pending', reason: 'timeout' }, offlineReason: 'key-pending' }));
    assert.match(r.sections.cards, /data-banner="key-pending"/);
    assert.match(r.sections.cards, /data-act="retry"/);
    assert.ok(r.sections.me);
    assert.equal(r.sections.drop + r.sections.nearby + r.sections.help, '');
  });

  it('coordination problem (standalone window): the card says so and offers Retry, sharing still works', () => {
    const r = render(snap({ link: { role: 'standalone', hubId: 'x', status: 'ok', coordinationProblem: true } }));
    assert.match(r.sections.cards, /Coordination unavailable/);
    assert.match(r.sections.cards, /This window runs separately\./);
    assert.match(r.sections.cards, /data-act="retry"/);
    assert.ok(r.sections.drop && r.sections.nearby);
  });

  it('starting: a quiet card, nothing else', () => {
    const r = render(snap({ phase: 'starting', online: false }));
    assert.match(r.sections.cards, /Starting OpenFile/);
    assert.equal(r.sections.me + r.sections.drop + r.sections.nearby, '');
  });
});

describe('p4 view: main', () => {
  it('01 YOU: name, "<computer> · <editor>", rename; the Discoverable switch with its footnote', () => {
    const r = render(snap());
    const me = r.sections.me;
    assert.match(me, /<h2 class="sl-t">01 YOU<\/h2>/);
    assert.ok(!/class="av/.test(me), 'no avatar');
    assert.match(me, /data-me="name">Alex</);
    assert.match(me, /data-me="label">Alexs-MacBook · VS Code</);
    assert.match(me, /data-act="rename"/);
    assert.match(me, /role="switch" aria-checked="true" aria-label="Discoverable" data-act="toggle-discoverable"/);
    assert.match(me, /Everyone on this Wi-Fi can see you and ask to send you files\./);
  });

  it('rename mode shows the input with Save and Cancel', () => {
    const me = render(snap(), ui({ renaming: true, nameDraft: 'Alexandra' })).sections.me;
    assert.match(me, /id="renamefield"[^>]*value="Alexandra"/);
    assert.match(me, /data-act="rename-save"/);
    assert.match(me, /data-act="rename-cancel"/);
  });

  it('Discoverable off: the switch is off and the footnote explains how to turn it on; nothing to share to', () => {
    const r = render(snap({ discoverable: false, online: false, offlineReason: 'discoverable-off' }));
    assert.match(r.sections.me, /aria-checked="false"/);
    assert.match(r.sections.me, /OpenFile is off\. Turn on Discoverable to see people nearby, send and receive files\./);
    assert.equal(r.sections.drop + r.sections.nearby + r.sections.help, '');
  });

  it('the optimistic switch value wins until the next snapshot', () => {
    assert.match(render(snap(), ui({ discoverableOverride: false })).sections.me, /aria-checked="false"/);
  });

  it('drop zone texts: the Shift hint ("⇧" only on macOS) and the dimension line', () => {
    const d = render(snap()).sections.drop;
    assert.match(d, /03 DROP/);
    assert.match(d, /⤒/);
    assert.match(d, /Drop files here/);
    assert.match(d, /hold ⇧ Shift while dropping · <span class="link">choose files<\/span>/);
    assert.match(d, /2 GB · 10,000 items/);
    assert.match(d, /aria-label="Drop files to share, or choose files"/);
    assert.match(d, /data-act="choose-files"/);
    for (const platform of ['win32', 'linux'] as const) {
      const other = renderAll(snap(), ui(), null, { ...ctx, platform }).sections.drop;
      assert.match(other, /hold Shift while dropping/);
      assert.ok(!/⇧/.test(other), `no ⇧ on ${platform}`);
    }
    assert.ok(!/Explorer/.test(d), 'the Explorer hint appears only after such a drag');
    assert.match(render(snap(), ui({ explorerHint: true })).sections.drop, /Right-click files in the Explorer › Send with OpenFile…/);
  });

  it('nearby: dot, name, "host · editor", badges, dimming, Send buttons, ⋯ menu', () => {
    const s = snap({
      peers: [
        peer('a1f3', 'Priya', { host: 'MacBook Air', editor: 'VS Code' }),
        peer('b2c4', 'Sam', { label: 'Sam #b2c4', badge: 'New device', trust: 'new' }),
        peer('a1f9', 'Sam', { label: 'Sam #a1f9', badge: '⚠ New identity', trust: 'flagged' }),
        peer('c9d1', 'Jordan', { addedByIp: true }),
        peer('d0e2', 'Taylor', { stale: true, note: 'was Tay' }),
      ],
    });
    const n = render(s).sections.nearby;
    assert.match(n, /data-peer="a1f3/);
    assert.ok(!/class="av/.test(n), 'no avatars');
    assert.equal((n.match(/class="pdot known"/g) ?? []).length, 3, 'pinned devices: filled dot');
    assert.equal((n.match(/class="pdot new"/g) ?? []).length, 2, 'new and flagged devices: hollow dot');
    assert.match(n, /MacBook Air · VS Code/);
    assert.equal((n.match(/class="fp"/g) ?? []).length, 2, 'the fingerprint shows only for clashing names');
    assert.match(n, /class="fp">#b2c4</);
    assert.match(n, /badge new" data-badge title="New device">New</);
    assert.match(n, /badge danger" data-badge>⚠ New identity</);
    assert.match(n, /badge muted" data-badge>added by IP</);
    assert.match(n, /badge muted" data-badge>was Tay</);
    assert.equal((n.match(/data-stale="true"/g) ?? []).length, 1);
    assert.match(n, /row peer dim" data-peer="d0e2/);
    assert.equal((n.match(/data-act="send"/g) ?? []).length, 5);
    assert.equal((n.match(/data-act="peer-menu"/g) ?? []).length, 5);
    assert.match(n, /aria-label="Choose files to send to Priya"/);
  });

  it('the ⋯ menu offers Forget device and shows the fingerprint', () => {
    const p = peer('a1f3', 'Priya');
    const n = render(snap({ peers: [p] }), ui({ menuPeerId: p.id })).sections.nearby;
    assert.match(n, /data-act="forget" data-device="a1f3/);
    assert.match(n, /Fingerprint <b class="mono">#a1f3</);
    assert.match(n, /aria-expanded="true"/);
    assert.ok(!/data-act="forget"/.test(render(snap({ peers: [p] })).sections.nearby));
  });

  it('empty nearby: "No one nearby yet."; the header spinner only while discovering', () => {
    const quiet = render(snap());
    assert.match(quiet.sections.nearby, /04 NEARBY · 0/);
    assert.match(quiet.sections.nearby, /No one nearby yet\./);
    assert.ok(!/<svg/.test(quiet.sections.nearby), 'no schematic without people');
    assert.ok(!/class="spin"/.test(quiet.sections.header));
    assert.match(quiet.sections.header, /● ONLINE/);
    const searching = render(snap({ discovery: { ...snap().discovery, roundSettled: false } }));
    assert.match(searching.sections.header, /class="spin"/);
    assert.match(searching.sections.header, />SEARCHING</);
    assert.ok(!/class="spin"/.test(searching.sections.nearby), 'the spinner is in the header only');
    const unavailable = render(snap({ discovery: { ...snap().discovery, state: 'unavailable', message: 'Discovery unavailable on this computer (port 41917 in use)' } }));
    assert.match(unavailable.sections.nearby, /Discovery unavailable on this computer \(port 41917 in use\)/);
    assert.ok(!/class="spin"/.test(unavailable.sections.header));
    const off = render(snap({ discoverable: false, online: false, offlineReason: 'discoverable-off' }));
    assert.match(off.sections.header, /○ OFF/);
    assert.ok(!/class="spin"/.test(off.sections.header));
  });

  it('recent: Reveal / Open by history id, relative time, status colours', () => {
    const s = snap({ history: [history(), history({ id: 'h2', direction: 'sent', peerName: 'Priya', items: 3, names: ['a', 'b', 'c'], canReveal: false, canOpen: false }), history({ id: 'h3', direction: 'sent', status: 'declined', canReveal: false, canOpen: false })] });
    const r = render(s).sections.recent;
    assert.match(r, /data-history="h1"/);
    assert.match(r, /data-act="history-reveal" data-id="h1"/);
    assert.match(r, /data-act="history-open" data-id="h1"/);
    assert.ok(!/data-act="history-reveal" data-id="h2"/.test(r));
    assert.match(r, /aria-label="Reveal in Finder"/);
    assert.match(r, /a \+2</);
    assert.match(r, /05 RECENT/);
    assert.match(r, /aria-label="Received">↓</);
    assert.match(r, /aria-label="Sent">↑</);
    assert.match(r, /· Sam · 12 KB/);
    assert.match(r, /· Priya · /);
    assert.match(r, /Declined/);
    assert.equal(render(snap()).sections.recent, '', 'nothing when there is no history');
    assert.match(renderAll(s, ui(), null, { ...ctx, platform: 'win32' }).sections.recent, /Show in Explorer/);
  });

  it('"Can\'t see someone?": closed by default; open (softly) when the health hint says suspect; own IPs and Connect-by-IP inside', () => {
    const closed = render(snap()).sections.help;
    assert.match(closed, /Can’t see someone\?/);
    assert.match(closed, /aria-expanded="false"/);
    assert.ok(!/ipfield/.test(closed));
    const s = snap({ discovery: { ...snap().discovery, suspect: true, hint: 'Allow Cursor in System Settings.', ownIps: ['192.168.1.24', '10.0.0.7'], manual: [{ ip: '192.168.1.9', port: 41917 }] } });
    const open = render(s).sections.help;
    assert.match(open, /aria-expanded="true"/);
    assert.match(open, /Allow Cursor in System Settings\./);
    assert.match(open, /data-ip>192\.168\.1\.24</);
    assert.match(open, /192\.168\.1\.9:41917/);
    assert.match(open, /id="ipfield"/);
    assert.match(open, /data-act="connect-ip"/);
    assert.ok(!/aria-expanded="true"/.test(render(s, ui({ helpOpen: false })).sections.help), 'the user can close it');
    assert.match(render(snap(), ui({ helpOpen: true, ipError: 'Enter an IPv4 address.' })).sections.help, /role="alert" data-error="ip">Enter an IPv4 address\./);
  });

  it('warnings are shown and dismissible; notes expire', () => {
    const s = snap({ warnings: [{ code: 'save-location', message: 'Your save location can’t be used.', at: 1 }, { code: 'key-file', message: 'Key file.', at: 2 }] });
    const a = render(s, ui({ notes: [{ id: 1, text: 'Gone soon', tone: 'error', expires: NOW - 1 }, { id: 2, text: 'Still here', tone: 'error', expires: NOW + 1000 }] })).sections.alerts;
    assert.match(a, /data-act="dismiss-warning" data-code="save-location"/);
    assert.match(a, /data-act="dismiss-warning" data-code="key-file"/);
    assert.match(a, /data-act="open-settings"/);
    assert.match(a, /Still here/);
    assert.ok(!/Gone soon/.test(a));
  });
});

describe('p4 view: staged files', () => {
  it('lists items with name, size, remove ×, the total, and Send turns primary', () => {
    const s = snap({ peers: [peer('a1f3', 'Priya')] });
    const r = render(s, ui(), staged());
    assert.match(r.sections.drop, /design-spec\.pdf/);
    assert.match(r.sections.drop, /4\.2 MB/);
    assert.equal((r.sections.drop.match(/data-act="remove-staged"/g) ?? []).length, 2);
    assert.match(r.sections.drop, /data-total>2 items · 90\.2 MB</);
    assert.match(r.sections.nearby, /aria-label="Send files to Priya"/);
    assert.ok(!/Drop files here/.test(r.sections.drop));
    assert.match(r.sections.drop, /03 DROP/);
  });

  it('without staged files the Send buttons open the picker', () => {
    assert.match(render(snap({ peers: [peer('a1f3', 'Priya')] })).sections.nearby, /btn send sm" data-act="send" data-peer="[^"]*" aria-label="Choose files to send to Priya"/);
  });

  it('over the limit: an inline error and Send disabled', () => {
    const s = snap({ peers: [peer('a1f3', 'Priya')] });
    const r = render(s, ui(), staged({ overLimit: 'size' }));
    assert.match(r.sections.drop, /role="alert" data-error="limit"/);
    assert.match(r.sections.drop, /more than 2 GB/);
    assert.match(r.sections.nearby, /data-act="send"[^>]* disabled/);
    assert.match(render(s, ui(), staged({ overLimit: 'count' })).sections.drop, /more than 10,000 items/);
  });

  it('notes: skipped links, unreadable files, "Replaced the previous selection"', () => {
    const r = render(snap(), ui({ replacedNote: true }), staged({ skipped: { symlinks: 2, special: 1 }, unreadable: 1 })).sections.drop;
    assert.match(r, /data-note="replaced">.*Replaced the previous selection/);
    assert.match(r, /3 links or special files will be skipped/);
    assert.match(r, /1 file couldn’t be read/);
  });

  it('no × when removal is not possible; very long lists are capped with "and N more"', () => {
    assert.ok(!/data-act="remove-staged"/.test(render(snap(), ui(), staged({ canRemove: false })).sections.drop));
    const items = Array.from({ length: 80 }, (_, i) => ({ index: i, name: `f${i}`, kind: 'file' as const, size: 1 }));
    const d = render(snap(), ui(), staged({ items, itemCount: 80 })).sections.drop;
    assert.equal((d.match(/data-staged="/g) ?? []).length, 50);
    assert.match(d, /and 30 more/);
  });
});

describe('p4 view: sending (in the person\'s row)', () => {
  const p = peer('a1f3', 'Priya');
  const row = (t: Partial<ReturnType<typeof transfer>>, u = ui()) => render(snap({ peers: [p], transfers: [transfer({ peerId: p.id, ...t })] }), u).sections.nearby;

  it('confirm: "Does Priya\'s screen show 482 913?" with [Doesn\'t match] [Yes]', () => {
    const n = row({ state: 'confirm', sas: '482 913' });
    assert.match(n, /Does Priya’s screen show <b class="mono code-big">482 913<\/b>\?/);
    assert.match(n, /data-act="confirm-no" data-id="t1"[^>]*>Doesn’t match</);
    assert.match(n, /data-act="confirm-yes" data-id="t1"[^>]*>Yes</);
    assert.match(n, /role="group" aria-live="polite"/);
  });

  it('confirm in another window: no buttons, just a note', () => {
    const n = row({ state: 'confirm', sas: '482 913', windowId: 'b'.repeat(32) });
    assert.ok(!/confirm-yes/.test(n));
    assert.match(n, /other window/);
  });

  it('waiting: "Waiting for Priya to accept… Code 482 913"', () => {
    assert.match(row({ state: 'waiting', sas: '482 913' }), /Waiting for Priya to accept…\s*Code <b class="mono">482 913<\/b>/);
  });

  it('preparing, connecting (with attempts), finishing', () => {
    assert.match(row({ state: 'preparing' }), /Getting your files ready/);
    assert.match(row({ state: 'connecting', attempt: { n: 2, of: 3 } }), /Connecting to Priya…\s*\(2 of 3\)/);
    assert.match(row({ state: 'finishing' }), /Finishing up/);
  });

  it('sending: a progress bar whose width is NOT in the HTML (CSSOM only), and a cancel ×', () => {
    const n = row({ state: 'sending', bytes: 5, totalBytes: 10 });
    assert.match(n, /data-progress="t1"/);
    assert.match(n, /<i data-bar="t1"><\/i>/);
    assert.match(n, /role="progressbar"/);
    assert.match(n, /data-act="cancel-transfer" data-id="t1"/);
    assert.match(n, /aria-label="Cancel sending to Priya"/);
    assert.ok(!/style=|["' ]width[=:]/.test(n), 'no width in markup');
    assert.ok(!/data-act="send"/.test(n), 'the Send button is replaced by cancel while sending');
    assert.equal(n, row({ state: 'sending', bytes: 9, totalBytes: 10 }), 'progress never changes the markup (no re-render per tick)');
  });

  it('the outcome ("Sent" / an error) appears under the person after the transfer', () => {
    const ok = render(snap({ peers: [p] }), ui({ notes: [{ id: 1, text: 'Sent', tone: 'ok', peerId: p.id, expires: NOW + 1 }] })).sections.nearby;
    assert.match(ok, /data-xfer="outcome" data-tone="ok"[^>]*>.*Sent/);
    const bad = render(snap({ peers: [p] }), ui({ notes: [{ id: 2, text: 'Priya declined.', tone: 'error', peerId: p.id, expires: NOW + 1 }] })).sections.nearby;
    assert.match(bad, /data-tone="error"[^>]*>.*Priya declined\./);
  });

  it('a transfer whose person has left the list still shows (with a cancel)', () => {
    const n = render(snap({ peers: [], transfers: [transfer({ state: 'sending', peerId: 'gone'.padEnd(32, '0'), peerLabel: 'Ghost' })] })).sections.nearby;
    assert.match(n, /Ghost/);
    assert.match(n, /No longer nearby/);
    assert.match(n, /data-act="cancel-transfer"/);
  });
});

describe('p4 view: incoming', () => {
  it('request banner for an unverified sender: "Accept · code matches" answers accept-verified; the code is shown', () => {
    const p = prompt({ needsVerification: true, trust: 'new', badge: 'New device', acceptLabel: 'Accept · code matches', itemCount: 7, items: Array.from({ length: 5 }, (_, i) => ({ name: `f${i}.txt`, kind: 'file' as const, size: 1000 })), moreCount: 2 });
    const i = render(snap({ prompts: [p] })).sections.incoming;
    assert.match(i, /data-banner="request" data-prompt="p1"/);
    assert.match(i, /<span class="t ell">Jordan<\/span>/);
    assert.match(i, /<div class="s ell">Mac mini · Cursor<\/div>/);
    assert.match(i, /<h2 class="sl-t">02 INCOMING<\/h2>/);
    assert.match(i, /class="pdot new"/, 'a new device: hollow dot');
    assert.match(i, /wants to send you 7 items · 312\.6 MB/);
    assert.equal((i.match(/data-item/g) ?? []).length, 5);
    assert.match(i, /and 2 more/);
    assert.match(i, /Check their screen shows <b>482 913<\/b>/);
    assert.ok(!/data-known/.test(i));
    assert.match(i, /data-act="decline" data-id="p1"/);
    assert.match(i, /data-act="accept-verified" data-id="p1"[^>]*>Accept · code matches</);
    assert.ok(!/data-act="accept" /.test(i));
    assert.match(i, /class="badge new" title="New device">New</);
  });

  it('a pinned sender gets the plain Accept, a "known device" note and NO code', () => {
    const i = render(snap({ prompts: [prompt()] })).sections.incoming;
    assert.match(i, /data-act="accept" data-id="p1"[^>]*>Accept</);
    assert.ok(!/accept-verified/.test(i));
    assert.match(i, /data-known>.*Known device · no code needed/);
    assert.ok(!/482 913|Matching code|class="code"/.test(i), 'a remembered device shows no code line at all');
    assert.match(i, /class="pdot known"/, 'a known device: filled dot');
  });

  it('the ⚠ warning text of a flagged sender is shown once (the engine text already starts with the sign)', () => {
    const i = render(snap({ prompts: [prompt({ needsVerification: true, trust: 'flagged', warning: '⚠ A device named “Jordan” was trusted before, but now has a different key.' })] })).sections.incoming;
    assert.match(i, /role="alert" data-warning>.*A device named “Jordan” was trusted before/);
    assert.ok(!/⚠ ⚠|⚠<\/span>.*⚠ A device/.test(i));
  });

  it('queued requests, the connecting banner, and receiving progress', () => {
    const s = snap({
      queued: 2,
      prompts: [prompt()],
      connecting: [{ id: 'c1', peerId: 'a1f3'.padEnd(32, '0'), peerLabel: 'Priya', device: 'MacBook Air · VS Code', sas: '771 305', badge: 'New device' }],
      transfers: [transfer({ id: 'r1', direction: 'receive', state: 'receiving', items: 3, peerLabel: 'Priya' })],
    });
    const i = render(s).sections.incoming;
    assert.match(i, /2 more requests are waiting\./);
    assert.match(i, /Priya is connecting/);
    assert.match(i, /Code <b>771 305<\/b>/);
    assert.match(i, /Confirm the code on Priya’s screen\./);
    assert.match(i, /Receiving from Priya/);
    assert.match(i, /data-progress="r1"/);
    assert.match(i, /data-act="cancel-transfer" data-id="r1"/);
    assert.match(i, /data-act="cancel-transfer" data-id="c1"/);
  });

  it('sections that hold live regions are the ones that change: banners carry stable keys', () => {
    const i = render(snap({ prompts: [prompt()] })).sections.incoming;
    assert.match(i, /data-key="request:p1"/);
  });
});

describe('p4 view: everything from the network is escaped', () => {
  const evil = HOSTILE;
  const s = snap({
    self: { ...snap().self, name: evil, label: evil },
    peers: [peer('a1f3', evil, { host: evil, editor: evil, label: `${evil} #a1f3`, badge: evil, note: evil })],
    prompts: [prompt({ peerName: evil, peerLabel: evil, device: evil, badge: evil, warning: evil, items: [{ name: evil, kind: 'file', size: 1 }] })],
    connecting: [{ id: 'c1', peerId: 'a1f3'.padEnd(32, '0'), peerLabel: evil, device: evil, sas: '111 222' }],
    history: [history({ peerName: evil, names: [evil] })],
    warnings: [{ code: 'key-file', message: evil, at: 1 }],
    transfers: [transfer({ peerId: 'a1f3'.padEnd(32, '0'), peerLabel: evil, state: 'waiting', sas: '123 456' })],
    discovery: { ...snap().discovery, suspect: true, hint: evil, message: evil, ownIps: [evil], manual: [{ ip: evil, port: 1 }] },
  });

  it('no markup, handler or script can come out of hostile names, hosts, file names, hints', () => {
    const r = render(s, ui({ notes: [{ id: 1, text: evil, tone: 'error', expires: NOW + 1, peerId: 'a1f3'.padEnd(32, '0') }, { id: 2, text: evil, tone: 'error', expires: NOW + 1 }], nameDraft: evil, ipDraft: evil }), staged({ items: [{ index: 0, name: evil, kind: 'file', size: 1 }] }));
    const html = all(r);
    assert.ok(!html.includes('<img'), 'raw <img');
    assert.ok(!html.includes('<script'), 'raw <script');
    assert.ok(html.includes(esc(evil)), 'the text is there, escaped');
    audit(html);
  });

  it('the name card input value is escaped too', () => {
    const html = all(render(snap({ onboardingNeeded: true }), ui({ nameDraft: '"><img src=x onerror=1>' })));
    assert.ok(!html.includes('<img'));
    audit(html);
  });

  it('esc handles every dangerous character', () => {
    assert.equal(esc(`<>&"'\``), '&lt;&gt;&amp;&quot;&#39;&#96;');
    assert.equal(esc(undefined), '');
    assert.equal(esc(5), '5');
  });
});

describe('p4 view: invariants', () => {
  const scenarios: Array<[string, EngineSnapshot, StagedView | null]> = [
    ['empty', snap(), null],
    ['starting', snap({ phase: 'starting', online: false }), null],
    ['name', snap({ onboardingNeeded: true }), null],
    ['off', snap({ discoverable: false, online: false }), null],
    ['busy', snap({ peers: [peer('a1f3', 'Priya'), peer('b2c4', 'Sam', { label: 'Sam #b2c4', badge: 'New device' })], prompts: [prompt()], history: [history()], transfers: [transfer({ peerId: 'a1f3'.padEnd(32, '0') })], warnings: [{ code: 'key-file', message: 'm', at: 1 }] }), staged()],
  ];

  it('no inline styles, no handlers, nothing outside the allow-list, in any state', () => {
    for (const [, s, st] of scenarios) audit(all(render(s, ui({ helpOpen: true }), st)));
  });

  it('rendering is pure: the same input gives the same HTML', () => {
    for (const [, s, st] of scenarios) assert.equal(all(render(s, ui(), st)), all(render(s, ui(), st)));
  });

  it('every button is a real <button> with an accessible name', () => {
    for (const [, s, st] of scenarios) {
      const html = all(render(s, ui({ helpOpen: true }), st));
      assert.ok(!/<(div|span|a)[^>]*\sdata-act=/.test(html), 'data-act only on buttons');
      for (const m of html.matchAll(/<button\b([^>]*)>([^]*?)<\/button>/g)) {
        const attrs = m[1]!;
        const inner = m[2]!.replace(/<[^>]*>/g, '').trim();
        assert.ok(inner !== '' || /aria-label="[^"]+"/.test(attrs), `unnamed button: ${m[0].slice(0, 100)}`);
        assert.match(attrs, /type="button"/);
      }
    }
  });

  it('live regions: banners and alerts sit in sections that the panel marks aria-live', () => {
    // panel.ts marks #sec-alerts and #sec-incoming aria-live="polite"; the content is rendered into them.
    const r = render(snap({ prompts: [prompt()], warnings: [{ code: 'key-file', message: 'm', at: 1 }] }));
    assert.ok(r.sections.incoming.includes('data-banner="request"'));
    assert.ok(r.sections.alerts.includes('data-banner="warning"'));
  });

  it('every section id is rendered (no missing keys)', () => {
    const r = render(snap());
    for (const id of SECTIONS as readonly SectionId[]) assert.equal(typeof r.sections[id], 'string');
  });
});
