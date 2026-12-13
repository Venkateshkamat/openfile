// Transfer server (spec section 7): the receiving side's TCP listener.
//
//   * listens on 0.0.0.0, ephemeral port (host/port injectable for tests)
//   * per connection: ServerHandshake with the 3 s first-frame and 10 s total deadlines
//   * pre-auth slots: 32 global / 4 per source IP; when full, the OLDEST pre-auth connection of the
//     BUSIEST IP is evicted (a flood from one address cannot push out everyone else)
//   * handshake rate limit: 6/min per IP and 20/min globally, counting every handshake that does not
//     reach `offer`/`verifying`; over the limit, connections are closed on accept
//   * request bounds / cooldown / prompt queue are in RequestGate and PromptQueue (gate.ts)
//   * everything after authentication is a ReceiveSession (receiver.ts)
//
// Nothing here knows about the UI: trust, prompts and destinations are injected.

import net from 'node:net';
import { promises as fsp } from 'node:fs';
import { ServerHandshake, type Identity } from '../crypto';
import { DEFAULT_LIMITS, type Limits } from '../limits';
import type { DeviceInfo } from '../protocol';
import { WindowLimiter } from '../ratelimit';
import type { Scheduler } from '../scheduler';
import { Connection, normalizeAddress } from './connection';
import { PromptQueue, RequestGate } from './gate';
import { AsyncMutex, placementMutex, type PlacerFs } from './placer';
import { ReceiveSession, type ReceiverHost } from './receiver';
import { safeEvents } from './safe';
import type {
  Destination,
  IncomingRequest,
  MarkDownloadedFn,
  QueueEntry,
  ReceiverEvents,
  RequestDecision,
  StatfsFn,
} from './types';

export interface TransferServerOptions {
  identity: Identity;
  /** What we tell peers about ourselves. A function so a rename takes effect for the next handshake. */
  self: DeviceInfo | (() => DeviceInfo);
  scheduler: Scheduler;
  /** Written into each temp dir's `.owner`. */
  hubId: string;

  isPinned(deviceId: string): boolean;
  isFlagged(deviceId: string, name: string, host: string): boolean;
  /** Show the request; resolve with the user's decision. Must not hang forever: request.signal aborts on withdrawal. */
  onRequest(req: IncomingRequest): Promise<RequestDecision>;
  /** Where to save (called at offer time for the space check and again at accept time). */
  resolveDestination(): Promise<Destination>;

  /** Default 0.0.0.0. */
  host?: string;
  /** Default 0 (ephemeral). */
  port?: number;
  limits?: Limits;
  platform?: NodeJS.Platform;
  /** Default fs.promises.statfs. */
  statfs?: StatfsFn;
  /** Platform marking (macOS quarantine / Windows MOTW), called once on the temp dir before placement. */
  markDownloaded?: MarkDownloadedFn;
  /** Default: the leader-wide shared mutex. */
  mutex?: AsyncMutex;
  /** TEST: simulate source IPs. Default: the socket's remote address. */
  remoteAddressOf?: (socket: net.Socket) => string;
  /** TEST: fault injection for the placer. */
  fs?: Partial<PlacerFs>;
  /** TEST: pid liveness for stale-temp cleanup. */
  isAlive?: (pid: number) => boolean;
  events?: ReceiverEvents;
}

export interface ServerStats {
  preAuth: number;
  preAuthByIp: Record<string, number>;
  sessions: number;
  reservations: number;
  queued: number;
}

interface PreAuth {
  conn: Connection;
  ip: string;
  seq: number;
  /** First message (`verifying` or `offer`) arrived: the pre-auth slot is released. */
  reached: boolean;
  /** Started with `verifying` and no offer yet: a free handshake if it ends here. */
  verifyingOnly: boolean;
  charged: boolean;
}

const GLOBAL_KEY = '*';

export class TransferServer {
  private readonly limits: Limits;
  private readonly scheduler: Scheduler;
  private readonly events: ReceiverEvents;
  private readonly gate: RequestGate;
  private readonly queue: PromptQueue<ReceiveSession>;
  private readonly host: ReceiverHost;
  private readonly rateIp: WindowLimiter;
  private readonly rateGlobal: WindowLimiter;
  private readonly preAuth = new Set<PreAuth>();
  private readonly sessions = new Set<ReceiveSession>();
  private readonly entryOf = new WeakMap<ReceiveSession, PreAuth>();
  private server: net.Server | undefined;
  private seq = 0;
  private closing = false;
  /** close() was called: a TransferServer is single-use (the engine creates a new one per enable cycle). */
  private shutDown = false;
  private boundPort: number | undefined;
  private boundHost: string | undefined;

  constructor(private readonly opts: TransferServerOptions) {
    this.limits = opts.limits ?? DEFAULT_LIMITS;
    this.scheduler = opts.scheduler;
    this.events = safeEvents(opts.events);
    this.gate = new RequestGate(opts.scheduler, this.limits);
    const h = this.limits.handshake;
    this.rateIp = new WindowLimiter({ max: h.ratePerIpPerWindow, windowMs: h.rateWindowMs, maxKeys: 512 }, () => opts.scheduler.monotonic());
    this.rateGlobal = new WindowLimiter({ max: h.rateGlobalPerWindow, windowMs: h.rateWindowMs, maxKeys: 1 }, () => opts.scheduler.monotonic());
    this.queue = new PromptQueue<ReceiveSession>(
      (s) => s.showPrompt(),
      () => this.events.onQueueChanged?.(this.queueSnapshot()),
    );
    this.host = {
      scheduler: opts.scheduler,
      limits: this.limits,
      platform: opts.platform ?? process.platform,
      hubId: opts.hubId,
      gate: this.gate,
      queue: this.queue,
      mutex: opts.mutex ?? placementMutex,
      isPinned: opts.isPinned,
      isFlagged: opts.isFlagged,
      onRequest: opts.onRequest,
      resolveDestination: opts.resolveDestination,
      statfs: opts.statfs ?? ((dir) => fsp.statfs(dir)),
      markDownloaded: opts.markDownloaded,
      events: this.events,
      fs: opts.fs,
      isAlive: opts.isAlive,
      sessionReached: (s) => this.onSessionReached(s),
      sessionVerifying: (s) => {
        const e = this.entryOf.get(s);
        if (e) e.verifyingOnly = true;
      },
      sessionOffered: (s) => {
        const e = this.entryOf.get(s);
        if (e) e.verifyingOnly = false;
      },
      // An offer answered `busy` costs us a full handshake like any failed one: count it right away.
      sessionBusy: (s) => {
        const e = this.entryOf.get(s);
        if (e) this.chargeFailure(e, true);
      },
      sessionEnded: (s) => void this.sessions.delete(s),
    };
  }

  /** The bound port (after listen()). */
  get port(): number | undefined {
    return this.boundPort;
  }

  get address(): string | undefined {
    return this.boundHost;
  }

  /** Start listening. Resolves with the bound port. */
  listen(): Promise<{ host: string; port: number }> {
    if (this.shutDown) return Promise.reject(new Error('TransferServer cannot be restarted after close(): create a new instance'));
    if (this.server) return Promise.reject(new Error('already listening'));
    const server = net.createServer({ allowHalfOpen: false }, (s) => this.onConnection(s));
    this.server = server;
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen({ host: this.opts.host ?? '0.0.0.0', port: this.opts.port ?? 0 }, () => {
        server.off('error', reject);
        server.on('error', (e) => this.events.onLog?.('warn', 'transfer server error', e));
        const a = server.address() as net.AddressInfo;
        this.boundPort = a.port;
        this.boundHost = a.address;
        resolve({ host: a.address, port: a.port });
      });
    });
  }

  /**
   * Stop listening and drop every connection. Resolves only after every session, including ones that
   * were placing files, has finalized: its prompt is withdrawn, its temp directory removed and its
   * `onFinished` result reported. The server cannot be restarted: create a new TransferServer.
   */
  async close(): Promise<void> {
    this.closing = true;
    this.shutDown = true;
    const server = this.server;
    this.server = undefined;
    const closed = server ? new Promise<void>((r) => server.close(() => r())) : Promise.resolve();
    for (const p of [...this.preAuth]) p.conn.destroy('shutdown');
    await Promise.all([...this.sessions].map((s) => s.shutdown()));
    await closed;
    this.boundPort = undefined;
  }

  /**
   * Cancel a session from this side (the engine's Cancel button). `requestId` is the id from
   * `onConnecting` / `IncomingRequest.id` / `QueueEntry.id` / `ReceiveResult.requestId`.
   * Returns false if the id is unknown or that session is already finished (so a double cancel is false).
   *   - verifying: the sender is told `cancel` (it reports 'cancelled-by-peer'), banner cleared.
   *   - checking / queued / prompting: treated as a decline, with the 30 s cooldown (sender: 'declined').
   *   - receiving / placing: the sender is told `cancel` ('cancelled-by-peer'), the temp dir is removed
   *     (items already placed stay, the rest are reported cancelled) and `onFinished` fires once with
   *     status 'cancelled', code 'local'.
   * The result is reported asynchronously via `onFinished` once cleanup is complete.
   */
  cancel(requestId: string): boolean {
    for (const s of this.sessions) if (s.id === requestId) return s.cancelLocal();
    return false;
  }

  /** Current prompt queue: entry [0] is the one shown, the rest wait (pinned first). */
  queueSnapshot(): QueueEntry[] {
    return this.queue.order().map(({ item, state }) => {
      const i = item.info;
      return {
        id: item.id,
        peer: item.peer,
        remoteAddress: item.remoteAddress,
        pinned: item.pinned,
        needsVerification: item.needsVerification,
        entryCount: i.offer.entryCount,
        totalBytes: i.offer.totalBytes,
        receivedAt: i.receivedAt,
        expiresAt: i.expiresAt,
        state,
      };
    });
  }

  /**
   * A snapshot of counters. NOTE: it can read idle (all zeros) BEFORE cleanup has finished: a
   * connection that just closed may still be removing its temp directory or reporting its result.
   * To know a transfer is completely over, wait for `events.onFinished` (or `close()`), not for
   * these numbers to drop to zero.
   */
  stats(): ServerStats {
    const byIp: Record<string, number> = {};
    for (const p of this.preAuth) byIp[p.ip] = (byIp[p.ip] ?? 0) + 1;
    return {
      preAuth: this.preAuth.size,
      preAuthByIp: byIp,
      sessions: this.sessions.size,
      reservations: this.gate.reserved,
      queued: this.queue.size,
    };
  }

  /** Re-check wall-clock deadlines (prompt expiry, verification) after a wake / focus event. */
  recheck(): void {
    for (const s of [...this.sessions]) s.recheck();
  }

  // -------------------------------------------------------------------------------------------

  private onConnection(socket: net.Socket): void {
    const ip = normalizeAddress(this.opts.remoteAddressOf ? this.opts.remoteAddressOf(socket) : (socket.remoteAddress ?? ''));
    socket.on('error', () => undefined); // until the Connection takes over: never an unhandled error
    if (this.closing || this.rateLimited(ip)) {
      socket.destroy();
      return;
    }
    this.makeRoom(ip);
    const conn = new Connection({ socket, scheduler: this.scheduler, limits: this.limits, remoteAddress: ip });
    const entry: PreAuth = { conn, ip, seq: this.seq++, reached: false, verifyingOnly: false, charged: false };
    this.preAuth.add(entry);
    void conn.closed.then(() => {
      this.preAuth.delete(entry);
      this.chargeFailure(entry);
    });
    void this.runHandshake(entry);
  }

  private async runHandshake(entry: PreAuth): Promise<void> {
    const { conn } = entry;
    const self = typeof this.opts.self === 'function' ? this.opts.self() : this.opts.self;
    const hs = new ServerHandshake({ identity: this.opts.identity, self, limits: this.limits });
    let result;
    try {
      result = await conn.handshake(hs);
    } catch {
      return; // already closed and charged; no details to anyone
    }
    if (this.closing) {
      conn.destroy('shutdown');
      return;
    }
    let session: ReceiveSession;
    try {
      // isPinned / isFlagged are host callbacks: if they throw, only this connection is dropped.
      session = new ReceiveSession(conn, result, this.host);
    } catch (e) {
      this.events.onLog?.('warn', 'could not start a receive session', e);
      conn.destroy('error', e);
      return;
    }
    this.entryOf.set(session, entry);
    this.sessions.add(session);
    session.start();
  }

  /** `verifying` / `offer` reached: this connection no longer holds a pre-auth slot nor counts as a failed handshake. */
  private onSessionReached(s: ReceiveSession): void {
    const entry = this.entryOf.get(s);
    if (!entry) return;
    entry.reached = true;
    this.preAuth.delete(entry);
  }

  private rateLimited(ip: string): boolean {
    return this.rateIp.count(ip) >= this.limits.handshake.ratePerIpPerWindow || this.rateGlobal.count(GLOBAL_KEY) >= this.limits.handshake.rateGlobalPerWindow;
  }

  /**
   * Charge the per-IP and global handshake budgets, once per connection. Called for a handshake that
   * never reached verifying/offer, one that said `verifying` and left without an offer, and an offer
   * answered `busy`. A request that reaches a prompt is free.
   */
  private chargeFailure(entry: PreAuth, force = false): void {
    if (entry.charged) return;
    if (!force && entry.reached && !entry.verifyingOnly) return;
    entry.charged = true;
    this.rateIp.tryTake(entry.ip);
    this.rateGlobal.tryTake(GLOBAL_KEY);
  }

  /**
   * Make room for a new pre-auth connection from `ip`: if either the global or the per-IP slot limit
   * is reached, evict the oldest pre-auth connection from the busiest IP (ties: the new connection's
   * own IP first, then the IP holding the oldest connection).
   */
  private makeRoom(ip: string): void {
    const h = this.limits.handshake;
    for (;;) {
      const counts = new Map<string, number>();
      for (const p of this.preAuth) counts.set(p.ip, (counts.get(p.ip) ?? 0) + 1);
      const full = this.preAuth.size >= h.preAuthSlotsGlobal || (counts.get(ip) ?? 0) >= h.preAuthSlotsPerIp;
      if (!full) return;
      let busiest = -1;
      for (const c of counts.values()) busiest = Math.max(busiest, c);
      const candidates = [...counts.entries()].filter(([, c]) => c === busiest).map(([k]) => k);
      let victimIp = candidates.includes(ip) ? ip : candidates[0]!;
      if (!candidates.includes(ip)) {
        let oldest = Number.POSITIVE_INFINITY;
        for (const p of this.preAuth) {
          if (candidates.includes(p.ip) && p.seq < oldest) {
            oldest = p.seq;
            victimIp = p.ip;
          }
        }
      }
      let victim: PreAuth | undefined;
      for (const p of this.preAuth) {
        if (p.ip === victimIp && (!victim || p.seq < victim.seq)) victim = p;
      }
      if (!victim) return;
      this.preAuth.delete(victim);
      this.chargeFailure(victim);
      victim.conn.destroy('evicted');
    }
  }
}
