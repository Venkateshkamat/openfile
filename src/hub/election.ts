// Leader election (spec §3.2) and the hub handle the extension builds on. vscode-free.
//
//   Step 1  listen on the endpoint; on success run the self-check (connect + auth; the instance id
//           that answers must be ours) and become LEADER. EADDRINUSE -> step 2.
//   Step 2  connect + mutual auth -> CLIENT. ECONNREFUSED/ENOENT -> step 3. Wrong token (the server
//           cannot prove it knows it) -> squatting: bump the endpoint generation (<= 3), warn once.
//   Step 3  lock file (open 'wx', pid inside). EEXIST: stale if the pid is dead or it is older than
//           lockStaleMs -> remove and retry; otherwise random 50-250 ms backoff and back to step 2.
//           Holding the lock: connect again; success -> release and CLIENT. Still refused -> unlink the
//           stale socket (only if it is still the same inode), listen, self-check, become LEADER, and
//           ONLY THEN release the lock.
//   Step 4  after electionRounds (20) failed rounds: STANDALONE. This window runs alone under a
//           window-unique hubId (so its engine uses its own key and never announces a duplicate
//           device id). It does not listen on the endpoint.
//           SPEC-QUESTION: the spec says "one leader per window"; a standalone window has nobody to
//           coordinate with, so it opens no socket at all (the engine runs in-process; Phase 4 wires it).
//   Step 5  when a client's connection to the leader drops: random 0-200 ms, then step 1.
//
// Every timer goes through the injected Scheduler; every socket and server has an error handler and
// is tracked so dispose() leaves nothing open.

import { createHash, randomBytes } from 'node:crypto';
import nodeFs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { DEFAULT_LIMITS, type Limits } from '../core/limits';
import { RealScheduler, type Scheduler, type TimerHandle } from '../core/scheduler';
import { AuthError, authenticateAsClient, authenticateAsServer, newInstanceId } from './auth';
import { computeHubId, EndpointError, resolveEndpoint, type Endpoint, type EndpointEnv } from './endpoint';
import { IpcChannel, IpcPeer, Listeners, type ChannelOptions, type Disposable } from './ipc';
import { acquireLock, defaultLockFs, defaultPidAlive, releaseLock, type LockFs, type LockResult } from './lock';
import { loadOrCreateToken, TokenError } from './token';

export type { LockFs } from './lock';

export type HubRole = 'leader' | 'client' | 'standalone';
/** 'electing' is the transitional state while an election (or a re-election) is in progress. */
export type HubState = HubRole | 'electing';

export interface RoleChange {
  role: HubState;
  previous: HubState;
  /** The effective hub id after this change (standalone windows get a unique suffix). */
  hubId: string;
  reason: string;
}

export interface HubWarning {
  kind: 'squatting' | 'endpoint' | 'token' | 'standalone';
  message: string;
  generation?: number;
}

export interface HubListeners {
  onRole?(e: RoleChange): void;
  onWarning?(w: HubWarning): void;
  /** Leader: an authenticated client connected. Register onRequest/onEvent synchronously here. */
  onClient?(peer: IpcPeer): void;
  /** Client: the connection to the leader is up (fires again after every re-election as a client). */
  onLink?(peer: IpcPeer): void;
}

export interface NetLike {
  createServer(onConnection: (socket: net.Socket) => void): net.Server;
  createConnection(path: string): net.Socket;
}

/** The slice of `fs.watch` the leader uses to notice that its socket path changed. */
export type WatchFn = (
  dir: string,
  listener: (event: string, name: string | null) => void,
) => { close(): void; on(event: 'error', fn: (e: Error) => void): unknown };

export interface HubOptions {
  /** vscode.env.appName */
  appName: string;
  /** context.globalStorageUri.fsPath */
  globalStoragePath: string;
  scheduler?: Scheduler;
  limits?: Limits;
  listeners?: HubListeners;
  log?: (msg: string) => void;
  /** Test seams. */
  endpointEnv?: Partial<EndpointEnv>;
  token?: Buffer;
  instanceId?: Buffer;
  random?: () => number;
  net?: NetLike;
  fs?: LockFs;
  /** Directory watch seam (default `fs.watch(dir, {persistent:false})`). Tests drop or delay events through it. */
  watch?: WatchFn;
  pidAlive?: (pid: number) => boolean;
  /**
   * Seed for the standalone hub id suffix, so one window keeps the same standalone identity across restarts.
   * Phase 4 passes a hash of the workspace storage path (or the session id as a fallback). Without a seed the
   * suffix is random per handle.
   */
  standaloneSeed?: string;
}

/**
 * The hub. Notes for the extension wiring:
 *
 * - The LEADER window has no loopback peer: `clients()` lists the OTHER windows only. The leader's own
 *   window talks to its in-process engine directly and fans events out locally as well as via broadcast().
 * - Event order on a role change: `onLink` (client) fires BEFORE the `onRole('client')` event, so the
 *   link is already usable inside the role handler. For a leader, `onRole('leader')` fires first and
 *   then `onClient` once per client that connected during the election.
 * - Late registration is safe: onLink/onClient replay the CURRENT link/clients to a late registrant (in a
 *   microtask), and an IpcPeer holds inbound messages until the first onEvent/onRequest (see IpcPeer).
 * - `hubId` can change: a standalone window has a suffixed id, and retry() that ends in leader/client
 *   switches back to the base id. Re-read `hubId` on every onRole event.
 * - retry() and verify() are meant to be called on window focus / panel open (no timers, no polling).
 */
export interface HubHandle {
  /** Current role, or 'electing' while (re-)electing. */
  readonly role: HubState;
  /** Effective hub id: the base id, or a window-unique one in standalone mode. */
  readonly hubId: string;
  /** sha256(appName \0 globalStoragePath)[0..12] regardless of role. */
  readonly baseHubId: string;
  /** Endpoint generation currently in use (0 = no suffix). */
  readonly generation: number;
  /** Hex of this instance's nonce (what the leader reports for us). */
  readonly instanceId: string;
  /** Client role only: the connection to the leader. */
  readonly link: IpcPeer | undefined;
  /** Leader role only: authenticated OTHER windows (no self-check probes, no loopback peer for the leader's own window). */
  clients(): IpcPeer[];
  /** Leader role only: fire-and-forget event to every client. */
  broadcast(method: string, data?: unknown, payload?: Uint8Array): void;
  onRole(l: (e: RoleChange) => void): Disposable;
  onWarning(l: (w: HubWarning) => void): Disposable;
  /** Also called (asynchronously) for every client that is already connected. */
  onClient(l: (peer: IpcPeer) => void): Disposable;
  /** Also called (asynchronously) with the current link if there is one. */
  onLink(l: (peer: IpcPeer) => void): Disposable;
  /** Re-run the election when standalone (the UI's Retry). A no-op returning the current role otherwise. */
  retry(): Promise<HubState>;
  /**
   * Leader only (spec 3.1): check that the socket path still belongs to this leader. A missing path is
   * re-created by re-listening; a path now owned by another instance makes this leader step down and
   * re-elect. Also runs by itself on every client connect/disconnect and when the directory changes.
   * Resolves with the role afterwards. Cheap (one lstat); call it on focus and panel open.
   */
  verify(): Promise<HubState>;
  /** Idempotent. Closes the server, every connection, the lock and cancels all timers. */
  dispose(): Promise<void>;
}

/**
 * Start the election and resolve once a role has been decided (leader, client or standalone).
 * Never rejects for coordination problems: those end in 'standalone' plus a warning.
 */
export async function startHub(opts: HubOptions): Promise<HubHandle> {
  const { hub, ready } = createHub(opts);
  await ready;
  return hub;
}

/**
 * Like startHub but hands back the handle immediately, so a deactivate that races a slow election
 * can still dispose() it. `ready` resolves when the first election finished (or the hub was disposed).
 */
export function createHub(opts: HubOptions): { hub: HubHandle; ready: Promise<void> } {
  const hub = new Hub(opts);
  return { hub, ready: hub.start() };
}

// ---------------------------------------------------------------------------------------------

class Disposed extends Error {
  constructor() {
    super('hub disposed');
  }
}

interface Authed {
  channel: IpcChannel;
  peerInstanceId: string;
}

interface ServerCtx {
  server: net.Server;
  address: string;
  /** Self-check passed and the leader role is installed: clients are registered at once. */
  confirmed: boolean;
  closing: boolean;
  deferred: Authed[];
  sockets: Set<Duplex>;
  preAuth: number;
  /** (dev, ino) of the socket file right after our bind: how we recognise our own path (POSIX). */
  id: { dev: number; ino: number } | undefined;
  /** The path is known to belong to somebody else (failed self-check). */
  foreign: boolean;
  watcher: { close(): void } | undefined;
  closed: Promise<void> | undefined;
}

type ConnectResult =
  | { kind: 'ok'; authed: Authed }
  | { kind: 'refused' }
  | { kind: 'squatter' }
  /** Protocol garbage, or the connection dropped right after it was established. */
  | { kind: 'garbage'; why: string }
  | { kind: 'failed'; why: string };

type ListenResult = { kind: 'leader'; ctx: ServerCtx } | { kind: 'inuse' } | { kind: 'failed'; why: string };

type Outcome =
  | { kind: 'leader'; ctx: ServerCtx }
  | { kind: 'client'; authed: Authed }
  | { kind: 'standalone'; reason: string };

type LockedResult =
  | { kind: 'leader'; ctx: ServerCtx }
  | { kind: 'client'; authed: Authed }
  | { kind: 'squatter' }
  | { kind: 'garbage' }
  | { kind: 'busy' }
  | { kind: 'failed' };

/** Accept() errors that do not mean the listening socket is gone. */
const TRANSIENT_SERVER_ERRORS = new Set(['EMFILE', 'ENFILE', 'ECONNABORTED', 'ENOBUFS', 'ENOMEM', 'EAGAIN', 'EINTR', 'ECONNRESET', 'EPROTO']);

const code = (e: unknown): string | undefined => (e as NodeJS.ErrnoException | undefined)?.code;

class Hub implements HubHandle {
  readonly baseHubId: string;
  readonly instanceId: string;
  private readonly instanceBytes: Buffer;
  private readonly scheduler: Scheduler;
  private readonly limits: Limits;
  private readonly log: (msg: string) => void;
  private readonly random: () => number;
  private readonly net: NetLike;
  private readonly fs: LockFs;
  private readonly watchDir: WatchFn;
  private readonly pidAlive: (pid: number) => boolean;
  private readonly chanOpts: ChannelOptions;

  private readonly roleListeners: Listeners<[RoleChange]>;
  private readonly warnListeners: Listeners<[HubWarning]>;
  private readonly clientListeners: Listeners<[IpcPeer]>;
  private readonly linkListeners: Listeners<[IpcPeer]>;

  private state: HubState = 'electing';
  private gen = 0;
  private effectiveId: string;
  private standaloneId: string | undefined;
  private token: Buffer | undefined;
  private ep: Endpoint | undefined;
  private disposed = false;
  private warnedSquat = false;
  private electing: Promise<void> | undefined;
  private verifying: Promise<void> | undefined;
  private verifyAgain = false;

  private ctx: ServerCtx | undefined;
  private linkPeer: IpcPeer | undefined;
  private readonly clientPeers = new Set<IpcPeer>();
  private readonly servers = new Set<ServerCtx>();
  private readonly sockets = new Set<Duplex>();
  private readonly sleepers = new Set<{ timer: TimerHandle; done: () => void }>();
  private readonly yieldWaiters = new Map<string, () => void>();
  private heldLock: { path: string; nonce: string } | undefined;
  private recordChain: Promise<void> = Promise.resolve();

  constructor(private readonly opts: HubOptions) {
    this.scheduler = opts.scheduler ?? new RealScheduler();
    this.limits = opts.limits ?? DEFAULT_LIMITS;
    this.log = opts.log ?? (() => undefined);
    this.random = opts.random ?? Math.random;
    this.net = opts.net ?? (net as unknown as NetLike);
    this.fs = opts.fs ?? defaultLockFs();
    this.watchDir = opts.watch ?? ((dir, listener) => nodeFs.watch(dir, { persistent: false }, (ev, name) => listener(ev, name == null ? null : String(name))));
    this.pidAlive = opts.pidAlive ?? defaultPidAlive;
    this.instanceBytes = opts.instanceId ?? newInstanceId();
    this.instanceId = this.instanceBytes.toString('hex');
    this.token = opts.token;
    this.chanOpts = { scheduler: this.scheduler, limits: this.limits, log: this.log };
    const onErr = (e: unknown): void => this.log(`hub listener threw: ${String(e)}`);
    this.roleListeners = new Listeners(onErr);
    this.warnListeners = new Listeners(onErr);
    this.clientListeners = new Listeners(onErr);
    this.linkListeners = new Listeners(onErr);
    const l = opts.listeners;
    if (l?.onRole) this.roleListeners.add(l.onRole);
    if (l?.onWarning) this.warnListeners.add(l.onWarning);
    if (l?.onClient) this.clientListeners.add(l.onClient);
    if (l?.onLink) this.linkListeners.add(l.onLink);
    this.baseHubId = computeHubId(opts.appName, opts.globalStoragePath);
    this.effectiveId = this.baseHubId;
  }

  // -- public -------------------------------------------------------------------------------

  get role(): HubState {
    return this.state;
  }
  get hubId(): string {
    return this.effectiveId;
  }
  get generation(): number {
    return this.gen;
  }
  get link(): IpcPeer | undefined {
    return this.linkPeer && !this.linkPeer.closed ? this.linkPeer : undefined;
  }
  clients(): IpcPeer[] {
    return [...this.clientPeers].filter((p) => !p.closed);
  }
  broadcast(method: string, data?: unknown, payload?: Uint8Array): void {
    for (const p of this.clients()) void p.notify(method, data, payload);
  }
  onRole(l: (e: RoleChange) => void): Disposable {
    return this.roleListeners.add(l);
  }
  onWarning(l: (w: HubWarning) => void): Disposable {
    return this.warnListeners.add(l);
  }
  onClient(l: (peer: IpcPeer) => void): Disposable {
    return this.replay(this.clientListeners, l, () => this.clients());
  }
  onLink(l: (peer: IpcPeer) => void): Disposable {
    return this.replay(this.linkListeners, l, () => {
      const p = this.link;
      return p ? [p] : [];
    });
  }

  /** Register `l` and hand it the peers that already exist, in a microtask (so `const d = hub.onX(...)` works inside l). */
  private replay(set: Listeners<[IpcPeer]>, l: (p: IpcPeer) => void, current: () => IpcPeer[]): Disposable {
    let live = true;
    const d = set.add(l);
    const existing = current();
    if (existing.length > 0) {
      queueMicrotask(() => {
        for (const p of existing) {
          if (!live || this.disposed || p.closed) continue;
          try {
            l(p);
          } catch (e) {
            this.log(`hub listener threw: ${String(e)}`);
          }
        }
      });
    }
    return {
      dispose: () => {
        live = false;
        d.dispose();
      },
    };
  }

  start(): Promise<void> {
    return this.beginElection('startup', 0);
  }

  async retry(): Promise<HubState> {
    if (this.disposed) return this.state;
    if (this.electing) {
      await this.electing;
      return this.state;
    }
    if (this.state === 'standalone') await this.beginElection('retry', 0);
    return this.state;
  }

  verify(): Promise<HubState> {
    if (this.disposed || this.state !== 'leader' || !this.ctx || this.ep?.kind !== 'unix') return Promise.resolve(this.state);
    this.verifyAgain = true;
    this.verifying ??= (async () => {
      try {
        while (this.verifyAgain && !this.disposed) {
          this.verifyAgain = false;
          await this.verifyOnce();
        }
      } catch (e) {
        if (!(e instanceof Disposed)) this.log(`verify failed: ${String(e)}`);
      } finally {
        this.verifying = undefined;
      }
    })();
    return this.verifying.then(() => this.state);
  }

  async dispose(): Promise<void> {
    if (this.disposed) {
      await this.electing?.catch(() => undefined);
      return;
    }
    this.disposed = true;
    for (const s of [...this.sleepers]) {
      s.timer.cancel();
      s.done();
    }
    this.sleepers.clear();
    for (const w of [...this.yieldWaiters.values()]) w();
    this.yieldWaiters.clear();
    for (const s of [...this.sockets]) s.destroy();
    await Promise.all([...this.servers].map((c) => this.closeServer(c)));
    await this.electing?.catch(() => undefined);
    await this.verifying?.catch(() => undefined);
    // The election's own finally normally released the lock; this covers a dispose that won the race.
    await this.releaseHeldLock();
    for (const s of [...this.sockets]) s.destroy();
    await Promise.all([...this.servers].map((c) => this.closeServer(c)));
    this.removeRecord();
    await this.recordChain;
    this.clientPeers.clear();
    this.linkPeer = undefined;
    this.ctx = undefined;
    this.roleListeners.clear();
    this.warnListeners.clear();
    this.clientListeners.clear();
    this.linkListeners.clear();
  }

  // -- state --------------------------------------------------------------------------------

  private setState(role: HubState, reason: string): void {
    if (role === this.state) return;
    const previous = this.state;
    this.state = role;
    this.roleListeners.fire({ role, previous, hubId: this.effectiveId, reason });
  }

  private warn(w: HubWarning): void {
    this.log(`hub warning: ${w.kind}: ${w.message}`);
    this.warnListeners.fire(w);
  }

  private alive(): void {
    if (this.disposed) throw new Disposed();
  }

  // -- election driver ----------------------------------------------------------------------

  private beginElection(reason: string, initialDelayMs: number): Promise<void> {
    if (this.electing) return this.electing;
    this.effectiveId = this.baseHubId;
    this.setState('electing', reason);
    const p = (async () => {
      try {
        if (initialDelayMs > 0) await this.sleep(initialDelayMs);
        this.alive();
        let outcome: Outcome = { kind: 'standalone', reason: 'leader endpoint kept failing' };
        for (let attempt = 0; attempt < 3; attempt++) {
          const o = await this.electionLoop();
          this.alive();
          // Never install a leader whose server died while we were finishing the election.
          if (o.kind === 'leader' && (o.ctx.closing || !o.ctx.server.listening)) {
            this.log('leader server died before it could be installed; electing again');
            await this.closeServer(o.ctx);
            continue;
          }
          outcome = o;
          break;
        }
        this.alive();
        this.install(outcome, reason);
      } catch (e) {
        if (!(e instanceof Disposed)) {
          this.log(`election failed unexpectedly: ${String(e)}`);
          if (!this.disposed) this.install({ kind: 'standalone', reason: 'internal error' }, reason);
        }
      }
    })();
    const tracked: Promise<void> = p.finally(() => {
      if (this.electing === tracked) this.electing = undefined;
    });
    this.electing = tracked;
    return tracked;
  }

  private install(outcome: Outcome, reason: string): void {
    switch (outcome.kind) {
      case 'leader': {
        const ctx = outcome.ctx;
        this.ctx = ctx;
        ctx.confirmed = true;
        const deferred = ctx.deferred;
        ctx.deferred = [];
        this.setState('leader', reason);
        for (const a of deferred) this.registerClient(a);
        this.startWatcher(ctx);
        this.writeRecord();
        return;
      }
      case 'client': {
        const peer = new IpcPeer(outcome.authed.channel, outcome.authed.peerInstanceId, this.chanOpts);
        this.linkPeer = peer;
        peer.onClose((r) => {
          if (this.linkPeer !== peer) return;
          this.linkPeer = undefined;
          if (this.disposed) return;
          this.log(`link to leader lost: ${r.message}`);
          void this.beginElection('leader connection lost', Math.floor(this.random() * this.limits.ipc.reelectMaxMs));
        });
        this.linkListeners.fire(peer);
        this.setState('client', reason);
        return;
      }
      case 'standalone': {
        this.standaloneId ??= `${this.baseHubId}-s${
          this.opts.standaloneSeed !== undefined
            ? createHash('sha256').update(`openfile standalone\0${this.opts.standaloneSeed}`).digest('hex').slice(0, 8)
            : randomBytes(4).toString('hex')
        }`;
        this.effectiveId = this.standaloneId;
        this.warn({ kind: 'standalone', message: outcome.reason });
        this.setState('standalone', reason);
        return;
      }
    }
  }

  private registerClient(a: Authed): void {
    if (a.channel.closed) return;
    const peer = new IpcPeer(a.channel, a.peerInstanceId, this.chanOpts);
    this.clientPeers.add(peer);
    peer.onClose(() => {
      this.clientPeers.delete(peer);
      void this.verify(); // a disconnect is a cheap moment to check we still own the endpoint
    });
    this.clientListeners.fire(peer);
  }

  // -- the state machine --------------------------------------------------------------------

  private async electionLoop(): Promise<Outcome> {
    const lim = this.limits.ipc;
    try {
      this.ep = resolveEndpoint(this.opts.appName, this.opts.globalStoragePath, this.opts.endpointEnv);
      if (!this.token) this.token = await loadOrCreateToken(this.opts.globalStoragePath, { scheduler: this.scheduler });
    } catch (e) {
      this.alive();
      if (e instanceof EndpointError) {
        this.warn({ kind: 'endpoint', message: `${e.message}${e.details.length ? ` (${e.details.join('; ')})` : ''}` });
        return { kind: 'standalone', reason: 'no usable endpoint' };
      }
      if (e instanceof TokenError) {
        this.warn({ kind: 'token', message: e.message });
        return { kind: 'standalone', reason: 'no usable ipc token' };
      }
      throw e;
    }
    const ep = this.ep;
    // SPEC-QUESTION: every election starts again at generation 0 (a squatter may have gone away), so all
    // windows converge on the lowest usable endpoint instead of splitting between generations.
    let generation = 0;
    this.gen = 0;
    let skipListen = false;
    let strikes = 0;

    const bump = (): boolean => {
      strikes = 0;
      if (generation >= lim.maxGeneration) return false;
      generation++;
      this.gen = generation;
      if (!this.warnedSquat) {
        this.warnedSquat = true;
        this.warn({ kind: 'squatting', message: "Another program is using OpenFile's local channel.", generation });
      }
      return true;
    };
    const squatted = { kind: 'standalone', reason: 'endpoint squatted on every generation' } as const;
    /** Protocol garbage / an unexpected drop right after connecting: squatting once it repeats (spec 3.3). */
    const strike = (): boolean => ++strikes >= lim.squatStrikes;

    for (let round = 1; round <= lim.electionRounds; round++) {
      this.alive();
      const address = ep.addressFor(generation);

      // Step 1: listen
      if (!skipListen) {
        const l = await this.stepListen(address);
        this.alive();
        if (l.kind === 'leader') return { kind: 'leader', ctx: l.ctx };
        if (l.kind === 'failed') this.log(`round ${round}: listen failed: ${l.why}`);
      }
      skipListen = false;

      // Step 2: connect as a client
      const c = await this.connectAndAuth(address);
      this.alive();
      if (c.kind === 'ok') return { kind: 'client', authed: c.authed };
      if (c.kind === 'squatter' || (c.kind === 'garbage' && strike())) {
        if (!bump()) return squatted;
        continue;
      }
      if (c.kind === 'garbage') this.log(`round ${round}: garbage from the endpoint (${c.why})`);
      else strikes = 0;
      if (c.kind === 'failed') this.log(`round ${round}: connect failed: ${c.why}`);

      // Step 3: lock
      if (c.kind === 'refused') {
        const t = await this.stepLocked(ep, address);
        this.alive();
        if (t.kind === 'leader') return { kind: 'leader', ctx: t.ctx };
        if (t.kind === 'client') return { kind: 'client', authed: t.authed };
        if (t.kind === 'squatter' || (t.kind === 'garbage' && strike())) {
          if (!bump()) return squatted;
          continue;
        }
        if (t.kind === 'busy') skipListen = true; // spec: EEXIST -> wait -> step 2
      }
      await this.sleep(lim.backoffMinMs + this.random() * (lim.backoffMaxMs - lim.backoffMinMs));
    }
    return { kind: 'standalone', reason: `coordination failed after ${lim.electionRounds} rounds` };
  }

  /** Step 3 while holding (or trying to hold) the lock. */
  private async stepLocked(ep: Endpoint, address: string): Promise<LockedResult> {
    const lock: LockResult = await acquireLock(ep.lockPath, {
      fs: this.fs,
      scheduler: this.scheduler,
      limits: this.limits,
      pidAlive: this.pidAlive,
      log: this.log,
    });
    this.alive();
    if (lock.kind === 'busy') return { kind: 'busy' };
    if (lock.kind === 'failed') {
      this.log(`lock failed: ${lock.why}`);
      return { kind: 'failed' };
    }
    this.heldLock = { path: ep.lockPath, nonce: lock.nonce };
    try {
      const before = ep.kind === 'unix' ? await this.lstatOrUndefined(address) : undefined;
      const c = await this.connectAndAuth(address);
      this.alive();
      if (c.kind === 'ok') return { kind: 'client', authed: c.authed };
      if (c.kind === 'squatter') return { kind: 'squatter' };
      if (c.kind === 'garbage') return { kind: 'garbage' };
      if (c.kind === 'failed') return { kind: 'failed' };
      // Still refused: take over the stale endpoint.
      if (ep.kind === 'unix') {
        const now = await this.lstatOrUndefined(address);
        this.alive();
        if (now) {
          // Only remove what we saw refuse us: the same inode, and really a socket.
          if (!now.isSocket() || !before || before.ino !== now.ino) return { kind: 'failed' };
          try {
            await this.fs.unlink(address);
          } catch (e) {
            if (code(e) !== 'ENOENT') return { kind: 'failed' };
          }
        }
      }
      const l = await this.stepListen(address);
      if (l.kind === 'leader') return { kind: 'leader', ctx: l.ctx };
      return { kind: 'failed' };
    } finally {
      // Released only after the leader (if any) has listened and passed its self-check.
      await this.releaseHeldLock();
    }
  }

  // -- step 1: listen + self-check ------------------------------------------------------------

  private newCtx(address: string, sockets?: Set<Duplex>): ServerCtx {
    return {
      server: undefined as unknown as net.Server,
      address,
      confirmed: false,
      closing: false,
      deferred: [],
      sockets: sockets ?? new Set(),
      preAuth: 0,
      id: undefined,
      foreign: false,
      watcher: undefined,
      closed: undefined,
    };
  }

  /** `reuse`: keep the already-accepted connections (re-listening after the path vanished). */
  private async stepListen(address: string, reuse?: Set<Duplex>): Promise<ListenResult> {
    const ctx = this.newCtx(address, reuse);
    const server = this.net.createServer((socket) => this.onConnection(ctx, socket));
    ctx.server = server;
    this.servers.add(ctx);
    const res = await new Promise<'ok' | NodeJS.ErrnoException>((resolve) => {
      const onErr = (e: NodeJS.ErrnoException): void => resolve(e);
      server.once('error', onErr);
      server.listen(address, () => {
        server.off('error', onErr);
        resolve('ok');
      });
      // bind() happens synchronously inside listen(): what is at the path NOW is our socket (if the bind
      // fails, this ctx is discarded and the value is never used)
      if (this.ep?.kind === 'unix') {
        try {
          const st = nodeFs.lstatSync(address);
          ctx.id = { dev: st.dev, ino: st.ino };
        } catch {
          // no file: listen failed synchronously
        }
      }
    });
    if (res !== 'ok') {
      this.servers.delete(ctx);
      // The server never bound; nothing to unlink. Make sure a late event cannot crash us.
      server.on('error', () => undefined);
      return res.code === 'EADDRINUSE' ? { kind: 'inuse' } : { kind: 'failed', why: res.code ?? res.message };
    }
    server.on('error', (e: NodeJS.ErrnoException) => {
      if (e.code && TRANSIENT_SERVER_ERRORS.has(e.code)) {
        this.log(`transient server error ignored: ${e.code}`);
        return;
      }
      this.onServerFailure(ctx, e);
    });
    server.on('close', () => this.onServerFailure(ctx, new Error('server closed')));
    if (this.disposed) {
      await this.closeServer(ctx);
      throw new Disposed();
    }

    // Self-check: is whoever answers on this endpoint really us?
    const probe = await this.connectAndAuth(address);
    let ours = false;
    if (probe.kind === 'ok') {
      ours = probe.authed.peerInstanceId === this.instanceId;
      if (!ours) ctx.foreign = true; // another instance owns the path now: closing must not unlink it
      probe.authed.channel.close();
    }
    if (this.disposed || !ours) {
      this.log(`self-check ${this.disposed ? 'aborted' : 'failed'}; closing server`);
      await this.closeServer(ctx);
      this.alive();
      return { kind: 'inuse' };
    }
    this.ctx = ctx; // from here on a failure of this server is ours to handle
    if (this.ep?.kind === 'unix') await this.yieldIfContested(ctx);
    return { kind: 'leader', ctx };
  }

  /**
   * Contested bind: we won the bind, but a leader record names ANOTHER live instance of this generation (it lost
   * its socket path to a tmp cleaner or an rm). Give it a moment to notice (directory watch, client events) and
   * join us as a client instead of ending up with two leaders.
   */
  private async yieldIfContested(ctx: ServerCtx): Promise<void> {
    const rec = await this.readRecord();
    this.alive();
    if (!rec || rec.iid === this.instanceId || rec.gen !== this.gen || !this.pidAlive(rec.pid)) return;
    if (ctx.deferred.some((d) => d.peerInstanceId === rec.iid)) return;
    this.log(`endpoint is contested by live leader pid ${rec.pid}; waiting for it to yield`);
    await new Promise<void>((resolve) => {
      let poke: TimerHandle | undefined;
      const entry = {
        timer: undefined as unknown as TimerHandle,
        done: () => {
          poke?.cancel();
          this.yieldWaiters.delete(rec.iid);
          resolve();
        },
      };
      entry.timer = this.scheduler.timeout(this.limits.ipc.leaderYieldMs, () => {
        this.sleepers.delete(entry);
        entry.done();
      });
      this.sleepers.add(entry);
      this.yieldWaiters.set(rec.iid, () => {
        entry.timer.cancel();
        this.sleepers.delete(entry);
        entry.done();
      });
      // The other leader learns that its path changed from its directory watch, but a watch can lose events
      // (FSEvents drops what happens before its stream has started, which is right after a window opens) and
      // our own bind may be exactly such an event. Touch the directory now and a few more times, with doubling
      // gaps, until it answers or the wait is over. This is the only thing that runs on a timer, and only here.
      let gap = this.limits.ipc.leaderPokeMs;
      let at = 0;
      this.pokeDirectory(ctx.address);
      const next = (): void => {
        if (at + gap >= this.limits.ipc.leaderYieldMs) return;
        at += gap;
        poke = this.scheduler.timeout(gap, () => {
          this.pokeDirectory(ctx.address);
          gap *= 2;
          next();
        });
      };
      next();
    });
    this.alive();
  }

  /** Create and remove a file next to the socket: a directory event whose name starts with the socket's name. */
  private pokeDirectory(address: string): void {
    const f = `${address}.poke-${process.pid}-${randomBytes(3).toString('hex')}`;
    try {
      nodeFs.writeFileSync(f, '', { mode: 0o600, flag: 'wx' });
      nodeFs.unlinkSync(f);
    } catch {
      // the directory is gone or unwritable: nothing to poke
    }
  }

  private onConnection(ctx: ServerCtx, socket: net.Socket): void {
    const lim = this.limits.ipc;
    if (this.disposed || ctx.closing || ctx.preAuth >= lim.maxPreAuthConnections || !this.token) {
      socket.on('error', () => undefined);
      socket.destroy();
      return;
    }
    this.sockets.add(socket);
    ctx.sockets.add(socket);
    socket.once('close', () => {
      this.sockets.delete(socket);
      ctx.sockets.delete(socket);
    });
    void this.verify(); // a connection is a cheap moment to check we still own the endpoint
    const channel = new IpcChannel(socket, this.chanOpts);
    ctx.preAuth++;
    authenticateAsServer(channel, this.token, this.instanceBytes).then(
      (out) => {
        ctx.preAuth--;
        if (this.disposed || ctx.closing) {
          channel.destroy({ code: 'local', message: 'hub closing' });
          return;
        }
        if (out.peerInstanceId === this.instanceId) {
          // Our own self-check probe: answer and hang up (graceful so the ack is flushed).
          channel.close('self-check');
          return;
        }
        if (this.clientPeers.size + ctx.deferred.length >= lim.maxClients) {
          channel.destroy({ code: 'overflow', message: 'too many clients' });
          return;
        }
        const authed = { channel, peerInstanceId: out.peerInstanceId };
        if (ctx.confirmed) this.registerClient(authed);
        else ctx.deferred.push(authed);
        this.yieldWaiters.get(out.peerInstanceId)?.();
      },
      (e: unknown) => {
        ctx.preAuth--;
        if (e instanceof AuthError && e.code === 'bad-mac') this.log('rejected a connection with a bad token proof');
      },
    );
  }

  // -- keeping the endpoint ------------------------------------------------------------------

  /** A server error that is not transient, or the server closing by itself. */
  private onServerFailure(ctx: ServerCtx, err: Error): void {
    if (ctx.closing || this.disposed) return;
    ctx.closing = true;
    this.log(`leader server failed: ${err.message}`);
    if (this.ctx !== ctx) return; // a candidate: its owner (the election) handles it
    if (this.state === 'leader') this.stepDown('leader server lost');
    // else: confirmed but not yet installed; beginElection refuses to install a closed server
  }

  /** Give up leadership: close the server (never touching a path that is not ours) and drop every client. */
  private stepDown(reason: string): void {
    const ctx = this.ctx;
    if (!ctx) return;
    this.ctx = undefined;
    ctx.closing = true;
    this.stopWatcher(ctx);
    this.removeRecord();
    this.closeKeepingForeignPath(ctx);
    for (const s of [...ctx.sockets]) s.destroy();
    for (const d of ctx.deferred) d.channel.destroy({ code: 'local', message: 'stepping down' });
    ctx.deferred = [];
    this.servers.delete(ctx);
    this.log(`stepping down: ${reason}`);
    void this.beginElection(reason, 0);
  }

  private async verifyOnce(): Promise<void> {
    const ctx = this.ctx;
    if (!ctx || this.state !== 'leader' || !ctx.id) return;
    let st: { dev: number; ino: number };
    try {
      st = await this.fs.lstat(ctx.address);
    } catch (e) {
      if (code(e) === 'ENOENT') {
        await this.relisten(ctx);
        return;
      }
      this.log(`verify: cannot stat the endpoint: ${code(e) ?? String(e)}`);
      return;
    }
    if (this.disposed || this.ctx !== ctx || this.state !== 'leader') return;
    if (st.dev === ctx.id.dev && st.ino === ctx.id.ino) return;
    ctx.foreign = true;
    this.stepDown('endpoint taken over by another instance');
  }

  /** The path vanished under us: listen again on it, keeping the clients that are already connected. */
  private async relisten(old: ServerCtx): Promise<void> {
    if (this.disposed || this.ctx !== old) return;
    this.log('socket path vanished under the leader; re-listening');
    old.closing = true;
    this.stopWatcher(old);
    this.servers.delete(old);
    this.closeKeepingForeignPath(old); // path is gone: nothing to unlink; accepted connections stay up
    const l = await this.stepListen(old.address, old.sockets);
    this.alive();
    if (l.kind !== 'leader') {
      // somebody else owns the endpoint now: they win, we step down
      this.stepDown('endpoint taken over while re-listening');
      return;
    }
    const ctx = l.ctx;
    ctx.confirmed = true;
    const deferred = ctx.deferred;
    ctx.deferred = [];
    for (const a of deferred) this.registerClient(a);
    this.startWatcher(ctx);
  }

  /**
   * Close the listening server WITHOUT ever unlinking somebody else's socket. libuv unlinks the path on close
   * whoever owns it by then, so when the path belongs to another instance (different inode, or a failed
   * self-check) it is first hard-linked to a temp name and restored right after the (synchronous) unlink.
   */
  private closeKeepingForeignPath(ctx: ServerCtx): void {
    if (ctx.closed) return;
    let resolve!: () => void;
    ctx.closed = new Promise<void>((r) => (resolve = r));
    const server = ctx.server;
    let keep: string | undefined;
    if (this.ep?.kind === 'unix') {
      let st: nodeFs.Stats | undefined;
      try {
        st = nodeFs.lstatSync(ctx.address);
      } catch {
        st = undefined;
      }
      const ours = st && !ctx.foreign && ctx.id && st.dev === ctx.id.dev && st.ino === ctx.id.ino;
      if (st && !ours) {
        const tmp = `${ctx.address}.keep-${process.pid}-${randomBytes(4).toString('hex')}`;
        try {
          nodeFs.linkSync(ctx.address, tmp);
          keep = tmp;
        } catch (e) {
          // Cannot protect it (filesystem without hard links to sockets): leave the handle open and idle
          // rather than destroy another instance's endpoint. It is released when the process exits.
          this.log(`cannot preserve a foreign socket path (${code(e) ?? String(e)}); leaving the old server handle open`);
          server.unref();
          resolve();
          return;
        }
      }
    }
    server.close(() => resolve());
    if (keep) {
      try {
        nodeFs.linkSync(keep, ctx.address); // the close above unlinked the path synchronously: put it back
      } catch {
        // someone re-created it meanwhile: theirs wins
      }
      try {
        nodeFs.unlinkSync(keep);
      } catch {
        // already gone
      }
    }
  }

  private async closeServer(ctx: ServerCtx): Promise<void> {
    ctx.closing = true;
    this.stopWatcher(ctx);
    for (const s of [...ctx.sockets]) s.destroy();
    for (const d of ctx.deferred) d.channel.destroy({ code: 'local', message: 'hub closing' });
    ctx.deferred = [];
    this.servers.delete(ctx);
    if (this.ctx === ctx) this.ctx = undefined;
    this.closeKeepingForeignPath(ctx);
    await ctx.closed;
  }

  // -- directory watch (event-driven; no timers) -----------------------------------------------

  private startWatcher(ctx: ServerCtx): void {
    const dir = this.ep?.dir;
    if (this.ep?.kind !== 'unix' || !dir || ctx.watcher) return;
    const base = path.basename(ctx.address);
    try {
      const w = this.watchDir(dir, (_ev, name) => {
        const n = name ?? '';
        if (!n || n.startsWith(base)) void this.verify();
      });
      w.on('error', () => {
        try {
          w.close();
        } catch {
          // closed already
        }
      });
      ctx.watcher = w;
    } catch (e) {
      this.log(`cannot watch ${dir}: ${code(e) ?? String(e)}`);
    }
  }

  private stopWatcher(ctx: ServerCtx): void {
    try {
      ctx.watcher?.close();
    } catch {
      // closed already
    }
    ctx.watcher = undefined;
  }

  // -- leader record (so a contested bind can be recognised) -----------------------------------

  private recordPath(): string | undefined {
    return this.ep?.kind === 'unix' && this.ep.dir ? path.join(this.ep.dir, `of-${this.baseHubId}.leader`) : undefined;
  }

  private async readRecord(): Promise<{ pid: number; iid: string; gen: number } | undefined> {
    const p = this.recordPath();
    if (!p) return undefined;
    try {
      const o = JSON.parse(await fsp.readFile(p, 'utf8')) as Record<string, unknown>;
      if (typeof o.pid === 'number' && typeof o.iid === 'string' && typeof o.gen === 'number') {
        return { pid: o.pid, iid: o.iid, gen: o.gen };
      }
    } catch {
      // missing or garbage
    }
    return undefined;
  }

  private writeRecord(): void {
    const p = this.recordPath();
    if (!p) return;
    const body = JSON.stringify({ pid: process.pid, iid: this.instanceId, gen: this.gen });
    this.recordChain = this.recordChain.then(() => fsp.writeFile(p, body, { mode: 0o600 }).catch(() => undefined));
  }

  private removeRecord(): void {
    const p = this.recordPath();
    if (!p) return;
    this.recordChain = this.recordChain.then(async () => {
      try {
        const rec = await this.readRecord();
        if (rec?.iid === this.instanceId) await fsp.unlink(p);
      } catch {
        // already gone
      }
    });
  }

  // -- step 2: connect + auth -----------------------------------------------------------------

  private async connectAndAuth(address: string): Promise<ConnectResult> {
    const token = this.token;
    if (!token) return { kind: 'failed', why: 'no token' };
    const socket = this.net.createConnection(address);
    this.sockets.add(socket);
    socket.once('close', () => this.sockets.delete(socket));
    let lastErr: NodeJS.ErrnoException | undefined;
    socket.on('error', (e: NodeJS.ErrnoException) => (lastErr = e));
    const channel = new IpcChannel(socket, this.chanOpts);

    const connected = await new Promise<boolean>((resolve) => {
      let timer: TimerHandle | undefined;
      const finish = (ok: boolean): void => {
        timer?.cancel();
        sub.dispose();
        resolve(ok);
      };
      const sub = channel.closeListeners.add(() => finish(false));
      timer = this.scheduler.timeout(this.limits.ipc.connectTimeoutMs, () => finish(false));
      socket.once('connect', () => finish(true));
    });
    if (!connected) {
      const c = lastErr?.code;
      channel.destroy({ code: 'error', message: c ?? 'connect failed' });
      if (c === 'ECONNREFUSED' || c === 'ENOENT') return { kind: 'refused' };
      return { kind: 'failed', why: c ?? 'connect timeout' };
    }
    try {
      const out = await authenticateAsClient(channel, token, this.instanceBytes);
      return { kind: 'ok', authed: { channel, peerInstanceId: out.peerInstanceId } };
    } catch (e) {
      channel.destroy({ code: 'auth', message: 'auth failed' });
      if (e instanceof AuthError) {
        // Only a failed proof is certain squatting (spec 3.3); garbage and unexpected drops count once they repeat.
        if (e.code === 'bad-mac') return { kind: 'squatter' };
        if (e.code === 'protocol' || e.code === 'closed') return { kind: 'garbage', why: `${e.code}: ${e.message}` };
        return { kind: 'failed', why: `auth ${e.code}: ${e.message}` };
      }
      return { kind: 'failed', why: String(e) };
    }
  }

  // -- lock -----------------------------------------------------------------------------------

  private async lstatOrUndefined(p: string): Promise<{ ino: number; isSocket(): boolean } | undefined> {
    try {
      return await this.fs.lstat(p);
    } catch {
      return undefined;
    }
  }

  private async releaseHeldLock(): Promise<void> {
    const held = this.heldLock;
    if (!held) return;
    this.heldLock = undefined;
    await releaseLock(held.path, held.nonce, this.fs);
  }

  // -- timers ---------------------------------------------------------------------------------

  private sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const entry = {
        timer: undefined as unknown as TimerHandle,
        done: () => resolve(),
      };
      entry.timer = this.scheduler.timeout(ms, () => {
        this.sleepers.delete(entry);
        resolve();
      });
      this.sleepers.add(entry);
    });
  }
}
