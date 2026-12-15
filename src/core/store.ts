// Persistent state (spec §3.5): `<globalStorage>/state.json`, owned by the leader's engine alone
// (single writer). Written atomically (temp file in the same directory, then rename) and strictly
// serialized so two renames never race. Validated on load: a file that cannot be used is backed up
// as `state.json.corrupt-<ts>` and the store starts fresh (with a warning for the UI).

import { constants as fsConstants } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { isDeviceId } from './keys';
import { MAX_PINNED, type PinnedDevice } from './identity';
import { DEFAULT_LIMITS, type Limits } from './limits';
import { isSafeNonNegInt, sanitizeDisplayText } from './paths';
import { RealScheduler, type Scheduler } from './scheduler';

export const STATE_FILE = 'state.json';
export const STATE_VERSION = 1;
// SPEC-QUESTION: the spec does not bound the number of pinned devices; identity.ts caps at MAX_PINNED (1000)
// to bound the file size (most recently seen win).
export { MAX_PINNED };
const MAX_HISTORY_NAMES = 5;
const MAX_HISTORY_PATHS = 20;
const MAX_PATH_CHARS = 4096;

export type KeyStoreKind = 'secret' | 'file';

export type HistoryStatus = 'completed' | 'failed' | 'cancelled' | 'declined';

/**
 * One row of "Recent" (last 20 transfers, newest first). Received entries carry the absolute paths of
 * the delivered top-level items so Reveal can be looked up by history id (spec §8, §9).
 */
// SPEC-QUESTION: the spec lists "history" in state.json without a schema; these fields are our choice.
export interface HistoryEntry {
  id: string;
  direction: 'sent' | 'received';
  /** Wall-clock ms when the transfer finished. */
  at: number;
  peerId: string;
  peerName: string;
  peerHost: string;
  items: number;
  bytes: number;
  /** First few top-level names (display only). */
  names: string[];
  status: HistoryStatus;
  /** Short failure/skip text, if any. */
  detail?: string;
  /** Received only: absolute paths of delivered top-level items. */
  paths?: string[];
}

export interface PersistedState {
  v: 1;
  /** Display name, or null while the user has not picked one yet. */
  name: string | null;
  firstRunShown: boolean;
  /** Which store holds the identity key, once one exists (spec §3.6). */
  keyStore: KeyStoreKind | null;
  pinned: PinnedDevice[];
  history: HistoryEntry[];
}

export type StoreFs = Pick<typeof fsp, 'mkdir' | 'readFile' | 'writeFile' | 'rename' | 'unlink' | 'copyFile'>;
/** Read-only directory/stat access (orphan-temp cleanup, size check); defaults to the real fs. */
export type StoreStatFs = Pick<typeof fsp, 'readdir' | 'stat'>;

/** state.json larger than this is treated as corrupt (a real one is a few KB). */
export const MAX_STATE_BYTES = 4 * 1024 * 1024;
/** Orphaned `state.json.tmp-*` files (a killed writer) older than this are deleted on load. */
export const ORPHAN_TMP_MS = 60_000;
/** Windows only: rename retries on EPERM/EBUSY/EACCES (antivirus / indexers hold the file briefly). */
const RENAME_RETRY_DELAYS_MS = [100, 300, 900] as const;

export type LoadStatus = 'created' | 'ok' | 'repaired' | 'recovered';

export interface LoadResult {
  /**
   * created: no file yet. ok: loaded as is. repaired: loaded after dropping invalid entries (the original
   * is kept as a backup). recovered: the file was unusable, backed up, and the store started fresh.
   */
  status: LoadStatus;
  backupPath?: string;
  /** Human-readable problems, for logs and the one-time warning. */
  warnings: string[];
}

export class StoreError extends Error {
  readonly code: 'io' | 'invalid';
  constructor(code: 'io' | 'invalid', message: string) {
    super(message);
    this.name = 'StoreError';
    this.code = code;
  }
}

export interface StateStoreOptions {
  /** Directory holding state.json (the extension's globalStorage). Created if missing. */
  dir: string;
  fs?: StoreFs;
  statFs?: StoreStatFs;
  /** Wall clock for backup names and orphan-temp age. */
  now?: () => number;
  /** Timer source for Windows rename retries (the only timer here, and only while a retry waits). */
  scheduler?: Scheduler;
  platform?: NodeJS.Platform;
  limits?: Limits;
  log?: (message: string) => void;
}

export function emptyState(): PersistedState {
  return { v: STATE_VERSION, name: null, firstRunShown: false, keyStore: null, pinned: [], history: [] };
}

// ---------------------------------------------------------------------------------------------
// Validation (tolerant per entry, strict at the root)
// ---------------------------------------------------------------------------------------------

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function cleanText(v: unknown, max: number): string | undefined {
  if (typeof v !== 'string') return undefined;
  const s = sanitizeDisplayText(v, max);
  return s === '' ? undefined : s;
}

export function validatePinned(v: unknown, limits: Limits = DEFAULT_LIMITS): PinnedDevice | undefined {
  if (!isObj(v) || !isDeviceId(v.id)) return undefined;
  const name = cleanText(v.name, limits.text.nameMaxChars);
  const host = cleanText(v.host, limits.text.hostMaxChars);
  const editor = cleanText(v.editor, limits.text.editorMaxChars);
  if (!name || !host || !editor) return undefined;
  if (!isSafeNonNegInt(v.firstSeen) || !isSafeNonNegInt(v.lastSeen)) return undefined;
  return { id: v.id, name, host, editor, firstSeen: v.firstSeen, lastSeen: v.lastSeen };
}

export function validateHistoryEntry(v: unknown, limits: Limits = DEFAULT_LIMITS): HistoryEntry | undefined {
  if (!isObj(v)) return undefined;
  if (typeof v.id !== 'string' || !/^[0-9a-zA-Z_-]{1,64}$/.test(v.id)) return undefined;
  if (v.direction !== 'sent' && v.direction !== 'received') return undefined;
  if (!isSafeNonNegInt(v.at) || !isSafeNonNegInt(v.items) || !isSafeNonNegInt(v.bytes)) return undefined;
  if (v.status !== 'completed' && v.status !== 'failed' && v.status !== 'cancelled' && v.status !== 'declined') return undefined;
  if (typeof v.peerId !== 'string' || (v.peerId !== '' && !isDeviceId(v.peerId))) return undefined;
  const peerName = cleanText(v.peerName, limits.text.nameMaxChars);
  const peerHost = cleanText(v.peerHost, limits.text.hostMaxChars) ?? '';
  if (!peerName) return undefined;
  if (!Array.isArray(v.names)) return undefined;
  const names: string[] = [];
  for (const n of v.names.slice(0, MAX_HISTORY_NAMES)) {
    const t = cleanText(n, limits.text.displayMaxChars);
    if (t) names.push(t);
  }
  const out: HistoryEntry = {
    id: v.id,
    direction: v.direction,
    at: v.at,
    peerId: v.peerId,
    peerName,
    peerHost,
    items: v.items,
    bytes: v.bytes,
    names,
    status: v.status,
  };
  if (v.detail !== undefined) {
    const d = cleanText(v.detail, limits.text.displayMaxChars);
    if (d) out.detail = d;
  }
  if (v.paths !== undefined) {
    if (!Array.isArray(v.paths)) return undefined;
    const paths = v.paths
      .slice(0, MAX_HISTORY_PATHS)
      .filter((p): p is string => typeof p === 'string' && p.length > 0 && p.length <= MAX_PATH_CHARS && !p.includes('\0'));
    out.paths = paths;
  }
  return out;
}

export interface Validated {
  state: PersistedState;
  warnings: string[];
}

/** Returns undefined when the root is unusable (not an object, or an unknown schema version). */
export function validateState(root: unknown, limits: Limits = DEFAULT_LIMITS): Validated | undefined {
  if (!isObj(root) || root.v !== STATE_VERSION) return undefined;
  const warnings: string[] = [];
  const state = emptyState();

  if (root.name === null || root.name === undefined) state.name = null;
  else {
    const n = cleanText(root.name, limits.text.nameMaxChars);
    if (n) state.name = n;
    else warnings.push('invalid name dropped');
  }

  if (typeof root.firstRunShown === 'boolean') state.firstRunShown = root.firstRunShown;
  else if (root.firstRunShown !== undefined) warnings.push('invalid firstRunShown dropped');

  if (root.keyStore === 'secret' || root.keyStore === 'file') state.keyStore = root.keyStore;
  else if (root.keyStore !== null && root.keyStore !== undefined) warnings.push('invalid keyStore dropped');

  if (Array.isArray(root.pinned)) {
    const seen = new Set<string>();
    let dropped = 0;
    for (const e of root.pinned) {
      const p = validatePinned(e, limits);
      if (!p || seen.has(p.id)) {
        dropped++;
        continue;
      }
      seen.add(p.id);
      state.pinned.push(p);
    }
    if (state.pinned.length > MAX_PINNED) {
      state.pinned.sort((a, b) => b.lastSeen - a.lastSeen);
      dropped += state.pinned.length - MAX_PINNED;
      state.pinned.length = MAX_PINNED;
    }
    if (dropped) warnings.push(`${dropped} invalid pinned device(s) dropped`);
  } else if (root.pinned !== undefined) warnings.push('invalid pinned list dropped');

  if (Array.isArray(root.history)) {
    const seen = new Set<string>();
    let dropped = 0;
    for (const e of root.history) {
      const h = validateHistoryEntry(e, limits);
      if (!h || seen.has(h.id)) {
        dropped++;
        continue;
      }
      seen.add(h.id);
      state.history.push(h);
    }
    if (state.history.length > limits.ui.historyEntries) {
      // Over the cap is not corruption: keep the newest entries silently.
      state.history.length = limits.ui.historyEntries;
    }
    if (dropped) warnings.push(`${dropped} invalid history entr${dropped === 1 ? 'y' : 'ies'} dropped`);
  } else if (root.history !== undefined) warnings.push('invalid history dropped');

  return { state, warnings };
}

// ---------------------------------------------------------------------------------------------
// StateStore
// ---------------------------------------------------------------------------------------------

export class StateStore {
  readonly filePath: string;
  private readonly dir: string;
  private readonly fs: StoreFs;
  private readonly statFs: StoreStatFs;
  private readonly now: () => number;
  private readonly scheduler: Scheduler;
  private readonly platform: NodeJS.Platform;
  private readonly limits: Limits;
  private readonly log: (m: string) => void;
  private state: PersistedState = emptyState();
  private loaded = false;
  private dirty = false;
  private saving: Promise<void> | undefined;
  private tmpCounter = 0;

  constructor(opts: StateStoreOptions) {
    this.dir = opts.dir;
    this.filePath = path.join(opts.dir, STATE_FILE);
    this.fs = opts.fs ?? fsp;
    this.statFs = opts.statFs ?? fsp;
    this.now = opts.now ?? ((): number => Date.now());
    this.scheduler = opts.scheduler ?? new RealScheduler();
    this.platform = opts.platform ?? process.platform;
    this.limits = opts.limits ?? DEFAULT_LIMITS;
    this.log = opts.log ?? (() => undefined);
  }

  // ---- load ---------------------------------------------------------------------------------

  /** Read and validate state.json. Never throws for a bad file (it is backed up); throws StoreError('io') for I/O failures. */
  async load(): Promise<LoadResult> {
    try {
      await this.fs.mkdir(this.dir, { recursive: true });
    } catch (e) {
      throw new StoreError('io', `cannot create ${this.dir}: ${String(e)}`);
    }
    await this.cleanOrphanTemps();
    let text: string;
    try {
      const size = (await this.statFs.stat(this.filePath)).size;
      if (size > MAX_STATE_BYTES) return this.recover(`state.json is ${size} bytes (limit ${MAX_STATE_BYTES})`);
      text = await this.fs.readFile(this.filePath, 'utf8');
      if (text.length > MAX_STATE_BYTES) return this.recover('state.json is too large');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
        this.state = emptyState();
        this.loaded = true;
        return { status: 'created', warnings: [] };
      }
      // Anything else (EACCES, EISDIR, ...) must not be papered over: a later save would clobber the file.
      throw new StoreError('io', `cannot read ${this.filePath}: ${String(e)}`);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return this.recover('state.json is not valid JSON');
    }
    const v = validateState(parsed, this.limits);
    if (!v) return this.recover(isObj(parsed) && typeof parsed.v === 'number' ? `unsupported state version ${parsed.v}` : 'state.json has an unexpected shape');
    this.state = v.state;
    this.loaded = true;
    if (v.warnings.length === 0) return { status: 'ok', warnings: [] };
    const backupPath = await this.backup(false);
    for (const w of v.warnings) this.log(`state.json: ${w}`);
    return { status: 'repaired', backupPath, warnings: v.warnings };
  }

  /** Best effort: remove `state.json.tmp-*` files left by a writer that was killed mid-write. */
  private async cleanOrphanTemps(): Promise<void> {
    try {
      const names = await this.statFs.readdir(this.dir);
      const now = this.now();
      for (const n of names) {
        if (!n.startsWith(`${STATE_FILE}.tmp-`)) continue;
        const p = path.join(this.dir, n);
        try {
          const st = await this.statFs.stat(p);
          if (st.isFile() && now - st.mtimeMs > ORPHAN_TMP_MS) await this.fs.unlink(p);
        } catch {
          /* raced with another cleanup or in use: leave it */
        }
      }
    } catch (e) {
      this.log(`could not scan for orphaned temp files: ${String(e)}`);
    }
  }

  private async recover(reason: string): Promise<LoadResult> {
    const backupPath = await this.backup(true);
    this.state = emptyState();
    this.loaded = true;
    this.log(`state.json unusable (${reason}); starting fresh${backupPath ? `, backup at ${backupPath}` : ''}`);
    return {
      status: 'recovered',
      backupPath,
      warnings: [`OpenFile's saved settings were unreadable (${reason}) and were reset.`],
    };
  }

  /** Keep the original: rename when the file is being abandoned, copy when we keep using a repaired version. */
  private async backup(move: boolean): Promise<string | undefined> {
    for (let n = 0; n < 5; n++) {
      const p = `${this.filePath}.corrupt-${this.now()}${n ? `-${n}` : ''}`;
      try {
        // copyFile with EXCL so an earlier backup is never overwritten (rename would clobber it).
        await this.fs.copyFile(this.filePath, p, fsConstants.COPYFILE_EXCL);
        if (move) await this.abandonOriginal(p);
        return p;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EEXIST') continue;
        this.log(`could not back up state.json: ${String(e)}`);
        return undefined;
      }
    }
    return undefined;
  }

  /**
   * Remove state.json once its backup copy exists. On Windows an unlinked file stays "delete pending" while anything (an
   * antivirus scan of the copy we just made, an indexer) still has it open, and the next save's rename onto that name is
   * refused until then. Renaming the original onto its own backup copy (same bytes, a name we just reserved) frees the name at
   * once; if that fails, fall back to the unlink.
   */
  private async abandonOriginal(backupPath: string): Promise<void> {
    if (this.platform === 'win32') {
      try {
        await this.fs.rename(this.filePath, backupPath);
        return;
      } catch {
        /* fall back to unlink */
      }
    }
    await this.fs.unlink(this.filePath);
  }

  // ---- read access --------------------------------------------------------------------------

  /** Deep copy of the current state. */
  get(): PersistedState {
    this.ensureLoaded();
    return structuredClone(this.state);
  }
  get name(): string | null {
    this.ensureLoaded();
    return this.state.name;
  }
  get firstRunShown(): boolean {
    this.ensureLoaded();
    return this.state.firstRunShown;
  }
  get keyStore(): KeyStoreKind | null {
    this.ensureLoaded();
    return this.state.keyStore;
  }
  get pinned(): PinnedDevice[] {
    this.ensureLoaded();
    return structuredClone(this.state.pinned);
  }
  get history(): HistoryEntry[] {
    this.ensureLoaded();
    return structuredClone(this.state.history);
  }
  getHistoryEntry(id: string): HistoryEntry | undefined {
    this.ensureLoaded();
    const h = this.state.history.find((e) => e.id === id);
    return h ? structuredClone(h) : undefined;
  }

  // ---- mutations (each resolves once the state including it is on disk) ----------------------
  // The returned promise rejects with StoreError('io') if the write failed; the change stays in memory
  // and is retried by the next mutation. Callers must await or catch it.

  setName(name: string | null): Promise<void> {
    this.ensureLoaded();
    if (name === null) this.state.name = null;
    else {
      const n = cleanText(name, this.limits.text.nameMaxChars);
      if (!n) return Promise.reject(new StoreError('invalid', 'name is empty after sanitizing'));
      this.state.name = n;
    }
    return this.save();
  }

  setFirstRunShown(shown = true): Promise<void> {
    this.ensureLoaded();
    this.state.firstRunShown = shown;
    return this.save();
  }

  setKeyStore(kind: KeyStoreKind | null): Promise<void> {
    this.ensureLoaded();
    this.state.keyStore = kind;
    return this.save();
  }

  /** Replace the pinned list (invalid entries and duplicates are rejected, not dropped silently). */
  setPinned(list: readonly PinnedDevice[]): Promise<void> {
    this.ensureLoaded();
    const out: PinnedDevice[] = [];
    const seen = new Set<string>();
    for (const e of list) {
      const p = validatePinned(e, this.limits);
      if (!p) return Promise.reject(new StoreError('invalid', 'invalid pinned device'));
      if (seen.has(p.id)) return Promise.reject(new StoreError('invalid', 'duplicate pinned device'));
      seen.add(p.id);
      out.push(p);
    }
    if (out.length > MAX_PINNED) {
      out.sort((a, b) => b.lastSeen - a.lastSeen);
      out.length = MAX_PINNED;
    }
    this.state.pinned = out;
    return this.save();
  }

  /** Add as the newest history row (replacing one with the same id); keeps at most 20, newest first. */
  addHistory(entry: HistoryEntry): Promise<void> {
    this.ensureLoaded();
    const h = validateHistoryEntry(entry, this.limits);
    if (!h) return Promise.reject(new StoreError('invalid', 'invalid history entry'));
    this.state.history = [h, ...this.state.history.filter((e) => e.id !== h.id)].slice(0, this.limits.ui.historyEntries);
    return this.save();
  }

  clearHistory(): Promise<void> {
    this.ensureLoaded();
    this.state.history = [];
    return this.save();
  }

  /**
   * Resolves when the latest state is on disk. If an earlier write failed (state still dirty) this
   * retries once now, and rejects with StoreError('io') if the latest state still cannot be written.
   */
  flush(): Promise<void> {
    if (this.saving) return this.saving;
    if (this.dirty) return this.save();
    return Promise.resolve();
  }

  // ---- writing ------------------------------------------------------------------------------

  private ensureLoaded(): void {
    if (!this.loaded) throw new Error('StateStore.load() must complete before use');
  }

  private save(): Promise<void> {
    this.dirty = true;
    this.saving ??= this.drain();
    return this.saving;
  }

  /**
   * One writer at a time: write the latest state, repeat while mutations arrived meanwhile. `saving` is
   * cleared by the `finally`, which runs synchronously right after the last dirty check (and on the error
   * path), so a mutation can never be handed a drain that has already decided it is finished.
   */
  private async drain(): Promise<void> {
    try {
      while (this.dirty) {
        this.dirty = false;
        try {
          await this.writeAtomic(JSON.stringify(this.state, null, 2) + '\n');
        } catch (e) {
          this.dirty = true; // keep the change; the next mutation or flush() retries
          throw e instanceof StoreError ? e : new StoreError('io', `cannot write ${this.filePath}: ${String(e)}`);
        }
      }
    } finally {
      this.saving = undefined;
    }
  }

  private async renameWithRetry(from: string, to: string): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        await this.fs.rename(from, to);
        return;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        const transient = code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
        if (this.platform !== 'win32' || !transient || attempt >= RENAME_RETRY_DELAYS_MS.length) throw e;
        await new Promise<void>((resolve) => this.scheduler.timeout(RENAME_RETRY_DELAYS_MS[attempt]!, resolve));
      }
    }
  }

  private async writeAtomic(text: string): Promise<void> {
    const tmp = path.join(this.dir, `${STATE_FILE}.tmp-${process.pid}-${randomBytes(4).toString('hex')}-${this.tmpCounter++}`);
    try {
      await this.fs.mkdir(this.dir, { recursive: true });
      await this.fs.writeFile(tmp, text, { mode: 0o600, flag: 'wx' });
      await this.renameWithRetry(tmp, this.filePath);
    } catch (e) {
      await this.fs.unlink(tmp).catch(() => undefined);
      throw e;
    }
  }
}
