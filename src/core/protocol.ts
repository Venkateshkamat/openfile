// Wire encodings and strict validators (spec §6 discovery packets, §7 auth payload and control
// messages). Everything that parses untrusted bytes returns a typed result `{ok:false, reason}`
// and never throws. Encoders throw ProtocolError only for programmer misuse (bad local input).

import { createHash } from 'node:crypto';
import { b64, decodeBase64Strict } from './bytes';
import { DEFAULT_LIMITS, type Limits } from './limits';
import {
  ED25519_KEY_LEN,
  ED25519_SIG_LEN,
  Identity,
  deviceIdFromPublicKey,
  isDeviceId,
  verifySignature,
} from './keys';
import { isSafeNonNegInt, sanitizeDisplayText, validateOffer, type OfferEntry, type OfferRejection } from './paths';

export class ProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProtocolError';
  }
}

export type Parsed<T> = { ok: true; value: T } | { ok: false; reason: string; detail?: string };

const bad = (reason: string, detail?: string): { ok: false; reason: string; detail?: string } => ({
  ok: false,
  reason,
  detail,
});

// ---------------------------------------------------------------------------------------------
// Strict helpers
// ---------------------------------------------------------------------------------------------

export { decodeBase64Strict, b64 };

function decodeUtf8Strict(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

function parseJsonObject(bytes: Uint8Array): Record<string, unknown> | undefined {
  const text = decodeUtf8Strict(bytes);
  if (text === undefined) return undefined;
  try {
    const v: unknown = JSON.parse(text);
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function hasExactKeys(o: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean {
  const keys = Object.keys(o);
  for (const r of required) if (!Object.prototype.hasOwnProperty.call(o, r)) return false;
  return keys.every((k) => required.includes(k) || optional.includes(k));
}

function isPort(v: unknown, min: number): v is number {
  // isSafeNonNegInt also refuses -0 (JSON "-0" is a non-canonical spelling of 0).
  return isSafeNonNegInt(v) && v >= min && v <= 65535;
}

function isTs(v: unknown): v is number {
  return isSafeNonNegInt(v);
}

/** Sanitize remote display text; require a non-empty result. */
function shownText(v: unknown, maxChars: number): string | undefined {
  if (typeof v !== 'string') return undefined;
  const s = sanitizeDisplayText(v, maxChars);
  return s === '' ? undefined : s;
}

// ---------------------------------------------------------------------------------------------
// Auth payload (encrypted handshake steps 4 and 5)
// ---------------------------------------------------------------------------------------------

export interface DeviceInfo {
  name: string;
  host: string;
  editor: string;
}

export interface AuthPayload extends DeviceInfo {
  publicKey: Buffer;
  signature: Buffer;
}

/**
 * Compact JSON `{"pk","sig","name","host","editor"}` with base64 key and signature.
 * SPEC-QUESTION: the spec writes `{pk_c, sig_c, name, host, editor}`; the JSON key names are not
 * pinned. We use `pk` and `sig` for both directions.
 */
export function encodeAuthPayload(a: AuthPayload, limits: Limits = DEFAULT_LIMITS): Buffer {
  // Fail fast locally: a name/host/editor that would be unusable after sanitizing would only be
  // rejected by the peer with no explanation.
  const name = sanitizeDisplayText(a.name, limits.text.nameMaxChars);
  const host = sanitizeDisplayText(a.host, limits.text.hostMaxChars);
  const editor = sanitizeDisplayText(a.editor, limits.text.editorMaxChars);
  if (!name) throw new ProtocolError('name is empty after sanitizing');
  if (!host) throw new ProtocolError('host is empty after sanitizing');
  if (!editor) throw new ProtocolError('editor is empty after sanitizing');
  const out = Buffer.from(JSON.stringify({ pk: b64(a.publicKey), sig: b64(a.signature), name, host, editor }), 'utf8');
  if (out.length + 1 + limits.frame.gcmTag > limits.frame.authBody) throw new ProtocolError('auth payload too large');
  return out;
}

/** Strictly parse an auth payload. Name, host and editor must be non-empty after sanitizing. */
export function parseAuthPayload(bytes: Uint8Array, limits: Limits = DEFAULT_LIMITS): Parsed<AuthPayload> {
  const o = parseJsonObject(bytes);
  if (!o) return bad('auth-json');
  if (!hasExactKeys(o, ['pk', 'sig', 'name', 'host', 'editor'])) return bad('auth-keys');
  const publicKey = decodeBase64Strict(o.pk, ED25519_KEY_LEN);
  const signature = decodeBase64Strict(o.sig, ED25519_SIG_LEN);
  if (!publicKey) return bad('auth-pk');
  if (!signature) return bad('auth-sig');
  const name = shownText(o.name, limits.text.nameMaxChars);
  const host = shownText(o.host, limits.text.hostMaxChars);
  const editor = shownText(o.editor, limits.text.editorMaxChars);
  if (!name) return bad('auth-name');
  if (!host) return bad('auth-host');
  if (!editor) return bad('auth-editor');
  return { ok: true, value: { publicKey, signature, name, host, editor } };
}

// ---------------------------------------------------------------------------------------------
// Control messages (type 1 frames, compact JSON)
// ---------------------------------------------------------------------------------------------

export const BARE_CONTROL_TYPES = [
  'verifying',
  'accept',
  'decline',
  'busy',
  'expired',
  'nospace',
  'invalid',
  'cancel',
  'done',
] as const;
export type BareControlType = (typeof BARE_CONTROL_TYPES)[number];

export interface FailedItem {
  name: string;
  reason: string;
}

export type ControlMessage =
  | { type: BareControlType }
  | { type: 'offer'; transferId: Buffer; entries: OfferEntry[]; totalBytes: number }
  | { type: 'complete'; delivered: string[]; failed: FailedItem[] };

export const TRANSFER_ID_BYTES = 16;

/**
 * SPEC-QUESTION: the spec names messages (`offer {...}`, `done {}`) but not the discriminator key.
 * We encode `{"t":"<type>", ...fields}`.
 * SPEC-QUESTION: `complete` is exactly {delivered, failed:[{name,reason}]}; the spec also says an
 * auto-suffixed name's mapping is recorded in `complete` but gives no field for it, so none exists.
 */
export function encodeControl(msg: ControlMessage): Buffer {
  let obj: Record<string, unknown>;
  switch (msg.type) {
    case 'offer':
      if (msg.transferId.length !== TRANSFER_ID_BYTES) throw new ProtocolError('transferId must be 16 bytes');
      obj = { t: 'offer', transferId: b64(msg.transferId), entries: msg.entries, totalBytes: msg.totalBytes };
      break;
    case 'complete':
      obj = { t: 'complete', delivered: msg.delivered, failed: msg.failed };
      break;
    default:
      if (!(BARE_CONTROL_TYPES as readonly string[]).includes(msg.type)) throw new ProtocolError('unknown control type');
      obj = { t: msg.type };
  }
  return Buffer.from(JSON.stringify(obj), 'utf8');
}

/** Strictly parse a control payload. Offers are fully validated via paths.validateOffer. */
export function parseControl(bytes: Uint8Array, limits: Limits = DEFAULT_LIMITS): Parsed<ControlMessage> {
  const o = parseJsonObject(bytes);
  if (!o) return bad('control-json');
  const t = o.t;
  if (typeof t !== 'string') return bad('control-type');
  if ((BARE_CONTROL_TYPES as readonly string[]).includes(t)) {
    if (!hasExactKeys(o, ['t'])) return bad('control-keys');
    return { ok: true, value: { type: t as BareControlType } };
  }
  if (t === 'offer') {
    if (!hasExactKeys(o, ['t', 'transferId', 'entries', 'totalBytes'])) return bad('control-keys');
    const transferId = decodeBase64Strict(o.transferId, TRANSFER_ID_BYTES);
    if (!transferId) return bad('offer-transfer-id');
    const r = validateOffer(o.entries, o.totalBytes, limits);
    if (!r.ok) return bad('invalid-offer', r.reason satisfies OfferRejection);
    return { ok: true, value: { type: 'offer', transferId, entries: r.entries, totalBytes: r.totalBytes } };
  }
  if (t === 'complete') return parseComplete(o, limits);
  return bad('control-type');
}

function parseComplete(o: Record<string, unknown>, limits: Limits): Parsed<ControlMessage> {
  if (!hasExactKeys(o, ['t', 'delivered', 'failed'])) return bad('control-keys');
  const max = limits.offer.maxEntries;
  if (!Array.isArray(o.delivered) || o.delivered.length > max) return bad('complete-delivered');
  if (!Array.isArray(o.failed) || o.failed.length > max) return bad('complete-failed');
  const delivered: string[] = [];
  for (const d of o.delivered as unknown[]) {
    const s = shownText(d, limits.text.displayMaxChars);
    if (s === undefined) return bad('complete-delivered');
    delivered.push(s);
  }
  const failed: FailedItem[] = [];
  for (const f of o.failed as unknown[]) {
    if (typeof f !== 'object' || f === null || Array.isArray(f)) return bad('complete-failed');
    const fo = f as Record<string, unknown>;
    if (!hasExactKeys(fo, ['name', 'reason'])) return bad('complete-failed');
    const name = shownText(fo.name, limits.text.displayMaxChars);
    if (name === undefined || typeof fo.reason !== 'string') return bad('complete-failed');
    failed.push({ name, reason: sanitizeDisplayText(fo.reason, limits.text.displayMaxChars) });
  }
  return { ok: true, value: { type: 'complete', delivered, failed } };
}

// ---------------------------------------------------------------------------------------------
// Discovery packets (spec §6)
// ---------------------------------------------------------------------------------------------

export type DiscoveryKind = 'announce' | 'query' | 'bye';
export const QN_BYTES = 16;

export interface AnnounceFields {
  name: string;
  host: string;
  editor: string;
  os: string;
  tcpPort: number;
  ts: number;
  /** Echoes a query nonce (16 bytes) when this announce is a reply. */
  qn?: Uint8Array;
}

export type DiscoveryPacket =
  | ({
      kind: 'announce';
      id: string;
      publicKey: Buffer;
      qn?: Buffer;
    } & Omit<AnnounceFields, 'qn'>)
  | { kind: 'bye'; id: string; publicKey: Buffer; ts: number }
  | { kind: 'query'; qn: Buffer; replyPort: number };

/** Exact bytes that get signed: "openfile/v1 " + kind + "\n" + p, p exactly as sent. */
export function discoverySignedInput(kind: DiscoveryKind, p: string): Buffer {
  return Buffer.from('openfile/v1 ' + kind + '\n' + p, 'utf8');
}

function wrap(kind: DiscoveryKind, p: string, identity: Identity | undefined, limits: Limits): Buffer {
  const wrapper: { p: string; s?: string } = { p };
  if (identity) wrapper.s = b64(identity.sign(discoverySignedInput(kind, p)));
  const out = Buffer.from(JSON.stringify(wrapper), 'utf8');
  if (out.length > limits.discovery.maxDatagramBytes) throw new ProtocolError('discovery packet too large');
  return out;
}

export function encodeAnnounce(identity: Identity, f: AnnounceFields, limits: Limits = DEFAULT_LIMITS): Buffer {
  const name = sanitizeDisplayText(f.name, limits.text.nameMaxChars);
  const host = sanitizeDisplayText(f.host, limits.text.hostMaxChars);
  const editor = sanitizeDisplayText(f.editor, limits.text.editorMaxChars);
  const os = sanitizeDisplayText(f.os, limits.text.osMaxChars);
  if (!name || !host || !editor || !os) throw new ProtocolError('announce fields must not be empty');
  if (!isPort(f.tcpPort, 1) || !isTs(f.ts)) throw new ProtocolError('bad port or timestamp');
  if (f.qn !== undefined && f.qn.length !== QN_BYTES) throw new ProtocolError('qn must be 16 bytes');
  const payload: Record<string, unknown> = {
    v: 1,
    kind: 'announce',
    id: identity.deviceId,
    pk: b64(identity.publicKey),
    name,
    host,
    editor,
    os,
    tcpPort: f.tcpPort,
    ts: f.ts,
  };
  if (f.qn) payload.qn = b64(f.qn);
  return wrap('announce', JSON.stringify(payload), identity, limits);
}

export function encodeBye(identity: Identity, ts: number, limits: Limits = DEFAULT_LIMITS): Buffer {
  if (!isTs(ts)) throw new ProtocolError('bad timestamp');
  const p = JSON.stringify({ v: 1, kind: 'bye', id: identity.deviceId, pk: b64(identity.publicKey), ts });
  return wrap('bye', p, identity, limits);
}

export function encodeQuery(qn: Uint8Array, replyPort: number, limits: Limits = DEFAULT_LIMITS): Buffer {
  if (qn.length !== QN_BYTES) throw new ProtocolError('qn must be 16 bytes');
  if (!isPort(replyPort, limits.discovery.minReplyPort)) throw new ProtocolError('bad replyPort');
  return wrap('query', JSON.stringify({ v: 1, kind: 'query', qn: b64(qn), replyPort }), undefined, limits);
}

/**
 * Fully validate one received datagram: size, wrapper, payload fields, `id == hash(pk)`, and the
 * Ed25519 signature for announce/bye. Replay (`ts`), "not ours" and rate rules are applied by the
 * caller (discovery.ts) because they need state. Intake rate limits must run BEFORE this (spec §6).
 * Unknown `v` yields reason 'version' (ignored silently by callers).
 */
export function decodeDiscovery(datagram: Uint8Array, limits: Limits = DEFAULT_LIMITS): Parsed<DiscoveryPacket> {
  if (datagram.length > limits.discovery.maxDatagramBytes) return bad('too-large');
  const w = parseJsonObject(datagram);
  if (!w) return bad('wrapper-json');
  if (typeof w.p !== 'string' || !w.p.isWellFormed()) return bad('wrapper');
  const p = w.p;
  const inner = parseJsonObject(Buffer.from(p, 'utf8'));
  if (!inner) return bad('payload-json');
  if (inner.v !== 1) return bad('version');
  const kind = inner.kind;

  if (kind === 'query') {
    if (!hasExactKeys(w, ['p']) || !hasExactKeys(inner, ['v', 'kind', 'qn', 'replyPort'])) return bad('query-keys');
    const qn = decodeBase64Strict(inner.qn, QN_BYTES);
    if (!qn) return bad('query-qn');
    if (!isPort(inner.replyPort, limits.discovery.minReplyPort)) return bad('query-port');
    return { ok: true, value: { kind: 'query', qn, replyPort: inner.replyPort } };
  }

  if (kind !== 'announce' && kind !== 'bye') return bad('kind');
  if (!hasExactKeys(w, ['p', 's'])) return bad('wrapper');
  const sig = decodeBase64Strict(w.s, ED25519_SIG_LEN);
  if (!sig) return bad('signature-format');

  const required =
    kind === 'announce'
      ? ['v', 'kind', 'id', 'pk', 'name', 'host', 'editor', 'os', 'tcpPort', 'ts']
      : ['v', 'kind', 'id', 'pk', 'ts'];
  if (!hasExactKeys(inner, required, kind === 'announce' ? ['qn'] : [])) return bad('payload-keys');
  const publicKey = decodeBase64Strict(inner.pk, ED25519_KEY_LEN);
  if (!publicKey) return bad('payload-pk');
  if (!isDeviceId(inner.id)) return bad('payload-id');
  if (!isTs(inner.ts)) return bad('payload-ts');
  // Cheap check first: the claimed id must be the hash of the claimed key.
  if (deviceIdFromPublicKey(publicKey) !== inner.id) return bad('id-mismatch');

  let value: DiscoveryPacket;
  if (kind === 'bye') {
    value = { kind: 'bye', id: inner.id, publicKey, ts: inner.ts };
  } else {
    const name = shownText(inner.name, limits.text.nameMaxChars);
    const host = shownText(inner.host, limits.text.hostMaxChars);
    const editor = shownText(inner.editor, limits.text.editorMaxChars);
    const os = shownText(inner.os, limits.text.osMaxChars);
    if (!name || !host || !editor || !os) return bad('payload-text');
    if (!isPort(inner.tcpPort, 1)) return bad('payload-port');
    let qn: Buffer | undefined;
    if (inner.qn !== undefined) {
      qn = decodeBase64Strict(inner.qn, QN_BYTES);
      if (!qn) return bad('payload-qn');
    }
    value = { kind: 'announce', id: inner.id, publicKey, name, host, editor, os, tcpPort: inner.tcpPort, ts: inner.ts, qn };
  }

  if (!verifySignature(publicKey, discoverySignedInput(kind, p), sig)) return bad('bad-signature');
  return { ok: true, value };
}

/** SHA-256 helper shared by tests and the handshake commit. */
export function sha256(...parts: Uint8Array[]): Buffer {
  const h = createHash('sha256');
  for (const p of parts) h.update(p);
  return h.digest();
}
