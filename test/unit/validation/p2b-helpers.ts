// Helpers for the independent Phase 2b validation suite. Re-exports the implementer's harness
// (read-only use) and adds: a recording TCP proxy (byte-level assertions), resource snapshots,
// a stalled-fs wrapper and small utilities.

import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { promises as fsp } from 'node:fs';
import type { FakeScheduler } from '../../../src/core/scheduler';
import type { PlacerFs } from '../../../src/core/transfer';
import { sleep, waitFor } from '../p2b/helpers';

export * from '../p2b/helpers';

// ---------------------------------------------------------------------------------------------
// Recording proxy: sits between a real sender and a real server and records the framed byte
// stream in each direction (frame header lengths are cleartext), without decrypting anything.
// ---------------------------------------------------------------------------------------------

export interface FrameRecord {
  /** Body length from the clear 4-byte header. */
  len: number;
  /** Monotonic ordinal of the frame in this direction. */
  index: number;
}

class Direction {
  bytes = 0;
  frames: FrameRecord[] = [];
  private buf = Buffer.alloc(0);

  feed(chunk: Buffer): void {
    this.bytes += chunk.length;
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      if (this.buf.length < 4) return;
      const len = this.buf.readUInt32BE(0);
      if (this.buf.length < 4 + len) return;
      this.frames.push({ len, index: this.frames.length });
      this.buf = this.buf.subarray(4 + len);
    }
  }
}

export class RecordingProxy {
  readonly c2s = new Direction();
  readonly s2c = new Direction();
  readonly sockets: net.Socket[] = [];
  private server!: net.Server;
  port = 0;

  static async start(targetPort: number): Promise<RecordingProxy> {
    const p = new RecordingProxy();
    p.server = net.createServer((client) => {
      const up = net.connect(targetPort, '127.0.0.1');
      p.sockets.push(client, up);
      client.on('data', (d) => {
        p.c2s.feed(d);
        up.write(d);
      });
      up.on('data', (d) => {
        p.s2c.feed(d);
        client.write(d);
      });
      client.on('close', () => up.destroy());
      up.on('close', () => client.destroy());
      client.on('error', () => undefined);
      up.on('error', () => undefined);
    });
    await new Promise<void>((r) => p.server.listen(0, '127.0.0.1', r));
    p.port = (p.server.address() as net.AddressInfo).port;
    return p;
  }

  async stop(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((r) => this.server.close(() => r()));
  }
}

// ---------------------------------------------------------------------------------------------
// Resources
// ---------------------------------------------------------------------------------------------

export function resourceCounts(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of process.getActiveResourcesInfo()) out[r] = (out[r] ?? 0) + 1;
  return out;
}

/** Interesting handle kinds only (sockets, servers, fs requests). */
export function leakedKinds(before: Record<string, number>, after: Record<string, number>): Record<string, number> {
  const kinds = ['TCPSocketWrap', 'TCPServerWrap', 'TCPConnectWrap', 'FSReqCallback', 'FileHandle'];
  const out: Record<string, number> = {};
  for (const k of kinds) {
    const d = (after[k] ?? 0) - (before[k] ?? 0);
    if (d > 0) out[k] = d;
  }
  return out;
}

/** Settle real I/O then compare; retries for up to `ms` because close events are asynchronous. */
export async function expectNoLeak(before: Record<string, number>, ms = 3000): Promise<Record<string, number>> {
  const start = Date.now();
  let leaked = leakedKinds(before, resourceCounts());
  while (Object.keys(leaked).length > 0 && Date.now() - start < ms) {
    await sleep(25);
    leaked = leakedKinds(before, resourceCounts());
  }
  return leaked;
}

// ---------------------------------------------------------------------------------------------
// fs fault / stall injection
// ---------------------------------------------------------------------------------------------

type FsKey = keyof PlacerFs;

/** Fail the Nth call (1-based) of `op` with the given error code; all other calls pass through. */
export function failNth(op: FsKey, n: number, code = 'EIO'): { fs: Partial<PlacerFs>; calls: () => number } {
  let count = 0;
  const real = fsp[op] as (...a: unknown[]) => Promise<unknown>;
  const wrapped = async (...args: unknown[]): Promise<unknown> => {
    count++;
    if (count === n) throw Object.assign(new Error(`injected ${op} #${n}`), { code });
    return real.apply(fsp, args);
  };
  return { fs: { [op]: wrapped } as Partial<PlacerFs>, calls: () => count };
}

/** Count calls of every op and optionally delay `open`-returned handles' write(). */
export function slowWrites(gate: { wait: Promise<void> | undefined }): { fs: Partial<PlacerFs>; writes: () => number } {
  let writes = 0;
  const open = (async (...args: unknown[]) => {
    const fh = await (fsp.open as (...a: unknown[]) => Promise<import('node:fs/promises').FileHandle>)(...args);
    const realWrite = fh.write.bind(fh) as (...a: unknown[]) => Promise<unknown>;
    (fh as unknown as { write: unknown }).write = async (...a: unknown[]) => {
      writes++;
      if (gate.wait) await gate.wait;
      return realWrite(...a);
    };
    return fh;
  }) as unknown as PlacerFs['open'];
  return { fs: { open }, writes: () => writes };
}

export function deferred<T = void>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

// ---------------------------------------------------------------------------------------------
// Misc
// ---------------------------------------------------------------------------------------------

export const u32 = (n: number): Buffer => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};

/** Recursive listing of a directory INCLUDING temp dirs and symlinks (as 'LINK->target'). */
export function snapshot(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!fs.existsSync(root)) return { '<missing>': '1' };
  const walk = (dir: string, rel: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      const p = path.join(dir, e.name);
      if (e.isSymbolicLink()) out[r] = `LINK->${fs.readlinkSync(p)}`;
      else if (e.isDirectory()) {
        out[r] = 'DIR';
        walk(p, r);
      } else out[r] = `FILE:${fs.statSync(p).size}`;
    }
  };
  walk(root, '');
  return out;
}

/** Advance the scheduler in steps, letting real socket I/O settle. */
export async function tickFor(sched: FakeScheduler, ms: number, step = 5000): Promise<void> {
  let left = ms;
  while (left > 0) {
    const s = Math.min(step, left);
    sched.advance(s);
    left -= s;
    await sleep(15);
  }
}

export async function idle(h: { server: { stats(): { preAuth: number; sessions: number; reservations: number; queued: number } } }, ms = 4000): Promise<void> {
  await waitFor(() => {
    const s = h.server.stats();
    return s.preAuth === 0 && s.sessions === 0 && s.reservations === 0 && s.queued === 0;
  }, 'server idle', ms);
}
