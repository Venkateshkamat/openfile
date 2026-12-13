// Sender sources (spec section 7 "Sender sources"): where the bytes come from.
//
//   scanDiskPaths()      disk paths (Choose files..., Explorer). Async lstat walk, skips symlinks and
//                        special files (counting them), includes empty dirs, stops early beyond 10,000
//                        entries or 2 GB, sanitizes + dedupes via prepareOfferEntries, streams with
//                        createReadStream in 64 KiB chunks and re-checks size and mtime.
//   createPulledSource() dropped items: the webview holds the bytes; we pull them with the section 7
//                        pull protocol (<= 4 outstanding, <= 1 MiB each, multi-segment responses that
//                        may span entries, contiguity and order verified).
//
// Both produce a ByteSource: the offer entries plus an async generator of data chunks (each chunk
// belongs to exactly one file and is <= 64 KiB; per file the chunks total exactly its declared size).
// Consumers apply backpressure simply by not asking for the next chunk.

import { constants as fsConstants, promises as fsp } from 'node:fs';
import path from 'node:path';
import { DEFAULT_LIMITS, type Limits } from '../limits';
import { RealScheduler, type Scheduler, type TimerHandle } from '../scheduler';
import {
  collisionName,
  isSafeNonNegInt,
  PathError,
  prepareOfferEntries,
  sanitizeDisplayText,
  validateOffer,
  type OfferEntry,
  type RawEntry,
} from '../paths';
import { SourceError } from './types';

export interface SourceChunk {
  /** Index into `entries` of the file this chunk belongs to. */
  entryIndex: number;
  data: Buffer;
}

export interface SkippedCounts {
  symlinks: number;
  special: number;
}

export interface ByteSource {
  /** Sanitized, deduped, validated entries in offer order. */
  readonly entries: readonly OfferEntry[];
  readonly totalBytes: number;
  /** Symlinks and special files that were left out (disk sources). */
  readonly skipped: SkippedCounts;
  /** Path segments that had to be renamed (sanitized or suffixed), for a UI hint. */
  readonly renamed: number;
  /**
   * Data for every file with size > 0, in offer order. Zero-byte files and dirs yield nothing.
   * Throws SourceError('changed') if a file changed or vanished, SourceError('cancelled') on abort.
   */
  chunks(signal?: AbortSignal): AsyncGenerator<SourceChunk, void, void>;
  dispose(): void;
}

/** Names from disk or from a webview are untrusted text: strip control/bidi/zero-width characters and cap the length. */
function shown(name: string, limits: Limits = DEFAULT_LIMITS): string {
  return sanitizeDisplayText(name, limits.text.displayMaxChars) || 'A file';
}

const changedMsg = (name: string): string => `${name} changed while sending`;
const deletedMsg = (name: string): string => `${name} changed or was deleted`;

/** Map a validateOffer rejection to a SourceError (the sender runs the receiver's validator too). */
function offerProblem(reason: string): SourceError {
  switch (reason) {
    case 'too-many-entries':
      return new SourceError('too-many-entries', 'Too many files: the limit is 10,000 items per send.');
    case 'total-too-large':
      return new SourceError('too-large', 'Too large: the limit is 2 GB per send.');
    case 'empty-offer':
      return new SourceError('empty', 'There is nothing to send.');
    default:
      return new SourceError('invalid-path', `Some names cannot be sent (${reason}).`);
  }
}

// ---------------------------------------------------------------------------------------------
// Disk paths
// ---------------------------------------------------------------------------------------------

interface DiskMeta {
  /** Absolute path on this machine. */
  fullPath: string;
  size: number;
  mtimeMs: number;
  /** For messages: the path relative to the selection root, with '/'. */
  display: string;
}

export interface ScanOptions {
  limits?: Limits;
  /** Abort the walk (e.g. the user cancelled while a huge folder was being scanned). */
  signal?: AbortSignal;
}

class DiskSource implements ByteSource {
  constructor(
    readonly entries: readonly OfferEntry[],
    readonly totalBytes: number,
    readonly skipped: SkippedCounts,
    readonly renamed: number,
    private readonly metas: ReadonlyArray<DiskMeta | undefined>,
    private readonly limits: Limits,
  ) {}

  async *chunks(signal?: AbortSignal): AsyncGenerator<SourceChunk, void, void> {
    for (let i = 0; i < this.entries.length; i++) {
      const e = this.entries[i]!;
      if (e.kind !== 'file') continue;
      if (signal?.aborted) throw new SourceError('cancelled', 'Cancelled');
      yield* this.readFile(i, this.metas[i]!);
    }
  }

  private async *readFile(index: number, meta: DiskMeta): AsyncGenerator<SourceChunk, void, void> {
    // O_NOFOLLOW: a file swapped for a symlink after the scan is refused instead of followed.
    const noFollow = fsConstants.O_NOFOLLOW ?? 0;
    let fh: import('node:fs/promises').FileHandle;
    try {
      fh = await fsp.open(meta.fullPath, fsConstants.O_RDONLY | noFollow);
    } catch {
      throw new SourceError('changed', deletedMsg(meta.display));
    }
    try {
      const before = await fh.stat();
      if (!before.isFile() || before.size !== meta.size || before.mtimeMs !== meta.mtimeMs) {
        throw new SourceError('changed', changedMsg(meta.display));
      }
      if (meta.size > 0) {
        const rs = fh.createReadStream({
          start: 0,
          end: meta.size - 1,
          highWaterMark: this.limits.stream.chunkBytes,
          autoClose: false,
        });
        let n = 0;
        try {
          for await (const chunk of rs as AsyncIterable<Buffer>) {
            n += chunk.length;
            if (n > meta.size) throw new SourceError('changed', changedMsg(meta.display));
            yield { entryIndex: index, data: chunk };
          }
          if (n !== meta.size) throw new SourceError('changed', changedMsg(meta.display));
          // Re-check before the stream is torn down (destroying it closes the handle).
          const after = await fh.stat();
          if (after.size !== meta.size || after.mtimeMs !== meta.mtimeMs) {
            throw new SourceError('changed', changedMsg(meta.display));
          }
        } catch (e) {
          if (e instanceof SourceError) throw e;
          throw new SourceError('changed', deletedMsg(meta.display));
        } finally {
          rs.destroy();
        }
      } else {
        const after = await fh.stat();
        if (after.size !== meta.size || after.mtimeMs !== meta.mtimeMs) {
          throw new SourceError('changed', changedMsg(meta.display));
        }
      }
    } finally {
      await fh.close().catch(() => undefined);
    }
  }

  dispose(): void {
    /* nothing held between chunks() calls */
  }
}

interface WalkState {
  raw: RawEntry[];
  metas: Array<DiskMeta | undefined>;
  skipped: SkippedCounts;
  count: number;
  total: number;
  limits: Limits;
  signal: AbortSignal | undefined;
}

function checkLimits(st: WalkState): void {
  if (st.count > st.limits.offer.maxEntries) offerThrow('too-many-entries');
  if (st.total > st.limits.offer.maxTotalBytes) offerThrow('total-too-large');
}

function offerThrow(reason: string): never {
  throw offerProblem(reason);
}

/**
 * Walk the selected paths and build a ByteSource. Throws SourceError for: a selection that vanished
 * ('not-found'), nothing left to send ('empty'), more than 10,000 entries or 2 GB ('too-many-entries' /
 * 'too-large', raised as soon as the limit is crossed, without finishing the walk), or names that
 * cannot be offered ('invalid-path').
 */
export async function scanDiskPaths(paths: readonly string[], opts: ScanOptions = {}): Promise<ByteSource> {
  const limits = opts.limits ?? DEFAULT_LIMITS;
  const st: WalkState = {
    raw: [],
    metas: [],
    skipped: { symlinks: 0, special: 0 },
    count: 0,
    total: 0,
    limits,
    signal: opts.signal,
  };

  const seenRoots = new Set<string>();
  const usedTop = new Set<string>(); // exact raw top-level names, so two roots named "x" do not merge
  for (const p of paths) {
    const full = path.resolve(p);
    if (seenRoots.has(full)) continue; // the same selection twice
    seenRoots.add(full);
    let top = path.basename(full);
    if (top === '') top = '_'; // a filesystem root such as "/" has no basename
    let n = 0;
    const base = top;
    while (usedTop.has(top)) {
      n++;
      if (n > limits.offer.maxCollisionSuffix) throw new SourceError('invalid-path', 'Too many items share a name.');
      top = collisionName(base, n, 1 << 20);
    }
    usedTop.add(top);
    await walkEntry(full, [top], st, true);
  }

  if (st.raw.length === 0) throw new SourceError('empty', 'There is nothing to send.');

  let prepared;
  try {
    prepared = prepareOfferEntries(st.raw, limits);
  } catch (e) {
    if (e instanceof PathError) throw new SourceError('invalid-path', 'Some names cannot be sent.');
    throw e;
  }
  const v = validateOffer(prepared.entries, prepared.totalBytes, limits);
  if (!v.ok) throw offerProblem(v.reason);
  return new DiskSource(prepared.entries, prepared.totalBytes, st.skipped, prepared.renamed, st.metas, limits);
}

/**
 * Visit one path. Returns true if it contributed at least one entry (so a directory knows whether it
 * is empty and must itself be listed).
 */
async function walkEntry(full: string, segments: string[], st: WalkState, isRoot: boolean): Promise<boolean> {
  if (st.signal?.aborted) throw new SourceError('cancelled', 'Cancelled');
  if (segments.length > st.limits.offer.maxSegments) {
    throw new SourceError('invalid-path', 'A folder is nested too deeply to send.');
  }
  let stat;
  try {
    stat = await fsp.lstat(full);
  } catch {
    if (isRoot) throw new SourceError('not-found', `${shown(segments[0]!, st.limits)} was not found.`);
    return false; // vanished during the walk: leave it out
  }
  if (stat.isSymbolicLink()) {
    st.skipped.symlinks++;
    return false;
  }
  if (stat.isFile()) {
    st.raw.push({ segments, kind: 'file', size: stat.size });
    st.metas.push({ fullPath: full, size: stat.size, mtimeMs: stat.mtimeMs, display: shown(segments.join('/'), st.limits) });
    st.count++;
    st.total += stat.size;
    checkLimits(st);
    return true;
  }
  if (stat.isDirectory()) {
    let names: string[];
    try {
      names = await fsp.readdir(full);
    } catch {
      throw new SourceError('unreadable', `${shown(segments.join('/'), st.limits)} could not be read.`);
    }
    names.sort(compareNames);
    let any = false;
    for (const name of names) {
      if (await walkEntry(path.join(full, name), [...segments, name], st, false)) any = true;
    }
    if (!any) {
      st.raw.push({ segments, kind: 'dir', size: 0 });
      st.metas.push(undefined);
      st.count++;
      checkLimits(st);
    }
    return true;
  }
  st.skipped.special++; // sockets, FIFOs, devices
  return false;
}

function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// ---------------------------------------------------------------------------------------------
// Dropped items (pull protocol)
// ---------------------------------------------------------------------------------------------

export interface PullSegment {
  entryIndex: number;
  offset: number;
  length: number;
}

export interface PullResponse {
  segments: readonly PullSegment[];
  /** The concatenation of the segments' bytes. */
  payload: Uint8Array;
}

/**
 * Ask the holder of the bytes (the webview, possibly via IPC) for `maxBytes` starting at
 * (entryIndex, offset) in OFFER ORDER of the entries passed to createPulledSource (indexes refer to
 * the prepared offer entries). The reply may continue into the following entries. Reject to signal a
 * failed read.
 */
export type PullFn = (
  seq: number,
  entryIndex: number,
  offset: number,
  maxBytes: number,
  /** Aborts when the pull timed out (limits.transfer.pullTimeoutMs) or the transfer ended: stop the read. */
  signal?: AbortSignal,
) => Promise<PullResponse>;

export interface PulledSourceOptions {
  /** The entry list the webview built: raw (unsanitized) segments, kind and size. */
  items: readonly RawEntry[];
  pull: PullFn;
  limits?: Limits;
  /** Timer source for the per-pull timeout (limits.transfer.pullTimeoutMs). Default: a RealScheduler. */
  scheduler?: Scheduler;
}

class PulledSource implements ByteSource {
  /** Entries that carry bytes, in order, with their global start offset in the byte stream. */
  private readonly data: Array<{ index: number; size: number; start: number }> = [];
  private disposed = false;
  /** Pulls issued and not yet settled; cancelled together on abort / dispose / error. */
  private readonly live = new Set<{ cancel(): void }>();

  constructor(
    readonly entries: readonly OfferEntry[],
    readonly totalBytes: number,
    readonly renamed: number,
    private readonly display: readonly string[],
    private readonly pull: PullFn,
    private readonly limits: Limits,
    private readonly scheduler: Scheduler,
  ) {
    let at = 0;
    entries.forEach((e, index) => {
      if (e.kind === 'file' && e.size > 0) {
        this.data.push({ index, size: e.size, start: at });
        at += e.size;
      }
    });
  }

  readonly skipped: SkippedCounts = { symlinks: 0, special: 0 };

  async *chunks(signal?: AbortSignal): AsyncGenerator<SourceChunk, void, void> {
    const total = this.totalBytes;
    const maxBytes = this.limits.stream.pullMaxBytes;
    const outstanding = this.limits.stream.pullOutstanding;
    const chunkBytes = this.limits.stream.chunkBytes;
    type Outcome = PullResponse | { failed: true; aborted?: boolean };
    interface Planned {
      seq: number;
      entryIndex: number;
      offset: number;
      length: number;
      promise: Promise<Outcome>;
    }
    const inflight: Planned[] = [];
    let planned = 0; // global bytes already requested
    let cursor = 0; // index into this.data for the planner
    let seq = 0;

    const issue = (): void => {
      while (cursor < this.data.length && planned >= this.data[cursor]!.start + this.data[cursor]!.size) cursor++;
      const d = this.data[cursor]!;
      const length = Math.min(maxBytes, total - planned);
      const entryIndex = d.index;
      const offset = planned - d.start;
      const mySeq = seq++;
      const ac = new AbortController();
      let settle!: (o: Outcome) => void;
      const promise = new Promise<Outcome>((resolve) => (settle = resolve));
      const finish = (o: Outcome, abortRead: boolean): void => {
        timer.cancel();
        this.live.delete(entry);
        if (abortRead && !ac.signal.aborted) ac.abort();
        settle(o);
      };
      // Per-pull timeout (30 s): a webview that never answers fails the transfer instead of hanging it.
      const timer = this.scheduler.timeout(this.limits.transfer.pullTimeoutMs, () => finish({ failed: true }, true));
      // cancel(): the transfer is being torn down (abort / dispose / error): stop the read and stop waiting.
      const entry = { cancel: () => finish({ failed: true, aborted: true }, true) };
      this.live.add(entry);
      let p: Promise<PullResponse>;
      try {
        p = Promise.resolve(this.pull(mySeq, entryIndex, offset, length, ac.signal));
      } catch (e) {
        p = Promise.reject(e);
      }
      // Never leave a rejection unhandled; a failure is detected when the outcome is awaited.
      p.then(
        (r) => finish(r, false),
        () => finish({ failed: true }, false),
      );
      inflight.push({ seq: mySeq, entryIndex, offset, length, promise });
      planned += length;
    };

    const onAbort = (): void => this.cancelLive();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      while (planned < total || inflight.length > 0) {
        if (signal?.aborted || this.disposed) throw new SourceError('cancelled', 'Cancelled');
        while (inflight.length < outstanding && planned < total) issue();
        const req = inflight.shift()!;
        const res = await req.promise;
        if (signal?.aborted || this.disposed) throw new SourceError('cancelled', 'Cancelled');
        // Keep the pipeline full while we hand this response out.
        while (inflight.length < outstanding && planned < total) issue();
        if (typeof res === 'object' && res !== null && 'failed' in res) {
          throw new SourceError('changed', deletedMsg(this.nameAt(req.entryIndex)));
        }
        const pieces = this.verify(req.entryIndex, req.offset, req.length, res as PullResponse);
        let at = 0;
        for (const seg of pieces) {
          let done = 0;
          while (done < seg.length) {
            const n = Math.min(chunkBytes, seg.length - done);
            yield { entryIndex: seg.entryIndex, data: Buffer.from(res.payload.subarray(at + done, at + done + n)) };
            done += n;
          }
          at += seg.length;
        }
      }
    } finally {
      signal?.removeEventListener('abort', onAbort);
      inflight.length = 0;
      this.cancelLive(); // abort whatever is still being read (error, cancel, early return)
    }
  }

  private cancelLive(): void {
    for (const h of [...this.live]) h.cancel();
    this.live.clear();
  }

  private nameAt(entryIndex: number): string {
    return this.display[entryIndex] ?? 'A file';
  }

  /**
   * Verify one response against the request that produced it: segments must be contiguous and in
   * offer order, never past a file's end, covering exactly `length` bytes. Zero-length segments are
   * accepted only for zero-byte files that sit in order between the data. Returns the data segments.
   */
  private verify(entryIndex: number, offset: number, length: number, res: PullResponse): PullSegment[] {
    const bad = (): never => {
      throw new SourceError('changed', deletedMsg(this.nameAt(entryIndex)));
    };
    const entries = this.entries;
    const n = entries.length;
    let ei = entryIndex; // cursor: next byte expected is (ei, off)
    let off = offset;
    let minNext = entryIndex; // lowest entry index a segment may still refer to
    let sum = 0;
    const out: PullSegment[] = [];

    const skipDone = (): void => {
      while (ei < n && (entries[ei]!.kind !== 'file' || off >= entries[ei]!.size)) {
        ei++;
        off = 0;
      }
    };

    // A pull reply comes from another process: check its shape before touching any field.
    if (typeof res !== 'object' || res === null || !Array.isArray(res.segments) || !(res.payload instanceof Uint8Array)) return bad();
    const payloadLen = res.payload.length;
    for (const s of res.segments) {
      if (typeof s !== 'object' || s === null || !isSafeNonNegInt(s.entryIndex) || !isSafeNonNegInt(s.offset) || !isSafeNonNegInt(s.length)) return bad();
      if (s.entryIndex >= n) return bad();
      const e = entries[s.entryIndex]!;
      if (e.kind !== 'file') return bad();
      if (s.length === 0) {
        // Only a zero-byte file may appear as an empty segment, in order.
        if (e.size !== 0 || s.offset !== 0) return bad();
        const save = [ei, off];
        skipDone();
        const nextData = ei;
        ei = save[0]!;
        off = save[1]!;
        if (s.entryIndex < minNext || s.entryIndex > nextData) return bad();
        minNext = s.entryIndex + 1;
        continue;
      }
      skipDone();
      if (s.entryIndex !== ei || s.offset !== off || s.offset + s.length > e.size) return bad();
      off += s.length;
      sum += s.length;
      if (sum > length) return bad();
      minNext = off >= e.size ? ei + 1 : ei;
      out.push({ entryIndex: s.entryIndex, offset: s.offset, length: s.length });
    }
    // A short read (fewer bytes than requested) means the source changed or failed.
    if (sum !== length || payloadLen !== length) return bad();
    return out;
  }

  dispose(): void {
    this.disposed = true;
    this.cancelLive();
  }
}

/** Build a ByteSource for dropped items. Throws SourceError on limit violations or unusable names. */
export function createPulledSource(opts: PulledSourceOptions): ByteSource {
  const limits = opts.limits ?? DEFAULT_LIMITS;
  const items = opts.items;
  if (items.length === 0) throw new SourceError('empty', 'There is nothing to send.');
  if (items.length > limits.offer.maxEntries) throw offerProblem('too-many-entries');
  let sum = 0;
  for (const it of items) {
    if (!it || !Array.isArray(it.segments) || it.segments.length === 0 || (it.kind !== 'file' && it.kind !== 'dir')) {
      throw new SourceError('invalid-path', 'Some names cannot be sent.');
    }
    if (it.segments.length > limits.offer.maxSegments) {
      throw new SourceError('invalid-path', 'A folder is nested too deeply to send.');
    }
    if (it.kind === 'file') {
      if (!isSafeNonNegInt(it.size)) throw new SourceError('invalid-path', 'Some names cannot be sent.');
      sum += it.size;
      if (sum > limits.offer.maxTotalBytes) throw offerProblem('total-too-large');
    }
  }
  // Entries stay index-aligned with `items` (the pull protocol addresses entries by index), so a
  // repeated full path (e.g. two dropped files both called index.html) is renamed, never dropped.
  const seenPaths = new Set<string>();
  const raw: RawEntry[] = items.map((it) => {
    const segments = [...it.segments];
    const last = segments.length - 1;
    const base = segments[last]!;
    let n = 0;
    while (seenPaths.has(segments.join('/'))) {
      n++;
      if (n > limits.offer.maxCollisionSuffix) throw new SourceError('invalid-path', 'Too many items share a name.');
      segments[last] = collisionName(base, n, 1 << 20);
    }
    seenPaths.add(segments.join('/'));
    return { segments, kind: it.kind, size: it.size };
  });
  let prepared;
  try {
    prepared = prepareOfferEntries(raw, limits);
  } catch (e) {
    if (e instanceof PathError) throw new SourceError('invalid-path', 'Some names cannot be sent.');
    throw e;
  }
  const v = validateOffer(prepared.entries, prepared.totalBytes, limits);
  if (!v.ok) throw offerProblem(v.reason);
  const display = items.map((it) => shown(it.segments.join('/'), limits));
  return new PulledSource(prepared.entries, prepared.totalBytes, prepared.renamed, display, opts.pull, limits, opts.scheduler ?? new RealScheduler());
}
