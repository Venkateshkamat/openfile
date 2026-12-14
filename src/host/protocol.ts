// The host <-> webview message protocol (spec §8 "Webview security": every inbound message is validated,
// and the webview can never supply a filesystem path). Pure TypeScript: no vscode, no Node, no DOM, so the
// extension host, the webview bundle and the unit tests all share it.
//
//   host -> webview   HostMessage         (`state`, `progress`, `visibility`, `result`, `pull`, ...)
//   webview -> host   WebviewMessage      (`ready`, requests with a `reqId`, `pull-result`, ...)
//
// Requests carry a `reqId` and get exactly one `result` reply. Everything else is fire-and-forget.

import type { EngineSnapshot, NoticeWarning, PromptAnswer } from '../core/engine/types';
import { DEFAULT_LIMITS } from '../core/limits';

export type Platform = 'darwin' | 'win32' | 'linux';

// ---------------------------------------------------------------------------------------------
// Shared payload shapes
// ---------------------------------------------------------------------------------------------

/** One entry of a dropped selection, as the webview built it. `segments` are raw (unsanitized) path segments. */
export interface DroppedItem {
  segments: string[];
  kind: 'file' | 'dir';
  size: number;
}

/** What the host knows about files staged from disk. The paths themselves never leave the host. */
export interface StagedDiskView {
  kind: 'disk';
  /** Top-level items (names are the engine's display names). At most 50. */
  items: Array<{ name: string; kind: 'file' | 'dir'; size: number }>;
  itemCount: number;
  entryCount: number;
  totalBytes: number;
  skipped: { symlinks: number; special: number };
  overLimit: null | 'count' | 'size';
  /** The × per item works (one scan per path). False for very large selections. */
  canRemove: boolean;
}

export interface PullSegmentMsg {
  entryIndex: number;
  offset: number;
  length: number;
}

export type SendSourceMsg = { kind: 'disk' } | { kind: 'dropped'; srcId: number; items: DroppedItem[] };

export type ResultData = { transferId?: string; cancelled?: boolean; ip?: string; port?: number; staged?: StagedDiskView | null };

// ---------------------------------------------------------------------------------------------
// Host -> webview
// ---------------------------------------------------------------------------------------------

export type HostMessage =
  /** Sent once, in answer to `ready`. */
  | { type: 'hello'; windowId: string; platform: Platform; testMode: boolean; visible: boolean }
  /** A full snapshot. Only sent when something changed, at most 10/s, and only while the view is visible. */
  | { type: 'state'; snapshot: EngineSnapshot }
  /** Transfer progress, at most 10/s in total. */
  | { type: 'progress'; items: Array<{ transferId: string; bytes: number; totalBytes: number }> }
  /** Mirrors WebviewView.onDidChangeVisibility (the webview cannot tell: document.hidden never changes). */
  | { type: 'visibility'; visible: boolean }
  | { type: 'result'; reqId: number; ok: boolean; error?: string; data?: ResultData }
  /** The host-held disk selection changed (null: nothing staged). */
  | { type: 'staged'; staged: StagedDiskView | null }
  /** The outcome of a transfer this window started (or a receive routed here) for an inline message. */
  | { type: 'outcome'; direction: 'send' | 'receive'; ok: boolean; status: string; transferId: string; peerId: string; message: string }
  /** Focus the name field (first-run button, Change Name). */
  | { type: 'edit-name' }
  | { type: 'pull'; srcId: number; seq: number; entryIndex: number; offset: number; maxBytes: number }
  | { type: 'pull-cancel'; srcId: number; seq: number }
  /** The transfer using this dropped selection is over: the webview may drop its File objects. */
  | { type: 'source-end'; srcId: number }
  /** Test mode only: ask for a structured description of what is rendered. */
  | { type: 'test-snapshot'; reqId: number }
  /** Test mode only: stage synthetic in-memory files as if they had been dropped. */
  | { type: 'test-drop'; reqId: number; files: TestDropFile[] }
  /** Test mode only: click the first button matching the target (as a user would). */
  | { type: 'test-click'; reqId: number; target: TestClickTarget };

/** A button to click: by data-act, optionally narrowed to one peer / prompt / transfer, or by visible label. */
export interface TestClickTarget {
  act?: string;
  peer?: string;
  label?: string;
}

export interface TestDropFile {
  /** Relative path with `/`. */
  path: string;
  /** Text content (utf-8), or a synthetic size filled with a deterministic pattern. */
  text?: string;
  size?: number;
  /** An empty directory instead of a file. */
  dir?: boolean;
}

// ---------------------------------------------------------------------------------------------
// Webview -> host
// ---------------------------------------------------------------------------------------------

export type RequestBody =
  | { type: 'set-name'; name: string }
  | { type: 'set-discoverable'; on: boolean }
  | { type: 'retry' }
  | { type: 'refresh' }
  | { type: 'dismiss-warning'; code: NoticeWarning }
  | { type: 'forget-device'; deviceId: string }
  | { type: 'clear-history' }
  | { type: 'connect-ip'; text: string }
  /** Open the host's file dialog; the chosen paths stay in the host (merged into the disk selection). */
  | { type: 'choose-files' }
  | { type: 'remove-staged'; index: number }
  | { type: 'clear-staged' }
  | { type: 'send'; peerId: string; source: SendSourceMsg }
  | { type: 'confirm-code'; transferId: string; matches: boolean }
  | { type: 'cancel-transfer'; transferId: string }
  | { type: 'answer-prompt'; promptId: string; answer: PromptAnswer }
  | { type: 'history-action'; historyId: string; action: 'reveal' | 'open' }
  | { type: 'open-settings' };

export type Request = RequestBody & { reqId: number };

export type WebviewMessage =
  | { type: 'ready' }
  | Request
  /** A dropped selection is no longer needed by the webview (it was cleared before any send). */
  | { type: 'pull-result'; srcId: number; seq: number; segments: PullSegmentMsg[]; data: ArrayBuffer | ArrayBufferView }
  | { type: 'pull-error'; srcId: number; seq: number; message: string }
  /** Test mode only: the answer to test-snapshot / test-drop / test-click. */
  | { type: 'test-result'; reqId: number; ok: boolean; value?: unknown; error?: string };

// ---------------------------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------------------------

export type Parsed<T> = { ok: true; value: T } | { ok: false; reason: string };

const fail = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });

export const MAX_REQ_ID = 2 ** 31 - 1;
export const MAX_TEXT = 256;
export const MAX_SEGMENT_CHARS = 1024;
const ID_RE = /^[A-Za-z0-9_.:+/=-]{1,128}$/;
const DEVICE_ID_RE = /^[0-9a-f]{32}$/;
const WARNING_CODES: readonly string[] = ['key-regenerated', 'key-file', 'state-recovered', 'save-location', 'mark-failed'];
const ANSWERS: readonly string[] = ['accept-verified', 'accept', 'decline'];

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const p = Object.getPrototypeOf(v) as unknown;
  return p === Object.prototype || p === null;
}

function isSafeUint(v: unknown, max = Number.MAX_SAFE_INTEGER): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= max;
}

/** Own enumerable keys must be exactly `required` plus any of `optional`. */
function keysOk(o: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean {
  const keys = Object.keys(o);
  for (const r of required) if (!keys.includes(r)) return false;
  for (const k of keys) if (!required.includes(k) && !optional.includes(k)) return false;
  return true;
}

function text(v: unknown, max = MAX_TEXT): v is string {
  return typeof v === 'string' && v.length <= max;
}

function id(v: unknown): v is string {
  return typeof v === 'string' && ID_RE.test(v);
}

export function isDroppedItem(v: unknown): v is DroppedItem {
  if (!isPlainObject(v) || !keysOk(v, ['segments', 'kind', 'size'])) return false;
  if (v.kind !== 'file' && v.kind !== 'dir') return false;
  if (!isSafeUint(v.size, DEFAULT_LIMITS.offer.maxTotalBytes)) return false;
  if (v.kind === 'dir' && v.size !== 0) return false;
  const segs = v.segments;
  if (!Array.isArray(segs) || segs.length < 1 || segs.length > DEFAULT_LIMITS.offer.maxSegments) return false;
  for (const s of segs) if (typeof s !== 'string' || s.length > MAX_SEGMENT_CHARS) return false;
  return true;
}

function parseSource(v: unknown): Parsed<SendSourceMsg> {
  if (!isPlainObject(v)) return fail('source must be an object');
  if (v.kind === 'disk') {
    if (!keysOk(v, ['kind'])) return fail('unexpected keys in source');
    return { ok: true, value: { kind: 'disk' } };
  }
  if (v.kind === 'dropped') {
    if (!keysOk(v, ['kind', 'srcId', 'items'])) return fail('unexpected keys in source');
    if (!isSafeUint(v.srcId, MAX_REQ_ID) || v.srcId === 0) return fail('bad srcId');
    const items = v.items;
    if (!Array.isArray(items) || items.length < 1 || items.length > DEFAULT_LIMITS.offer.maxEntries) return fail('bad item count');
    for (const it of items) if (!isDroppedItem(it)) return fail('bad item');
    return { ok: true, value: { kind: 'dropped', srcId: v.srcId, items: items.map((i: DroppedItem) => ({ segments: [...i.segments], kind: i.kind, size: i.size })) } };
  }
  return fail('unknown source kind');
}

function parseSegments(v: unknown): PullSegmentMsg[] | undefined {
  if (!Array.isArray(v) || v.length > DEFAULT_LIMITS.offer.maxEntries + 1) return undefined;
  const out: PullSegmentMsg[] = [];
  for (const s of v) {
    if (!isPlainObject(s) || !keysOk(s, ['entryIndex', 'offset', 'length'])) return undefined;
    if (!isSafeUint(s.entryIndex) || !isSafeUint(s.offset) || !isSafeUint(s.length)) return undefined;
    out.push({ entryIndex: s.entryIndex, offset: s.offset, length: s.length });
  }
  return out;
}

function isBinary(v: unknown): v is ArrayBuffer | ArrayBufferView {
  return v instanceof ArrayBuffer || ArrayBuffer.isView(v) || Object.prototype.toString.call(v) === '[object ArrayBuffer]';
}

/** Strictly validates one message from the webview. Never throws; unknown or malformed input is rejected. */
export function parseWebviewMessage(raw: unknown): Parsed<WebviewMessage> {
  try {
    if (!isPlainObject(raw)) return fail('message must be an object');
    const type = raw.type;
    if (typeof type !== 'string') return fail('missing type');

    switch (type) {
      case 'ready':
        return keysOk(raw, ['type']) ? { ok: true, value: { type } } : fail('unexpected keys');

      case 'pull-result': {
        if (!keysOk(raw, ['type', 'srcId', 'seq', 'segments', 'data'])) return fail('unexpected keys');
        if (!isSafeUint(raw.srcId, MAX_REQ_ID) || !isSafeUint(raw.seq, MAX_REQ_ID)) return fail('bad ids');
        const segments = parseSegments(raw.segments);
        if (!segments) return fail('bad segments');
        if (!isBinary(raw.data)) return fail('bad data');
        return { ok: true, value: { type, srcId: raw.srcId, seq: raw.seq, segments, data: raw.data } };
      }
      case 'pull-error':
        if (!keysOk(raw, ['type', 'srcId', 'seq', 'message'])) return fail('unexpected keys');
        if (!isSafeUint(raw.srcId, MAX_REQ_ID) || !isSafeUint(raw.seq, MAX_REQ_ID) || !text(raw.message)) return fail('bad fields');
        return { ok: true, value: { type, srcId: raw.srcId, seq: raw.seq, message: raw.message } };

      case 'test-result':
        if (!keysOk(raw, ['type', 'reqId', 'ok'], ['value', 'error'])) return fail('unexpected keys');
        if (!isSafeUint(raw.reqId, MAX_REQ_ID) || typeof raw.ok !== 'boolean') return fail('bad fields');
        if (raw.error !== undefined && !text(raw.error)) return fail('bad error');
        return { ok: true, value: { type, reqId: raw.reqId, ok: raw.ok, ...(raw.value !== undefined ? { value: raw.value } : {}), ...(raw.error !== undefined ? { error: raw.error } : {}) } };
    }

    return parseRequest(type, raw);
  } catch {
    return fail('malformed message');
  }
}

function parseRequest(type: string, raw: Record<string, unknown>): Parsed<WebviewMessage> {
  const reqId = raw.reqId;
  if (!isSafeUint(reqId, MAX_REQ_ID)) return fail('bad reqId');
  const req = <T extends RequestBody>(body: T): Parsed<WebviewMessage> => ({ ok: true, value: { ...body, reqId } as Request });

  switch (type) {
    case 'set-name':
      if (!keysOk(raw, ['type', 'reqId', 'name']) || !text(raw.name)) return fail('bad name');
      return req({ type, name: raw.name });
    case 'set-discoverable':
      if (!keysOk(raw, ['type', 'reqId', 'on']) || typeof raw.on !== 'boolean') return fail('bad flag');
      return req({ type, on: raw.on });
    case 'retry':
    case 'refresh':
    case 'clear-history':
    case 'choose-files':
    case 'clear-staged':
    case 'open-settings':
      if (!keysOk(raw, ['type', 'reqId'])) return fail('unexpected keys');
      return req({ type } as RequestBody);
    case 'dismiss-warning':
      if (!keysOk(raw, ['type', 'reqId', 'code']) || typeof raw.code !== 'string' || !WARNING_CODES.includes(raw.code)) return fail('bad code');
      return req({ type, code: raw.code as NoticeWarning });
    case 'forget-device':
      if (!keysOk(raw, ['type', 'reqId', 'deviceId']) || typeof raw.deviceId !== 'string' || !DEVICE_ID_RE.test(raw.deviceId)) return fail('bad device id');
      return req({ type, deviceId: raw.deviceId });
    case 'connect-ip':
      if (!keysOk(raw, ['type', 'reqId', 'text']) || !text(raw.text, 64)) return fail('bad address');
      return req({ type, text: raw.text });
    case 'remove-staged':
      if (!keysOk(raw, ['type', 'reqId', 'index']) || !isSafeUint(raw.index, 100_000)) return fail('bad index');
      return req({ type, index: raw.index });
    case 'send': {
      if (!keysOk(raw, ['type', 'reqId', 'peerId', 'source']) || !id(raw.peerId)) return fail('bad send');
      const src = parseSource(raw.source);
      if (!src.ok) return src;
      return req({ type, peerId: raw.peerId, source: src.value });
    }
    case 'confirm-code':
      if (!keysOk(raw, ['type', 'reqId', 'transferId', 'matches']) || !id(raw.transferId) || typeof raw.matches !== 'boolean') return fail('bad confirm');
      return req({ type, transferId: raw.transferId, matches: raw.matches });
    case 'cancel-transfer':
      if (!keysOk(raw, ['type', 'reqId', 'transferId']) || !id(raw.transferId)) return fail('bad transfer id');
      return req({ type, transferId: raw.transferId });
    case 'answer-prompt':
      if (!keysOk(raw, ['type', 'reqId', 'promptId', 'answer']) || !id(raw.promptId) || typeof raw.answer !== 'string' || !ANSWERS.includes(raw.answer)) return fail('bad answer');
      return req({ type, promptId: raw.promptId, answer: raw.answer as PromptAnswer });
    case 'history-action':
      if (!keysOk(raw, ['type', 'reqId', 'historyId', 'action']) || !id(raw.historyId) || (raw.action !== 'reveal' && raw.action !== 'open')) return fail('bad history action');
      return req({ type, historyId: raw.historyId, action: raw.action });
    default:
      return fail('unknown message type');
  }
}

/** Every request type, for tests and for exhaustive handling. */
export const REQUEST_TYPES = [
  'set-name',
  'set-discoverable',
  'retry',
  'refresh',
  'dismiss-warning',
  'forget-device',
  'clear-history',
  'connect-ip',
  'choose-files',
  'remove-staged',
  'clear-staged',
  'send',
  'confirm-code',
  'cancel-transfer',
  'answer-prompt',
  'history-action',
  'open-settings',
] as const;
