// Identity key custody (spec §3.6). The Ed25519 seed lives in SecretStorage under
// `openfile.key.<hubId>`, so each editor profile is its own device.
//
//   * generate ONLY when a store definitively reports that no key exists (never on error/timeout);
//   * timeout (5 s, via the Scheduler) -> 'pending': the engine stays offline and calls retry() on the
//     next focus / panel open;
//   * definitive SecretStorage error -> a 0600 key file in the storage dir, `keyStore:"file"` recorded
//     in state.json, and a one-time warning (takeFileWarning());
//   * never regenerate while a recorded store holds a key.

import { EventEmitter } from 'node:events';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { Identity } from './keys';
import { DEFAULT_LIMITS, type Limits } from './limits';
import { RealScheduler, type Scheduler, type TimerHandle } from './scheduler';
import type { KeyStoreKind } from './store';

/** The slice of vscode.SecretStorage we need. `get` resolves undefined for a definitive "absent". */
export interface SecretsAdapter {
  get(key: string): Promise<string | undefined>;
  store(key: string, value: string): Promise<void>;
}

/** The slice of StateStore we need (StateStore satisfies it structurally). */
export interface KeyStoreRecord {
  readonly keyStore: KeyStoreKind | null;
  setKeyStore(kind: KeyStoreKind): Promise<void>;
}

export type KeyFs = Pick<typeof fsp, 'mkdir' | 'readFile' | 'writeFile' | 'rename' | 'unlink' | 'chmod' | 'stat'>;

export type KeyState = 'ready' | 'pending' | 'failed';

export interface KeyStatus {
  state: KeyState;
  /** Present when ready. */
  identity?: Identity;
  /** Where the key lives, when ready. */
  store?: KeyStoreKind;
  /** pending: 'timeout'. failed: why. */
  reason?: 'timeout' | 'secret-error' | 'corrupt' | 'io';
  message?: string;
  /**
   * True when a recorded 'secret' store answered "absent" and a NEW identity was minted (for example the
   * OS keyring could not be decrypted). The device id changed: the engine should tell the user, because
   * everyone who pinned this device will see "New identity". Always false on a first run.
   */
  regenerated: boolean;
}

export interface KeyStoreEvents {
  'state-changed': [status: KeyStatus];
}

export interface KeyStoreOptions {
  hubId: string;
  secrets: SecretsAdapter;
  record: KeyStoreRecord;
  /** Directory for the fallback key file (the extension's globalStorage). */
  storageDir: string;
  scheduler?: Scheduler;
  fs?: KeyFs;
  limits?: Limits;
  log?: (message: string) => void;
}

type Timed<T> = { kind: 'ok'; value: T } | { kind: 'error'; error: unknown } | { kind: 'timeout' };
type FileRead = { kind: 'ok'; identity: Identity } | { kind: 'absent' } | { kind: 'corrupt' | 'io'; message: string };

export function secretKeyName(hubId: string): string {
  return `openfile.key.${hubId}`;
}

export class KeyStore extends EventEmitter<KeyStoreEvents> {
  private readonly hubId: string;
  private readonly secrets: SecretsAdapter;
  private readonly record: KeyStoreRecord;
  private readonly scheduler: Scheduler;
  private readonly fs: KeyFs;
  private readonly limits: Limits;
  private readonly log: (m: string) => void;
  private readonly keyFilePath: string;
  private readonly keyDir: string;
  private current: KeyStatus = { state: 'pending', reason: 'timeout', message: 'not loaded yet', regenerated: false };
  /** An identity minted whose store() timed out: reused by the retry so two identities never race to the store. */
  private pendingIdentity: Identity | undefined;
  private inflight: Promise<KeyStatus> | undefined;
  private everLoaded = false;
  private fileWarningPending = false;
  private tmpCounter = 0;

  constructor(opts: KeyStoreOptions) {
    super();
    this.hubId = opts.hubId;
    this.secrets = opts.secrets;
    this.record = opts.record;
    this.scheduler = opts.scheduler ?? new RealScheduler();
    this.fs = opts.fs ?? fsp;
    this.limits = opts.limits ?? DEFAULT_LIMITS;
    this.log = opts.log ?? (() => undefined);
    this.keyDir = opts.storageDir;
    this.keyFilePath = path.join(opts.storageDir, secretKeyName(opts.hubId));
  }

  get status(): KeyStatus {
    return { ...this.current };
  }

  get state(): KeyState {
    return this.current.state;
  }

  /** The identity once ready. */
  get identity(): Identity | undefined {
    return this.current.identity;
  }

  get filePath(): string {
    return this.keyFilePath;
  }

  /** True exactly once after the file fallback was taken: show the one-time warning (spec §3.6). */
  takeFileWarning(): boolean {
    const w = this.fileWarningPending;
    this.fileWarningPending = false;
    return w;
  }

  /** Load (or create) the identity. Concurrent calls share one attempt. Resolves with the new status. */
  load(): Promise<KeyStatus> {
    if (this.current.state === 'ready' && this.everLoaded) return Promise.resolve(this.status);
    if (!this.inflight) {
      this.inflight = this.resolve()
        .then((s) => this.setStatus(s))
        .finally(() => {
          this.inflight = undefined;
        });
    }
    return this.inflight;
  }

  /** Try again after 'pending' (or 'failed'); a no-op once ready. Called on window focus / panel open. */
  retry(): Promise<KeyStatus> {
    return this.load();
  }

  // ---- resolution ---------------------------------------------------------------------------

  private setStatus(s: KeyStatus): KeyStatus {
    const prev = this.current;
    const first = !this.everLoaded;
    this.current = s;
    this.everLoaded = true;
    if (first || prev.state !== s.state || prev.reason !== s.reason || prev.store !== s.store || prev.identity !== s.identity) {
      try {
        this.emit('state-changed', this.status);
      } catch (e) {
        this.log(`state-changed listener threw: ${String(e)}`);
      }
    }
    return this.status;
  }

  /** Run `fn` with the secret-store timeout; the timer is armed in the same microtask that starts `fn`. */
  private timed<T>(fn: () => Promise<T>): Promise<Timed<T>> {
    return new Promise((resolve) => {
      let timer: TimerHandle | undefined;
      Promise.resolve()
        .then(() => {
          timer = this.scheduler.timeout(this.limits.keystore.secretTimeoutMs, () => resolve({ kind: 'timeout' }));
          return fn();
        })
        .then(
          (value) => {
            timer?.cancel();
            resolve({ kind: 'ok', value });
          },
          (error: unknown) => {
            timer?.cancel();
            resolve({ kind: 'error', error });
          },
        );
    });
  }

  private async resolve(): Promise<KeyStatus> {
    const s = await this.resolveInner();
    return { regenerated: false, ...s };
  }

  private async resolveInner(): Promise<Omit<KeyStatus, 'regenerated'> & { regenerated?: boolean }> {
    const recorded = this.record.keyStore;

    // A recorded key file always wins over SecretStorage (never regenerate while a recorded store holds a key).
    if (recorded === 'file') {
      const f = await this.readKeyFile();
      if (f.kind === 'ok') return { state: 'ready', identity: f.identity, store: 'file' };
      if (f.kind !== 'absent') return { state: 'failed', reason: f.kind, message: f.message };
      // Recorded file is gone: fall through and ask SecretStorage.
    }

    const key = secretKeyName(this.hubId);
    const got = await this.timed(() => this.secrets.get(key));
    if (got.kind === 'timeout') return { state: 'pending', reason: 'timeout', message: 'SecretStorage did not answer in time' };
    if (got.kind === 'error') {
      const message = errMessage(got.error);
      if (recorded === 'secret') {
        // SecretStorage held our key before; an error is not "absent", so never mint a new identity.
        // SPEC-QUESTION: §3.6 says a definitive error falls back to a key file; but doing so after a key was
        // recorded in SecretStorage would silently change this device's identity, so we fail instead.
        return { state: 'failed', reason: 'secret-error', message };
      }
      this.log(`SecretStorage error, using key file: ${message}`);
      const pending = this.pendingIdentity;
      this.pendingIdentity = undefined;
      return this.fileFallback(pending);
    }
    if (got.value !== undefined) {
      let identity: Identity;
      try {
        identity = Identity.deserialize(got.value);
      } catch {
        // Never overwrite something we cannot parse: it may be a key from a newer version.
        return { state: 'failed', reason: 'corrupt', message: 'the stored key is not valid' };
      }
      this.pendingIdentity = undefined;
      await this.recordStore('secret');
      return { state: 'ready', identity, store: 'secret' };
    }

    // SecretStorage definitively has no key. A leftover key file (written but never recorded) still counts.
    const leftover = await this.readKeyFile();
    if (leftover.kind === 'ok') {
      this.pendingIdentity = undefined;
      await this.recordStore('file');
      return { state: 'ready', identity: leftover.identity, store: 'file' };
    }
    if (leftover.kind !== 'absent') return { state: 'failed', reason: leftover.kind, message: leftover.message };

    // A recorded 'secret' store that now reports "absent" lost our key: the new identity is flagged.
    const regenerated = recorded === 'secret';
    // Reuse an identity whose earlier store() timed out: that write may still land, and a second identity
    // would then race it for the slot (the stored one must be the one this session adopts).
    const identity = this.pendingIdentity ?? Identity.generate();
    this.pendingIdentity = identity;
    const stored = await this.timed(() => this.secrets.store(key, identity.serialize()));
    if (stored.kind === 'timeout') {
      // We cannot tell whether it was written. Keep the identity in memory (offline: state 'pending') and
      // write the SAME one again on retry; never mint a second while the first write may still land.
      return { state: 'pending', reason: 'timeout', message: 'SecretStorage did not answer in time' };
    }
    if (stored.kind === 'error') {
      this.log(`SecretStorage could not store the key, using key file: ${errMessage(stored.error)}`);
      this.pendingIdentity = undefined;
      const r = await this.fileFallback(identity);
      return { ...r, regenerated: r.state === 'ready' && regenerated };
    }
    this.pendingIdentity = undefined;
    await this.recordStore('secret');
    return { state: 'ready', identity, store: 'secret', regenerated };
  }

  private async recordStore(kind: KeyStoreKind): Promise<void> {
    if (this.record.keyStore === kind) return;
    try {
      await this.record.setKeyStore(kind);
    } catch (e) {
      // The key itself is safe; the next start finds it again (a stray key file is picked up above).
      this.log(`could not record keyStore=${kind}: ${errMessage(e)}`);
    }
  }

  private async fileFallback(generated: Identity | undefined): Promise<Omit<KeyStatus, 'regenerated'>> {
    const existing = await this.readKeyFile();
    if (existing.kind === 'ok') {
      await this.recordStore('file');
      return { state: 'ready', identity: existing.identity, store: 'file' };
    }
    if (existing.kind !== 'absent') return { state: 'failed', reason: existing.kind, message: existing.message };
    const identity = generated ?? Identity.generate();
    try {
      await this.writeKeyFile(identity);
    } catch (e) {
      return { state: 'failed', reason: 'io', message: `cannot write the key file: ${errMessage(e)}` };
    }
    await this.recordStore('file');
    this.fileWarningPending = true;
    return { state: 'ready', identity, store: 'file' };
  }

  // ---- key file -----------------------------------------------------------------------------

  private async readKeyFile(): Promise<FileRead> {
    let text: string;
    try {
      text = await this.fs.readFile(this.keyFilePath, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'absent' };
      return { kind: 'io', message: errMessage(e) };
    }
    let identity: Identity;
    try {
      identity = Identity.deserialize(text);
    } catch {
      return { kind: 'corrupt', message: 'the key file is not valid' };
    }
    if (process.platform !== 'win32') {
      try {
        const st = await this.fs.stat(this.keyFilePath);
        if ((st.mode & 0o077) !== 0) await this.fs.chmod(this.keyFilePath, 0o600);
      } catch (e) {
        this.log(`could not tighten key file permissions: ${errMessage(e)}`);
      }
    }
    return { kind: 'ok', identity };
  }

  private async writeKeyFile(identity: Identity): Promise<void> {
    const tmp = path.join(this.keyDir, `.${secretKeyName(this.hubId)}.tmp-${randomBytes(4).toString('hex')}-${this.tmpCounter++}`);
    try {
      await this.fs.mkdir(this.keyDir, { recursive: true });
      await this.fs.writeFile(tmp, identity.serialize(), { mode: 0o600, flag: 'wx' });
      await this.fs.rename(tmp, this.keyFilePath);
    } catch (e) {
      await this.fs.unlink(tmp).catch(() => undefined);
      throw e;
    }
  }
}

function errMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
