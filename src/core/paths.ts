// Text and path sanitizing / validation (spec §5, §7). Everything here is pure and total: hostile
// input yields a typed rejection, never an exception (except PathError for programmer misuse).
//
// SECURITY: the receiver must never trust a path from the wire. validateOffer() is the single gate
// every offer passes through before any disk access; the sender runs the same function on what it
// built, so both sides agree on what is legal.

import { DEFAULT_LIMITS, type Limits } from './limits';

export class PathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PathError';
  }
}

// ---------------------------------------------------------------------------------------------
// Display text (spec §5)
// ---------------------------------------------------------------------------------------------

// Removed from any remote text that is displayed or used as a name:
//   C0 controls + DEL, C1 controls            U+0000-001F, U+007F-009F
//   bidi controls                              U+202A-202E, U+2066-2069 (+ U+061C ALM, U+2065)
//   zero-width / invisible formatting          U+200B-200F, U+FEFF (+ U+180E, U+2028/2029, U+2060-2064)
//   deprecated format controls                 U+206A-206F
//   invisible tag characters                   U+E0001, U+E0020-E007F ("ASCII smuggling")
//   soft hyphen, grapheme joiner               U+00AD, U+034F
//   variation selectors                        U+FE00-FE0F
//   interlinear annotation                     U+FFF9-FFFB
// SPEC-QUESTION: the spec lists only U+200B-200F, U+FEFF, U+202A-202E, U+2066-2069 plus C0/C1. We
// remove the additional invisible characters above (removing more can only make text safer; the
// sanitizer and the validator share this one definition). Note U+FE0F also removes emoji presentation
// selectors; that is accepted.
// prettier-ignore
const STRIP_RE = /[\u{0}-\u{1F}\u{7F}-\u{9F}\u{AD}\u{34F}\u{61C}\u{180E}\u{200B}-\u{200F}\u{2028}\u{2029}\u{202A}-\u{202E}\u{2060}-\u{206F}\u{FE00}-\u{FE0F}\u{FEFF}\u{FFF9}-\u{FFFB}\u{E0001}\u{E0020}-\u{E007F}]/gu;

// Characters that render as nothing but are not whitespace to JS: treated as blank (spec hardening).
const BLANK_CLASS = '\\s\\u{3164}\\u{115F}\\u{1160}\\u{2800}\\u{FFA0}';
const BLANK_ONLY_RE = new RegExp(`^[${BLANK_CLASS}]*$`, 'u');
const BLANK_EDGE_RE = new RegExp(`^[${BLANK_CLASS}]+|[${BLANK_CLASS}]+$`, 'gu');

/** True if the text is empty or only whitespace / blank-rendering characters. */
export function isBlankText(s: string): boolean {
  return BLANK_ONLY_RE.test(s);
}

/** Integer >= 0 within the safe range, excluding -0 (JSON "-0" parses to -0, which must not pass as 0). */
export function isSafeNonNegInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && !Object.is(v, -0);
}

/** True if the string contains any character the sanitizers remove. */
export function hasStrippedChars(s: string): boolean {
  STRIP_RE.lastIndex = 0;
  return STRIP_RE.test(s);
}

function wellFormed(s: string): string {
  return s.isWellFormed() ? s : s.toWellFormed();
}

/** Cut to at most `max` Unicode code points (never splits a surrogate pair). */
function truncateCodePoints(s: string, max: number): string {
  if (s.length <= max) return s; // UTF-16 length >= code point count
  let count = 0;
  let i = 0;
  while (i < s.length && count < max) {
    const cp = s.codePointAt(i)!;
    i += cp > 0xffff ? 2 : 1;
    count++;
  }
  return s.slice(0, i);
}

/** Number of Unicode code points ("characters" in the spec's 1-32 rule). */
export function codePointLength(s: string): number {
  let n = 0;
  for (const _ of s) n++;
  return n;
}

/**
 * Sanitizer for any remote text shown to the user: names, hosts, editors, file names, reasons.
 * Removes the characters above, repairs lone surrogates (U+FFFD), trims, and caps at `maxChars`
 * code points. May return '' (callers decide whether empty is acceptable). Idempotent.
 */
export function sanitizeDisplayText(input: unknown, maxChars: number): string {
  if (typeof input !== 'string') return '';
  let s = wellFormed(input).replace(STRIP_RE, '').replace(BLANK_EDGE_RE, '');
  s = truncateCodePoints(s, maxChars).replace(BLANK_EDGE_RE, '');
  return s;
}

// ---------------------------------------------------------------------------------------------
// Path segments
// ---------------------------------------------------------------------------------------------

const FORBIDDEN_SEGMENT_CHARS = /[\\/<>:"|?*]/g;
// Windows device names are reserved with or without an extension ("CON.txt"), case-insensitively.
// COM0/LPT0 and the superscript digits are included on purpose (Windows treats some of them as devices).
const RESERVED_RE = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[0-9\u{B9}\u{B2}\u{B3}]|LPT[0-9\u{B9}\u{B2}\u{B3}])$/u;

function utf8Len(s: string): number {
  return Buffer.byteLength(s, 'utf8');
}

function isReservedDeviceName(name: string): boolean {
  const dot = name.indexOf('.');
  const base = (dot === -1 ? name : name.slice(0, dot)).replace(/ +$/, '');
  return RESERVED_RE.test(base.toUpperCase());
}

/** Cut `s` to at most `maxBytes` UTF-8 bytes on a code point boundary. */
function cutUtf8(s: string, maxBytes: number): string {
  const buf = Buffer.from(s, 'utf8');
  if (buf.length <= maxBytes) return s;
  let n = maxBytes;
  while (n > 0 && (buf[n]! & 0xc0) === 0x80) n--; // never end in the middle of a code point
  return buf.subarray(0, n).toString('utf8');
}

/** Split into [stem, ext] where ext is the LAST extension including the dot; dotfiles have none. */
function splitExt(name: string): [string, string] {
  const i = name.lastIndexOf('.');
  if (i <= 0 || i === name.length - 1) return [name, ''];
  return [name.slice(0, i), name.slice(i)];
}

/** Truncate to maxBytes while keeping a short extension. */
function truncateName(name: string, maxBytes: number): string {
  if (utf8Len(name) <= maxBytes) return name;
  const [stem, ext] = splitExt(name);
  const keepExt = ext !== '' && utf8Len(ext) <= 32 ? ext : '';
  const base = keepExt ? stem : name;
  return cutUtf8(base, maxBytes - utf8Len(keepExt)) + keepExt;
}

function sanitizeSegmentPass(input: string, maxBytes: number): string {
  let s = wellFormed(input).replace(STRIP_RE, '');
  s = s.replace(FORBIDDEN_SEGMENT_CHARS, '_');
  s = s.replace(/[. ]+$/, ''); // Windows silently drops trailing dots and spaces
  if (isBlankText(s)) s = '_'; // empty, or nothing visible: never a usable name
  if (isReservedDeviceName(s)) s = '_' + s;
  return truncateName(s, maxBytes);
}

/**
 * Turn arbitrary text into one safe path segment: no separators, no Windows-forbidden characters,
 * no controls/bidi/zero-width, no trailing dots or spaces, no reserved device names, <= 240 UTF-8
 * bytes, and never '', '.' or '..'. Idempotent (the validator relies on sanitize(s) === s).
 */
export function sanitizeSegment(input: string, limits: Limits = DEFAULT_LIMITS): string {
  const max = limits.offer.maxSegmentBytes;
  let s = sanitizeSegmentPass(String(input), max);
  // Truncation or the reserved-name prefix can re-create a trailing dot/space or a reserved name, so
  // iterate to a fixed point (converges in at most a couple of passes).
  for (let i = 0; i < 8; i++) {
    const next = sanitizeSegmentPass(s, max);
    if (next === s) return s;
    s = next;
  }
  return s;
}

/**
 * Name for the n-th collision: `name (1).ext` using the LAST extension; dotfiles have none
 * (`.bashrc` -> `.bashrc (1)`, `a.tar.gz` -> `a.tar (1).gz`). The stem is truncated if needed so the
 * result stays within maxBytes.
 */
export function collisionName(name: string, n: number, maxBytes: number = DEFAULT_LIMITS.offer.maxSegmentBytes): string {
  if (!Number.isInteger(n) || n < 1) throw new PathError('collision index must be a positive integer');
  const suffix = ` (${n})`;
  if (maxBytes < utf8Len(suffix) + 1) throw new PathError('maxBytes too small for a collision suffix');
  let [stem, ext] = splitExt(name);
  // If keeping the whole extension would leave no room for at least one stem byte, give up on the
  // extension (treat the name as all stem) so the result ALWAYS fits.
  if (utf8Len(suffix) + utf8Len(ext) + 1 > maxBytes) {
    stem = name;
    ext = '';
  }
  const room = maxBytes - utf8Len(suffix) - utf8Len(ext);
  return cutUtf8(stem, room) + suffix + ext;
}

/**
 * Key used for duplicate detection: NFC, then toUpperCase().toLowerCase(), so that pairs such as
 * ß/SS, ς/σ and ı/I collide too. Sender and receiver MUST use this same function.
 */
export function foldKey(path: string): string {
  // One round is NFC, then upper-case (ß -> SS, ς -> Σ, ı -> I), then lower-case. Some characters
  // need a second round to settle (U+1E9E capital sharp s -> ß -> ss), so iterate to a fixed point:
  // that also makes foldKey idempotent, i.e. keys are stable under re-folding.
  let k = path;
  for (let i = 0; i < 4; i++) {
    const next = k.normalize('NFC').toUpperCase().toLowerCase();
    if (next === k) break;
    k = next;
  }
  return k;
}

// ---------------------------------------------------------------------------------------------
// Offer validation (spec §7, receiver side; also run by the sender on what it built)
// ---------------------------------------------------------------------------------------------

export interface OfferEntry {
  /** Segments joined with '/'. Never starts or ends with '/'. */
  path: string;
  kind: 'file' | 'dir';
  size: number;
}

export type OfferRejection =
  | 'not-array'
  | 'empty-offer'
  | 'too-many-entries'
  | 'bad-entry'
  | 'bad-path-type'
  | 'ill-formed-unicode'
  | 'path-too-long'
  | 'path-bytes-total'
  | 'too-many-segments'
  | 'empty-segment'
  | 'dot-segment'
  | 'absolute-path'
  | 'backslash'
  | 'nul'
  | 'segment-too-long'
  | 'unsanitized-segment'
  | 'bad-kind'
  | 'bad-size'
  | 'dir-has-size'
  | 'bad-total'
  | 'total-mismatch'
  | 'total-too-large'
  | 'duplicate'
  | 'prefix-conflict';

export type OfferResult =
  | { ok: true; entries: OfferEntry[]; totalBytes: number; totalPathBytes: number }
  | { ok: false; reason: OfferRejection; index?: number };

const fail = (reason: OfferRejection, index?: number): OfferResult => ({ ok: false, reason, index });

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Why a single path is unacceptable, or undefined if it is fine. Pure; exported for tests. */
export function pathRejection(path: unknown, limits: Limits = DEFAULT_LIMITS): OfferRejection | undefined {
  if (typeof path !== 'string') return 'bad-path-type';
  if (!path.isWellFormed()) return 'ill-formed-unicode';
  // UTF-16 length never exceeds UTF-8 length, so this cheap check cannot reject a legal path.
  if (path.length > limits.offer.maxPathBytes || utf8Len(path) > limits.offer.maxPathBytes) return 'path-too-long';
  if (path === '') return 'empty-segment';
  if (path.startsWith('/') || /^[A-Za-z]:/.test(path)) return 'absolute-path';
  const segments = path.split('/');
  if (segments.length > limits.offer.maxSegments) return 'too-many-segments';
  for (const seg of segments) {
    if (seg === '') return 'empty-segment';
    if (seg === '.' || seg === '..') return 'dot-segment';
    if (seg.includes('\\')) return 'backslash';
    if (seg.includes('\0')) return 'nul';
    if (utf8Len(seg) > limits.offer.maxSegmentBytes) return 'segment-too-long';
    // "Already in sanitized form": strips controls/bidi/zero-width, `<>:"|?*`, trailing dots/spaces,
    // reserved device names. A legit sender always sends sanitized segments, so any difference is hostile.
    if (sanitizeSegment(seg, limits) !== seg) return 'unsanitized-segment';
  }
  return undefined;
}

/**
 * Validate an offer's `entries` and `totalBytes` exactly per spec §7. Total: never throws.
 * Returns copies containing only the known fields.
 */
export function validateOffer(entries: unknown, totalBytes: unknown, limits: Limits = DEFAULT_LIMITS): OfferResult {
  if (!Array.isArray(entries)) return fail('not-array');
  if (entries.length === 0) return fail('empty-offer'); // SPEC-QUESTION: spec silent on 0 entries; refuse (nothing to send)
  if (entries.length > limits.offer.maxEntries) return fail('too-many-entries');
  if (!isSafeNonNegInt(totalBytes)) return fail('bad-total');
  if (totalBytes > limits.offer.maxTotalBytes) return fail('total-too-large');

  const out: OfferEntry[] = [];
  const kinds = new Map<string, 'file' | 'dir'>();
  let sum = 0;
  let pathBytes = 0;

  for (let i = 0; i < entries.length; i++) {
    const e: unknown = entries[i];
    if (!isPlainObject(e)) return fail('bad-entry', i);
    const keys = Object.keys(e);
    if (keys.length !== 3 || !('path' in e) || !('kind' in e) || !('size' in e)) return fail('bad-entry', i);

    const why = pathRejection(e.path, limits);
    if (why) return fail(why, i);
    const path = e.path as string;
    pathBytes += utf8Len(path);
    if (pathBytes > limits.offer.maxTotalPathBytes) return fail('path-bytes-total', i);

    if (e.kind !== 'file' && e.kind !== 'dir') return fail('bad-kind', i);
    const size = e.size;
    if (!isSafeNonNegInt(size) || size > limits.offer.maxTotalBytes) {
      return fail('bad-size', i);
    }
    if (e.kind === 'dir' && size !== 0) return fail('dir-has-size', i);
    sum += size;
    if (sum > limits.offer.maxTotalBytes) return fail('total-too-large', i);

    const key = foldKey(path);
    if (kinds.has(key)) return fail('duplicate', i);
    kinds.set(key, e.kind);
    out.push({ path, kind: e.kind, size });
  }

  if (sum !== totalBytes) return fail('total-mismatch');

  // A file can never be the parent of another entry. (Missing parent dirs are fine: they are implied.)
  for (const [key] of kinds) {
    let pos = key.indexOf('/');
    while (pos !== -1) {
      if (kinds.get(key.slice(0, pos)) === 'file') return fail('prefix-conflict');
      pos = key.indexOf('/', pos + 1);
    }
  }

  return { ok: true, entries: out, totalBytes, totalPathBytes: pathBytes };
}

// ---------------------------------------------------------------------------------------------
// Sender side: sanitize + dedupe at every depth
// ---------------------------------------------------------------------------------------------

export interface RawEntry {
  /** Unsanitized path segments, e.g. what readdir() returned. Must be non-empty. */
  segments: string[];
  kind: 'file' | 'dir';
  size: number;
}

export interface PreparedOffer {
  entries: OfferEntry[];
  totalBytes: number;
  /** How many path segments had to be changed (sanitized or suffixed). For a UI hint. */
  renamed: number;
}

interface TrieNode {
  out: string;
  /** True once an entry ended exactly here (guards against the same raw path being listed twice). */
  emitted: boolean;
  children: Map<string, TrieNode>;
  used: Set<string>; // fold keys of the output names of children
}

/**
 * Sanitize every segment of every entry and make sibling names unique at EVERY depth, so the
 * receiver's validator (duplicates after NFC + lowercase) always accepts the result. The first
 * entry keeps a name; later siblings that collide get `name (1)`, `name (2)`, ... Two raw entries
 * sharing the same raw ancestors map to the same sanitized ancestors.
 */
export function prepareOfferEntries(raw: readonly RawEntry[], limits: Limits = DEFAULT_LIMITS): PreparedOffer {
  const root: TrieNode = { out: '', emitted: false, children: new Map(), used: new Set() };
  const entries: OfferEntry[] = [];
  let total = 0;
  let renamed = 0;

  for (const r of raw) {
    if (r.segments.length === 0) throw new PathError('entry has no path segments');
    let node = root;
    const outSegs: string[] = [];
    for (const rawSeg of r.segments) {
      let child = node.children.get(rawSeg);
      if (!child) {
        const base = sanitizeSegment(rawSeg, limits);
        let name = base;
        let n = 0;
        while (node.used.has(foldKey(name))) {
          n++;
          if (n > limits.offer.maxCollisionSuffix) throw new PathError('too many name collisions');
          name = collisionName(base, n, limits.offer.maxSegmentBytes);
        }
        node.used.add(foldKey(name));
        if (name !== rawSeg) renamed++;
        child = { out: name, emitted: false, children: new Map(), used: new Set() };
        node.children.set(rawSeg, child);
      }
      outSegs.push(child.out);
      node = child;
    }
    if (node.emitted) throw new PathError('the same path was listed twice');
    node.emitted = true;
    const size = r.kind === 'dir' ? 0 : r.size;
    total += size;
    entries.push({ path: outSegs.join('/'), kind: r.kind, size });
  }
  return { entries, totalBytes: total, renamed };
}

// ---------------------------------------------------------------------------------------------
// Windows path length (spec §7 "Windows path length")
// ---------------------------------------------------------------------------------------------

export type WindowsPathCheck =
  | { ok: true; longestTemp: number; longestFinal: number }
  | { ok: false; which: 'temp' | 'final'; length: number; longestTemp: number; longestFinal: number };

/**
 * Before replying `accept` on Windows both the longest *temp* path and the longest *final* path must
 * be <= 250 characters. `tempDir` should be the real or planned temp directory
 * (e.g. `<dest>\.openfile-XXXXXX`); `destDir` the destination folder. A collision suffix may be added
 * to a top-level name at placement, so the final path reserves `windowsCollisionReserve` characters.
 */
export function checkWindowsPathLength(
  opts: { tempDir: string; destDir: string; entries: readonly { path: string }[]; sep?: string },
  limits: Limits = DEFAULT_LIMITS,
): WindowsPathCheck {
  const sep = opts.sep ?? '\\';
  const tempBase = opts.tempDir.replace(/[\\/]+$/, '').length + sep.length;
  const destBase = opts.destDir.replace(/[\\/]+$/, '').length + sep.length;
  let longestTemp = tempBase;
  let longestFinal = destBase;
  for (const e of opts.entries) {
    longestTemp = Math.max(longestTemp, tempBase + e.path.length);
    longestFinal = Math.max(longestFinal, destBase + e.path.length + limits.offer.windowsCollisionReserve);
  }
  const max = limits.offer.windowsMaxPath;
  if (longestTemp > max) return { ok: false, which: 'temp', length: longestTemp, longestTemp, longestFinal };
  if (longestFinal > max) return { ok: false, which: 'final', length: longestFinal, longestTemp, longestFinal };
  return { ok: true, longestTemp, longestFinal };
}
