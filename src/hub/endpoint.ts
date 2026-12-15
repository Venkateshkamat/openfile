// Hub endpoint resolution (spec §3.1). vscode-free; platform, env and fs are injectable for tests.
//
// hubId = sha256(appName + '\0' + globalStoragePath), first 12 hex chars.
//   macOS/Linux: Unix socket <dir>/of-<hubId>[-n].sock. <dir>, in order: macOS ~/Library/Caches/openfile-ipc;
//                Linux $XDG_RUNTIME_DIR/openfile (absolute) else ${XDG_CACHE_HOME:-~/.cache}/openfile-ipc;
//                then ~/.openfile-ipc; last resort os.tmpdir()/openfile-<uid>. Each is created 0700 and
//                lstat-checked (not a symlink, owned by us, mode 0700). Socket path <= 100 bytes.
//   Windows:     named pipe \\.\pipe\openfile-<hubId>[-n]; the lock file lives in globalStorage.

import { createHash } from 'node:crypto';
import nodeFs from 'node:fs';
import nodeOs from 'node:os';
import path from 'node:path';

export const SOCKET_PATH_MAX_BYTES = 100;
export const MAX_GENERATION = 3;

export class EndpointError extends Error {
  readonly code: 'no-socket-dir' | 'bad-generation';
  readonly details: string[];
  constructor(code: 'no-socket-dir' | 'bad-generation', message: string, details: string[] = []) {
    super(message);
    this.name = 'EndpointError';
    this.code = code;
    this.details = details;
  }
}

export function computeHubId(appName: string, globalStoragePath: string): string {
  return createHash('sha256').update(`${appName}\0${globalStoragePath}`).digest('hex').slice(0, 12);
}

/** The slice of fs.Stats the directory checks need. */
export interface DirStat {
  isSymbolicLink(): boolean;
  isDirectory(): boolean;
  uid: number;
  mode: number;
}

export interface EndpointFs {
  mkdirSync(p: string, opts: { recursive?: boolean; mode?: number }): string | undefined | void;
  lstatSync(p: string): DirStat;
  chmodSync?(p: string, mode: number): void;
}

export interface EndpointEnv {
  platform: NodeJS.Platform;
  env: Record<string, string | undefined>;
  tmpdir(): string;
  homedir(): string;
  /** process.getuid on POSIX; undefined on Windows. */
  getuid(): number | undefined;
  fs: EndpointFs;
}

export function defaultEndpointEnv(): EndpointEnv {
  return {
    platform: process.platform,
    env: process.env,
    tmpdir: () => nodeOs.tmpdir(),
    homedir: () => nodeOs.homedir(),
    getuid: () => (typeof process.getuid === 'function' ? process.getuid() : undefined),
    fs: nodeFs as unknown as EndpointFs,
  };
}

export interface Endpoint {
  readonly hubId: string;
  readonly kind: 'unix' | 'pipe';
  /** Socket directory (unix only). */
  readonly dir: string | undefined;
  /** Where the election lock lives: the socket dir on unix, globalStorage on Windows. */
  readonly lockPath: string;
  /** Address to listen/connect on for the given generation (0 = no suffix, 1..3 = `-n`). */
  addressFor(generation: number): string;
  /** Directories that were rejected (symlink, wrong owner/mode, path too long) before this one was picked. */
  readonly rejected: readonly string[];
}

/** Why a directory is unacceptable, or undefined when it is fine. Never follows symlinks. */
export function checkSocketDir(dir: string, env: EndpointEnv): string | undefined {
  let st: DirStat;
  try {
    st = env.fs.lstatSync(dir);
  } catch (e) {
    return `cannot stat ${dir}: ${(e as NodeJS.ErrnoException).code ?? String(e)}`;
  }
  if (st.isSymbolicLink()) return `${dir} is a symlink`;
  if (!st.isDirectory()) return `${dir} is not a directory`;
  const uid = env.getuid();
  if (uid !== undefined && st.uid !== uid) return `${dir} is owned by uid ${st.uid}, not ${uid}`;
  if ((st.mode & 0o777) !== 0o700) return `${dir} has mode ${(st.mode & 0o777).toString(8)}, not 700`;
  return undefined;
}

/** mkdir 0700 (creating parents as needed) then lstat-check. Returns a rejection reason or undefined. */
function prepareSocketDir(dir: string, env: EndpointEnv): string | undefined {
  try {
    const created = env.fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // We just created the leaf: make sure the process umask did not weaken it. Never chmod a dir we
    // did not create (it could be someone else's, or a symlink target).
    if (created !== undefined && created !== null && env.fs.chmodSync) {
      try {
        env.fs.chmodSync(dir, 0o700);
      } catch {
        // the lstat check below decides
      }
    }
  } catch (e) {
    return `cannot create ${dir}: ${(e as NodeJS.ErrnoException).code ?? String(e)}`;
  }
  return checkSocketDir(dir, env);
}

function socketName(hubId: string, generation: number): string {
  return generation === 0 ? `of-${hubId}.sock` : `of-${hubId}-${generation}.sock`;
}

function checkGeneration(generation: number): void {
  if (!Number.isInteger(generation) || generation < 0 || generation > MAX_GENERATION) {
    throw new EndpointError('bad-generation', `generation must be 0..${MAX_GENERATION}`);
  }
}

/**
 * Resolve (and create/verify) the endpoint. Throws EndpointError when no safe socket directory is
 * available; the caller treats that as "cannot coordinate" (standalone mode).
 *
 * Every window of the same profile must pick the same directory, so the path-length check uses the
 * longest possible name (generation 3).
 */
export function resolveEndpoint(
  appName: string,
  globalStoragePath: string,
  envIn: Partial<EndpointEnv> = {},
): Endpoint {
  const env: EndpointEnv = { ...defaultEndpointEnv(), ...envIn };
  const hubId = computeHubId(appName, globalStoragePath);

  if (env.platform === 'win32') {
    try {
      env.fs.mkdirSync(globalStoragePath, { recursive: true });
    } catch (e) {
      throw new EndpointError(
        'no-socket-dir',
        `cannot create globalStorage ${globalStoragePath}: ${(e as NodeJS.ErrnoException).code ?? String(e)}`,
      );
    }
    return {
      hubId,
      kind: 'pipe',
      dir: undefined,
      lockPath: path.win32.join(globalStoragePath, `of-${hubId}.lock`),
      addressFor(generation: number): string {
        checkGeneration(generation);
        return generation === 0 ? `\\\\.\\pipe\\openfile-${hubId}` : `\\\\.\\pipe\\openfile-${hubId}-${generation}`;
      },
      rejected: [],
    };
  }

  // Everything below is for macOS and Linux, whose paths are POSIX paths whatever platform this code runs on (the tests inject
  // `platform: 'linux'` and a fake file system on Windows too).
  const posix = path.posix;
  const uid = env.getuid();
  const xdg = env.env.XDG_RUNTIME_DIR;
  const home = env.homedir();
  // Spec 3.1: prefer places the OS does not clean during a long session; os.tmpdir() is the last resort.
  // A relative XDG_* path is invalid per the XDG spec and would depend on cwd: treated as unset.
  const abs = (v: string | undefined): v is string => !!v && posix.isAbsolute(v);
  const candidates: string[] = [];
  if (env.platform === 'darwin') {
    candidates.push(posix.join(home, 'Library', 'Caches', 'openfile-ipc'));
  } else if (abs(xdg)) {
    candidates.push(posix.join(xdg, 'openfile'));
  } else {
    const cache = env.env.XDG_CACHE_HOME;
    candidates.push(posix.join(abs(cache) ? cache : posix.join(home, '.cache'), 'openfile-ipc'));
  }
  candidates.push(posix.join(home, '.openfile-ipc'));
  candidates.push(posix.join(env.tmpdir(), `openfile-${uid ?? 'x'}`));

  const rejected: string[] = [];
  for (const dir of candidates) {
    const longest = posix.join(dir, socketName(hubId, MAX_GENERATION));
    if (Buffer.byteLength(longest) > SOCKET_PATH_MAX_BYTES) {
      rejected.push(`${dir}: socket path would exceed ${SOCKET_PATH_MAX_BYTES} bytes`);
      continue;
    }
    const why = prepareSocketDir(dir, env);
    if (why) {
      rejected.push(why);
      continue;
    }
    return {
      hubId,
      kind: 'unix',
      dir,
      lockPath: posix.join(dir, `of-${hubId}.lock`),
      addressFor(generation: number): string {
        checkGeneration(generation);
        return posix.join(dir, socketName(hubId, generation));
      },
      rejected,
    };
  }
  throw new EndpointError('no-socket-dir', 'no safe directory for the OpenFile socket', rejected);
}
