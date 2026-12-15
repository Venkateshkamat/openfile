// The OpenFile sidebar (the "schematic" design), running inside the VS Code webview (spec §8).
//
//   * everything shown is rendered from engine snapshots pushed by the host (render.ts);
//   * sections are re-rendered only when their HTML changed; progress never re-renders (CSSOM width + text);
//   * no timers or animation frames while hidden (scheduler.ts is the only timer user);
//   * dropped files stay HERE as File objects; the host pulls byte ranges on demand (pullplan.ts);
//   * the webview never sees or sends a filesystem path.

import type { EngineSnapshot, PromptAnswer } from '../core/engine/types';
import { DEFAULT_LIMITS } from '../core/limits';
import { formatBytesOf, formatEta, percent } from '../host/format';
import type { HostMessage, Platform, RequestBody, ResultData, StagedDiskView, TestDropFile } from '../host/protocol';
import { walkRoot, type DropEntry, type EntryLike, type WalkedRoot } from './dnd';
import { planPull } from './pullplan';
import { SECTIONS, helpIsOpen, initialUi, renderAll, type Note, type ProgressInfo, type SectionId, type StagedView, type UiState } from './render';
import { UiScheduler } from './timers';
import { DroppedSelection } from './selection';
import { describe } from './testhook';

interface VsApi {
  postMessage(message: unknown): void;
}
declare function acquireVsCodeApi(): VsApi;

const vscode = acquireVsCodeApi();
const sched = new UiScheduler();

// ---- state --------------------------------------------------------------------------------------------

let snapshot: EngineSnapshot | undefined;
let windowId = '';
let platform: Platform = 'darwin';
let visible = true;
const ui: UiState = initialUi();
const selection = new DroppedSelection<File>();
let droppedUnreadable = 0;
let disk: StagedDiskView | null = null;
const progress = new Map<string, ProgressInfo>();
const sources = new Map<number, { entries: Array<DropEntry<File>> }>();
const cancelledPulls = new Set<string>();
const pending = new Map<number, (r: { ok: boolean; error?: string; data?: ResultData }) => void>();
const busy = new Set<string>();
ui.busy = busy;
let nextReq = 1;
let nextSrc = 1;
let nextNote = 1;
let cspViolations = 0;
let dragDepth = 0;
const deferredTests: Array<() => void> = [];
let rendered = false;

// ---- DOM skeleton -----------------------------------------------------------------------------------

const app = document.getElementById('app') as HTMLElement;
app.innerHTML =
  '<div class="pane" id="pane">' +
  '<div class="pane-in" id="scroller" data-screen="starting">' +
  SECTIONS.map((id) => `<div class="sec" id="sec-${id}" data-section="${id}"${id === 'alerts' || id === 'incoming' ? ' aria-live="polite"' : ''}></div>`).join('') +
  '</div></div>';
const pane = document.getElementById('pane') as HTMLElement;
const scroller = document.getElementById('scroller') as HTMLElement;
const sectionEls = Object.fromEntries(SECTIONS.map((id) => [id, document.getElementById(`sec-${id}`) as HTMLElement])) as Record<SectionId, HTMLElement>;
const signature: Record<SectionId, string> = { header: '', alerts: '', incoming: '', cards: '', me: '', drop: '', nearby: '', recent: '', help: '' };

document.addEventListener('securitypolicyviolation', () => {
  cspViolations++;
});

// ---- messaging --------------------------------------------------------------------------------------

function post(message: unknown): void {
  vscode.postMessage(message);
}

function request(body: RequestBody): Promise<{ ok: boolean; error?: string; data?: ResultData }> {
  const reqId = nextReq++;
  return new Promise((resolve) => {
    pending.set(reqId, resolve);
    post({ ...body, reqId });
  });
}

// When the editor focuses this view (Set Name reveals and focuses it), it focuses our frame on its own schedule, which can
// land after the name field was focused and leave focus on the page. While a name card is open and nothing inside has focus,
// the field is where focus belongs.
window.addEventListener('focus', () => {
  const a = document.activeElement;
  if (a && a !== document.body && a !== document.documentElement) return;
  if (snapshot?.onboardingNeeded) focusById('namefield');
  else if (ui.renaming) focusById('renamefield');
});

window.addEventListener('message', (event: MessageEvent<HostMessage>) => {
  const m = event.data;
  if (!m || typeof m !== 'object') return;
  switch (m.type) {
    case 'hello':
      windowId = m.windowId;
      platform = m.platform;
      setVisible(m.visible);
      return;
    case 'state':
      snapshot = m.snapshot;
      onSnapshot(m.snapshot);
      if (editNamePending) {
        editNamePending = false;
        beginEditName();
      }
      return;
    case 'progress':
      onProgress(m.items);
      return;
    case 'visibility':
      setVisible(m.visible);
      return;
    case 'result': {
      const r = pending.get(m.reqId);
      if (r) {
        pending.delete(m.reqId);
        r({ ok: m.ok, ...(m.error !== undefined ? { error: m.error } : {}), ...(m.data ? { data: m.data } : {}) });
      }
      return;
    }
    case 'staged':
      onStaged(m.staged);
      return;
    case 'outcome':
      onOutcome(m);
      return;
    case 'edit-name':
      beginEditName();
      return;
    case 'pull':
      void servicePull(m.srcId, m.seq, m.entryIndex, m.offset, m.maxBytes);
      return;
    case 'pull-cancel':
      cancelledPulls.add(`${m.srcId}:${m.seq}`);
      return;
    case 'source-end':
      sources.delete(m.srcId);
      return;
    case 'test-snapshot':
      runTest(m.reqId, () => describe(pane, { visible, cspViolations }));
      return;
    case 'test-drop':
      void runTestAsync(m.reqId, () => testDrop(m.files));
      return;
    case 'test-click':
      runTest(m.reqId, () => testClick(m.target));
      return;
  }
});

// ---- visibility (spec §2.4: forwarded by the extension; document.hidden never changes) --------------

function setVisible(v: boolean): void {
  visible = v;
  pane.classList.toggle('paused', !v);
  sched.setPaused(!v);
  progressTimer = undefined;
  if (v) {
    if (snapshot) render();
    armNoteTimer();
  }
}

// ---- snapshots ----------------------------------------------------------------------------------------

function onSnapshot(s: EngineSnapshot): void {
  ui.discoverableOverride = undefined;
  const live = new Set(s.transfers.map((t) => t.id));
  for (const id of [...progress.keys()]) if (!live.has(id)) progress.delete(id);
  render();
  if (!rendered) {
    rendered = true;
    for (const t of deferredTests.splice(0)) t();
  }
}

function currentStaged(): StagedView | null {
  if (disk) {
    return {
      kind: 'disk',
      items: disk.items.map((it, index) => ({ index, name: it.name, kind: it.kind, size: it.size })),
      itemCount: disk.itemCount,
      totalBytes: disk.totalBytes,
      entryCount: disk.entryCount,
      skipped: disk.skipped,
      overLimit: disk.overLimit,
      canRemove: disk.canRemove,
      unreadable: 0,
    };
  }
  if (!selection.isEmpty) {
    return {
      kind: 'dropped',
      items: selection.top().map((t) => ({ index: t.index, name: t.name, kind: t.kind, size: t.size })),
      itemCount: selection.top().length,
      totalBytes: selection.totalBytes,
      entryCount: selection.entryCount,
      skipped: { symlinks: 0, special: 0 },
      overLimit: selection.overLimit,
      canRemove: true,
      unreadable: droppedUnreadable,
    };
  }
  return null;
}

// ---- rendering --------------------------------------------------------------------------------------

function render(): void {
  if (!snapshot) return;
  const now = Date.now();
  const { screen, sections } = renderAll(snapshot, ui, currentStaged(), { now, windowId, platform });
  scroller.dataset.screen = screen;
  for (const id of SECTIONS) patch(id, sections[id]);
  pane.classList.toggle('dragging', ui.dragging);
  applyProgress(now);
}

function focusKey(el: Element | null): string | undefined {
  if (!(el instanceof HTMLElement)) return undefined;
  if (el.dataset.fk) return `fk:${el.dataset.fk}`;
  if (el.dataset.act) return ['act', el.dataset.act, el.dataset.peer, el.dataset.id, el.dataset.index, el.dataset.device, el.dataset.code].join('|');
  return undefined;
}

function patch(id: SectionId, html: string): void {
  if (signature[id] === html) return;
  const el = sectionEls[id];
  const active = document.activeElement;
  const key = el.contains(active) ? focusKey(active) : undefined;
  const sel = active instanceof HTMLInputElement && key ? { start: active.selectionStart, end: active.selectionEnd } : undefined;
  el.innerHTML = html;
  signature[id] = html;
  if (key) {
    for (const cand of Array.from(el.querySelectorAll<HTMLElement>('[data-fk],[data-act]'))) {
      if (focusKey(cand) === key) {
        cand.focus({ preventScroll: true });
        if (sel && cand instanceof HTMLInputElement && sel.start !== null && sel.end !== null) cand.setSelectionRange(sel.start, sel.end);
        break;
      }
    }
  }
}

// ---- progress (at most 10 renders/s; never a full re-render) -------------------------------------------

// 10% above the bare period: timers fire a few ms late or early, and at exactly 1000/n a sliding 1 s window can hold n+1 renders.
const MIN_PROGRESS_MS = (1000 / DEFAULT_LIMITS.ui.progressRendersPerSec) * 1.1;
let lastProgressApply = 0;
let progressTimer: { cancel(): void } | undefined;

function onProgress(items: Array<{ transferId: string; bytes: number; totalBytes: number }>): void {
  const now = Date.now();
  for (const it of items) {
    const prev = progress.get(it.transferId);
    progress.set(it.transferId, prev ? { ...prev, bytes: it.bytes, totalBytes: it.totalBytes } : { bytes: it.bytes, totalBytes: it.totalBytes, t0: now, b0: it.bytes });
  }
  if (!visible) return;
  const wait = lastProgressApply + MIN_PROGRESS_MS - now;
  if (wait <= 0) applyProgress(now);
  else if (!progressTimer) {
    progressTimer = sched.after(wait, () => {
      progressTimer = undefined;
      applyProgress(Date.now());
    });
  }
}

function applyProgress(now: number): void {
  lastProgressApply = now;
  if (!snapshot) return;
  for (const el of Array.from(scroller.querySelectorAll<HTMLElement>('[data-progress]'))) {
    const id = el.dataset.progress ?? '';
    const t = snapshot.transfers.find((x) => x.id === id);
    const p = progress.get(id);
    const bytes = p ? p.bytes : (t?.bytes ?? 0);
    const total = p ? p.totalBytes : (t?.totalBytes ?? 0);
    const pc = percent(bytes, total);
    const bar = el.querySelector<HTMLElement>('i[data-bar]');
    // CSSOM, not an inline style attribute: allowed under `style-src` without 'unsafe-inline'.
    if (bar && bar.style.width !== `${pc}%`) bar.style.width = `${pc}%`;
    const track = el.querySelector<HTMLElement>('.bar');
    if (track) track.setAttribute('aria-valuenow', String(pc));
    const label = el.querySelector<HTMLElement>('[data-ptext]');
    if (label) {
      const eta = p ? formatEta(bytes - p.b0, total - p.b0, p.t0, now) : '';
      const text = total > 0 ? `${formatBytesOf(bytes, total)}${eta ? ` · ${eta}` : ''}` : '';
      if (label.textContent !== text) label.textContent = text;
    }
  }
  // The schematic's connector label for the same transfers: text only, the SVG is never re-rendered for progress.
  for (const el of Array.from(scroller.querySelectorAll<SVGTextElement>('text[data-pct]'))) {
    const id = el.dataset.pct ?? '';
    const t = snapshot.transfers.find((x) => x.id === id);
    const p = progress.get(id);
    const total = p ? p.totalBytes : (t?.totalBytes ?? 0);
    const text = total > 0 ? `${percent(p ? p.bytes : (t?.bytes ?? 0), total)}%` : '';
    if (el.textContent !== text) el.textContent = text;
  }
}

// ---- notes (transient inline messages) -----------------------------------------------------------------

let noteTimer: { cancel(): void } | undefined;

function addNote(text: string, tone: Note['tone'], peerId?: string, ms = tone === 'error' ? 9000 : 5000): number {
  const id = nextNote++;
  ui.notes = [...ui.notes.filter((n) => !(n.text === text && n.peerId === peerId)), { id, text, tone, ...(peerId ? { peerId } : {}), expires: Date.now() + ms }];
  render();
  armNoteTimer();
  return id;
}

function removeNote(id: number): void {
  ui.notes = ui.notes.filter((n) => n.id !== id);
}

function armNoteTimer(): void {
  noteTimer?.cancel();
  noteTimer = undefined;
  if (!visible || ui.notes.length === 0) return;
  const next = Math.min(...ui.notes.map((n) => n.expires));
  noteTimer = sched.after(Math.max(50, next - Date.now()), () => {
    noteTimer = undefined;
    const now = Date.now();
    ui.notes = ui.notes.filter((n) => n.expires > now);
    render();
    armNoteTimer();
  });
}

function onOutcome(m: Extract<HostMessage, { type: 'outcome' }>): void {
  if (m.direction !== 'send') return;
  // The user's own cancel is not an error: neutral tone. Real failures keep the error tone.
  addNote(m.ok ? 'Sent' : m.message, m.ok ? 'ok' : m.status === 'cancelled' ? 'info' : 'error', m.peerId);
}

// ---- host-held (disk) staging ---------------------------------------------------------------------------

function onStaged(s: StagedDiskView | null): void {
  disk = s;
  if (s && !selection.isEmpty) {
    selection.clear();
    droppedUnreadable = 0;
    ui.replacedNote = true;
  }
  if (!s) ui.replacedNote = false;
  render();
}

// ---- requests with a visible failure -----------------------------------------------------------------

async function act(key: string, body: Parameters<typeof request>[0], onOk?: (data?: ResultData) => void, errorPeer?: string): Promise<boolean> {
  busy.add(key);
  render();
  const r = await request(body);
  busy.delete(key);
  if (r.ok) onOk?.(r.data);
  else addNote(r.error ?? 'That did not work. Please try again.', 'error', errorPeer);
  render();
  return r.ok;
}

// ---- clicks -------------------------------------------------------------------------------------------------

document.addEventListener('click', (e) => {
  const target = (e.target as Element | null)?.closest<HTMLElement>('[data-act]');
  if (!target || target.hasAttribute('disabled')) return;
  handleAct(target.dataset.act ?? '', target);
});

function handleAct(a: string, el: HTMLElement): void {
  const d = el.dataset;
  switch (a) {
    case 'choose-files':
      void chooseFiles();
      return;
    case 'send':
      if (d.peer) void sendTo(d.peer);
      return;
    case 'remove-staged': {
      const i = Number(d.index);
      if (disk) void act('remove-staged', { type: 'remove-staged', index: i });
      else {
        selection.remove(i);
        if (selection.isEmpty) {
          droppedUnreadable = 0;
          ui.replacedNote = false;
        }
        render();
      }
      return;
    }
    case 'clear-staged':
      selection.clear();
      droppedUnreadable = 0;
      ui.replacedNote = false;
      if (disk) {
        disk = null;
        void request({ type: 'clear-staged' });
      }
      render();
      return;
    case 'toggle-discoverable': {
      if (!snapshot) return;
      const next = !(ui.discoverableOverride ?? snapshot.discoverable);
      ui.discoverableOverride = next;
      render();
      void act('discoverable', { type: 'set-discoverable', on: next }).then(() => {
        ui.discoverableOverride = undefined;
        render();
      });
      return;
    }
    case 'rename':
      beginEditName();
      return;
    case 'rename-save':
      void saveName(true);
      return;
    case 'rename-cancel':
      ui.renaming = false;
      ui.nameError = '';
      render();
      return;
    case 'name-continue':
      void saveName(false);
      return;
    case 'retry':
      void act('retry', { type: 'retry' });
      return;
    case 'dismiss-warning':
      if (d.code) void act(`warn:${d.code}`, { type: 'dismiss-warning', code: d.code as never });
      return;
    case 'dismiss-note':
      removeNote(Number(d.id));
      render();
      return;
    case 'open-settings':
      void request({ type: 'open-settings' });
      return;
    case 'peer-menu':
      ui.menuPeerId = ui.menuPeerId === d.peer ? undefined : d.peer;
      render();
      return;
    case 'forget':
      if (d.device) {
        ui.menuPeerId = undefined;
        void act(`forget:${d.device}`, { type: 'forget-device', deviceId: d.device });
      }
      return;
    case 'confirm-yes':
    case 'confirm-no':
      if (d.id) void act(`confirm:${d.id}`, { type: 'confirm-code', transferId: d.id, matches: a === 'confirm-yes' });
      return;
    case 'cancel-transfer':
      if (d.id) void act(`cancel:${d.id}`, { type: 'cancel-transfer', transferId: d.id });
      return;
    case 'accept':
    case 'accept-verified':
    case 'decline':
      if (d.id) void act(`answer:${d.id}`, { type: 'answer-prompt', promptId: d.id, answer: a as PromptAnswer });
      return;
    case 'history-reveal':
    case 'history-open':
      if (d.id) void act(`hist:${d.id}`, { type: 'history-action', historyId: d.id, action: a === 'history-open' ? 'open' : 'reveal' });
      return;
    case 'clear-history':
      void act('clear-history', { type: 'clear-history' });
      return;
    case 'toggle-help':
      if (snapshot) {
        ui.helpOpen = !helpIsOpen(snapshot, ui);
        render();
      }
      return;
    case 'connect-ip':
      void connectIp();
      return;
  }
}

// ---- name ------------------------------------------------------------------------------------------------------

/** "Set Name" can reach a panel that has just opened and has no state yet: apply it once the first state arrives. */
let editNamePending = false;

function beginEditName(): void {
  if (!snapshot) {
    editNamePending = true;
    return;
  }
  if (snapshot.onboardingNeeded) {
    render();
    focusById('namefield');
    return;
  }
  ui.renaming = true;
  ui.nameDraft = snapshot.self.name ?? '';
  ui.nameError = '';
  render();
  focusById('renamefield', true);
}

function focusById(id: string, select = false): void {
  const el = document.getElementById(id);
  if (el instanceof HTMLInputElement) {
    el.focus();
    if (select) el.select();
    else el.setSelectionRange(el.value.length, el.value.length);
  }
}

async function saveName(rename: boolean): Promise<void> {
  const name = ui.nameDraft.trim();
  if (name === '') {
    ui.nameError = 'Enter a name to continue.';
    render();
    focusById(rename ? 'renamefield' : 'namefield');
    return;
  }
  ui.nameError = '';
  const r = await request({ type: 'set-name', name });
  if (r.ok) {
    ui.renaming = false;
    ui.nameDraft = '';
  } else ui.nameError = r.error ?? 'That name can’t be used.';
  render();
}

// ---- connect by IP -----------------------------------------------------------------------------------------

async function connectIp(): Promise<void> {
  const text = ui.ipDraft.trim();
  if (text === '') {
    ui.ipError = 'Enter the other computer’s IP address, for example 192.168.1.20.';
    render();
    return;
  }
  ui.ipBusy = true;
  ui.ipError = '';
  ui.ipInfo = '';
  render();
  const r = await request({ type: 'connect-ip', text });
  ui.ipBusy = false;
  if (r.ok) {
    ui.ipInfo = `Looking for OpenFile at ${r.data?.ip ?? text}${r.data?.port ? `:${r.data.port}` : ''}. They will appear under Nearby.`;
    ui.ipDraft = '';
  } else ui.ipError = r.error ?? 'Could not connect to that address.';
  render();
}

// ---- choose / send --------------------------------------------------------------------------------------------

async function chooseFiles(): Promise<void> {
  const r = await request({ type: 'choose-files' });
  if (!r.ok) addNote(r.error ?? 'Could not read those files.', 'error');
  else if (r.data?.staged) ui.explorerHint = false;
  render();
}

async function sendTo(peerId: string): Promise<void> {
  const staged = currentStaged();
  if (!staged) {
    // SPEC-QUESTION: §8.5 says Send with nothing staged "opens the file picker first". Conservative reading: the picker only
    // stages; the user presses Send on a person again (no surprise send to the person they happened to click).
    await chooseFiles(); // nothing staged: the picker opens first, then the user presses Send on a person
    return;
  }
  if (staged.overLimit) return;
  const key = `send:${peerId}`;
  if (staged.kind === 'disk') {
    await act(key, { type: 'send', peerId, source: { kind: 'disk' } }, () => undefined, peerId);
    return;
  }
  const srcId = nextSrc++;
  sources.set(srcId, { entries: selection.entries() });
  const ok = await act(key, { type: 'send', peerId, source: { kind: 'dropped', srcId, items: selection.toItems() } }, () => {
    selection.clear();
    droppedUnreadable = 0;
    ui.replacedNote = false;
  }, peerId);
  if (!ok) sources.delete(srcId);
}

// ---- pull servicing (spec §7) --------------------------------------------------------------------------------

async function servicePull(srcId: number, seq: number, entryIndex: number, offset: number, maxBytes: number): Promise<void> {
  const key = `${srcId}:${seq}`;
  const fail = (message: string): void => {
    if (!cancelledPulls.delete(key)) post({ type: 'pull-error', srcId, seq, message });
  };
  const src = sources.get(srcId);
  if (!src) return fail('The selection is no longer available.');
  const plan = planPull(src.entries, entryIndex, offset, maxBytes);
  if (!plan.ok) return fail(plan.error);
  try {
    const parts: Uint8Array[] = [];
    let total = 0;
    for (const seg of plan.segments) {
      if (cancelledPulls.has(key)) break;
      if (seg.length === 0) continue;
      const e = src.entries[seg.entryIndex]!;
      const f = e.file;
      if (!f || f.size !== e.size) return fail('A file changed or was deleted.');
      const buf = await f.slice(seg.offset, seg.offset + seg.length).arrayBuffer();
      if (buf.byteLength !== seg.length) return fail('A file changed or was deleted.');
      parts.push(new Uint8Array(buf));
      total += buf.byteLength;
    }
    if (cancelledPulls.delete(key)) return;
    let data: ArrayBuffer;
    if (parts.length === 1) data = parts[0]!.buffer as ArrayBuffer;
    else {
      const out = new Uint8Array(total);
      let at = 0;
      for (const p of parts) {
        out.set(p, at);
        at += p.byteLength;
      }
      data = out.buffer;
    }
    post({ type: 'pull-result', srcId, seq, segments: plan.segments, data });
  } catch {
    fail('A file changed or was deleted.');
  }
}

// ---- drag and drop ------------------------------------------------------------------------------------------------

const FILE_DRAG_TYPES = ['Files'];
const EXPLORER_TYPES = ['resourceurls', 'codefiles', 'application/vnd.code.uri-list', 'text/uri-list'];

function dragHasFiles(e: DragEvent): boolean {
  const types = Array.from(e.dataTransfer?.types ?? []);
  return FILE_DRAG_TYPES.some((t) => types.includes(t));
}

function setDragging(v: boolean): void {
  if (ui.dragging === v) return;
  ui.dragging = v;
  pane.classList.toggle('dragging', v);
}

document.addEventListener('dragenter', (e) => {
  e.preventDefault();
  dragDepth++;
  if (dragHasFiles(e) && canAcceptDrop()) setDragging(true);
});
document.addEventListener('dragover', (e) => {
  e.preventDefault();
  // 'copy' for every file drag, even when sharing is off: with 'none' the browser never fires `drop`, so the user would get
  // no explanation (handleDrop shows it). Only the highlight depends on being able to accept.
  if (e.dataTransfer) e.dataTransfer.dropEffect = dragHasFiles(e) ? 'copy' : 'none';
});
document.addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) setDragging(false);
});
document.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  setDragging(false);
  handleDrop(e);
});

function canAcceptDrop(): boolean {
  return !!snapshot && snapshot.online && snapshot.discoverable && snapshot.key.state === 'ready';
}

function handleDrop(e: DragEvent): void {
  const dt = e.dataTransfer;
  if (!dt) return;
  if (!canAcceptDrop()) {
    if (dragHasFiles(e) && snapshot) addNote('Set your name and turn on Discoverable to share files.', 'info');
    return;
  }
  // webkitGetAsEntry() / getAsFile() only work synchronously inside the drop event: collect everything now.
  const roots: EntryLike[] = [];
  for (const item of Array.from(dt.items ?? [])) {
    if (item.kind !== 'file') continue;
    const entry = item.webkitGetAsEntry?.() ?? null;
    if (entry) roots.push(entry as unknown as EntryLike);
    else {
      const f = item.getAsFile();
      if (f) roots.push(fileEntry(f));
    }
  }
  if (roots.length === 0) for (const f of Array.from(dt.files ?? [])) roots.push(fileEntry(f));
  if (roots.length === 0) {
    // No files: ignore. A drag from the editor's own Explorer carries resource URLs instead of files.
    const types = Array.from(dt.types ?? []).map((t) => t.toLowerCase());
    if (EXPLORER_TYPES.some((t) => types.includes(t))) {
      ui.explorerHint = true;
      render();
    }
    return;
  }
  void ingest(roots);
}

function fileEntry(f: File): EntryLike {
  return { isFile: true, isDirectory: false, name: f.name, file: (ok) => ok(f) };
}

async function ingest(roots: EntryLike[]): Promise<void> {
  const readingId = addNote(roots.length === 1 ? 'Reading your selection…' : `Reading ${roots.length} items…`, 'info', undefined, 120_000);
  let walked: Array<WalkedRoot<File>> = [];
  try {
    walked = await Promise.all(roots.map((r) => walkRoot<File>(r)));
  } finally {
    removeNote(readingId);
  }
  if (disk) {
    // A staged set is a single kind: dropping replaces the disk selection (the host forgets it).
    disk = null;
    ui.replacedNote = true;
    void request({ type: 'clear-staged' });
  }
  droppedUnreadable += selection.add(walked);
  if (selection.isEmpty && walked.some((w) => w.unreadable > 0)) addNote('Those files couldn’t be read.', 'error');
  ui.explorerHint = false;
  render();
}

// ---- keyboard and inputs -------------------------------------------------------------------------------------

document.addEventListener('keydown', (e) => {
  const t = e.target as HTMLElement | null;
  if (!t) return;
  if (e.key === 'Enter' && !e.isComposing) {
    if (t.id === 'namefield') void saveName(false);
    else if (t.id === 'renamefield') void saveName(true);
    else if (t.id === 'ipfield') void connectIp();
  } else if (e.key === 'Escape') {
    if (t.id === 'renamefield') handleAct('rename-cancel', t);
    else if (ui.menuPeerId) {
      ui.menuPeerId = undefined;
      render();
    }
  }
});

document.addEventListener('input', (e) => {
  const t = e.target as HTMLInputElement | null;
  if (!t) return;
  if (t.id === 'namefield' || t.id === 'renamefield') {
    ui.nameDraft = t.value;
    if (ui.nameError) ui.nameError = '';
  } else if (t.id === 'ipfield') {
    ui.ipDraft = t.value;
    if (ui.ipError) ui.ipError = '';
  }
});

// ---- test mode hooks --------------------------------------------------------------------------------------------

function runTest(reqId: number, fn: () => unknown): void {
  const go = (): void => {
    try {
      post({ type: 'test-result', reqId, ok: true, value: fn() });
    } catch (err) {
      post({ type: 'test-result', reqId, ok: false, error: String(err).slice(0, 200) });
    }
  };
  if (rendered) go();
  else deferredTests.push(go); // answer after the first snapshot has been rendered
}

async function runTestAsync(reqId: number, fn: () => Promise<unknown>): Promise<void> {
  const go = (): void => {
    fn().then(
      (value) => post({ type: 'test-result', reqId, ok: true, value }),
      (err: unknown) => post({ type: 'test-result', reqId, ok: false, error: String(err).slice(0, 200) }),
    );
  };
  if (rendered) go();
  else deferredTests.push(go);
}

function testClick(target: { act?: string; peer?: string; label?: string }): { clicked: boolean; reason?: string } {
  const candidates = Array.from(document.querySelectorAll<HTMLElement>('button[data-act]')).filter((b) => {
    if (target.act && b.dataset.act !== target.act) return false;
    if (target.peer && b.dataset.peer !== target.peer && b.dataset.id !== target.peer && b.dataset.device !== target.peer) return false;
    if (target.label) {
      const l = (b.textContent ?? '').trim();
      if (l !== target.label && b.getAttribute('aria-label') !== target.label) return false;
    }
    return true;
  });
  const b = candidates[0];
  if (!b) return { clicked: false, reason: 'no matching button' };
  if (b.hasAttribute('disabled')) return { clicked: false, reason: 'button is disabled' };
  b.click();
  return { clicked: true };
}

/** Stage synthetic in-memory files as if they had been dropped (so the pull path can be tested without a real drop). */
async function testDrop(files: TestDropFile[]): Promise<{ staged: number }> {
  const byRoot = new Map<string, WalkedRoot<File>>();
  const seenDirs = new Set<string>();
  for (const f of files) {
    const segs = f.path.split('/').filter(Boolean);
    if (segs.length === 0) continue;
    const rootName = segs[0]!;
    let root = byRoot.get(rootName);
    if (!root) {
      root = { name: rootName, kind: segs.length > 1 || f.dir ? 'dir' : 'file', size: 0, entries: [], overLimit: null, unreadable: 0 };
      byRoot.set(rootName, root);
    }
    for (let i = 1; i < segs.length; i++) {
      const dirPath = segs.slice(0, i).join('/');
      if (!seenDirs.has(dirPath)) {
        seenDirs.add(dirPath);
        root.entries.push({ segments: segs.slice(0, i), kind: 'dir', size: 0 });
      }
    }
    if (f.dir) {
      const p = segs.join('/');
      if (!seenDirs.has(p)) {
        seenDirs.add(p);
        root.entries.push({ segments: segs, kind: 'dir', size: 0 });
      }
      continue;
    }
    let blob: Blob;
    if (f.text !== undefined) blob = new Blob([f.text]);
    else {
      const size = Math.max(0, Math.min(f.size ?? 0, 64 * 1024 * 1024));
      const buf = new Uint8Array(size);
      for (let i = 0; i < size; i++) buf[i] = (i ^ (i >>> 8) ^ (i >>> 16)) & 0xff;
      blob = new Blob([buf]);
    }
    const file = new File([blob], segs[segs.length - 1]!);
    root.entries.push({ segments: segs, kind: 'file', size: file.size, file });
    root.size += file.size;
  }
  if (disk) {
    disk = null;
    ui.replacedNote = true;
    void request({ type: 'clear-staged' });
  }
  selection.add([...byRoot.values()]);
  render();
  return { staged: byRoot.size };
}

// ---- go ----------------------------------------------------------------------------------------------------------

post({ type: 'ready' });
