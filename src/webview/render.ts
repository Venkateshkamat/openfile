// The "schematic" design as pure functions: engine snapshot + UI state -> HTML strings, one per section (spec §8).
// No DOM, no timers, no inline styles (the CSP forbids them: dynamic widths are set through the CSSOM by
// panel.ts). Everything that came from the network is escaped.

import type { EngineSnapshot, HistoryView, PeerView, PromptView, TransferView, WarningView } from '../core/engine/types';
import { formatBytes, formatRelative, itemsLabel, safeCode } from '../host/format';
import type { Platform } from '../host/protocol';
import { esc } from './esc';
import { ic } from './icons';

export type SectionId = 'header' | 'alerts' | 'incoming' | 'cards' | 'me' | 'drop' | 'nearby' | 'recent' | 'help';
export const SECTIONS: readonly SectionId[] = ['header', 'alerts', 'cards', 'me', 'incoming', 'drop', 'nearby', 'recent', 'help'];

export type Screen = 'starting' | 'name' | 'problem' | 'main';

/** A transient inline message (an error from a request, "Sent"). */
export interface Note {
  id: number;
  text: string;
  tone: 'error' | 'ok' | 'info';
  /** Shown in this person's row when set, otherwise at the top. */
  peerId?: string;
  /** Wall-clock ms after which it is gone. */
  expires: number;
}

export interface StagedView {
  kind: 'dropped' | 'disk';
  items: Array<{ index: number; name: string; kind: 'file' | 'dir'; size: number }>;
  itemCount: number;
  totalBytes: number;
  entryCount: number;
  skipped: { symlinks: number; special: number };
  overLimit: null | 'count' | 'size';
  canRemove: boolean;
  /** Dropped files the browser could not read. */
  unreadable: number;
}

export interface UiState {
  nameDraft: string;
  nameError: string;
  renaming: boolean;
  ipDraft: string;
  ipError: string;
  ipBusy: boolean;
  ipInfo: string;
  /** undefined: follow the health hint ("suspect"); true/false: the user toggled it. */
  helpOpen: boolean | undefined;
  menuPeerId: string | undefined;
  dragging: boolean;
  explorerHint: boolean;
  replacedNote: boolean;
  notes: Note[];
  /** Optimistic value of the Discoverable switch until the next snapshot. */
  discoverableOverride: boolean | undefined;
  /** Requests in flight, by key ("send:<peer>", "accept:<prompt>"...): their buttons are disabled. */
  busy: ReadonlySet<string>;
}

export interface ProgressInfo {
  bytes: number;
  totalBytes: number;
  /** First sample: baseline for the ETA. */
  t0: number;
  b0: number;
}

export interface RenderCtx {
  now: number;
  windowId: string;
  platform: Platform;
}

export function initialUi(): UiState {
  return {
    nameDraft: '',
    nameError: '',
    renaming: false,
    ipDraft: '',
    ipError: '',
    ipBusy: false,
    ipInfo: '',
    helpOpen: undefined,
    menuPeerId: undefined,
    dragging: false,
    explorerHint: false,
    replacedNote: false,
    notes: [],
    discoverableOverride: undefined,
    busy: new Set(),
  };
}

// ---------------------------------------------------------------------------------------------
// Which screen
// ---------------------------------------------------------------------------------------------

export function screenOf(s: EngineSnapshot): Screen {
  if (s.link.status === 'lost') return 'problem';
  if (s.phase === 'new' || s.phase === 'starting' || s.link.status === 'connecting') return 'starting';
  if (s.offlineReason === 'state-error') return 'problem';
  if (s.onboardingNeeded) return 'name';
  return 'main';
}

/** Can this window send and receive right now? (named, discoverable, key ready, online) */
export function canShare(s: EngineSnapshot): boolean {
  return s.online && s.discoverable && s.key.state === 'ready';
}

export function revealLabel(p: Platform): string {
  return p === 'darwin' ? 'Reveal in Finder' : p === 'win32' ? 'Show in Explorer' : 'Show in Files';
}

// ---------------------------------------------------------------------------------------------
// Primitives
// ---------------------------------------------------------------------------------------------

function btn(label: string, cls: string, attrs: string, enabled = true): string {
  return `<button type="button" class="btn ${cls}" ${attrs}${enabled ? '' : ' disabled'}>${esc(label)}</button>`;
}

function iconBtn(icon: string, label: string, attrs: string, cls = ''): string {
  return `<button type="button" class="icon-btn ${cls}" aria-label="${esc(label)}" title="${esc(label)}" ${attrs}>${icon}</button>`;
}

/** People are marked by a red dot: filled for a known (pinned) device, hollow for a new one. */
function pdot(known: boolean): string {
  return `<span class="pdot ${known ? 'known' : 'new'}" aria-hidden="true"></span>`;
}

/** "01 YOU": a numbered, uppercase label followed by a dotted rule that fills the line. */
function slabel(title: string, extra = ''): string {
  return `<div class="slabel"><h2 class="sl-t">${esc(title)}</h2><span class="rule" aria-hidden="true"></span>${extra}</div>`;
}

function codeLine(sas: string, text: string): string {
  const code = safeCode(sas);
  return code ? `<div class="code">${ic.lock}<span>${esc(text)} <b>${esc(code)}</b></span></div>` : '';
}

function fileIcon(kind: 'file' | 'dir'): string {
  return kind === 'dir' ? ic.folder : ic.doc;
}

/** The badge as shown: "New device" reads `NEW` (uppercased by the stylesheet), "⚠ New identity" stays as the engine words it. */
function badgeText(badge: string, trust: PeerView['trust']): string {
  return trust === 'new' ? 'New' : badge;
}

function badgeHtml(badge: string, trust: PeerView['trust'], attrs = ''): string {
  const title = trust === 'new' ? ` title="${esc(badge)}"` : '';
  return `<span class="badge ${trust === 'flagged' ? 'danger' : 'new'}"${attrs}${title}>${esc(badgeText(badge, trust))}</span>`;
}

// ---------------------------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------------------------

export function renderAll(s: EngineSnapshot, ui: UiState, staged: StagedView | null, ctx: RenderCtx): { screen: Screen; sections: Record<SectionId, string> } {
  const screen = screenOf(s);
  const sections: Record<SectionId, string> = { header: '', alerts: '', incoming: '', cards: '', me: '', drop: '', nearby: '', recent: '', help: '' };
  sections.header = renderHeader(s, screen);
  sections.alerts = renderAlerts(s.warnings, ui, ctx.now);

  if (screen === 'starting') {
    sections.cards = `<div class="card slim" role="status" data-banner="info">${pdot(false)}<div class="grow s">Starting OpenFile…</div></div>`;
    return { screen, sections };
  }
  if (screen === 'problem') {
    sections.cards = renderProblem(s);
    return { screen, sections };
  }
  if (screen === 'name') {
    sections.cards = renderNameCard(ui);
    return { screen, sections };
  }

  sections.incoming = renderIncoming(s, ui, ctx);
  sections.cards = renderInfoCards(s);
  sections.me = renderMe(s, ui);
  if (canShare(s)) {
    sections.drop = slabel('03 DROP') + (staged ? renderStaged(staged, ui) : renderDropzone(ui, ctx.platform));
    sections.nearby = renderNearby(s, ui, staged, ctx);
    sections.help = renderHelp(s, ui);
  }
  sections.recent = renderRecent(s.history, ctx);
  return { screen, sections };
}

// ---- header: OPENFILE and the status ---------------------------------------------------------------

/** The spinner lives here and runs only while discovering (spec §2.4). */
export function isSearching(s: EngineSnapshot): boolean {
  return canShare(s) && s.discovery.state === 'running' && !s.discovery.roundSettled;
}

function renderHeader(s: EngineSnapshot, screen: Screen): string {
  let status = '';
  if (screen !== 'starting') {
    // Unnamed: the engine is not on the network until a name is set, whatever the snapshot's flags say.
    if (screen === 'name') status = `<span data-status="off">○ OFF</span>`;
    else if (isSearching(s)) status = `<span class="spin" role="img" aria-label="Looking for people"></span><span data-status="searching">SEARCHING</span>`;
    else if (canShare(s)) status = `<span data-status="online">● ONLINE</span>`;
    else status = `<span data-status="off">○ OFF</span>`;
  }
  return `<div class="hdr"><span class="brand">OPENFILE</span><span class="hstat">${status}</span></div>`;
}

// ---- alerts (standing warnings + notes) -----------------------------------------------------------

function renderAlerts(warnings: WarningView[], ui: UiState, now: number): string {
  const out: string[] = [];
  for (const w of warnings) {
    const action = w.code === 'save-location' ? `<button type="button" class="link tiny" data-act="open-settings">Open settings</button>` : '';
    out.push(
      `<div class="alert warn" role="status" data-banner="warning" data-code="${esc(w.code)}"><span class="aico">${ic.warn}</span><div class="grow s">${esc(w.message)} ${action}</div>${iconBtn(ic.x, 'Dismiss', `data-act="dismiss-warning" data-code="${esc(w.code)}"`, 'sm')}</div>`,
    );
  }
  for (const n of ui.notes) {
    if (n.peerId || n.expires <= now) continue;
    out.push(
      `<div class="alert ${n.tone}" role="status" data-banner="note" data-tone="${n.tone}"><span class="aico">${n.tone === 'error' ? ic.warn : n.tone === 'ok' ? ic.check : ic.info}</span><div class="grow s">${esc(n.text)}</div>${iconBtn(ic.x, 'Dismiss', `data-act="dismiss-note" data-id="${n.id}"`, 'sm')}</div>`,
    );
  }
  return out.join('');
}

// ---- cards: name card, problems ----------------------------------------------------------------

function renderNameCard(ui: UiState): string {
  const draft = ui.nameDraft;
  return (
    `<div class="onb" data-banner="name-card"><div class="onb-card">` +
    `<h2>What should people call you?</h2>` +
    `<p class="s">People on the same Wi-Fi see this name when you share files with them.</p>` +
    `<input class="field" id="namefield" data-fk="name" placeholder="Your name" value="${esc(draft)}" maxlength="32" autocomplete="off" spellcheck="false" aria-label="Your name">` +
    (ui.nameError ? `<p class="err" role="alert" data-error="name">${esc(ui.nameError)}</p>` : '') +
    btn('Continue', 'primary wide', 'data-act="name-continue" aria-label="Continue with this name"') +
    `<p class="foot">${ic.lock}<span>Files go straight to the other person over your Wi-Fi, end-to-end encrypted. Nothing is uploaded.</span></p>` +
    `</div></div>`
  );
}

function renderProblem(s: EngineSnapshot): string {
  const text =
    s.link.status === 'lost'
      ? 'OpenFile lost its connection to the window that runs it. Retry to reconnect.'
      : (s.problem ?? 'OpenFile could not read its saved settings.');
  return slimCard('problem', ic.warn, 'warn', 'OpenFile needs attention', text, true);
}

function slimCard(banner: string, icon: string, tone: 'warn' | 'info', title: string, text: string, retry: boolean): string {
  return (
    `<div class="card slim ${tone}" role="status" data-banner="${esc(banner)}"><span class="aico">${icon}</span>` +
    `<div class="grow"><div class="t sm">${esc(title)}</div><div class="s">${esc(text)}</div></div>` +
    (retry ? btn('Retry', 'secondary sm', 'data-act="retry" aria-label="Retry"') : '') +
    `</div>`
  );
}

function renderInfoCards(s: EngineSnapshot): string {
  const out: string[] = [];
  if (s.key.state === 'pending') {
    out.push(slimCard('key-pending', ic.info, 'info', 'Unlocking your identity', 'OpenFile is waiting for the system keychain. It stays offline until that answers.', true));
  } else if (s.key.state === 'failed') {
    out.push(slimCard('key-failed', ic.warn, 'warn', 'Identity problem', s.key.message ?? 'OpenFile could not load its identity key.', true));
  } else if (s.offlineReason === 'listen-failed') {
    out.push(slimCard('listen-failed', ic.warn, 'warn', 'Can’t receive files', s.problem ?? 'OpenFile could not open its network port.', true));
  }
  if (s.link.coordinationProblem) {
    out.push(slimCard('coordination', ic.info, 'info', 'Coordination unavailable', 'This window runs separately.', true));
  }
  return out.join('');
}

// ---- 01 you ---------------------------------------------------------------------------------------

function renderMe(s: EngineSnapshot, ui: UiState): string {
  const name = s.self.name ?? '';
  const on = ui.discoverableOverride ?? s.discoverable;
  let first: string;
  if (ui.renaming) {
    first =
      `<div class="row" data-row="me">` +
      `<div class="grow"><input class="field inline" id="renamefield" data-fk="rename" value="${esc(ui.nameDraft)}" maxlength="32" autocomplete="off" spellcheck="false" aria-label="Your name" placeholder="Your name"></div>` +
      iconBtn(ic.check, 'Save name', 'data-act="rename-save"') +
      iconBtn(ic.x, 'Cancel renaming', 'data-act="rename-cancel"') +
      `</div>` +
      (ui.nameError ? `<div class="row err-row" role="alert" data-error="name"><span class="err">${esc(ui.nameError)}</span></div>` : '');
  } else {
    first =
      `<div class="row" data-row="me">` +
      `<div class="grow"><div class="t ell" data-me="name">${esc(name)}</div><div class="s ell" data-me="label">${esc(s.self.label)}</div></div>` +
      iconBtn(ic.pencil, 'Rename', 'data-act="rename"') +
      `</div>`;
  }
  const foot = on ? 'Everyone on this Wi-Fi can see you and ask to send you files.' : 'OpenFile is off. Turn on Discoverable to see people nearby, send and receive files.';
  return (
    slabel('01 YOU') +
    `<div class="card" data-group="me">${first}<div class="sep"></div>` +
    `<div class="row"><div class="grow t caps">Discoverable</div>` +
    `<button type="button" class="sw ${on ? 'on' : ''}" role="switch" aria-checked="${on}" aria-label="Discoverable" data-act="toggle-discoverable"><span></span></button></div></div>` +
    `<div class="gfoot" data-foot="discoverable">${esc(foot)}</div>`
  );
}

// ---- 03 drop: drop zone / staged ----------------------------------------------------------------------

function renderDropzone(ui: UiState, platform: Platform): string {
  // VS Code and Cursor only deliver a drop to a webview while Shift is held. The ⇧ symbol is a Mac key; elsewhere say Shift.
  const hold = platform === 'darwin' ? 'hold ⇧ Shift while dropping' : 'hold Shift while dropping';
  return (
    `<button type="button" class="drop" data-act="choose-files" aria-label="Drop files to share, or choose files">` +
    `<span class="glyph" aria-hidden="true">⤒</span><span class="t">Drop files here</span>` +
    `<span class="s">${hold} · <span class="link">choose files</span></span>` +
    (ui.explorerHint ? `<span class="s hintline">Right-click files in the Explorer › Send with OpenFile…</span>` : '') +
    `<span class="dimline" aria-hidden="true"><i class="tick"></i><i class="drule"></i><span>2 GB · 10,000 items</span><i class="drule"></i><i class="tick"></i></span>` +
    `</button>`
  );
}

const STAGED_SHOWN = 50;

export function overLimitText(o: 'count' | 'size'): string {
  return o === 'size' ? 'That is more than 2 GB. Remove some items to send.' : 'That is more than 10,000 items. Remove some to send.';
}

function renderStaged(st: StagedView, ui: UiState): string {
  const rows = st.items
    .slice(0, STAGED_SHOWN)
    .map(
      (it) =>
        `<div class="row tight" data-staged="${it.index}"><span class="aico" aria-hidden="true">${fileIcon(it.kind)}</span><div class="grow"><div class="ell fname" data-staged-name>${esc(it.name)}</div></div>` +
        `<span class="s">${esc(formatBytes(it.size))}</span>` +
        (st.canRemove ? iconBtn(ic.x, `Remove ${it.name}`, `data-act="remove-staged" data-index="${it.index}"`, 'sm') : '') +
        `</div>`,
    )
    .join('<div class="sep"></div>');
  const more = st.itemCount > Math.min(st.items.length, STAGED_SHOWN) ? `<div class="row tight more"><span class="s">and ${st.itemCount - Math.min(st.items.length, STAGED_SHOWN)} more</span></div>` : '';
  const skipped = st.skipped.symlinks + st.skipped.special;
  const notes: string[] = [];
  if (ui.replacedNote) notes.push(`<div class="row tight noteline" data-note="replaced"><span class="s">Replaced the previous selection</span></div>`);
  if (skipped > 0) notes.push(`<div class="row tight noteline" data-note="skipped"><span class="s">${skipped} ${skipped === 1 ? 'link or special file' : 'links or special files'} will be skipped</span></div>`);
  if (st.unreadable > 0) notes.push(`<div class="row tight noteline" data-note="unreadable"><span class="s">${st.unreadable} ${st.unreadable === 1 ? 'file' : 'files'} couldn’t be read and will be left out</span></div>`);
  const err = st.overLimit ? `<div class="row tight errline" role="alert" data-error="limit"><span class="aico">${ic.warn}</span><span class="s bad">${esc(overLimitText(st.overLimit))}</span></div>` : '';
  const total = st.overLimit ? `${itemsLabel(st.itemCount)}` : `${itemsLabel(st.itemCount)} · ${formatBytes(st.totalBytes)}`;
  return (
    `<div class="card staged" data-group="staged" data-kind="${st.kind}"><div class="slist">${rows}${more}</div>` +
    `<div class="sep"></div><div class="row tight total"><span class="s grow" data-total>${esc(total)}</span>` +
    `<button type="button" class="link tiny" data-act="choose-files">Add…</button><button type="button" class="link tiny" data-act="clear-staged">Clear</button></div>` +
    notes.join('') +
    err +
    `</div>`
  );
}

// ---- 04 nearby ------------------------------------------------------------------------------------------

interface RowModel {
  peer: PeerView | undefined;
  /** Shown for a transfer whose peer has left the list. */
  fallbackName: string;
  id: string;
  transfer: TransferView | undefined;
}

function rowModels(s: EngineSnapshot): RowModel[] {
  const sends = s.transfers.filter((t) => t.direction === 'send');
  const out: RowModel[] = s.peers.map((p) => ({ peer: p, fallbackName: p.name, id: p.id, transfer: sends.find((t) => t.peerId === p.id) }));
  for (const t of sends) if (!s.peers.some((p) => p.id === t.peerId)) out.push({ peer: undefined, fallbackName: t.peerLabel, id: t.peerId, transfer: t });
  return out;
}

function renderNearby(s: EngineSnapshot, ui: UiState, staged: StagedView | null, ctx: RenderCtx): string {
  const rows = rowModels(s);
  const title = slabel(`04 NEARBY · ${rows.length}`);
  if (rows.length === 0) {
    const text = s.discovery.state === 'unavailable' ? (s.discovery.message ?? 'Discovery is unavailable on this computer.') : 'No one nearby yet.';
    const sub = s.discovery.state === 'unavailable' ? '' : '<div class="s">Ask them to open OpenFile on this Wi-Fi.</div>';
    return `${title}<div class="card" data-group="nearby"><div class="row empty" data-empty="nearby"><div class="grow"><div class="t sm">${esc(text)}</div>${sub}</div></div></div>`;
  }
  const html = rows.map((r, i) => (i > 0 ? '<div class="sep"></div>' : '') + peerRow(r, s, ui, staged, ctx)).join('');
  return `${title}<div class="card" data-group="nearby"><div class="schwrap">${schematic(rows, s)}</div><div class="sep"></div>${html}</div>`;
}

const SCH_MAX_PEERS = 6;
const SCH_W = 280;
const SCH_PITCH = 26;
const SCH_YOU_X = 30;
const SCH_NODE_X = 170;
const SCH_NAME_X = SCH_NODE_X + 12;
const SCH_NAME_MAX = 16;

/** Which rows the schematic draws: at most six, and a person with an active transfer always makes it in. Order is kept. */
function schematicRows(rows: RowModel[], s: EngineSnapshot): RowModel[] {
  if (rows.length <= SCH_MAX_PEERS) return rows;
  const busy = new Set(s.transfers.map((t) => t.peerId));
  const chosen = new Set<number>();
  rows.forEach((r, i) => {
    if (chosen.size < SCH_MAX_PEERS && busy.has(r.id)) chosen.add(i);
  });
  rows.forEach((_, i) => {
    if (chosen.size < SCH_MAX_PEERS) chosen.add(i);
  });
  return rows.filter((_, i) => chosen.has(i));
}

/** Upper estimate of a label's width in viewBox units at the schematic's 10-unit monospace font (wide and emoji glyphs are about a full em). */
function labelWidth(text: string): number {
  let w = 0;
  for (const ch of text) {
    const c = ch.codePointAt(0) ?? 0;
    if (c === 0x200d || (c >= 0xfe00 && c <= 0xfe0f) || (c >= 0x0300 && c <= 0x036f) || (c >= 0x200b && c <= 0x200f) || (c >= 0x2060 && c <= 0x206f)) continue;
    const wide =
      (c >= 0x1100 && c <= 0x115f) || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3) || (c >= 0xf900 && c <= 0xfaff) ||
      (c >= 0xfe30 && c <= 0xfe6f) || (c >= 0xff00 && c <= 0xff60) || (c >= 0xffe0 && c <= 0xffe6) || (c >= 0x1f000 && c <= 0x1faff) || (c >= 0x20000 && c <= 0x3fffd);
    w += wide ? 11.5 : 6.3;
  }
  return w;
}

/**
 * The schematic: a "you" node on the left, up to six peers on the right, each joined by a dotted curve. Colours come from
 * CSS classes only. A peer with an active transfer gets a solid connector; its percentage text is filled in by panel.ts from
 * progress messages (data-pct), so progress never changes this markup. Names are cut at 16 characters; the viewBox grows when
 * the cut name is still wider than the room to its right (wide CJK or emoji), so no label is ever clipped.
 */
function schematic(allRows: RowModel[], s: EngineSnapshot): string {
  const shown = schematicRows(allRows, s);
  const extra = allRows.length - shown.length;
  const span = (shown.length - 1) * SCH_PITCH;
  const band = Math.max(64, span + 36);
  const height = band + (extra > 0 ? 14 : 0);
  const cy = Math.round(band / 2);
  const top = Math.round((band - span) / 2);
  const parts: string[] = [];
  let lastY = cy;
  let width = SCH_W;
  shown.forEach((r, i) => {
    const y = top + i * SCH_PITCH;
    lastY = y;
    const known = r.peer?.trust === 'pinned';
    const active = s.transfers.filter((t) => t.peerId === r.id);
    const data = active.find((t) => t.state === 'sending' || t.state === 'receiving');
    const x0 = SCH_YOU_X + 9;
    const x1 = SCH_NODE_X - 6;
    const label = truncate(r.peer ? r.peer.name : r.fallbackName, SCH_NAME_MAX);
    width = Math.max(width, Math.ceil(SCH_NAME_X + labelWidth(label) + 4));
    parts.push(
      `<path class="sch-link${active.length > 0 ? ' live' : ''}" fill="none" stroke-width="1.5" stroke-linecap="round" stroke-dasharray="0.1 5" d="M${x0} ${cy} C${x0 + 58} ${cy} ${x1 - 58} ${y} ${x1} ${y}"/>` +
        `<circle class="sch-node ${known ? 'known' : 'new'}" cx="${SCH_NODE_X}" cy="${y}" r="5"/>` +
        `<text class="sch-name" x="${SCH_NAME_X}" y="${y + 3}">${esc(label)}</text>` +
        // the percentage sits just above its own connector, close to the peer end, where no other connector passes
        (data ? `<text class="sch-pct" text-anchor="end" x="${x1 - 4}" y="${y - 6}" data-pct="${esc(data.id)}"></text>` : ''),
    );
  });
  if (extra > 0) parts.push(`<text class="sch-more" x="${SCH_NAME_X}" y="${lastY + 18}">+${extra}</text>`);
  return (
    `<svg class="sch" viewBox="0 0 ${width} ${height}" aria-hidden="true" focusable="false">` +
    `<circle class="sch-ring" cx="${SCH_YOU_X}" cy="${cy}" r="9"/><circle class="sch-core" cx="${SCH_YOU_X}" cy="${cy}" r="3"/>` +
    `<text class="sch-label" text-anchor="middle" x="${SCH_YOU_X}" y="${cy + 24}">you</text>` +
    parts.join('') +
    `</svg>`
  );
}

function truncate(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : text;
}

function badgesFor(p: PeerView): string {
  const b: string[] = [];
  if (p.badge) b.push(badgeHtml(p.badge, p.trust, ' data-badge'));
  if (p.addedByIp) b.push(`<span class="badge muted" data-badge>added by IP</span>`);
  if (p.note) b.push(`<span class="badge muted" data-badge>${esc(p.note)}</span>`);
  return b.length ? `<span class="badges">${b.join('')}</span>` : '';
}

function peerRow(r: RowModel, s: EngineSnapshot, ui: UiState, staged: StagedView | null, ctx: RenderCtx): string {
  const p = r.peer;
  const name = p ? p.name : r.fallbackName;
  const t = r.transfer;
  const fp = p && p.label !== p.name ? `<span class="fp">${esc(p.fingerprint)}</span>` : '';
  const sub = p ? `${esc(p.host)} · ${esc(p.editor)}` : 'No longer nearby';
  const note = ui.notes.find((n) => n.peerId === r.id && n.expires > ctx.now);
  const menuOpen = p !== undefined && ui.menuPeerId === p.id;

  let right: string;
  if (t) {
    right = iconBtn(ic.x, `Cancel sending to ${name}`, `data-act="cancel-transfer" data-id="${esc(t.id)}"`);
  } else if (staged) {
    const blocked = staged.overLimit !== null || ui.busy.has(`send:${r.id}`);
    right = btn('Send', 'send sm', `data-act="send" data-peer="${esc(r.id)}" aria-label="Send files to ${esc(name)}"`, !blocked);
  } else {
    right = btn('Send', 'send sm', `data-act="send" data-peer="${esc(r.id)}" aria-label="Choose files to send to ${esc(name)}"`, !ui.busy.has(`send:${r.id}`));
  }
  // SPEC-QUESTION: the ⋯ menu (Forget device, fingerprint) expands inline under the row instead of a popover: the card clips overflow.
  const more = p ? iconBtn(ic.more, `More about ${name}`, `data-act="peer-menu" data-peer="${esc(p.id)}" aria-expanded="${menuOpen}"`, 'ghost') : '';

  const dim = p?.stale ? ' dim' : '';
  let body =
    `<div class="row peer${dim}" data-peer="${esc(r.id)}" data-stale="${p?.stale ? 'true' : 'false'}">${pdot(p?.trust === 'pinned')}` +
    `<div class="grow"><div class="titleline"><span class="who"><span class="t ell" data-name>${esc(name)}</span>${fp}${p ? badgesFor(p) : ''}</span><span class="acts">${right}${more}</span></div><div class="s ell" data-sub>${sub}</div></div>` +
    `</div>`;

  if (t) body += transferBlock(t, name, ctx, ui);
  else if (note) body += `<div class="xblock result ${note.tone}" role="status" data-xfer="outcome" data-tone="${note.tone}">${note.tone === 'ok' ? ic.check : note.tone === 'info' ? ic.info : ic.warn}<span class="s">${esc(note.text)}</span></div>`;

  if (menuOpen && p) {
    body +=
      `<div class="row sub" data-menu="${esc(p.id)}"><div class="grow"><div class="s">Fingerprint <b class="mono">${esc(p.fingerprint)}</b></div></div>` +
      btn('Forget device', 'secondary sm', `data-act="forget" data-device="${esc(p.id)}" aria-label="Forget ${esc(name)}"`) +
      `</div>`;
  }
  return body;
}

/** The part under a person's row while a send to them is in flight (spec §8 item 6). */
function transferBlock(t: TransferView, peerName: string, ctx: RenderCtx, ui: UiState): string {
  const code = safeCode(t.sas);
  const mine = t.windowId === ctx.windowId;
  switch (t.state) {
    case 'preparing':
      return `<div class="xblock" data-xfer="preparing" aria-live="polite">${pdot(false)}<span class="s">Getting your files ready…</span></div>`;
    case 'connecting': {
      const a = t.attempt && t.attempt.of > 1 ? ` (${t.attempt.n} of ${t.attempt.of})` : '';
      return `<div class="xblock" data-xfer="connecting" aria-live="polite">${pdot(false)}<span class="s">Connecting to ${esc(peerName)}…${a}</span></div>`;
    }
    case 'confirm':
      if (!mine) return `<div class="xblock" data-xfer="confirm-elsewhere"><span class="s">Waiting for the code to be confirmed in the other window…</span></div>`;
      return (
        `<div class="xblock confirm" role="group" aria-live="polite" data-xfer="confirm" data-banner="confirm-code">` +
        `<div class="t sm">Does ${esc(peerName)}’s screen show <b class="mono code-big">${esc(code)}</b>?</div>` +
        `<div class="btnrow">${btn('Doesn’t match', 'secondary sm', `data-act="confirm-no" data-id="${esc(t.id)}"`, !ui.busy.has(`confirm:${t.id}`))}${btn('Yes', 'primary sm', `data-act="confirm-yes" data-id="${esc(t.id)}"`, !ui.busy.has(`confirm:${t.id}`))}</div>` +
        `</div>`
      );
    case 'waiting':
      return `<div class="xblock" data-xfer="waiting" aria-live="polite">${pdot(false)}<span class="s">Waiting for ${esc(peerName)} to accept…${code ? ` Code <b class="mono">${esc(code)}</b>` : ''}</span></div>`;
    case 'sending':
      return progressBlock(t, 'sending');
    case 'finishing':
      return `<div class="xblock" data-xfer="finishing" aria-live="polite">${pdot(false)}<span class="s">Finishing up…</span></div>`;
    default:
      return '';
  }
}

/** A dotted progress bar; its width and text are filled in by panel.ts from progress messages (no re-render per tick). */
function progressBlock(t: TransferView, kind: string): string {
  return `<div class="prog" data-xfer="${kind}" data-progress="${esc(t.id)}"><div class="bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"><i data-bar="${esc(t.id)}"></i></div><div class="s tiny" data-ptext="${esc(t.id)}"></div></div>`;
}

// ---- 02 incoming ----------------------------------------------------------------------------------------

function renderIncoming(s: EngineSnapshot, ui: UiState, ctx: RenderCtx): string {
  const out: string[] = [];
  for (const p of s.prompts) out.push(requestBanner(p, ui));
  if (s.queued > 0) out.push(`<div class="gfoot" data-note="queued">${s.queued === 1 ? '1 more request is waiting.' : `${s.queued} more requests are waiting.`}</div>`);
  for (const c of s.connecting) {
    const name = s.peers.find((p) => p.id === c.peerId)?.name ?? c.peerLabel;
    out.push(
      `<div class="banner" role="group" data-banner="connecting" data-id="${esc(c.id)}" data-key="connecting:${esc(c.id)}"><div class="brow">${pdot(!c.badge)}` +
        `<div class="grow"><div class="t">${esc(name)} is connecting</div><div class="s">${esc(c.device)}</div></div>${iconBtn(ic.x, `Cancel ${c.peerLabel}’s request`, `data-act="cancel-transfer" data-id="${esc(c.id)}"`)}</div>` +
        `${codeLine(c.sas, 'Code')}<div class="s">Confirm the code on ${esc(name)}’s screen.</div></div>`,
    );
  }
  for (const t of s.transfers.filter((x) => x.direction === 'receive')) out.push(receivingRow(t, s));
  return out.length === 0 ? '' : slabel('02 INCOMING') + out.join('');
}

function requestBanner(p: PromptView, ui: UiState): string {
  const items = p.items
    .map((i) => `<div class="frow" data-item><span class="fic">${fileIcon(i.kind)}</span><span class="grow ell">${esc(i.name)}</span><span class="muted">${esc(formatBytes(i.size))}</span></div>`)
    .join('');
  const more = p.moreCount > 0 ? `<div class="frow"><span class="muted">and ${p.moreCount} more</span></div>` : '';
  // A remembered (pinned, not flagged) device needs no code: nothing to compare, nothing to confirm.
  const code = p.needsVerification ? codeLine(p.sas, 'Check their screen shows') : `<div class="knownnote" data-known>${pdot(true)}<span>Known device · no code needed</span></div>`;
  const warning = p.warning ? `<div class="warnline" role="alert" data-warning>${ic.warn}<span>${esc(p.warning.replace(/^\s*⚠\s*/, ''))}</span></div>` : '';
  const badge = p.badge ? badgeHtml(p.badge, p.trust) : '';
  const accept = p.needsVerification ? 'accept-verified' : 'accept';
  const busy = ui.busy.has(`answer:${p.id}`);
  return (
    `<div class="banner request" role="group" aria-label="Incoming request from ${esc(p.peerName)}" data-banner="request" data-prompt="${esc(p.id)}" data-key="request:${esc(p.id)}" data-needs-verification="${p.needsVerification}">` +
    `<div class="brow">${pdot(p.trust === 'pinned')}<div class="grow"><div class="titleline"><span class="t ell">${esc(p.peerLabel)}</span>${badge ? `<span class="badges">${badge}</span>` : ''}</div>` +
    `<div class="s ell">${esc(p.device)}</div>` +
    `<div class="s">wants to send you ${itemsLabel(p.itemCount)} · ${esc(formatBytes(p.totalBytes))}</div></div></div>` +
    `<div class="flist">${items}${more}</div>${code}${warning}` +
    `<div class="btnrow">${btn('Decline', 'secondary', `data-act="decline" data-id="${esc(p.id)}" aria-label="Decline request from ${esc(p.peerName)}"`, !busy)}` +
    `${btn(p.acceptLabel, 'primary', `data-act="${accept}" data-id="${esc(p.id)}" aria-label="${esc(p.acceptLabel)} from ${esc(p.peerName)}"`, !busy)}</div></div>`
  );
}

function receivingRow(t: TransferView, s: EngineSnapshot): string {
  const peer = s.peers.find((p) => p.id === t.peerId);
  const name = peer?.name ?? t.peerLabel;
  const status = t.state === 'finishing' ? 'Saving files…' : `Receiving ${itemsLabel(t.items)}`;
  return (
    `<div class="card" data-group="receiving"><div class="row" data-receiving="${esc(t.id)}">${pdot(peer?.trust === 'pinned')}` +
    `<div class="grow"><div class="t ell">Receiving from ${esc(name)}</div><div class="s ell">${esc(status)}</div>${t.state === 'finishing' ? '' : progressBlock(t, 'receiving')}</div>` +
    `${iconBtn(ic.x, `Cancel receiving from ${name}`, `data-act="cancel-transfer" data-id="${esc(t.id)}"`)}</div></div>`
  );
}

// ---- 05 recent -----------------------------------------------------------------------------------------------

function renderRecent(history: HistoryView[], ctx: RenderCtx): string {
  if (history.length === 0) return '';
  const rows = history.map((h, i) => (i > 0 ? '<div class="sep"></div>' : '') + historyRow(h, ctx)).join('');
  return `${slabel('05 RECENT', `<button type="button" class="link tiny" data-act="clear-history" aria-label="Clear recent transfers">Clear</button>`)}<div class="card" data-group="recent">${rows}</div>`;
}

function historyTitle(h: HistoryView): string {
  const first = h.names[0] ?? itemsLabel(h.items);
  if (h.items <= 1) return first;
  return `${first} +${h.items - 1}`;
}

function historyRow(h: HistoryView, ctx: RenderCtx): string {
  const incoming = h.direction === 'received';
  const status = h.status === 'completed' ? '' : h.status === 'declined' ? 'Declined' : h.status === 'cancelled' ? 'Cancelled' : 'Failed';
  const label = revealLabel(ctx.platform);
  const when = [status, formatRelative(h.at, ctx.now)].filter(Boolean).join(' · ');
  return (
    `<div class="row hist" data-history="${esc(h.id)}" data-status="${h.status}"><span class="hico" role="img" aria-label="${incoming ? 'Received' : 'Sent'}">${incoming ? '↓' : '↑'}</span>` +
    `<div class="grow"><div class="ell"><span class="t sm" data-hist-title>${esc(historyTitle(h))}</span> <span class="s">· ${esc(h.peerName)} · ${esc(formatBytes(h.bytes))}</span></div><div class="s tiny ell ${status ? 'bad' : ''}" data-hist-when>${esc(when)}</div></div>` +
    (h.canReveal ? iconBtn(ic.reveal, label, `data-act="history-reveal" data-id="${esc(h.id)}"`) : '') +
    (h.canOpen ? iconBtn(ic.open, 'Open in editor', `data-act="history-open" data-id="${esc(h.id)}"`) : '') +
    `</div>`
  );
}

// ---- help --------------------------------------------------------------------------------------------------

export function helpIsOpen(s: EngineSnapshot, ui: UiState): boolean {
  return ui.helpOpen ?? s.discovery.suspect;
}

function renderHelp(s: EngineSnapshot, ui: UiState): string {
  const open = helpIsOpen(s, ui);
  const d = s.discovery;
  const head = `<button type="button" class="disclose" data-act="toggle-help" aria-expanded="${open}" aria-controls="helpbody">${ic.chevron}<span>Can’t see someone?</span></button>`;
  if (!open) return head;
  const hints: string[] = [];
  hints.push('Make sure you are both on the same Wi-Fi and that OpenFile is open on their computer.');
  if (d.state === 'unavailable' && d.message) hints.push(d.message);
  else if (d.suspect && d.hint) hints.push(d.hint);
  else if (d.sendError) hints.push(d.sendError.message);
  const ips = d.ownIps.length
    ? `<div class="row tight"><div class="grow"><div class="s">Your address${d.ownIps.length === 1 ? '' : 'es'}</div><div class="chips">${d.ownIps.map((ip) => `<span class="chip mono" data-ip>${esc(ip)}</span>`).join('')}</div></div></div>`
    : '';
  const manual = d.manual.length ? `<div class="row tight"><div class="grow"><div class="s">Connected by address</div><div class="chips">${d.manual.map((m) => `<span class="chip mono">${esc(m.ip)}:${m.port}</span>`).join('')}</div></div></div>` : '';
  const err = ui.ipError ? `<p class="err" role="alert" data-error="ip">${esc(ui.ipError)}</p>` : '';
  const info = ui.ipInfo && !ui.ipError ? `<p class="s okline" role="status" data-note="ip">${esc(ui.ipInfo)}</p>` : '';
  return (
    head +
    `<div class="card helpbody" id="helpbody" data-group="help">` +
    `<div class="row tight"><div class="grow">${hints.map((h) => `<p class="s hint">${esc(h)}</p>`).join('')}</div></div>` +
    (ips ? `<div class="sep"></div>${ips}` : '') +
    (manual ? `<div class="sep"></div>${manual}` : '') +
    `<div class="sep"></div><div class="row tight col"><div class="s">Connect by IP</div>` +
    `<div class="ipline"><input class="field inline mono" id="ipfield" data-fk="ip" inputmode="decimal" placeholder="192.168.1.20" value="${esc(ui.ipDraft)}" maxlength="64" autocomplete="off" spellcheck="false" aria-label="IP address of the other computer">` +
    `${btn(ui.ipBusy ? 'Connecting…' : 'Connect', 'secondary sm', 'data-act="connect-ip"', !ui.ipBusy)}</div>${err}${info}</div></div>`
  );
}
