// Shared helpers for the Phase 2c tests: headless peers on real loopback sockets, temp dirs, trees.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type LimitOverrides } from '../../../src/core/limits';
import type { ExecFn } from '../../../src/core/platform';
import type { Notice } from '../../../src/core/engine';
import { HeadlessPeer, type PeerOptions } from '../../peer/peer';

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const tmpDirs: string[] = [];
const peers: HeadlessPeer[] = [];

export function makeTmp(label = 'ofc'): string {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `${label}-`)));
  tmpDirs.push(d);
  return d;
}

export async function cleanup(): Promise<void> {
  for (const p of peers.splice(0)) await p.stop().catch(() => undefined);
  // Asynchronous on purpose (see p2b/helpers cleanupTmp): rmSync's retries sleep synchronously, which stops the event loop that
  // a just-stopped engine needs to finish its last state write and release its handles (Windows: ENOTEMPTY on `state`).
  for (const d of tmpDirs.splice(0)) await fs.promises.rm(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

export const sha = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex');

/** Keys ending in '/' are directories; other keys are files. */
export function makeTree(root: string, spec: Record<string, string | Buffer>): void {
  for (const [rel, content] of Object.entries(spec)) {
    const p = path.join(root, rel);
    if (rel.endsWith('/')) fs.mkdirSync(p, { recursive: true });
    else {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, content);
    }
  }
}

/** Relative path -> sha256 (files) or 'DIR'. Temp `.openfile-*` dirs are skipped. */
export function readTree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!fs.existsSync(root)) return out;
  const walk = (dir: string, rel: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (rel === '' && e.name.startsWith('.openfile-')) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        out[r] = 'DIR';
        walk(path.join(dir, e.name), r);
      } else if (e.isFile()) out[r] = sha(fs.readFileSync(path.join(dir, e.name)));
    }
  };
  walk(root, '');
  return out;
}

export interface TestPeerOptions extends Partial<PeerOptions> {
  limits?: LimitOverrides;
}

/** Fake exec: scutil answers a name, everything else (xattr, reg) succeeds silently. Calls are recorded. */
export function fakeExec(calls: Array<{ file: string; args: readonly string[] }> = [], computerName = 'Test-Mac'): ExecFn {
  return async (file, args) => {
    calls.push({ file, args });
    return { stdout: file === 'scutil' ? `${computerName}\n` : '' };
  };
}

/** A named peer on loopback with an ephemeral UDP port, its own storage and received dir. */
export async function makePeer(name: string, o: TestPeerOptions = {}): Promise<HeadlessPeer> {
  const dir = o.storageDir ?? makeTmp(`ofp-${name.toLowerCase()}`);
  const home = path.join(dir, 'home');
  fs.mkdirSync(home, { recursive: true });
  const p = await HeadlessPeer.create({
    name,
    editor: 'Cursor',
    computerName: `${name}-host`,
    loopback: true,
    discoveryPort: 0,
    storageDir: dir,
    platform: { homedir: () => home, env: {}, exec: fakeExec([], `${name}-host`), ...o.platform },
    ...o,
  } as PeerOptions);
  peers.push(p);
  return p;
}

/** Make two peers see each other (Connect by IP both ways: multicast may be unavailable in CI). */
export async function introduce(a: HeadlessPeer, b: HeadlessPeer): Promise<void> {
  await Promise.all([a.connectTo(b), b.connectTo(a)]);
}

export type ResultNotice = Extract<Notice, { kind: 'transfer-result' }>;

export function isResult(n: Notice): n is ResultNotice {
  return n.kind === 'transfer-result';
}

export function receivedDir(p: HeadlessPeer): string {
  return p.settings.saveLocation;
}
