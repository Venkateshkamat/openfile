// Platform helpers (spec §1 computer name, §6 own IPs, §7 Downloads / saveLocation / marking). Every
// side effect (env, os, fs, child processes) is injected through PlatformDeps; nothing is spawned or
// read at import time.

import { execFile } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import nodePath from 'node:path';
import { listEligibleInterfaces, type NetworkInterfacesLike } from './discovery';
import { DEFAULT_LIMITS, type Limits } from './limits';
import { sanitizeDisplayText } from './paths';
import { RealScheduler, type Scheduler, type TimerHandle } from './scheduler';

export interface ExecOptions {
  timeoutMs: number;
}
export interface ExecResult {
  stdout: string;
  stderr?: string;
}
/** Run `file args...` without a shell. Rejects on a non-zero exit, a spawn error or a timeout. */
export type ExecFn = (file: string, args: readonly string[], opts: ExecOptions) => Promise<ExecResult>;

export type PlatformFs = Pick<typeof fsp, 'readFile' | 'writeFile' | 'statfs'>;

export interface PlatformDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homedir?: () => string;
  hostname?: () => string;
  networkInterfaces?: () => NetworkInterfacesLike;
  fs?: PlatformFs;
  exec?: ExecFn;
  /** Timer source for the default exec's hard timeout (defaults to a RealScheduler, created per call). */
  scheduler?: Scheduler;
  /** Wall clock in ms (quarantine timestamp). */
  now?: () => number;
  limits?: Limits;
  log?: (message: string) => void;
}

/**
 * Real exec. It always settles by `timeoutMs`: execFile's own timeout kills with SIGKILL (SIGTERM can be
 * ignored by a child), and an independent timer from the scheduler rejects and kills even if the child
 * never reports an exit. The timer exists only while a child is running.
 */
export function createExec(scheduler?: Scheduler): ExecFn {
  return (file, args, opts) =>
    new Promise((resolve, reject) => {
      let settled = false;
      let timer: TimerHandle | undefined;
      let child: ReturnType<typeof execFile> | undefined;
      /** Kill the child for good and stop waiting on it: SIGKILL cannot be ignored, and closing our ends of its pipes
       * means a grandchild that keeps stdout open cannot hold the `close` event (and with it any callback) hostage. */
      const reap = (): void => {
        try {
          child?.kill('SIGKILL');
        } catch {
          /* already gone */
        }
        child?.stdout?.destroy();
        child?.stderr?.destroy();
        child?.stdin?.destroy();
      };
      const finish = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        timer?.cancel();
        fn();
      };
      // The timer is armed BEFORE the spawn, so nothing about the child (a slow fork, a stuck exit) can delay the deadline.
      timer = (scheduler ?? new RealScheduler()).timeout(opts.timeoutMs, () =>
        finish(() => {
          reap();
          reject(new Error(`${file} did not finish within ${opts.timeoutMs} ms`));
        }),
      );
      try {
        child = execFile(
          file,
          [...args],
          { timeout: opts.timeoutMs, killSignal: 'SIGKILL', windowsHide: true, maxBuffer: 1024 * 1024 },
          (err, stdout, stderr) => finish(() => (err ? reject(err) : resolve({ stdout: String(stdout), stderr: String(stderr) }))),
        );
        if (settled) reap();
      } catch (e) {
        finish(() => reject(e));
      }
    });
}

export const defaultExec: ExecFn = (file, args, opts) => createExec()(file, args, opts);

interface Resolved {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  homedir: () => string;
  hostname: () => string;
  nics: () => NetworkInterfacesLike;
  fs: PlatformFs;
  exec: ExecFn;
  now: () => number;
  limits: Limits;
  log: (m: string) => void;
}

function resolveDeps(d: PlatformDeps): Resolved {
  return {
    platform: d.platform ?? process.platform,
    env: d.env ?? process.env,
    homedir: d.homedir ?? (() => os.homedir()),
    hostname: d.hostname ?? (() => os.hostname()),
    nics: d.networkInterfaces ?? ((): NetworkInterfacesLike => os.networkInterfaces() as NetworkInterfacesLike),
    fs: d.fs ?? fsp,
    exec: d.exec ?? createExec(d.scheduler),
    now: d.now ?? ((): number => Date.now()),
    limits: d.limits ?? DEFAULT_LIMITS,
    log: d.log ?? (() => undefined),
  };
}

/** Path flavour for the target platform, so Windows logic can be tested on any host. */
function pathFor(platform: NodeJS.Platform): typeof nodePath.posix {
  return platform === 'win32' ? (nodePath.win32 as typeof nodePath.posix) : nodePath.posix;
}

function isAbsoluteFor(platform: NodeJS.Platform, p: string): boolean {
  // Drive-absolute (C:\\ or C:/) or UNC (\\\\srv\\share, and the forward-slash form //srv/share).
  if (platform === 'win32') return /^[A-Za-z]:[\\/]/.test(p) || /^[\\/]{2}[^\\/]/.test(p);
  return p.startsWith('/');
}

function envGet(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, name: string): string | undefined {
  if (env[name] !== undefined) return env[name];
  if (platform === 'win32') {
    const lower = name.toLowerCase();
    for (const k of Object.keys(env)) if (k.toLowerCase() === lower) return env[k];
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------------
// Downloads folder (spec §7 Destination)
// ---------------------------------------------------------------------------------------------

export const WINDOWS_DOWNLOADS_GUID = '{374DE290-123F-4565-9164-39C4925E467B}';
export const WINDOWS_SHELL_FOLDERS_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders';

/** Expand %VAR% (Windows). Returns undefined if any variable is unset. */
function expandPercentVars(s: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | undefined {
  let missing = false;
  const out = s.replace(/%([^%]+)%/g, (_m, name: string) => {
    const v = envGet(env, platform, name);
    if (v === undefined) missing = true;
    return v ?? '';
  });
  return missing ? undefined : out;
}

/** Parse `reg query ... /v NAME` output: the data of the first REG_* line. */
export function parseRegQueryValue(stdout: string): string | undefined {
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^\s+\S+\s+REG_[A-Z_]+\s+(.*\S)\s*$/.exec(line);
    if (m) return m[1];
  }
  return undefined;
}

/** Parse the `XDG_DOWNLOAD_DIR` value from user-dirs.dirs (shell-like: optional quotes, `$HOME` expanded). */
export function parseXdgDownloadDir(text: string, home: string): string | undefined {
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('#')) continue;
    const m = /^XDG_DOWNLOAD_DIR\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[1]!.trim();
    if (v.startsWith('"')) {
      const end = v.indexOf('"', 1);
      if (end === -1) return undefined;
      v = v.slice(1, end);
    } else if (v.startsWith("'")) {
      const end = v.indexOf("'", 1);
      if (end === -1) return undefined;
      v = v.slice(1, end);
    } else {
      v = v.replace(/\s+#.*$/, '');
    }
    // function replacer: a home directory containing $$ or $& must be inserted literally
    v = v.replace(/\$\{HOME\}|\$HOME(?![A-Za-z0-9_])/g, () => home);
    return v === '' ? undefined : v;
  }
  return undefined;
}

/**
 * The user's Downloads folder, resolved fresh (call at accept time, spec §7):
 *  - macOS: ~/Downloads.
 *  - Windows: the Downloads known-folder value from `reg query` (REG_EXPAND_SZ expanded), falling back to
 *    %USERPROFILE%\Downloads.
 *  - Linux: XDG_DOWNLOAD_DIR from ${XDG_CONFIG_HOME:-~/.config}/user-dirs.dirs, falling back to ~/Downloads.
 */
export async function resolveDownloadsDir(deps: PlatformDeps = {}): Promise<string> {
  const d = resolveDeps(deps);
  const p = pathFor(d.platform);
  if (d.platform === 'win32') {
    const profile = envGet(d.env, d.platform, 'USERPROFILE') || d.homedir();
    const fallback = p.join(profile, 'Downloads');
    try {
      const r = await d.exec('reg', ['query', WINDOWS_SHELL_FOLDERS_KEY, '/v', WINDOWS_DOWNLOADS_GUID], {
        timeoutMs: d.limits.platform.execTimeoutMs,
      });
      const raw = parseRegQueryValue(r.stdout);
      const expanded = raw === undefined ? undefined : expandPercentVars(raw, d.env, d.platform);
      if (expanded !== undefined && isAbsoluteFor('win32', expanded)) return p.normalize(expanded);
    } catch (e) {
      d.log(`reg query for Downloads failed: ${String(e)}`);
    }
    return fallback;
  }
  const home = d.homedir();
  const fallback = p.join(home, 'Downloads');
  if (d.platform !== 'linux') return fallback; // macOS (and anything else POSIX)
  const cfgEnv = d.env.XDG_CONFIG_HOME;
  // XDG says a relative XDG_CONFIG_HOME must be ignored.
  const cfgHome = cfgEnv && isAbsoluteFor('linux', cfgEnv) ? cfgEnv : p.join(home, '.config');
  try {
    const text = (await d.fs.readFile(p.join(cfgHome, 'user-dirs.dirs'), 'utf8')) as string;
    const dir = parseXdgDownloadDir(text, home);
    if (dir !== undefined && isAbsoluteFor('linux', dir)) {
      const norm = trimTrailingSeparators(p.normalize(dir));
      // xdg-user-dirs writes XDG_DOWNLOAD_DIR="$HOME" to say "no downloads folder": never use the home dir itself.
      if (norm !== trimTrailingSeparators(p.normalize(home))) return norm;
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') d.log(`reading user-dirs.dirs failed: ${String(e)}`);
  }
  return fallback;
}

function trimTrailingSeparators(dir: string): string {
  let out = dir;
  while (out.length > 1 && /[\\/]$/.test(out)) out = out.slice(0, -1);
  return out;
}

// ---------------------------------------------------------------------------------------------
// openfile.saveLocation
// ---------------------------------------------------------------------------------------------

export interface SaveLocation {
  /** The directory to use (not yet created or checked for writability: placer.ts does that). */
  dir: string;
  /** True when the setting was unusable (relative path) and Downloads is used instead. */
  fellBack: boolean;
  /** One-time warning text when fellBack. */
  warning?: string;
}

/**
 * Spec §7: `~` is expanded; a relative path falls back to Downloads with a warning; an empty setting
 * means Downloads (no warning). Writability fallback is the placer's job.
 */
export function resolveSaveLocation(
  setting: string | undefined,
  downloadsDir: string,
  deps: Pick<PlatformDeps, 'platform' | 'homedir'> = {},
): SaveLocation {
  const platform = deps.platform ?? process.platform;
  const home = deps.homedir ?? ((): string => os.homedir());
  const p = pathFor(platform);
  const s = (setting ?? '').trim();
  if (s === '') return { dir: downloadsDir, fellBack: false };
  let candidate = s;
  if (s === '~') candidate = home();
  else if (s.startsWith('~/') || (platform === 'win32' && s.startsWith('~\\'))) candidate = p.join(home(), s.slice(2));
  if (!isAbsoluteFor(platform, candidate) || candidate.includes('\0')) {
    return {
      dir: downloadsDir,
      fellBack: true,
      warning: `openfile.saveLocation "${s}" is not an absolute path, so Downloads is used instead.`,
    };
  }
  let dir = p.normalize(candidate);
  // normalize keeps a trailing separator; drop it unless the path is a root ("/", "C:\\").
  while (dir.length > 1 && /[\\/]$/.test(dir) && p.parse(dir).root !== dir) dir = dir.slice(0, -1);
  return { dir, fellBack: false };
}

// ---------------------------------------------------------------------------------------------
// Computer name, editor label, own IPs, OS label
// ---------------------------------------------------------------------------------------------

/** Strip a trailing ".local", sanitize and cap (spec §1: 64 characters). Empty input yields ''. */
export function cleanComputerName(raw: string, limits: Limits = DEFAULT_LIMITS): string {
  // Sanitize first (so ".local" followed by an invisible/control character is still recognised), then
  // strip the suffix, then cap.
  const clean = sanitizeDisplayText(raw, limits.text.displayMaxChars);
  return sanitizeDisplayText(clean.replace(/\.local$/i, ''), limits.text.hostMaxChars);
}

/**
 * Spec §1: macOS `scutil --get ComputerName` (async, with a timeout), falling back to os.hostname();
 * other platforms os.hostname(). Never throws; always returns a non-empty name.
 */
export async function getComputerName(deps: PlatformDeps = {}): Promise<string> {
  const d = resolveDeps(deps);
  if (d.platform === 'darwin') {
    try {
      const r = await d.exec('scutil', ['--get', 'ComputerName'], { timeoutMs: d.limits.platform.execTimeoutMs });
      const name = cleanComputerName(r.stdout, d.limits);
      if (name !== '') return name;
    } catch (e) {
      d.log(`scutil ComputerName failed: ${String(e)}`);
    }
  }
  let host = '';
  try {
    host = cleanComputerName(d.hostname(), d.limits);
  } catch {
    /* fall through */
  }
  return host !== '' ? host : 'Computer';
}

/** The user's own eligible IPv4 addresses (the "Can't see someone?" list), same filter as discovery. */
export function getOwnIPv4s(deps: PlatformDeps = {}): string[] {
  const d = resolveDeps(deps);
  return listEligibleInterfaces(d.nics(), d.limits).map((i) => i.address);
}

/** vscode.env.appName -> label: 'VS Code' | 'Cursor' | the raw (sanitized) name. */
// SPEC-QUESTION: only the exact "Visual Studio Code" maps to 'VS Code'; Insiders/Exploration builds keep their raw name.
export function editorLabel(appName: string, limits: Limits = DEFAULT_LIMITS): string {
  const name = sanitizeDisplayText(appName, limits.text.editorMaxChars);
  if (/^visual studio code$/i.test(name)) return 'VS Code';
  if (/^cursor$/i.test(name)) return 'Cursor';
  return name === '' ? 'Editor' : name;
}

/** Short OS label for announces (<= 16 chars). */
export function osLabel(platform: NodeJS.Platform = process.platform): string {
  switch (platform) {
    case 'darwin':
      return 'macOS';
    case 'win32':
      return 'Windows';
    case 'linux':
      return 'Linux';
    default:
      return sanitizeDisplayText(String(platform), DEFAULT_LIMITS.text.osMaxChars) || 'Other';
  }
}

// ---------------------------------------------------------------------------------------------
// Marking received files (spec §7 Marking). Failures are logged, never thrown.
// ---------------------------------------------------------------------------------------------

/** `0083;<hex unix time>;OpenFile;` */
export function quarantineValue(nowMs: number): string {
  return `0083;${Math.floor(nowMs / 1000).toString(16)};OpenFile;`;
}

/**
 * macOS: ONE `xattr -w -r com.apple.quarantine "<value>" <dir>` over the whole received tree.
 * Returns true if it ran successfully; false when skipped (not macOS) or failed.
 */
export async function markQuarantine(dir: string, deps: PlatformDeps = {}): Promise<boolean> {
  const d = resolveDeps(deps);
  if (d.platform !== 'darwin') return false;
  // An option-like relative path ("-r") would be parsed by xattr as a flag: only absolute paths are marked.
  if (typeof dir !== 'string' || !isAbsoluteFor(d.platform, dir) || dir.includes('\0')) {
    d.log(`quarantine marking refused for a non-absolute path: ${String(dir)}`);
    return false;
  }
  try {
    await d.exec('xattr', ['-w', '-r', 'com.apple.quarantine', quarantineValue(d.now()), dir], {
      timeoutMs: d.limits.platform.xattrTimeoutMs,
    });
    return true;
  } catch (e) {
    d.log(`quarantine marking failed for ${dir}: ${String(e)}`);
    return false;
  }
}

export const ZONE_IDENTIFIER_CONTENT = '[ZoneTransfer]\r\nZoneId=3\r\n';

/**
 * Windows: write `<file>:Zone.Identifier` (Mark of the Web, ZoneId 3) for each file. Errors are ignored
 * per file. Returns how many were marked / failed (0/0 off Windows).
 */
export async function markMotw(files: readonly string[], deps: PlatformDeps = {}): Promise<{ marked: number; failed: number }> {
  const d = resolveDeps(deps);
  if (d.platform !== 'win32') return { marked: 0, failed: 0 };
  let marked = 0;
  let failed = 0;
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = next++;
      if (i >= files.length) return;
      try {
        await d.fs.writeFile(`${files[i]}:Zone.Identifier`, ZONE_IDENTIFIER_CONTENT);
        marked++;
      } catch (e) {
        failed++;
        d.log(`MOTW marking failed for ${files[i]}: ${String(e)}`);
      }
    }
  };
  const n = Math.max(1, Math.min(d.limits.platform.motwConcurrency, files.length));
  await Promise.all(Array.from({ length: n }, worker));
  return { marked, failed };
}

// ---------------------------------------------------------------------------------------------
// Free space
// ---------------------------------------------------------------------------------------------

/** Bytes available to this user on the volume holding `dir`, or undefined if statfs fails (spec §7: unknown, proceed). */
export async function freeSpaceBytes(dir: string, deps: PlatformDeps = {}): Promise<number | undefined> {
  const d = resolveDeps(deps);
  const p = pathFor(d.platform);
  // A saveLocation that does not exist yet is created later on the same volume as its nearest existing
  // ancestor, so ask about that ancestor instead of reporting "unknown".
  let cur = dir;
  for (let hops = 0; hops < 256; hops++) {
    try {
      const s = await d.fs.statfs(cur);
      const bytes = Number(s.bavail) * Number(s.bsize);
      return Number.isFinite(bytes) && bytes >= 0 ? bytes : undefined;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      const parent = p.dirname(cur);
      if ((code === 'ENOENT' || code === 'ENOTDIR') && parent !== cur) {
        cur = parent;
        continue;
      }
      d.log(`statfs failed for ${cur}: ${String(e)}`);
      return undefined;
    }
  }
  return undefined;
}
