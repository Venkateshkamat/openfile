// Receiver writing and placement (spec section 7 "Receiver writing and placement").
//
//   begin()   -> lazily clean stale `.openfile-*` dirs, check Windows path lengths, mkdtemp the temp dir
//                `<dest>/.openfile-XXXXXX` and write `.owner` {pid, hubId, started}
//   write()   -> stream data into the temp dir enforcing EXACT declared sizes (files opened 'wx',
//                symlinks never followed, every path checked to stay inside the temp dir, EEXIST inside
//                the temp dir resolved softly by suffixing, with the mapping recorded)
//   place()   -> mark (injected), then, under a leader-wide mutex, move each top-level entry into the
//                destination without ever overwriting: files by link+unlink (EEXIST -> next suffix, with a
//                copyFile(COPYFILE_EXCL)+unlink fallback), directories by reserving the name with mkdir
//                and renaming the children in
//   abort()   -> remove the temp dir (cancel, failure, deactivate)
//
// No fsync. Default file modes. Timers (Windows EPERM/EBUSY retries) only via Scheduler.

import { constants as fsConstants, promises as fsp } from 'node:fs';
import path from 'node:path';
import { DEFAULT_LIMITS, type Limits } from '../limits';
import { checkWindowsPathLength, collisionName, type OfferEntry } from '../paths';
import type { Scheduler } from '../scheduler';
import { PlacerError, ProtocolViolation, type FailedItem, type MarkDownloadedFn, type PlacedItem } from './types';

export const TEMP_PREFIX = '.openfile-';
export const OWNER_FILE = '.owner';

type FsApi = Pick<
  typeof fsp,
  'link' | 'unlink' | 'rename' | 'copyFile' | 'mkdir' | 'readdir' | 'rm' | 'lstat' | 'mkdtemp' | 'open' | 'readFile' | 'realpath'
>;
export type PlacerFs = FsApi;

// ---------------------------------------------------------------------------------------------
// Mutex
// ---------------------------------------------------------------------------------------------

/** Promise-chain mutex. The leader holds one shared instance so concurrent receives never interleave placement. */
export class AsyncMutex {
  private tail: Promise<void> = Promise.resolve();

  run<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.tail.then(() => fn());
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

/** The leader-wide default. */
export const placementMutex = new AsyncMutex();

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

function errCode(e: unknown): string | undefined {
  return typeof e === 'object' && e !== null && 'code' in e ? String((e as { code: unknown }).code) : undefined;
}

/** Short reason for the sender; never contains local paths. */
export function reasonFor(e: unknown): string {
  switch (errCode(e)) {
    case 'EACCES':
    case 'EPERM':
      return 'permission denied';
    case 'ENOSPC':
    case 'EDQUOT':
      return 'disk full';
    case 'ENAMETOOLONG':
      return 'name too long';
    case 'EROFS':
      return 'read-only location';
    case 'EBUSY':
      return 'file is in use';
    default:
      return e instanceof PlacerError || e instanceof ProtocolViolation ? e.message : 'could not be saved';
  }
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return errCode(e) === 'EPERM'; // exists but is not ours
  }
}

interface OwnerInfo {
  pid: number;
  hubId: string;
  started: number;
}

/** Exact shape {pid:int>0, hubId:string, started:number}: anything else is not OpenFile's file. */
function parseOwner(text: string): OwnerInfo | undefined {
  try {
    const o: unknown = JSON.parse(text);
    if (typeof o !== 'object' || o === null || Array.isArray(o)) return undefined;
    const keys = Object.keys(o);
    if (keys.length !== 3 || !keys.includes('pid') || !keys.includes('hubId') || !keys.includes('started')) return undefined;
    const r = o as Record<string, unknown>;
    if (!Number.isSafeInteger(r.pid) || (r.pid as number) <= 0) return undefined;
    if (typeof r.hubId !== 'string' || typeof r.started !== 'number' || !Number.isFinite(r.started)) return undefined;
    return { pid: r.pid as number, hubId: r.hubId, started: r.started };
  } catch {
    return undefined;
  }
}

/** Exactly what fs.mkdtemp(`${TEMP_PREFIX}`) creates: prefix + 6 alphanumerics. */
export const TEMP_NAME_RE = /^\.openfile-[A-Za-z0-9]{6}$/;

// ---------------------------------------------------------------------------------------------
// Stale temp cleanup
// ---------------------------------------------------------------------------------------------

export interface StaleCleanupOptions {
  /** Wall-clock now (ms). */
  now: number;
  staleMs?: number;
  isAlive?: (pid: number) => boolean;
  fs?: Partial<PlacerFs>;
  log?: (level: 'debug' | 'info' | 'warn', message: string, error?: unknown) => void;
}

/**
 * Remove leftover OpenFile temp directories in `destDir`. A directory is removed ONLY if ALL hold:
 *   - its name is exactly what mkdtemp creates (`.openfile-` + 6 alphanumerics),
 *   - it is a real directory (lstat: never a symlink),
 *   - it contains a regular-file `.owner` (lstat) whose JSON is exactly {pid:int, hubId:string, started:number},
 *   - the owner pid is dead (ESRCH) or `started` is more than 24 h ago.
 * Anything else (a user folder that happens to start with `.openfile-`, a garbage or foreign `.owner`, a
 * missing `.owner`, a live transfer) is never touched. Removal never follows symlinks (fs.rm unlinks them).
 * Returns how many were removed.
 */
export async function cleanupStaleTemps(destDir: string, opts: StaleCleanupOptions): Promise<number> {
  const fs: PlacerFs = { ...(fsp as PlacerFs), ...opts.fs };
  const staleMs = opts.staleMs ?? DEFAULT_LIMITS.transfer.staleTempMs;
  const alive = opts.isAlive ?? pidAlive;
  let names: string[];
  try {
    names = await fs.readdir(destDir);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    if (!TEMP_NAME_RE.test(name)) continue;
    const abs = path.join(destDir, name);
    try {
      const st = await fs.lstat(abs);
      if (!st.isDirectory()) continue; // lstat: a symlink or file is never ours
      const ownerPath = path.join(abs, OWNER_FILE);
      const ost = await fs.lstat(ownerPath);
      if (!ost.isFile()) continue; // must be a regular file, not a symlink/dir/fifo
      const owner = parseOwner(await fs.readFile(ownerPath, 'utf8'));
      if (!owner) continue; // not OpenFile's .owner
      const old = opts.now - owner.started > staleMs;
      const dead = !alive(owner.pid);
      if (old || dead) {
        await fs.rm(abs, { recursive: true, force: true });
        removed++;
        opts.log?.('info', 'removed a stale temporary receive folder');
      }
    } catch (e) {
      opts.log?.('debug', 'stale cleanup skipped an entry', e);
    }
  }
  return removed;
}

// ---------------------------------------------------------------------------------------------
// Temp writer
// ---------------------------------------------------------------------------------------------

interface TopEntry {
  /** Name as offered (first path segment). */
  name: string;
  kind: 'file' | 'dir';
  /** Name inside the temp dir (differs from `name` only after a soft EEXIST suffix). */
  phys: string;
}

class TempWriter {
  private idx = 0;
  private remaining = 0;
  private fh: import('node:fs/promises').FileHandle | undefined;
  private readonly dirPhys = new Map<string, string>([['', '']]);
  readonly tops = new Map<string, TopEntry>();
  readonly renamed: { from: string; to: string }[] = [];
  received = 0;

  constructor(
    private readonly temp: string,
    /** realpath(temp), taken right after mkdtemp. */
    private readonly tempReal: string,
    private readonly entries: readonly OfferEntry[],
    private readonly fs: PlacerFs,
    private readonly limits: Limits,
    private readonly caseInsensitive: boolean,
    /** Windows: O_CREAT|O_EXCL does not refuse a symlink (see openFile), so the guards below do. */
    private readonly windows = false,
  ) {}

  /**
   * Before creating anything inside the directory `physRel` (relative to the temp dir): it must still
   * be a real directory (lstat, no symlink) and resolve to exactly temp + relative path. A directory
   * swapped for a symlink mid-transfer is therefore never written through.
   */
  private async verifyDir(physRel: string): Promise<void> {
    const parts = physRel === '' ? [] : physRel.split('/');
    // every intermediate directory, outermost first
    for (let i = 0; i <= parts.length; i++) {
      const st = await this.fs.lstat(path.join(this.temp, ...parts.slice(0, i)));
      if (!st.isDirectory()) throw new PlacerError('write', 'The temporary folder changed unexpectedly.');
    }
    const real = await this.fs.realpath(path.join(this.temp, ...parts));
    const want = path.join(this.tempReal, ...parts);
    const same = this.caseInsensitive ? real.toLowerCase() === want.toLowerCase() : real === want;
    if (!same) throw new PlacerError('write', 'The temporary folder changed unexpectedly.');
  }

  private abs(physRel: string): string {
    const full = path.join(this.temp, ...physRel.split('/'));
    const rel = path.relative(this.temp, full);
    // Defence in depth: offers are validated, but nothing may ever resolve outside the temp dir.
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) throw new ProtocolViolation('path escapes temp dir');
    return full;
  }

  private async ensureDir(logical: string): Promise<string> {
    const cached = this.dirPhys.get(logical);
    if (cached !== undefined) return cached;
    const slash = logical.lastIndexOf('/');
    const parentPhys = await this.ensureDir(slash === -1 ? '' : logical.slice(0, slash));
    const name = slash === -1 ? logical : logical.slice(slash + 1);
    await this.verifyDir(parentPhys);
    for (let n = 0; n <= this.limits.offer.maxCollisionSuffix; n++) {
      const cand = n === 0 ? name : collisionName(name, n, this.limits.offer.maxSegmentBytes);
      const phys = parentPhys === '' ? cand : `${parentPhys}/${cand}`;
      try {
        await this.fs.mkdir(this.abs(phys));
      } catch (e) {
        if (errCode(e) === 'EEXIST') continue; // soft collision (never follows or reuses what is there)
        throw e;
      }
      this.dirPhys.set(logical, phys);
      if (n > 0) this.renamed.push({ from: logical, to: phys });
      if (slash === -1) this.tops.set(logical, { name: logical, kind: 'dir', phys });
      return phys;
    }
    throw new PlacerError('write', 'too many name collisions');
  }

  private async openFile(logical: string): Promise<import('node:fs/promises').FileHandle> {
    const slash = logical.lastIndexOf('/');
    const parentPhys = await this.ensureDir(slash === -1 ? '' : logical.slice(0, slash));
    const name = slash === -1 ? logical : logical.slice(slash + 1);
    await this.verifyDir(parentPhys);
    for (let n = 0; n <= this.limits.offer.maxCollisionSuffix; n++) {
      const cand = n === 0 ? name : collisionName(name, n, this.limits.offer.maxSegmentBytes);
      const phys = parentPhys === '' ? cand : `${parentPhys}/${cand}`;
      try {
        const target = this.abs(phys);
        // On Windows a symlink planted at this name is FOLLOWED by CREATE_NEW (a dangling one gets its target created), where on
        // POSIX 'wx' = O_CREAT|O_EXCL fails with EEXIST for anything at all, links included. So there: refuse any existing entry
        // first, and after the open check that what we hold is the regular file at that name (a link planted in between).
        if (this.windows) {
          const planted = await this.fs.lstat(target).then(
            () => true,
            (e: unknown) => {
              if (errCode(e) === 'ENOENT') return false;
              throw e;
            },
          );
          if (planted) continue; // soft collision, like EEXIST
        }
        const fh = await this.fs.open(target, 'wx');
        if (this.windows) {
          try {
            const [held, named] = await Promise.all([fh.stat(), this.fs.lstat(target)]);
            if (!named.isFile() || named.isSymbolicLink() || named.ino !== held.ino) throw new PlacerError('write', 'The temporary folder changed unexpectedly.');
          } catch (e) {
            await fh.close().catch(() => undefined);
            throw e;
          }
        }
        if (n > 0) this.renamed.push({ from: logical, to: phys });
        if (slash === -1) this.tops.set(logical, { name: logical, kind: 'file', phys });
        return fh;
      } catch (e) {
        if (errCode(e) === 'EEXIST') continue;
        throw e;
      }
    }
    throw new PlacerError('write', 'too many name collisions');
  }

  /** Create dirs and zero-byte files that come next in offer order; stop at a file that needs data. */
  private async advance(): Promise<void> {
    while (this.idx < this.entries.length) {
      const e = this.entries[this.idx]!;
      if (e.kind === 'dir') {
        await this.ensureDir(e.path);
      } else if (e.size === 0) {
        const fh = await this.openFile(e.path);
        await fh.close();
      } else {
        return;
      }
      this.idx++;
    }
  }

  /** Called once after accept: creates leading dirs and empty files. */
  async begin(): Promise<void> {
    await this.advance();
    if (this.idx < this.entries.length) this.remaining = this.entries[this.idx]!.size;
  }

  async write(chunk: Buffer): Promise<void> {
    if (chunk.length === 0) throw new ProtocolViolation('empty data frame');
    if (this.idx >= this.entries.length) throw new ProtocolViolation('data after the last file');
    // A frame never spans files: each file's frames total exactly its declared size.
    if (chunk.length > this.remaining) throw new ProtocolViolation('extra bytes beyond the declared size');
    if (!this.fh) this.fh = await this.openFile(this.entries[this.idx]!.path);
    let off = 0;
    while (off < chunk.length) {
      const { bytesWritten } = await this.fh.write(chunk, off, chunk.length - off, null);
      off += bytesWritten;
    }
    this.remaining -= chunk.length;
    this.received += chunk.length;
    if (this.remaining === 0) {
      const fh = this.fh;
      this.fh = undefined;
      await fh.close();
      this.idx++;
      await this.advance();
      if (this.idx < this.entries.length) this.remaining = this.entries[this.idx]!.size;
    }
  }

  /** `done` arrived: every declared byte must be here. */
  async finish(): Promise<void> {
    await this.advance();
    if (this.idx < this.entries.length || this.fh) throw new ProtocolViolation('done before all data arrived');
  }

  get complete(): boolean {
    return this.idx >= this.entries.length;
  }

  async closeHandle(): Promise<void> {
    const fh = this.fh;
    this.fh = undefined;
    await fh?.close().catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------------------------
// Placer
// ---------------------------------------------------------------------------------------------

export interface PlacerOptions {
  destDir: string;
  scheduler: Scheduler;
  hubId: string;
  limits?: Limits;
  platform?: NodeJS.Platform;
  markDownloaded?: MarkDownloadedFn;
  mutex?: AsyncMutex;
  fs?: Partial<PlacerFs>;
  isAlive?: (pid: number) => boolean;
  log?: (level: 'debug' | 'info' | 'warn', message: string, error?: unknown) => void;
}

export interface PlaceOutcome {
  delivered: string[];
  failed: FailedItem[];
  placed: PlacedItem[];
}

const LINK_UNSUPPORTED = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV', 'EMLINK', 'EINVAL', 'EBUSY']);

export class Placer {
  private readonly limits: Limits;
  private readonly platform: NodeJS.Platform;
  private readonly fs: PlacerFs;
  private readonly mutex: AsyncMutex;
  private writer: TempWriter | undefined;
  private temp: string | undefined;
  private entries: readonly OfferEntry[] = [];
  private aborted = false;

  constructor(private readonly opts: PlacerOptions) {
    this.limits = opts.limits ?? DEFAULT_LIMITS;
    this.platform = opts.platform ?? process.platform;
    this.fs = { ...(fsp as PlacerFs), ...opts.fs };
    this.mutex = opts.mutex ?? placementMutex;
  }

  /** The temp directory, once begin() succeeded. */
  get tempDir(): string | undefined {
    return this.temp;
  }

  get receivedBytes(): number {
    return this.writer?.received ?? 0;
  }

  get renamed(): { from: string; to: string }[] {
    return this.writer?.renamed ?? [];
  }

  /**
   * Prepare to receive `entries`: create the destination if missing, lazily remove stale temp dirs,
   * enforce the Windows path-length rule, then create the temp dir and its `.owner` file.
   * Throws PlacerError('destination' | 'path-too-long' | 'temp').
   */
  async begin(entries: readonly OfferEntry[]): Promise<void> {
    const dest = this.opts.destDir;
    this.entries = entries;
    try {
      await this.fs.mkdir(dest, { recursive: true });
    } catch (e) {
      throw new PlacerError('destination', `The save location is not usable (${reasonFor(e)}).`);
    }
    await cleanupStaleTemps(dest, {
      now: this.opts.scheduler.now(),
      staleMs: this.limits.transfer.staleTempMs,
      isAlive: this.opts.isAlive,
      fs: this.opts.fs,
      log: this.opts.log,
    }).catch(() => 0);

    if (this.platform === 'win32') {
      const planned = path.join(dest, TEMP_PREFIX + 'XXXXXX');
      const r = checkWindowsPathLength({ tempDir: planned, destDir: dest, entries, sep: '\\' }, this.limits);
      if (!r.ok) {
        throw new PlacerError(
          'path-too-long',
          `Some file paths are too long for Windows (${r.length} characters, the limit is ${this.limits.offer.windowsMaxPath}). Choose a shorter save location.`,
        );
      }
    }

    let temp: string;
    try {
      temp = await this.fs.mkdtemp(path.join(dest, TEMP_PREFIX));
    } catch (e) {
      throw new PlacerError('temp', `Cannot write to the save location (${reasonFor(e)}).`);
    }
    this.temp = temp;
    try {
      const owner = JSON.stringify({ pid: process.pid, hubId: this.opts.hubId, started: this.opts.scheduler.now() });
      const fh = await this.fs.open(path.join(temp, OWNER_FILE), 'wx');
      try {
        await fh.write(owner);
      } finally {
        await fh.close();
      }
      const tempReal = await this.fs.realpath(temp);
      this.writer = new TempWriter(temp, tempReal, entries, this.fs, this.limits, this.platform === 'win32' || this.platform === 'darwin', this.platform === 'win32');
      await this.writer.begin();
    } catch (e) {
      await this.abort();
      if (e instanceof PlacerError || e instanceof ProtocolViolation) throw e;
      throw new PlacerError('temp', `Cannot write to the save location (${reasonFor(e)}).`);
    }
  }

  /** Write one data frame payload. ProtocolViolation on extra bytes; PlacerError on disk errors. */
  async write(chunk: Buffer): Promise<void> {
    if (!this.writer) throw new PlacerError('write', 'not started');
    try {
      await this.writer.write(chunk);
    } catch (e) {
      if (e instanceof ProtocolViolation || e instanceof PlacerError) throw e;
      throw new PlacerError('write', `Could not write the file (${reasonFor(e)}).`);
    }
  }

  /** `done` arrived. ProtocolViolation unless every declared byte has been written. */
  async finishData(): Promise<void> {
    if (!this.writer) throw new PlacerError('write', 'not started');
    try {
      await this.writer.finish();
    } catch (e) {
      if (e instanceof ProtocolViolation || e instanceof PlacerError) throw e;
      throw new PlacerError('write', `Could not write the file (${reasonFor(e)}).`);
    }
  }

  get dataComplete(): boolean {
    return this.writer?.complete ?? false;
  }

  /**
   * Mark the temp contents (injected; failures are logged and never fail the transfer), then place
   * every top-level entry under the leader-wide mutex, best effort per entry. Removes the temp dir.
   */
  async place(): Promise<PlaceOutcome> {
    const temp = this.temp;
    const w = this.writer;
    if (!temp || !w) throw new PlacerError('temp', 'not started');
    try {
      await this.opts.markDownloaded?.(temp, this.platform);
    } catch (e) {
      this.opts.log?.('warn', 'marking received files as downloaded failed', e);
    }
    const outcome: PlaceOutcome = { delivered: [], failed: [], placed: [] };
    try {
      await this.mutex.run(async () => {
        for (const top of w.tops.values()) {
          if (this.aborted) {
            outcome.failed.push({ name: top.name, reason: 'cancelled' });
            continue;
          }
          try {
            const finalPath = await (top.kind === 'file'
              ? this.placeFile(path.join(temp, top.phys), top.name)
              : this.placeDir(path.join(temp, top.phys), top.name));
            outcome.delivered.push(top.name);
            outcome.placed.push({ name: top.name, kind: top.kind, path: finalPath });
          } catch (e) {
            this.opts.log?.('warn', `could not place "${top.name}"`, e);
            outcome.failed.push({ name: top.name, reason: reasonFor(e) });
          }
        }
      });
    } finally {
      await this.removeTemp();
    }
    return outcome;
  }

  /** Remove the temp dir (cancel / failure / deactivate). Safe to call repeatedly. */
  async abort(): Promise<void> {
    this.aborted = true;
    await this.writer?.closeHandle();
    await this.removeTemp();
  }

  /** The removal in flight, so that a second abort() waits for it instead of returning while the folder is still there. */
  private removing: Promise<void> | undefined;

  private async removeTemp(): Promise<void> {
    const t = this.temp;
    if (!t) return this.removing;
    this.temp = undefined;
    this.removing = this.fs.rm(t, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch((e) => {
      this.opts.log?.('warn', 'could not remove the temporary receive folder', e);
    });
    await this.removing;
  }

  // -------------------------------------------------------------------------------------------

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => this.opts.scheduler.timeout(ms, resolve));
  }

  /** Windows: EPERM/EBUSY are often transient (antivirus, indexers). Retry 3x after 100, 300, 900 ms. */
  private async retryWin<T>(fn: () => Promise<T>): Promise<T> {
    let delay = this.limits.transfer.windowsRetryBaseMs;
    for (let attempt = 0; ; attempt++) {
      try {
        return await fn();
      } catch (e) {
        const c = errCode(e);
        if (this.platform === 'win32' && attempt < this.limits.transfer.windowsRetries && (c === 'EPERM' || c === 'EBUSY')) {
          await this.sleep(delay);
          delay *= 3;
          continue;
        }
        throw e;
      }
    }
  }

  private name(base: string, n: number): string {
    return n === 0 ? base : collisionName(base, n, this.limits.offer.maxSegmentBytes);
  }

  /** `finalName` is the offered name: a temp-dir suffix is an internal artifact and is not kept. */
  private async placeFile(src: string, finalName: string): Promise<string> {
    await this.requireRegular(src, 'file');
    const base = finalName;
    for (let n = 0; n <= this.limits.offer.maxCollisionSuffix; n++) {
      const dst = path.join(this.opts.destDir, this.name(base, n));
      try {
        try {
          await this.retryWin(() => this.fs.link(src, dst));
        } catch (e) {
          const c = errCode(e);
          if (c === 'EEXIST' || c === undefined || !LINK_UNSUPPORTED.has(c)) throw e;
          // Hard links unsupported here (FAT/exFAT, network shares, other volume): copy without overwrite.
          await this.retryWin(() => this.fs.copyFile(src, dst, fsConstants.COPYFILE_EXCL));
        }
      } catch (e) {
        if (errCode(e) === 'EEXIST') continue; // name taken (possibly a moment ago by another receive)
        throw e;
      }
      await this.fs.unlink(src).catch(() => undefined);
      return dst;
    }
    throw new PlacerError('write', 'too many name collisions');
  }

  private async placeDir(src: string, finalName: string): Promise<string> {
    await this.requireRegular(src, 'dir');
    const base = finalName;
    let dst: string | undefined;
    for (let n = 0; n <= this.limits.offer.maxCollisionSuffix; n++) {
      const cand = path.join(this.opts.destDir, this.name(base, n));
      try {
        await this.retryWin(() => this.fs.mkdir(cand)); // reserves the name atomically
        dst = cand;
        break;
      } catch (e) {
        if (errCode(e) === 'EEXIST') continue;
        throw e;
      }
    }
    if (!dst) throw new PlacerError('write', 'too many name collisions');
    const children = await this.fs.readdir(src);
    let failedChildren = 0;
    for (const child of children) {
      try {
        await this.moveInto(path.join(src, child), path.join(dst, child));
      } catch (e) {
        failedChildren++;
        this.opts.log?.('warn', 'could not move an item into the destination folder', e);
      }
    }
    if (failedChildren > 0) {
      throw new PlacerError('write', `${failedChildren} item${failedChildren === 1 ? '' : 's'} could not be saved`);
    }
    return dst;
  }

  /** Placement only ever moves what the transfer itself created: a symlink in its place is refused. */
  private async requireRegular(p: string, kind: 'file' | 'dir'): Promise<void> {
    const st = await this.fs.lstat(p);
    if (st.isSymbolicLink() || (kind === 'file' ? !st.isFile() : !st.isDirectory())) {
      throw new PlacerError('write', 'The temporary item changed unexpectedly.');
    }
  }

  private async moveInto(src: string, dst: string): Promise<void> {
    const st = await this.fs.lstat(src);
    if (st.isSymbolicLink()) throw new PlacerError('write', 'The temporary item changed unexpectedly.');
    try {
      await this.retryWin(() => this.fs.rename(src, dst));
    } catch (e) {
      if (errCode(e) !== 'EXDEV') throw e;
      await this.copyTree(src, dst);
      await this.fs.rm(src, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async copyTree(src: string, dst: string): Promise<void> {
    const st = await this.fs.lstat(src);
    if (st.isDirectory()) {
      await this.fs.mkdir(dst);
      for (const c of await this.fs.readdir(src)) await this.copyTree(path.join(src, c), path.join(dst, c));
    } else if (st.isFile()) {
      await this.fs.copyFile(src, dst, fsConstants.COPYFILE_EXCL);
    }
  }
}
