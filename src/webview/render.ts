// Design B "Glass List" as pure functions: engine snapshot + UI state -> HTML strings, one per section (spec §8).
// No DOM, no timers, no inline styles (the CSP forbids them: dynamic widths are set through the CSSOM by
// panel.ts). Everything that came from the network is escaped.

import type { EngineSnapshot, HistoryView, PeerView, PromptView, TransferView, WarningView } from '../core/engine/types';
import { ME_GRADIENT, initials, peerGradient } from '../host/avatar';
import { formatBytes, formatRelative, itemsLabel, safeCode } from '../host/format';
import type { Platform } from '../host/protocol';
import { esc } from './esc';
import { ic } from './icons';

export type SectionId = 'alerts' | 'incoming' | 'cards' | 'me' | 'drop' | 'nearby' | 'recent' | 'help';
export const SECTIONS: readonly SectionId[] = ['alerts', 'incoming', 'cards', 'me', 'drop', 'nearby', 'recent', 'help'];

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

export function avatar(name: string, gradient: number, size: 30 | 32 | 36 | 38 | 68): string {
  return `<div class="av av${size} g${gradient}" aria-hidden="true">${esc(initials(name))}</div>`;
}

function btn(label: string, cls: string, attrs: string, enabled = true): string {
  return `<button type="button" class="btn ${cls}" ${attrs}${enabled ? '' : ' disabled'}>${esc(label)}</button>`;
}

function iconBtn(icon: string, label: string, attrs: string, cls = ''): string {
  return `<button type="button" class="icon-btn ${cls}" aria-label="${esc(label)}" title="${esc(label)}" ${attrs}>${icon}</button>`;
}

function codeLine(sas: string, text: string): string {
  const code = safeCode(sas);
  return code ? `<div class="code">${ic.lock}<span>${esc(text)} <b>${esc(code)}</b></span></div>` : '';
}

function fileIcon(kind: 'file' | 'dir'): string {
  return kind === 'dir' ? ic.folder : ic.doc;
}

// ---------------------------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------------------------

export function renderAll(s: EngineSnapshot, ui: UiState, staged: StagedView | null, ctx: RenderCtx): { screen: Screen; sections: Record<SectionId, string> } {
  const screen = screenOf(s);
  const sections: Record<SectionId, string> = { alerts: '', incoming: '', cards: '', me: '', drop: '', nearby: '', recent: '', help: '' };
  sections.alerts = renderAlerts(s.warnings, ui, ctx.now);

  if (screen === 'starting') {
    sections.cards = `<div class="glass slim" role="status" data-banner="info"><span class="dot" aria-hidden="true"></span><div class="grow s">Starting OpenFile…</div></div>`;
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
    sections.drop = staged ? renderStaged(staged, ui) : renderDropzone(ui);
    sections.nearby = renderNearby(s, ui, staged, ctx);
    sections.help = renderHelp(s, ui);
  }
  sections.recent = renderRecent(s.history, ctx);
  return { screen, sections };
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
    `<div class="onb" data-banner="name-card"><div class="glass onb-card">` +
    `<div id="onbav">${avatar(draft.trim() || '?', ME_GRADIENT, 68)}</div>` +
    `<h2>What should people call you?</h2>` +
    `<p class="s">People on the same Wi-Fi see this name when you share files with them.</p>` +
    `<input class="field center" id="namefield" data-fk="name" placeholder="Your name" value="${esc(draft)}" maxlength="32" autocomplete="off" spellcheck="false" aria-label="Your name">` +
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
    `<div class="glass slim ${tone}" role="status" data-banner="${esc(banner)}"><span class="aico">${icon}</span>` +
    `<div class="grow"><div class="t sm">${esc(title)}</div><div class="s">${esc(text)}</div></div>` +
    (retry ? btn('Retry', 'tinted sm', 'data-act="retry" aria-label="Retry"') : '') +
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

// ---- me ------------------------------------------------------------------------------------------

function renderMe(s: EngineSnapshot, ui: UiState): string {
  const name = s.self.name ?? '';
  const on = ui.discoverableOverride ?? s.discoverable;
  let first: string;
  if (ui.renaming) {
    first =
      `<div class="row" data-row="me">${avatar(name, ME_GRADIENT, 36)}` +
      `<div class="grow"><input class="field inline" id="renamefield" data-fk="rename" value="${esc(ui.nameDraft)}" maxlength="32" autocomplete="off" spellcheck="false" aria-label="Your name" placeholder="Your name"></div>` +
      iconBtn(ic.check, 'Save name', 'data-act="rename-save"', 'ok') +
      iconBtn(ic.x, 'Cancel renaming', 'data-act="rename-cancel"') +
      `</div>` +
      (ui.nameError ? `<div class="row err-row" role="alert" data-error="name"><span class="err">${esc(ui.nameError)}</span></div>` : '');
  } else {
    first =
      `<div class="row" data-row="me">${avatar(name, ME_GRADIENT, 36)}` +
      `<div class="grow"><div class="t ell" data-me="name">${esc(name)}</div><div class="s ell" data-me="label">${esc(s.self.label)}</div></div>` +
      iconBtn(ic.pencil, 'Rename', 'data-act="rename"') +
      `</div>`;
  }
  const foot = on ? 'Everyone on this Wi-Fi can see you and ask to send you files.' : 'OpenFile is off. Turn on Discoverable to see people nearby, send and receive files.';
  return (
    `<div class="group glass" data-group="me">${first}<div class="sep"></div>` +
    `<div class="row"><div class="ico-tile ${on ? 'on' : 'off'}">${ic.wifi}</div><div class="grow t">Discoverable</div>` +
    `<button type="button" class="sw ${on ? 'on' : ''}" role="switch" aria-checked="${on}" aria-label="Discoverable" data-act="toggle-discoverable"><span></span></button></div></div>` +
    `<div class="gfoot" data-foot="discoverable">${esc(foot)}</div>`
  );
}

// ---- drop zone / staged ----------------------------------------------------------------------------

function renderDropzone(ui: UiState): string {
  return (
    `<button type="button" class="drop" data-act="choose-files" aria-label="Drop files to share, or choose files">` +
    `<div class="big">${ic.up}</div><div class="t">Drop files to share</div>` +
    `<div class="s">or <span class="link">choose files…</span> · up to 2 GB</div>` +
    (ui.explorerHint ? `<div class="s hintline">Right-click files in the Explorer › Send with OpenFile…</div>` : '') +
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
        `<div class="row tight" data-staged="${it.index}"><div class="hico out">${fileIcon(it.kind)}</div><div class="grow"><div class="ell fname" data-staged-name>${esc(it.name)}</div></div>` +
        `<span class="s">${esc(formatBytes(it.size))}</span>` +
        (st.canRemove ? iconBtn(ic.x, `Remove ${it.name}`, `data-act="remove-staged" data-index="${it.index}"`, 'sm') : '') +
        `</div>`,
    )
    .join('<div class="sep inset narrow"></div>');
  const more = st.itemCount > Math.min(st.items.length, STAGED_SHOWN) ? `<div class="row tight more"><span class="s">and ${st.itemCount - Math.min(st.items.length, STAGED_SHOWN)} more</span></div>` : '';
  const skipped = st.skipped.symlinks + st.skipped.special;
  const notes: string[] = [];
  if (ui.replacedNote) notes.push(`<div class="row tight noteline" data-note="replaced"><span class="s">Replaced the previous selection</span></div>`);
  if (skipped > 0) notes.push(`<div class="row tight noteline" data-note="skipped"><span class="s">${skipped} ${skipped === 1 ? 'link or special file' : 'links or special files'} will be skipped</span></div>`);
  if (st.unreadable > 0) notes.push(`<div class="row tight noteline" data-note="unreadable"><span class="s">${st.unreadable} ${st.unreadable === 1 ? 'file' : 'files'} couldn’t be read and will be left out</span></div>`);
  const err = st.overLimit ? `<div class="row tight errline" role="alert" data-error="limit"><span class="aico">${ic.warn}</span><span class="s bad">${esc(overLimitText(st.overLimit))}</span></div>` : '';
  const total = st.overLimit ? `${itemsLabel(st.itemCount)}` : `${itemsLabel(st.itemCount)} · ${formatBytes(st.totalBytes)}`;
  return (
    `<div class="group glass staged" data-group="staged" data-kind="${st.kind}"><div class="slist">${rows}${more}</div>` +
    `<div class="sep"></div><div class="row tight total"><span class="s grow" data-total>${esc(total)}</span>` +
    `<button type="button" class="link tiny" data-act="choose-files">Add…</button><button type="button" class="link tiny" data-act="clear-staged">Clear</button></div>` +
    notes.join('') +
    err +
    `</div>`
  );
}

// ---- nearby ------------------------------------------------------------------------------------------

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
  const searching = s.discovery.state === 'running' && !s.discovery.roundSettled;
  const title = `<div class="gtitle"><span>Nearby</span>${searching ? '<span class="spin" aria-label="Looking for people" role="img"></span>' : ''}</div>`;
  if (rows.length === 0) {
    const text = s.discovery.state === 'unavailable' ? (s.discovery.message ?? 'Discovery is unavailable on this computer.') : 'No one nearby yet.';
    const sub = s.discovery.state === 'unavailable' ? '' : '<div class="s">Ask them to open OpenFile on this Wi-Fi.</div>';
    return `${title}<div class="group glass" data-group="nearby"><div class="row empty" data-empty="nearby"><div class="grow"><div class="t sm">${esc(text)}</div>${sub}</div></div></div>`;
  }
  const html = rows
    .map((r, i) => (i > 0 ? '<div class="sep inset"></div>' : '') + peerRow(r, s, ui, staged, ctx))
    .join('');
  return `${title}<div class="group glass" data-group="nearby">${html}</div>`;
}

function badgesFor(p: PeerView): string {
  const b: string[] = [];
  if (p.badge) b.push(`<span class="badge ${p.trust === 'flagged' ? 'danger' : 'new'}" data-badge>${esc(p.badge)}</span>`);
  if (p.addedByIp) b.push(`<span class="badge muted" data-badge>added by IP</span>`);
  if (p.note) b.push(`<span class="badge muted" data-badge>${esc(p.note)}</span>`);
  return b.length ? `<div class="badges">${b.join('')}</div>` : '';
}

function peerRow(r: RowModel, s: EngineSnapshot, ui: UiState, staged: StagedView | null, ctx: RenderCtx): string {
  const p = r.peer;
  const name = p ? p.name : r.fallbackName;
  const t = r.transfer;
  const gradient = peerGradient(r.id);
  const fp = p && p.label !== p.name ? `<span class="fp">${esc(p.fingerprint)}</span>` : '';
  const sub = p ? `${esc(p.host)} · ${esc(p.editor)}` : 'No longer nearby';
  const note = ui.notes.find((n) => n.peerId === r.id && n.expires > ctx.now);
  const menuOpen = p !== undefined && ui.menuPeerId === p.id;

  let right: string;
  if (t) {
    right = iconBtn(ic.x, `Cancel sending to ${name}`, `data-act="cancel-transfer" data-id="${esc(t.id)}"`);
  } else if (staged) {
    const blocked = staged.overLimit !== null || ui.busy.has(`send:${r.id}`);
    right = btn('Send', 'primary sm', `data-act="send" data-peer="${esc(r.id)}" aria-label="Send files to ${esc(name)}"`, !blocked);
  } else {
    right = btn('Send', 'tinted sm', `data-act="send" data-peer="${esc(r.id)}" aria-label="Choose files to send to ${esc(name)}"`, !ui.busy.has(`send:${r.id}`));
  }
  // SPEC-QUESTION: the ⋯ menu (Forget device, fingerprint) expands inline under the row instead of a popover: the group clips overflow.
  const more = p ? iconBtn(ic.more, `More about ${name}`, `data-act="peer-menu" data-peer="${esc(p.id)}" aria-expanded="${menuOpen}"`, 'ghost') : '';

  const dim = p?.stale ? ' dim' : '';
  let body = `<div class="row peer${dim}" data-peer="${esc(r.id)}" data-stale="${p?.stale ? 'true' : 'false'}">${avatar(name, gradient, 32)}` +
    `<div class="grow"><div class="titleline"><span class="t ell" data-name>${esc(name)}</span>${fp}<span class="acts">${right}${more}</span></div><div class="s ell" data-sub>${sub}</div>${p ? badgesFor(p) : ''}</div>` +
    `</div>`;

  if (t) body += transferBlock(t, name, ctx, ui);
  else if (note) body += `<div class="xblock result ${note.tone}" role="status" data-xfer="outcome" data-tone="${note.tone}">${note.tone === 'ok' ? ic.check : note.tone === 'info' ? ic.info : ic.warn}<span class="s">${esc(note.text)}</span></div>`;

  if (menuOpen && p) {
    body +=
      `<div class="row sub" data-menu="${esc(p.id)}"><div class="grow"><div class="s">Fingerprint <b class="mono">${esc(p.fingerprint)}</b></div></div>` +
      btn('Forget device', 'danger sm', `data-act="forget" data-device="${esc(p.id)}" aria-label="Forget ${esc(name)}"`) +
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
      return `<div class="xblock" data-xfer="preparing" aria-live="polite"><span class="dot" aria-hidden="true"></span><span class="s">Getting your files ready…</span></div>`;
    case 'connecting': {
      const a = t.attempt && t.attempt.of > 1 ? ` (${t.attempt.n} of ${t.attempt.of})` : '';
      return `<div class="xblock" data-xfer="connecting" aria-live="polite"><span class="dot" aria-hidden="true"></span><span class="s">Connecting to ${esc(peerName)}…${a}</span></div>`;
    }
    case 'confirm':
      if (!mine) return `<div class="xblock" data-xfer="confirm-elsewhere"><span class="s">Waiting for the code to be confirmed in the other window…</span></div>`;
      return (
        `<div class="xblock confirm" role="group" aria-live="polite" data-xfer="confirm" data-banner="confirm-code">` +
        `<div class="t sm">Does ${esc(peerName)}’s screen show <b class="mono code-big">${esc(code)}</b>?</div>` +
        `<div class="btnrow">${btn('Doesn’t match', 'gray sm', `data-act="confirm-no" data-id="${esc(t.id)}"`, !ui.busy.has(`confirm:${t.id}`))}${btn('Yes', 'primary sm', `data-act="confirm-yes" data-id="${esc(t.id)}"`, !ui.busy.has(`confirm:${t.id}`))}</div>` +
        `</div>`
      );
    case 'waiting':
      return `<div class="xblock" data-xfer="waiting" aria-live="polite"><span class="dot" aria-hidden="true"></span><span class="s">Waiting for ${esc(peerName)} to accept…${code ? ` Code <b class="mono">${esc(code)}</b>` : ''}</span></div>`;
    case 'sending':
      return progressBlock(t, 'sending');
    case 'finishing':
      return `<div class="xblock" data-xfer="finishing" aria-live="polite"><span class="dot" aria-hidden="true"></span><span class="s">Finishing up…</span></div>`;
    default:
      return '';
  }
}

/** A progress bar; its width and text are filled in by panel.ts from progress messages (no re-render per tick). */
function progressBlock(t: TransferView, kind: string): string {
  return `<div class="prog" data-xfer="${kind}" data-progress="${esc(t.id)}"><div class="bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"><i data-bar="${esc(t.id)}"></i></div><div class="s tiny" data-ptext="${esc(t.id)}"></div></div>`;
}

// ---- incoming ----------------------------------------------------------------------------------------

function renderIncoming(s: EngineSnapshot, ui: UiState, ctx: RenderCtx): string {
  const out: string[] = [];
  for (const p of s.prompts) out.push(requestBanner(p, ui));
  if (s.queued > 0) out.push(`<div class="gfoot" data-note="queued">${s.queued === 1 ? '1 more request is waiting.' : `${s.queued} more requests are waiting.`}</div>`);
  for (const c of s.connecting) {
    const name = s.peers.find((p) => p.id === c.peerId)?.name ?? c.peerLabel;
    out.push(
      `<div class="banner" role="group" data-banner="connecting" data-id="${esc(c.id)}" data-key="connecting:${esc(c.id)}"><div class="brow">${avatar(c.peerLabel, peerGradient(c.peerId), 38)}` +
        `<div class="grow"><div class="t">${esc(name)} is connecting</div><div class="s">${esc(c.device)}</div></div>${iconBtn(ic.x, `Cancel ${c.peerLabel}’s request`, `data-act="cancel-transfer" data-id="${esc(c.id)}"`)}</div>` +
        `${codeLine(c.sas, 'Code')}<div class="s">Confirm the code on ${esc(name)}’s screen.</div></div>`,
    );
  }
  for (const t of s.transfers.filter((x) => x.direction === 'receive')) out.push(receivingRow(t, s));
  return out.join('');
}

function requestBanner(p: PromptView, ui: UiState): string {
  const items = p.items
    .map((i) => `<div class="frow" data-item><span class="fic">${fileIcon(i.kind)}</span><span class="grow ell">${esc(i.name)}</span><span class="muted">${esc(formatBytes(i.size))}</span></div>`)
    .join('');
  const more = p.moreCount > 0 ? `<div class="frow"><span class="muted">and ${p.moreCount} more</span></div>` : '';
  const code = p.needsVerification ? codeLine(p.sas, 'Check this code matches on their screen:') : codeLine(p.sas, 'Matching code');
  const warning = p.warning ? `<div class="warnline" role="alert" data-warning>${ic.warn}<span>${esc(p.warning.replace(/^\s*⚠\s*/, ''))}</span></div>` : '';
  const badge = p.badge ? `<span class="badge ${p.trust === 'flagged' ? 'danger' : 'new'}">${esc(p.badge)}</span>` : '';
  const accept = p.needsVerification ? 'accept-verified' : 'accept';
  const busy = ui.busy.has(`answer:${p.id}`);
  return (
    `<div class="banner request" role="group" aria-label="Incoming request from ${esc(p.peerName)}" data-banner="request" data-prompt="${esc(p.id)}" data-key="request:${esc(p.id)}" data-needs-verification="${p.needsVerification}">` +
    `<div class="brow">${avatar(p.peerName, peerGradient(p.peerId), 38)}<div class="grow"><div class="t">${esc(p.peerLabel)} <span class="s lite">· ${esc(p.device)}</span></div>` +
    `<div class="s">wants to send you ${itemsLabel(p.itemCount)} · ${esc(formatBytes(p.totalBytes))}</div>${badge ? `<div class="badges">${badge}</div>` : ''}</div></div>` +
    `<div class="flist">${items}${more}</div>${code}${warning}` +
    `<div class="btnrow">${btn('Decline', 'gray', `data-act="decline" data-id="${esc(p.id)}" aria-label="Decline request from ${esc(p.peerName)}"`, !busy)}` +
    `${btn(p.acceptLabel, 'primary', `data-act="${accept}" data-id="${esc(p.id)}" aria-label="${esc(p.acceptLabel)} from ${esc(p.peerName)}"`, !busy)}</div></div>`
  );
}

function receivingRow(t: TransferView, s: EngineSnapshot): string {
  const peer = s.peers.find((p) => p.id === t.peerId);
  const name = peer?.name ?? t.peerLabel;
  const status = t.state === 'finishing' ? 'Saving files…' : `Receiving ${itemsLabel(t.items)}`;
  return (
    `<div class="group glass" data-group="receiving"><div class="row" data-receiving="${esc(t.id)}">${avatar(name, peerGradient(t.peerId), 32)}` +
    `<div class="grow"><div class="t ell">Receiving from ${esc(name)}</div><div class="s ell">${esc(status)}</div>${t.state === 'finishing' ? '' : progressBlock(t, 'receiving')}</div>` +
    `${iconBtn(ic.x, `Cancel receiving from ${name}`, `data-act="cancel-transfer" data-id="${esc(t.id)}"`)}</div></div>`
  );
}

// ---- recent -----------------------------------------------------------------------------------------------

function renderRecent(history: HistoryView[], ctx: RenderCtx): string {
  if (history.length === 0) return '';
  const rows = history
    .map((h, i) => (i > 0 ? '<div class="sep inset"></div>' : '') + historyRow(h, ctx))
    .join('');
  return `<div class="gtitle"><span>Recent</span><button type="button" class="link tiny" data-act="clear-history" aria-label="Clear recent transfers">Clear</button></div><div class="group glass" data-group="recent">${rows}</div>`;
}

function historyTitle(h: HistoryView): string {
  const first = h.names[0] ?? itemsLabel(h.items);
  if (h.items <= 1) return first;
  return `${first} +${h.items - 1}`;
}

function historyRow(h: HistoryView, ctx: RenderCtx): string {
  const incoming = h.direction === 'received';
  const status = h.status === 'completed' ? '' : h.status === 'declined' ? 'Declined' : h.status === 'cancelled' ? 'Cancelled' : 'Failed';
  const meta = [incoming ? `from ${h.peerName}` : `to ${h.peerName}`, status, formatBytes(h.bytes), formatRelative(h.at, ctx.now)].filter(Boolean).join(' · ');
  const label = revealLabel(ctx.platform);
  return (
    `<div class="row hist" data-history="${esc(h.id)}" data-status="${h.status}"><div class="hico ${incoming ? 'in' : 'out'}">${incoming ? ic.down : ic.arrowUp}</div>` +
    `<div class="grow"><div class="t sm ell" data-hist-title>${esc(historyTitle(h))}</div><div class="s ell ${status ? 'bad' : ''}">${esc(meta)}</div></div>` +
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
    `<div class="group glass helpbody" id="helpbody" data-group="help">` +
    `<div class="row tight"><div class="grow">${hints.map((h) => `<p class="s hint">${esc(h)}</p>`).join('')}</div></div>` +
    (ips ? `<div class="sep"></div>${ips}` : '') +
    (manual ? `<div class="sep"></div>${manual}` : '') +
    `<div class="sep"></div><div class="row tight col"><div class="s">Connect by IP</div>` +
    `<div class="ipline"><input class="field inline mono" id="ipfield" data-fk="ip" inputmode="decimal" placeholder="192.168.1.20" value="${esc(ui.ipDraft)}" maxlength="64" autocomplete="off" spellcheck="false" aria-label="IP address of the other computer">` +
    `${btn(ui.ipBusy ? 'Connecting…' : 'Connect', 'tinted sm', 'data-act="connect-ip"', !ui.ipBusy)}</div>${err}${info}</div></div>`
  );
}
