// The election lock (spec §3.2 step 3): <dir>/of-<hubId>.lock, created with open('wx') and holding
// `pid\nnonce\n`. Stale = the holder's pid is dead, or the file is older than lockStaleMs.
//
// Breaking a stale lock is ATOMIC with respect to other breakers and to acquirers: a contender that finds
// the lock stale first takes the break gate (<lock>.break, created with open('wx')). Only the gate holder may
// remove the lock, and it re-validates (same inode AND still stale) right before unlinking, so a fresh lock
// that another contender created in the meantime is never deleted. Everybody else backs off.

import { randomBytes } from 'node:crypto';
import fsp from 'node:fs/promises';
import type { Limits } from '../core/limits';
import type { Scheduler } from '../core/scheduler';

/** The slice of fs/promises the lock needs. */
export interface LockFs {
  open(p: string, flags: string, mode?: number): Promise<{ writeFile(d: string): Promise<void>; close(): Promise<void> }>;
  readFile(p: string, enc: 'utf8'): Promise<string>;
  stat(p: string): Promise<{ mtimeMs: number; ino: number }>;
  lstat(p: string): Promise<{ dev: number; ino: number; isSocket(): boolean }>;
  unlink(p: string): Promise<void>;
  /** Optional: used on Windows to free a stale lock's name at once (see acquireLock). */
  rename?(from: string, to: string): Promise<void>;
}

export const defaultLockFs = (): LockFs => fsp as unknown as LockFs;

export type LockResult = { kind: 'held'; nonce: string } | { kind: 'busy' } | { kind: 'failed'; why: string };

export interface LockContext {
  fs: LockFs;
  scheduler: Scheduler;
  limits: Limits;
  pidAlive: (pid: number) => boolean;
  log?: (msg: string) => void;
  /** Defaults to this process's platform; tests set it. */
  platform?: NodeJS.Platform;
}

/** A break gate older than this belongs to a contender that died mid-break. */
const GATE_STALE_MS = 5_000;

const code = (e: unknown): string | undefined => (e as NodeJS.ErrnoException | undefined)?.code;

/**
 * A file another process is creating, deleting or has just deleted can fail with EPERM / EACCES / EBUSY on Windows (the file is
 * "delete pending" until the last handle closes), where POSIX would say EEXIST or ENOENT. That is a contender in the middle of
 * its own step: the lock is busy, not broken.
 */
function transientOnWindows(e: unknown, ctx: LockContext): boolean {
  const c = code(e);
  return (ctx.platform ?? process.platform) === 'win32' && (c === 'EPERM' || c === 'EACCES' || c === 'EBUSY');
}

export function defaultPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return code(e) === 'EPERM';
  }
}

function parsePid(text: string): number | undefined {
  const first = text.split('\n', 1)[0] ?? '';
  return /^\d{1,10}$/.test(first) ? Number(first) : undefined;
}

function isStale(ctx: LockContext, pid: number | undefined, mtimeMs: number): { stale: boolean; age: number } {
  const age = ctx.scheduler.now() - mtimeMs;
  const dead = pid !== undefined && !ctx.pidAlive(pid);
  return { stale: dead || age > ctx.limits.ipc.lockStaleMs, age };
}

/**
 * Remove the stale lock. On Windows, unlink only marks a file delete-pending while anything (a scanner, another contender's read)
 * still has it open, and the name is not free until then: the create that follows would fail with EPERM. Renaming it aside frees
 * the name at once, and the renamed file can then be deleted whenever its last handle closes.
 */
async function removeStale(lockPath: string, nonce: string, ctx: LockContext): Promise<void> {
  const rename = ctx.fs.rename;
  if ((ctx.platform ?? process.platform) !== 'win32' || !rename) {
    await ctx.fs.unlink(lockPath);
    return;
  }
  const aside = `${lockPath}.stale-${nonce}`;
  await rename.call(ctx.fs, lockPath, aside);
  try {
    await ctx.fs.unlink(aside);
  } catch {
    // still held open by someone: it is only a stale file under another name now
  }
}

export async function acquireLock(lockPath: string, ctx: LockContext): Promise<LockResult> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const nonce = randomBytes(8).toString('hex');
    try {
      const fh = await ctx.fs.open(lockPath, 'wx', 0o600);
      try {
        await fh.writeFile(`${process.pid}\n${nonce}\n`);
      } finally {
        await fh.close();
      }
      return { kind: 'held', nonce };
    } catch (e) {
      if (transientOnWindows(e, ctx)) return { kind: 'busy' };
      if (code(e) !== 'EEXIST') return { kind: 'failed', why: code(e) ?? String(e) };
    }
    // EEXIST: is the holder dead, or has it been holding for too long?
    let pid: number | undefined;
    let ino0 = -1;
    try {
      const st = await ctx.fs.stat(lockPath);
      ino0 = st.ino;
      pid = parsePid(await ctx.fs.readFile(lockPath, 'utf8'));
      if (!isStale(ctx, pid, st.mtimeMs).stale) return { kind: 'busy' };
    } catch (e) {
      if (code(e) === 'ENOENT') continue; // released in between: try again at once
      if (transientOnWindows(e, ctx)) return { kind: 'busy' };
      return { kind: 'failed', why: code(e) ?? String(e) };
    }
    // Looks stale. Only the holder of the break gate may remove it.
    const gate = `${lockPath}.break`;
    try {
      const gfh = await ctx.fs.open(gate, 'wx', 0o600);
      await gfh.close();
    } catch (e) {
      if (transientOnWindows(e, ctx)) return { kind: 'busy' };
      if (code(e) !== 'EEXIST') return { kind: 'failed', why: code(e) ?? String(e) };
      // somebody else is breaking it (or crashed doing so: an old gate is removed)
      try {
        const g = await ctx.fs.stat(gate);
        if (ctx.scheduler.now() - g.mtimeMs > GATE_STALE_MS) await ctx.fs.unlink(gate);
      } catch {
        // gone already
      }
      return { kind: 'busy' };
    }
    let broke = false;
    try {
      const st = await ctx.fs.stat(lockPath);
      const cur = parsePid(await ctx.fs.readFile(lockPath, 'utf8'));
      const v = isStale(ctx, cur, st.mtimeMs);
      if (st.ino === ino0 && v.stale) {
        await removeStale(lockPath, nonce, ctx);
        broke = true;
        ctx.log?.(`removed stale lock (pid ${cur ?? '?'}, age ${Math.round(v.age)} ms)`);
      } else {
        return { kind: 'busy' }; // replaced by a live holder's fresh lock
      }
    } catch (e) {
      if (code(e) !== 'ENOENT') return transientOnWindows(e, ctx) ? { kind: 'busy' } : { kind: 'failed', why: code(e) ?? String(e) };
      broke = true; // already gone: retry the create
    } finally {
      try {
        await ctx.fs.unlink(gate);
      } catch {
        // already gone
      }
    }
    if (!broke) return { kind: 'busy' };
  }
  return { kind: 'busy' };
}

/** Remove the lock only if it still carries our nonce. */
export async function releaseLock(lockPath: string, nonce: string, fs: LockFs): Promise<void> {
  try {
    const text = await fs.readFile(lockPath, 'utf8');
    if (text.includes(nonce)) await fs.unlink(lockPath);
  } catch {
    // already gone
  }
}
