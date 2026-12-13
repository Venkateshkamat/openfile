// ipc.token (spec §3.3): 32 random bytes in <globalStorage>/ipc.token, mode 0600. The token is
// only ever used as an HMAC key; it never travels over the socket.
//
// Creation: mkdir -p, open 'wx' (0600), write; on EEXIST read the existing file and validate it.
// Because another process may have created the file an instant ago but not written it yet, a short
// (empty/partial) file is re-read a bounded number of times; a short file older than the stale
// age is a crash artifact and is replaced.

import { randomBytes } from 'node:crypto';
import nodeFs from 'node:fs';
import path from 'node:path';
import { RealScheduler, type Scheduler } from '../core/scheduler';

// SPEC-QUESTION: the spec only says "EEXIST -> read existing, validate 32 bytes". Additions, all conservative:
// a just-created (empty/partial) file is re-read for a bounded time; a short file older than 10 s is treated as
// a crash artifact and replaced; on POSIX a token that is a symlink, owned by someone else, or readable by
// group/others is rejected (it may already be known), never silently used.
export const TOKEN_BYTES = 32;
export const TOKEN_FILE = 'ipc.token';

export class TokenError extends Error {
  readonly code: 'invalid' | 'insecure' | 'io';
  constructor(code: 'invalid' | 'insecure' | 'io', message: string) {
    super(message);
    this.name = 'TokenError';
    this.code = code;
  }
}

export interface TokenFs {
  mkdir(p: string, opts: { recursive: true }): Promise<unknown>;
  open(p: string, flags: string, mode: number): Promise<{ writeFile(b: Buffer): Promise<void>; close(): Promise<void> }>;
  readFile(p: string): Promise<Buffer>;
  lstat(p: string): Promise<{ isFile(): boolean; isSymbolicLink(): boolean; size: number; mode: number; uid: number; mtimeMs: number }>;
  unlink(p: string): Promise<void>;
}

export interface TokenOptions {
  fs?: TokenFs;
  scheduler?: Scheduler;
  /** Defaults to process.platform / process.getuid. */
  platform?: NodeJS.Platform;
  getuid?: () => number | undefined;
  /** Re-reads of a not-yet-complete token file, and the delay between them. */
  partialRetries?: number;
  partialDelayMs?: number;
  /** A short token file older than this is replaced. */
  staleMs?: number;
  tokenBytes?: () => Buffer;
}

function defaultFs(): TokenFs {
  return nodeFs.promises as unknown as TokenFs;
}

const code = (e: unknown): string | undefined => (e as NodeJS.ErrnoException | undefined)?.code;

/** Load the token, creating it if absent. Safe to call concurrently from many processes. */
export async function loadOrCreateToken(globalStoragePath: string, opts: TokenOptions = {}): Promise<Buffer> {
  const fs = opts.fs ?? defaultFs();
  const scheduler = opts.scheduler ?? new RealScheduler();
  const platform = opts.platform ?? process.platform;
  const getuid = opts.getuid ?? (() => (typeof process.getuid === 'function' ? process.getuid() : undefined));
  const retries = opts.partialRetries ?? 20;
  const delay = opts.partialDelayMs ?? 25;
  const staleMs = opts.staleMs ?? 10_000;
  const file = path.join(globalStoragePath, TOKEN_FILE);

  const sleep = (ms: number): Promise<void> => new Promise((res) => void scheduler.timeout(ms, res));

  try {
    await fs.mkdir(globalStoragePath, { recursive: true });
  } catch (e) {
    throw new TokenError('io', `cannot create ${globalStoragePath}: ${code(e) ?? String(e)}`);
  }

  for (let attempt = 0; attempt < 3; attempt++) {
    // 1. try to create
    let created = false;
    try {
      const h = await fs.open(file, 'wx', 0o600);
      try {
        await h.writeFile((opts.tokenBytes ?? (() => randomBytes(TOKEN_BYTES)))());
      } finally {
        await h.close();
      }
      created = true;
    } catch (e) {
      if (code(e) !== 'EEXIST') throw new TokenError('io', `cannot create ${file}: ${code(e) ?? String(e)}`);
    }

    // 2. read back (also validates what we just wrote)
    for (let i = 0; i <= retries; i++) {
      let st;
      try {
        st = await fs.lstat(file);
      } catch (e) {
        if (code(e) === 'ENOENT') break; // removed under us: create again
        throw new TokenError('io', `cannot stat ${file}: ${code(e) ?? String(e)}`);
      }
      if (st.isSymbolicLink() || !st.isFile()) throw new TokenError('invalid', `${file} is not a regular file`);
      if (platform !== 'win32') {
        const uid = getuid();
        if (uid !== undefined && st.uid !== uid) throw new TokenError('insecure', `${file} is owned by another user`);
        if ((st.mode & 0o077) !== 0) throw new TokenError('insecure', `${file} is accessible by other users`);
      }
      if (st.size > TOKEN_BYTES) throw new TokenError('invalid', `${file} is not ${TOKEN_BYTES} bytes`);

      let buf: Buffer;
      try {
        buf = await fs.readFile(file);
      } catch (e) {
        if (code(e) === 'ENOENT') break;
        throw new TokenError('io', `cannot read ${file}: ${code(e) ?? String(e)}`);
      }
      if (buf.length === TOKEN_BYTES) return buf;
      if (buf.length > TOKEN_BYTES) throw new TokenError('invalid', `${file} is not ${TOKEN_BYTES} bytes`);

      // Short: the creator may still be writing. Wait a bounded time, then treat an old one as a
      // crash artifact (`created` can only be false here; our own write completed).
      if (i < retries) {
        await sleep(delay);
        continue;
      }
      if (!created && scheduler.now() - st.mtimeMs > staleMs) {
        // Re-check that it is still the same short file right before removing it.
        try {
          const again = await fs.lstat(file);
          if (again.mtimeMs === st.mtimeMs && again.size < TOKEN_BYTES) await fs.unlink(file);
        } catch (e) {
          if (code(e) !== 'ENOENT') throw new TokenError('io', `cannot replace ${file}: ${code(e) ?? String(e)}`);
        }
        break; // outer loop: create again
      }
      throw new TokenError('invalid', `${file} is incomplete (${buf.length} bytes)`);
    }
  }
  throw new TokenError('invalid', `could not establish ${file}`);
}
