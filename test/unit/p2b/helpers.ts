// Shared helpers for the Phase 2b transfer tests: real TCP on 127.0.0.1, real temp dirs, a raw
// encrypted client/server for frame-level assertions, and a harness around TransferServer.

import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  ClientHandshake,
  FRAME_CONTROL,
  FRAME_DATA,
  FRAME_KEEPALIVE,
  Identity,
  ServerHandshake,
  type FrameCipher,
} from '../../../src/core/crypto';
import { FrameReader } from '../../../src/core/framing';
import { DEFAULT_LIMITS, type Limits } from '../../../src/core/limits';
import type { DeviceInfo } from '../../../src/core/protocol';
import { FakeScheduler, type Scheduler } from '../../../src/core/scheduler';
import {
  sendTransfer,
  TransferServer,
  type ByteSource,
  type Destination,
  type IncomingRequest,
  type QueueEntry,
  type ReceiveProgress,
  type ReceiveResult,
  type RequestDecision,
  type SendHandle,
  type SendProgress,
  type SendResult,
  type SendState,
  type StatfsFn,
  type WithdrawReason,
  type ConnectingInfo,
  type MarkDownloadedFn,
  type PlacerFs,
} from '../../../src/core/transfer';

export const ALICE: DeviceInfo = { name: 'Alice', host: 'Alice-MBP', editor: 'VS Code' };
export const BOB: DeviceInfo = { name: 'Bob', host: 'Bobs-ThinkPad', editor: 'Cursor' };

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export async function waitFor(cond: () => boolean | Promise<boolean>, what = 'condition', timeoutMs = 8000): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (await cond()) return;
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await sleep(4);
  }
}

/** Advance a FakeScheduler in small steps, letting real socket I/O settle between steps. */
export async function advanceSettling(sched: FakeScheduler, totalMs: number, stepMs = 5000, settleMs = 20): Promise<void> {
  let left = totalMs;
  while (left > 0) {
    const s = Math.min(stepMs, left);
    sched.advance(s);
    left -= s;
    await sleep(settleMs);
  }
}

// ---------------------------------------------------------------------------------------------
// Temp dirs and trees
// ---------------------------------------------------------------------------------------------

const tmpDirs: string[] = [];

export function makeTmp(label = 'ofp2b'): string {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `${label}-`)));
  tmpDirs.push(d);
  return d;
}

/**
 * Asynchronous on purpose: on Windows a source file stays locked until the sender's read loop closes it, which happens on the
 * event loop just after a cancelled send settles. rmSync's retries sleep synchronously and would block that close.
 */
export async function cleanupTmp(): Promise<void> {
  for (const d of tmpDirs.splice(0)) await fs.promises.rm(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

/** Keys ending in '/' are directories; other keys are files with the given content. */
export function makeTree(root: string, spec: Record<string, string | Buffer>): void {
  for (const [rel, content] of Object.entries(spec)) {
    const p = path.join(root, rel);
    if (rel.endsWith('/')) {
      fs.mkdirSync(p, { recursive: true });
    } else {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, content);
    }
  }
}

export const sha = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex');

/** Relative path -> sha256 (files) or 'DIR'. Skips `.openfile-*` temp dirs unless asked. */
export function readTree(root: string, includeTemp = false): Record<string, string> {
  const out: Record<string, string> = {};
  if (!fs.existsSync(root)) return out;
  const walk = (dir: string, rel: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!includeTemp && rel === '' && e.name.startsWith('.openfile-')) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        out[r] = 'DIR';
        walk(p, r);
      } else if (e.isFile()) {
        out[r] = sha(fs.readFileSync(p));
      }
    }
  };
  walk(root, '');
  return out;
}

export function tempDirsIn(dest: string): string[] {
  return fs.existsSync(dest) ? fs.readdirSync(dest).filter((n) => n.startsWith('.openfile-')) : [];
}

// ---------------------------------------------------------------------------------------------
// Server harness
// ---------------------------------------------------------------------------------------------

export interface HarnessOptions {
  sched?: Scheduler;
  limits?: Limits;
  dest?: string;
  /** Default: accept-verified. */
  decide?: (req: IncomingRequest) => Promise<RequestDecision>;
  platform?: NodeJS.Platform;
  statfs?: StatfsFn;
  remoteAddressOf?: (s: net.Socket) => string;
  fs?: Partial<PlacerFs>;
  isAlive?: (pid: number) => boolean;
  markDownloaded?: MarkDownloadedFn;
  resolveDestination?: () => Promise<Destination>;
  identity?: Identity;
}

export interface Harness {
  server: TransferServer;
  identity: Identity;
  sched: Scheduler;
  limits: Limits;
  dest: string;
  port: number;
  requests: IncomingRequest[];
  results: ReceiveResult[];
  connecting: ConnectingInfo[];
  connectingEnded: Array<{ id: string; reason: string }>;
  queues: QueueEntry[][];
  withdrawn: Array<{ id: string; reason: WithdrawReason }>;
  progress: ReceiveProgress[];
  started: number;
  logs: string[];
  pinned: Set<string>;
  flagged: Set<string>;
  decide: (req: IncomingRequest) => Promise<RequestDecision>;
  stop(): Promise<void>;
}

export async function startHarness(o: HarnessOptions = {}): Promise<Harness> {
  const sched = o.sched ?? new FakeScheduler();
  const limits = o.limits ?? DEFAULT_LIMITS;
  const dest = o.dest ?? path.join(makeTmp('ofdest'), 'recv');
  const identity = o.identity ?? Identity.generate();
  const h = {
    identity,
    sched,
    limits,
    dest,
    requests: [] as IncomingRequest[],
    results: [] as ReceiveResult[],
    connecting: [] as ConnectingInfo[],
    connectingEnded: [] as Array<{ id: string; reason: string }>,
    queues: [] as QueueEntry[][],
    withdrawn: [] as Array<{ id: string; reason: WithdrawReason }>,
    progress: [] as ReceiveProgress[],
    started: 0,
    logs: [] as string[],
    pinned: new Set<string>(),
    flagged: new Set<string>(),
    decide: o.decide ?? (async () => 'accept-verified' as RequestDecision),
  } as unknown as Harness;
  const server = new TransferServer({
    identity,
    self: BOB,
    scheduler: sched,
    hubId: 'testhub',
    limits,
    host: '127.0.0.1',
    platform: o.platform,
    statfs: o.statfs,
    remoteAddressOf: o.remoteAddressOf,
    fs: o.fs,
    isAlive: o.isAlive,
    markDownloaded: o.markDownloaded,
    isPinned: (id) => h.pinned.has(id),
    isFlagged: (id) => h.flagged.has(id),
    onRequest: (req) => {
      h.requests.push(req);
      return h.decide(req);
    },
    resolveDestination: o.resolveDestination ?? (async () => ({ dir: dest })),
    events: {
      onConnecting: (i) => h.connecting.push(i),
      onConnectingEnded: (id, reason) => h.connectingEnded.push({ id, reason }),
      onQueueChanged: (q) => h.queues.push([...q]),
      onRequestWithdrawn: (id, reason) => h.withdrawn.push({ id, reason }),
      onReceiveStarted: () => void h.started++,
      onProgress: (p) => h.progress.push(p),
      onFinished: (r) => h.results.push(r),
      onLog: (level, message) => h.logs.push(`${level}: ${message}`),
    },
  });
  const { port } = await server.listen();
  h.server = server;
  h.port = port;
  h.stop = () => server.close();
  active.push(h);
  return h;
}

const active: Harness[] = [];

export async function stopAll(): Promise<void> {
  for (const h of active.splice(0)) await h.stop().catch(() => undefined);
}

// ---------------------------------------------------------------------------------------------
// Sending harness
// ---------------------------------------------------------------------------------------------

export interface SendTestOptions {
  identity?: Identity;
  /** Default: confirm Yes. */
  confirm?: (sas: string, signal: AbortSignal) => Promise<boolean>;
  pinned?: boolean;
  flagged?: boolean;
  expectedDeviceId?: string;
  candidates?: Array<{ host: string; port: number }>;
  limits?: Limits;
  sched?: Scheduler;
  connect?: (c: { host: string; port: number }) => net.Socket;
  self?: DeviceInfo;
}

export interface SendRun {
  handle: SendHandle;
  identity: Identity;
  states: SendState[];
  progress: SendProgress[];
  confirms: string[];
  result: Promise<SendResult>;
}

export function startSend(h: Harness, source: ByteSource, o: SendTestOptions = {}): SendRun {
  const identity = o.identity ?? Identity.generate();
  const states: SendState[] = [];
  const progress: SendProgress[] = [];
  const confirms: string[] = [];
  const handle = sendTransfer({
    identity,
    self: o.self ?? ALICE,
    expectedDeviceId: o.expectedDeviceId ?? h.identity.deviceId,
    candidates: o.candidates ?? [{ host: '127.0.0.1', port: h.port }],
    source,
    scheduler: o.sched ?? h.sched,
    limits: o.limits ?? h.limits,
    isPinned: () => o.pinned ?? false,
    isFlagged: () => o.flagged ?? false,
    confirmCode: async (sas, _peer, signal) => {
      confirms.push(sas);
      return o.confirm ? o.confirm(sas, signal) : true;
    },
    onState: (s) => states.push(s),
    onProgress: (p) => progress.push(p),
    connect: o.connect,
  });
  return { handle, identity, states, progress, confirms, result: handle.result };
}

// ---------------------------------------------------------------------------------------------
// Raw encrypted peers (frame-level)
// ---------------------------------------------------------------------------------------------

export interface RawFrame {
  type: number;
  payload: Buffer;
  /** Parsed JSON for control frames. */
  json?: { t?: string; [k: string]: unknown };
}

abstract class RawBase {
  readonly socket: net.Socket;
  protected reader: FrameReader;
  cipher: FrameCipher | undefined;
  sas = '';
  frames: RawFrame[] = [];
  closed = false;
  private consumed = 0;

  constructor(socket: net.Socket, firstLimit: number) {
    this.socket = socket;
    this.reader = new FrameReader(firstLimit);
    socket.on('close', () => (this.closed = true));
    socket.on('error', () => undefined);
  }

  protected onSecureFrame(frame: Buffer): void {
    const opened = this.cipher!.open(frame);
    const f: RawFrame = { type: opened.type, payload: opened.payload };
    if (opened.type === FRAME_CONTROL) {
      try {
        f.json = JSON.parse(opened.payload.toString('utf8'));
      } catch {
        /* leave undefined */
      }
    }
    this.frames.push(f);
  }

  /** Next unconsumed frame matching `pred`, skipping others (they stay in `frames`). */
  async next(pred: (f: RawFrame) => boolean = () => true, what = 'frame', timeoutMs = 5000): Promise<RawFrame> {
    const start = Date.now();
    for (;;) {
      while (this.consumed < this.frames.length) {
        const f = this.frames[this.consumed++]!;
        if (pred(f)) return f;
      }
      if (this.closed) throw new Error(`connection closed while waiting for ${what}`);
      if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
      await sleep(3);
    }
  }

  /** Next control frame (keepalives skipped). Returns its `t`. */
  async nextControl(what = 'control', timeoutMs = 5000): Promise<RawFrame> {
    return this.next((f) => f.type === FRAME_CONTROL, what, timeoutMs);
  }

  /** Resolves `'closed'` if the peer closes first, else the control `t`. */
  async controlOrClosed(timeoutMs = 3000): Promise<string> {
    try {
      const f = await this.nextControl('control or close', timeoutMs);
      return String(f.json?.t);
    } catch (e) {
      if (this.closed) return 'closed';
      throw e;
    }
  }

  async waitClosed(timeoutMs = 5000): Promise<void> {
    await waitFor(() => this.closed, 'the connection to close', timeoutMs);
  }

  get controls(): string[] {
    return this.frames.filter((f) => f.type === FRAME_CONTROL).map((f) => String(f.json?.t));
  }

  control(obj: Record<string, unknown>): void {
    this.socket.write(this.cipher!.seal(FRAME_CONTROL, Buffer.from(JSON.stringify(obj), 'utf8')));
  }

  data(buf: Uint8Array): void {
    this.socket.write(this.cipher!.seal(FRAME_DATA, buf));
  }

  keepalive(): void {
    this.socket.write(this.cipher!.seal(FRAME_KEEPALIVE));
  }

  /** Seal without sending (tamper / replay / reorder tests). */
  seal(type: number, payload: Uint8Array = new Uint8Array(0)): Buffer {
    return this.cipher!.seal(type as 1 | 2 | 3, payload);
  }

  raw(buf: Uint8Array): void {
    this.socket.write(buf);
  }

  destroy(): void {
    this.socket.destroy();
  }
}

/** Plays the sender (client) against a real TransferServer. */
export class RawPeer extends RawBase {
  private hs: ClientHandshake;
  private resolveReady!: () => void;
  private rejectReady!: (e: Error) => void;
  readonly ready = new Promise<void>((res, rej) => {
    this.resolveReady = res;
    this.rejectReady = rej;
  });
  serverId = '';

  private constructor(socket: net.Socket, hs: ClientHandshake) {
    super(socket, DEFAULT_LIMITS.frame.handshakeBody);
    this.hs = hs;
    socket.on('data', (chunk) => this.onData(chunk));
    socket.on('close', () => this.rejectReady(new Error('closed during handshake')));
  }

  /** Connect and complete the handshake (rejects if the server closes). */
  static async connect(
    port: number,
    opts: { identity?: Identity; expectedDeviceId: string; self?: DeviceInfo; host?: string },
  ): Promise<RawPeer> {
    const peer = await RawPeer.connectNoWait(port, opts);
    await peer.ready;
    return peer;
  }

  static async connectNoWait(
    port: number,
    opts: { identity?: Identity; expectedDeviceId: string; self?: DeviceInfo; host?: string },
  ): Promise<RawPeer> {
    const socket = net.connect({ host: opts.host ?? '127.0.0.1', port });
    await new Promise<void>((res, rej) => {
      socket.once('connect', res);
      socket.once('error', rej);
    });
    const hs = new ClientHandshake({
      identity: opts.identity ?? Identity.generate(),
      self: opts.self ?? ALICE,
      expectedDeviceId: opts.expectedDeviceId,
    });
    const peer = new RawPeer(socket, hs);
    socket.write(hs.start());
    return peer;
  }

  private onData(chunk: Buffer): void {
    try {
      this.reader.feed(chunk);
      for (;;) {
        const f = this.reader.next();
        if (!f) break;
        if (!this.cipher) {
          const step = this.hs.receive(f);
          for (const s of step.send) this.socket.write(s);
          this.reader.setMaxBody(this.hs.maxFrameBody);
          if (step.done) {
            this.cipher = step.done.cipher;
            this.sas = step.done.sas;
            this.serverId = step.done.peer.deviceId;
            this.reader.setMaxBody(DEFAULT_LIMITS.frame.controlBody);
            this.resolveReady();
          }
        } else {
          this.onSecureFrame(f);
        }
      }
    } catch (e) {
      this.rejectReady(e as Error);
      this.socket.destroy();
    }
  }
}

/** Plays the receiver (server) against the real sender so tests can observe frames. */
export class RawServer extends RawBase {
  private hs!: ServerHandshake;
  private resolveReady!: () => void;
  readonly ready = new Promise<void>((res) => (this.resolveReady = res));
  clientId = '';

  private constructor(socket: net.Socket, identity: Identity) {
    super(socket, DEFAULT_LIMITS.frame.handshakeBody);
    this.hs = new ServerHandshake({ identity, self: BOB });
    socket.on('data', (chunk) => this.onData(chunk));
  }

  /** Listen on an ephemeral port; `accepted` resolves with the first connection (handshake in progress). */
  static async listen(identity: Identity): Promise<{ port: number; accepted: Promise<RawServer>; close(): Promise<void> }> {
    let resolveAccepted!: (s: RawServer) => void;
    const accepted = new Promise<RawServer>((r) => (resolveAccepted = r));
    const sockets: net.Socket[] = [];
    const server = net.createServer((s) => {
      sockets.push(s);
      resolveAccepted(new RawServer(s, identity));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as net.AddressInfo).port;
    return {
      port,
      accepted,
      close: async () => {
        for (const s of sockets) s.destroy();
        await new Promise<void>((r) => server.close(() => r()));
      },
    };
  }

  private onData(chunk: Buffer): void {
    try {
      this.reader.feed(chunk);
      for (;;) {
        const f = this.reader.next();
        if (!f) break;
        if (!this.cipher) {
          const step = this.hs.receive(f);
          for (const s of step.send) this.socket.write(s);
          this.reader.setMaxBody(this.hs.maxFrameBody);
          if (step.done) {
            this.cipher = step.done.cipher;
            this.sas = step.done.sas;
            this.clientId = step.done.peer.deviceId;
            this.reader.setMaxBody(DEFAULT_LIMITS.frame.controlBody);
            this.resolveReady();
          }
        } else {
          this.onSecureFrame(f);
        }
      }
    } catch {
      this.socket.destroy();
    }
  }
}

export const rnd = (n: number): Buffer => randomBytes(n);

/** Wait until the harness shows a request (or `n` of them). */
export async function waitRequests(h: Harness, n = 1): Promise<void> {
  await waitFor(() => h.requests.length >= n, `${n} request(s)`);
}

export async function waitResults(h: Harness, n = 1): Promise<void> {
  await waitFor(() => h.results.length >= n, `${n} receive result(s)`);
}

/** Valid minimal offer JSON. */
export function offerJson(entries: Array<{ path: string; kind: 'file' | 'dir'; size: number }>, transferId = randomBytes(16)): Record<string, unknown> {
  return {
    t: 'offer',
    transferId: transferId.toString('base64'),
    entries,
    totalBytes: entries.reduce((a, e) => a + e.size, 0),
  };
}
