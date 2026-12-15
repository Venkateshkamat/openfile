// Shared helpers for the hub tests.
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { withLimits } from '../../../src/core/limits';
import type { EndpointEnv } from '../../../src/hub/endpoint';

export const IS_WIN = process.platform === 'win32';

/** Fast election timings for tests (real sockets, real scheduler). */
export const FAST = withLimits({
  ipc: { backoffMinMs: 5, backoffMaxMs: 25, reelectMaxMs: 25, authTimeoutMs: 3000, connectTimeoutMs: 3000 },
});

export interface Sandbox {
  root: string;
  storage: string;
  run: string;
  home: string;
  /** Endpoint env pointing the socket directory into the sandbox (short paths: macOS sockets are limited to ~104 bytes). */
  env: Partial<EndpointEnv>;
  cleanup(): void;
  /** Same, without blocking the event loop (Windows: handles of just-closed sockets and files need it to be released). */
  cleanupAsync(): Promise<void>;
}

export function makeSandbox(label = 'ofh'): Sandbox {
  // Short base dir: /tmp on POSIX keeps unix socket paths well under the 100 byte limit.
  const base = IS_WIN ? os.tmpdir() : '/tmp';
  const root = fs.realpathSync(fs.mkdtempSync(path.join(base, `${label}-`)));
  const storage = path.join(root, 'storage');
  const run = path.join(root, 'run');
  const home = path.join(root, 'home');
  for (const d of [storage, run, home]) fs.mkdirSync(d, { recursive: true });
  return {
    root,
    storage,
    run,
    home,
    env: { env: {}, tmpdir: () => run, homedir: () => home },
    cleanup: () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
    cleanupAsync: () => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
  };
}

/** Wait until `fn` returns truthy (polling with the real clock; tests only). */
export async function waitFor<T>(fn: () => T | undefined | false | Promise<T | undefined | false>, ms = 5000, what = 'condition'): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

export const sleepMs = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** A connected pair of TCP loopback sockets (portable, real backpressure). */
export async function socketPair(): Promise<{ a: net.Socket; b: net.Socket; close(): void }> {
  const server = net.createServer();
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', res));
  const port = (server.address() as net.AddressInfo).port;
  const bPromise = new Promise<net.Socket>((res) => server.once('connection', res));
  const a = net.connect(port, '127.0.0.1');
  await new Promise<void>((res) => a.once('connect', res));
  const b = await bPromise;
  a.on('error', () => undefined);
  b.on('error', () => undefined);
  return {
    a,
    b,
    close: () => {
      a.destroy();
      b.destroy();
      server.close();
    },
  };
}
