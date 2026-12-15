// UDP discovery (spec §6). Everything with side effects is injected: the socket factory (dgram-like),
// the network interface enumerator, the scheduler (the ONLY timer source, spec §2.1), randomness and
// the "is this id pinned" predicate. No timers exist unless the refresh is active or a one-shot is in
// flight (reply delay, self-loopback check, query settle).

import dgram from 'node:dgram';
import { randomBytes as nodeRandomBytes, randomInt as nodeRandomInt } from 'node:crypto';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import { b64 } from './bytes';
import type { Identity } from './keys';
import { DEFAULT_LIMITS, type Limits } from './limits';
import { decodeDiscovery, encodeAnnounce, encodeBye, encodeQuery, QN_BYTES } from './protocol';
import type { DiscoveryPacket } from './protocol';
import { LruMap, LruSet, WindowLimiter } from './ratelimit';
import { RealScheduler, type Scheduler, type TimerHandle } from './scheduler';

// ---------------------------------------------------------------------------------------------
// Injected socket / interface shapes
// ---------------------------------------------------------------------------------------------

/** The subset of `dgram.Socket` that Discovery uses. Tests pass fakes. */
export interface UdpSocketLike {
  bind(port: number, address: string, callback?: () => void): unknown;
  send(msg: Uint8Array, port: number, address: string, callback?: (error: Error | null) => void): unknown;
  close(callback?: () => void): unknown;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(event: string, listener: (...args: any[]) => void): unknown;
  addMembership(multicastAddress: string, multicastInterface?: string): void;
  setMulticastInterface(multicastInterface: string): void;
  setMulticastTTL(ttl: number): unknown;
  setBroadcast(flag: boolean): void;
  address(): { address: string; port: number };
}

/** `role` tells fakes (and logs) what the socket is for; real dgram sockets ignore it. */
export type SocketRole = 'listener' | 'reply' | 'sender';
export type SocketFactory = (opts: { reuseAddr: boolean; role?: SocketRole }) => UdpSocketLike;

export const defaultSocketFactory: SocketFactory = (o) =>
  dgram.createSocket({ type: 'udp4', reuseAddr: o.reuseAddr }) as unknown as UdpSocketLike;

/** Shape of one entry of `os.networkInterfaces()`. */
export interface InterfaceInfoLike {
  address: string;
  netmask: string;
  family: string | number;
  internal: boolean;
  mac?: string;
  cidr?: string | null;
}
export type NetworkInterfacesLike = Record<string, readonly InterfaceInfoLike[] | undefined>;

export interface EligibleInterface {
  name: string;
  /** IPv4 address of the interface. */
  address: string;
  netmask: string;
  /** Directed broadcast address, or undefined when the subnet has none (/31, /32). */
  broadcast: string | undefined;
}

// ---------------------------------------------------------------------------------------------
// IPv4 helpers and the §6 interface eligibility filter
// ---------------------------------------------------------------------------------------------

/** Strict dotted quad ("1.2.3.4", no leading zeros, no whitespace) to uint32, or undefined. */
export function parseIPv4(s: unknown): number | undefined {
  if (typeof s !== 'string') return undefined;
  const parts = s.split('.');
  if (parts.length !== 4) return undefined;
  let n = 0;
  for (const p of parts) {
    if (!/^(0|[1-9][0-9]{0,2})$/.test(p)) return undefined;
    const v = Number(p);
    if (v > 255) return undefined;
    n = n * 256 + v;
  }
  return n;
}

export function ipv4ToString(n: number): string {
  return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
}

/** Spec §6: name prefixes that mark virtual/tunnel interfaces (compared case-sensitively). */
// SPEC-QUESTION: the spec does not say whether prefixes are case-insensitive (only the contains-list is).
// We compare prefixes case-sensitively: every listed prefix is lowercase on macOS/Linux, and excluding
// a real Windows adapter by accident is worse than keeping an extra virtual one.
export const EXCLUDED_NAME_PREFIXES: readonly string[] = [
  'utun',
  'tun',
  'tap',
  'ppp',
  'ipsec',
  'docker',
  'br-',
  'veth',
  'vmnet',
  'vboxnet',
  'awdl',
  'llw',
  'bridge',
  'zt',
];

/** Spec §6: substrings (case-insensitive) that mark virtual adapters. */
export const EXCLUDED_NAME_PARTS: readonly string[] = ['vEthernet', 'VirtualBox', 'VMware', 'Hyper-V', 'Npcap', 'Loopback'];

function isIPv4Family(f: string | number): boolean {
  return f === 'IPv4' || f === 4;
}

/** Contiguous-ones netmask check (255.255.255.0 yes, 255.0.255.0 no). */
function maskBits(mask: number): number | undefined {
  let bits = 0;
  let i = 31;
  while (i >= 0 && ((mask >>> i) & 1) === 1) {
    bits++;
    i--;
  }
  const rest = mask & (i >= 0 ? (2 ** (i + 1) - 1) >>> 0 : 0);
  return rest === 0 ? bits : undefined;
}

export function isExcludedInterfaceName(name: string): boolean {
  if (EXCLUDED_NAME_PREFIXES.some((p) => name.startsWith(p))) return true;
  const lower = name.toLowerCase();
  return EXCLUDED_NAME_PARTS.some((p) => lower.includes(p.toLowerCase()));
}

/**
 * Spec §6 eligibility: non-internal IPv4, not 169.254/16, not point-to-point (a /32 mask) or virtual
 * (name prefix / contains lists), at most `limits.discovery.maxInterfaces` in total. One entry per
 * address (an interface with two IPv4 addresses yields two). Enumeration order is preserved.
 * Platform.ts reuses this to list "own IPs".
 */
export function listEligibleInterfaces(raw: NetworkInterfacesLike, limits: Limits = DEFAULT_LIMITS): EligibleInterface[] {
  const out: EligibleInterface[] = [];
  const seen = new Set<string>();
  for (const [name, infos] of Object.entries(raw)) {
    if (!infos || isExcludedInterfaceName(name)) continue;
    for (const info of infos) {
      if (!info || !isIPv4Family(info.family) || info.internal) continue;
      const ip = parseIPv4(info.address);
      const mask = parseIPv4(info.netmask);
      if (ip === undefined || mask === undefined) continue;
      if (ip >>> 16 === 0xa9fe) continue; // 169.254/16 link-local
      if (ip === 0) continue;
      const bits = maskBits(mask);
      if (bits === undefined || bits === 32) continue; // malformed mask, or point-to-point
      if (seen.has(info.address)) continue;
      seen.add(info.address);
      const broadcast = bits >= 31 ? undefined : ipv4ToString(((ip | ~mask) >>> 0) as number);
      out.push({ name, address: info.address, netmask: info.netmask, broadcast });
      if (out.length >= limits.discovery.maxInterfaces) return out;
    }
  }
  return out;
}

function interfaceSignature(list: readonly EligibleInterface[]): string {
  return list
    .map((i) => `${i.name}|${i.address}|${i.netmask}`)
    .sort()
    .join(';');
}

/** 127.0.0.0/8. */
function isLoopbackIPv4(ip: string): boolean {
  const a = parseIPv4(ip);
  return a !== undefined && a >>> 24 === 127;
}

function sameSubnet(ip: string, iface: EligibleInterface): boolean {
  const a = parseIPv4(ip);
  const b = parseIPv4(iface.address);
  const m = parseIPv4(iface.netmask);
  if (a === undefined || b === undefined || m === undefined) return false;
  return ((a & m) >>> 0) === ((b & m) >>> 0);
}

// ---------------------------------------------------------------------------------------------
// Public data types
// ---------------------------------------------------------------------------------------------

export interface SelfInfo {
  name: string;
  host: string;
  editor: string;
  /** Short OS label shown to peers (<= 16 chars), e.g. "macOS". */
  os: string;
}

export type DiscoveryState = 'stopped' | 'starting' | 'running' | 'unavailable';

export interface DiscoveryStatus {
  state: DiscoveryState;
  /** Present when state is 'unavailable'. */
  reason?: 'port-in-use' | 'bind-failed';
  /** Human sentence for the panel when state is 'unavailable'. */
  message?: string;
  /** The UDP port in use (or configured). */
  port: number;
}

export interface PeerAddress {
  ip: string;
  /** The peer's TCP (transfer) port as announced from this source address. */
  port: number;
  /** Scheduler monotonic ms of the last confirmation (announce echoing our qn), or null if never. */
  lastConfirmed: number | null;
}

export interface PeerInfo {
  id: string;
  /** Raw Ed25519 public key, standard base64. */
  publicKey: string;
  name: string;
  host: string;
  editor: string;
  os: string;
  /** Up to 4 candidates, best first: confirmed by recency, then unconfirmed by last seen. */
  addresses: PeerAddress[];
  /** True if reached through Connect by IP (a manual address answered one of our queries). */
  addedByIp: boolean;
  /** True if at least one address was ever confirmed. */
  confirmed: boolean;
  /** Not confirmed in the latest refresh (shown dimmed). */
  stale: boolean;
  /** Scheduler monotonic ms. */
  firstSeen: number;
  /** Scheduler monotonic ms of the last valid announce from any address. */
  lastSeen: number;
  /** Scheduler monotonic ms of the last confirmation, or null. */
  lastConfirmed: number | null;
}

export type SendErrorClass = 'permission' | 'unreachable' | 'other';

export interface SendErrorInfo {
  code: string;
  class: SendErrorClass;
  message: string;
}

export interface DiscoveryHealth {
  /** undefined until the first self-loopback check finishes. */
  loopbackOk: boolean | undefined;
  /** Last multicast/broadcast send failure since the last proof of delivery (own announce looped back). */
  lastSendError: SendErrorInfo | undefined;
  /** Sender sockets (eligible interfaces) currently open. */
  interfaceCount: number;
  /** Multicast group joins that succeeded on the listener. */
  multicastJoined: number;
  /** An error marked the network for a rebuild at the next refreshNetwork(). */
  needsRebuild: boolean;
  /** Convenience: show the "Can't see someone?" hints softly expanded (spec §6 health hint). */
  suspect: boolean;
}

export interface DiscoverySnapshot {
  status: DiscoveryStatus;
  peers: PeerInfo[];
  refreshActive: boolean;
  /** False while a query round is still inside its reply window (UI may defer dimming until true). */
  roundSettled: boolean;
  health: DiscoveryHealth;
  /** Connect-by-IP addresses that are re-queried on every refresh. */
  manual: Array<{ ip: string; port: number }>;
}

export interface DiscoveryEvents {
  'peers-changed': [peers: PeerInfo[]];
  'health-changed': [health: DiscoveryHealth];
  'state-changed': [status: DiscoveryStatus];
}

export interface DiscoveryStats {
  received: number;
  oversize: number;
  rateLimitedIp: number;
  rateLimitedGlobal: number;
  invalid: number;
  duplicates: number;
  replays: number;
  ownIgnored: number;
  perIpCapped: number;
  tableFull: number;
  queriesReceived: number;
  /** Queries ignored because the claimed source was not a unicast address. */
  nonUnicastQueries: number;
  repliesScheduled: number;
  repliesRateLimited: number;
  repliesSent: number;
  announcesSent: number;
  queriesSent: number;
}

export type ManualResult =
  | { ok: true; ip: string; port: number }
  | { ok: false; reason: 'invalid-ip' | 'invalid-port' | 'unavailable' | 'too-many' | 'send-failed'; code?: string };

export interface DiscoveryOptions {
  scheduler?: Scheduler;
  limits?: Limits;
  createSocket?: SocketFactory;
  networkInterfaces?: () => NetworkInterfacesLike;
  /** Pinned devices are never evicted from the peer table (spec §6). */
  isPinned?: (id: string) => boolean;
  randomBytes?: (n: number) => Buffer;
  /** Uniform integer in [0, maxExclusive). */
  randomInt?: (maxExclusive: number) => number;
  log?: (message: string) => void;
  /** Defaults to this process's platform; tests set it. */
  platform?: NodeJS.Platform;
}

/** Parse the Connect-by-IP input "a.b.c.d" or "a.b.c.d:port" (spec §6). */
export function parseConnectInput(
  text: string,
  defaultPort: number = DEFAULT_LIMITS.discovery.port,
): { ok: true; ip: string; port: number } | { ok: false; reason: 'invalid-ip' | 'invalid-port' } {
  const t = text.trim();
  const i = t.indexOf(':');
  const ipText = i === -1 ? t : t.slice(0, i);
  const n = parseIPv4(ipText);
  // Not usable as a unicast target: 0.0.0.0/8, multicast and above (224.0.0.0+, includes broadcast).
  if (n === undefined || n >>> 24 === 0 || n >>> 24 >= 224) return { ok: false, reason: 'invalid-ip' };
  let port = defaultPort;
  if (i !== -1) {
    const pt = t.slice(i + 1);
    if (!/^[1-9][0-9]{0,4}$/.test(pt)) return { ok: false, reason: 'invalid-port' };
    port = Number(pt);
    if (port > 65535) return { ok: false, reason: 'invalid-port' };
  }
  return { ok: true, ip: ipText, port };
}

export function classifySendError(code: string | undefined): SendErrorClass {
  if (code === 'EPERM' || code === 'EACCES') return 'permission';
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH' || code === 'ENETDOWN') return 'unreachable';
  return 'other';
}

// ---------------------------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------------------------

interface Sender {
  iface: EligibleInterface;
  sock: UdpSocketLike;
}

interface Network {
  /** Shared multicast/broadcast listener on the discovery port (reuseAddr: several editors may share it). */
  listener: UdpSocketLike;
  /**
   * Dedicated unicast reply socket on an ephemeral port, NOT shared with anything. Its port goes into
   * every query's replyPort, so replies reach the instance that asked even when another editor on this
   * machine shares the listener port (unicast to a shared port is delivered to only one socket).
   * It feeds the same intake path as the listener.
   */
  reply: UdpSocketLike;
  replyPort: number;
  senders: Sender[];
  eligible: EligibleInterface[];
  sig: string;
  joined: number;
  /** False while build() is still binding: socket errors then belong to the bind promise, not to health. */
  ready: boolean;
}

interface Candidate {
  ip: string;
  port: number;
  lastConfirmed: number | null;
  lastSeen: number;
}

interface PeerRec {
  id: string;
  publicKey: string;
  name: string;
  host: string;
  editor: string;
  os: string;
  /** Highest accepted `ts` (the peer's wall clock). Forgotten when the entry is removed (spec §6). */
  ts: number;
  candidates: Candidate[];
  firstSeen: number;
  lastSeen: number;
  lastConfirmed: number | null;
  manualKeys: Set<string>;
}

interface NonceEntry {
  at: number;
  manualKey?: string;
}

type AnnouncePacket = Extract<DiscoveryPacket, { kind: 'announce' }>;
type ByePacket = Extract<DiscoveryPacket, { kind: 'bye' }>;
type QueryPacket = Extract<DiscoveryPacket, { kind: 'query' }>;

const manualKey = (ip: string, port: number): string => `${ip}:${port}`;

function newStats(): DiscoveryStats {
  return {
    received: 0,
    oversize: 0,
    rateLimitedIp: 0,
    rateLimitedGlobal: 0,
    invalid: 0,
    duplicates: 0,
    replays: 0,
    ownIgnored: 0,
    perIpCapped: 0,
    tableFull: 0,
    queriesReceived: 0,
    nonUnicastQueries: 0,
    repliesScheduled: 0,
    repliesRateLimited: 0,
    repliesSent: 0,
    announcesSent: 0,
    queriesSent: 0,
  };
}

// ---------------------------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------------------------

export class Discovery extends EventEmitter<DiscoveryEvents> {
  readonly stats: DiscoveryStats = newStats();

  private readonly limits: Limits;
  private readonly scheduler: Scheduler;
  private readonly factory: SocketFactory;
  private readonly nics: () => NetworkInterfacesLike;
  private readonly isPinned: (id: string) => boolean;
  private readonly rndBytes: (n: number) => Buffer;
  private readonly rndInt: (maxExclusive: number) => number;
  private readonly log: (message: string) => void;
  private readonly platform: NodeJS.Platform;

  // identity / announce content
  private self: SelfInfo | undefined;
  private identity: Identity | undefined;
  private tcpPort = 0;
  private lastOwnTs = 0;

  // sockets
  private net: Network | undefined;
  private listenPort: number;
  private status: DiscoveryStatus;
  private needsRebuild = false;
  private op: Promise<unknown> = Promise.resolve();

  // peers
  private readonly peers = new Map<string, PeerRec>();
  private seen: LruSet<string>;
  /** id -> {bye ts, when}: for 60 s after a valid bye, announces with ts <= the bye's are replays (bounded LRU). */
  private readonly tombstones: LruMap<string, { ts: number; at: number }>;
  private readonly nonces: LruMap<string, NonceEntry>;
  private readonly manual = new Map<string, { ip: string; port: number }>();
  private lastQueryAt: number | undefined;
  private lastPruneAt = Number.NEGATIVE_INFINITY;

  // limiters (monotonic clock)
  private readonly intakeIp: WindowLimiter;
  private readonly intakeGlobal: WindowLimiter;
  private readonly replyKey: WindowLimiter;
  private readonly replyGlobal: WindowLimiter;

  // timers
  private refreshWanted = false;
  private refreshTimer: TimerHandle | undefined;
  private settleTimer: TimerHandle | undefined;
  private loopbackTimer: TimerHandle | undefined;
  private loopbackSinceTs = 0;
  private readonly replyTimers = new Set<TimerHandle>();

  // health
  private loopbackOk: boolean | undefined;
  private lastSendError: SendErrorInfo | undefined;
  private lastHealthKey = '';

  constructor(opts: DiscoveryOptions = {}) {
    super();
    this.limits = opts.limits ?? DEFAULT_LIMITS;
    this.scheduler = opts.scheduler ?? new RealScheduler();
    this.factory = opts.createSocket ?? defaultSocketFactory;
    this.nics = opts.networkInterfaces ?? ((): NetworkInterfacesLike => os.networkInterfaces() as NetworkInterfacesLike);
    this.isPinned = opts.isPinned ?? (() => false);
    this.rndBytes = opts.randomBytes ?? ((n) => nodeRandomBytes(n));
    this.rndInt = opts.randomInt ?? ((max) => nodeRandomInt(max));
    this.log = opts.log ?? (() => undefined);
    this.platform = opts.platform ?? process.platform;
    const d = this.limits.discovery;
    this.listenPort = d.port;
    this.status = { state: 'stopped', port: d.port };
    this.seen = new LruSet(d.lruEntries);
    this.nonces = new LruMap(d.lruEntries);
    this.tombstones = new LruMap(d.lruEntries);
    const mono = (): number => this.scheduler.monotonic();
    this.intakeIp = new WindowLimiter({ max: d.intakePerIpPerSec, windowMs: 1000, maxKeys: d.lruEntries }, mono);
    this.intakeGlobal = new WindowLimiter({ max: d.intakeGlobalPerSec, windowMs: 1000, maxKeys: 1 }, mono);
    this.replyKey = new WindowLimiter({ max: d.replyPerKeyPerSec, windowMs: 1000, maxKeys: d.lruEntries }, mono);
    this.replyGlobal = new WindowLimiter({ max: d.replyGlobalPerSec, windowMs: 1000, maxKeys: 1 }, mono);
  }

  // ---- public: state ------------------------------------------------------------------------

  /** The effective UDP listener port (differs from the configured one only when configured as 0). */
  get port(): number {
    return this.listenPort;
  }

  /** The dedicated unicast reply port put in every query (0 while no sockets are open). */
  get replyPort(): number {
    return this.net?.replyPort ?? 0;
  }

  get state(): DiscoveryStatus {
    return { ...this.status };
  }

  get health(): DiscoveryHealth {
    return this.computeHealth();
  }

  get refreshActive(): boolean {
    return this.refreshTimer !== undefined;
  }

  /** Raw datagram counters, for tests and diagnostics. */
  getStats(): DiscoveryStats {
    return { ...this.stats };
  }

  /** Plain-object snapshot. Lazily expires peers unseen for 60 s (spec §6; no background timer). */
  snapshot(): DiscoverySnapshot {
    this.prune(true);
    return {
      status: this.state,
      peers: this.peerList(),
      refreshActive: this.refreshActive,
      roundSettled: this.roundSettled(),
      health: this.computeHealth(),
      manual: [...this.manual.values()].map((m) => ({ ...m })),
    };
  }

  /**
   * Note: getPeers/getPeer/snapshot lazily expire stale peers and may emit 'peers-changed' from inside
   * the call (re-entrancy: a listener calling back into them sees the already-pruned table).
   * PeerInfo times (firstSeen/lastSeen/lastConfirmed) are the scheduler's MONOTONIC ms, not wall clock.
   */
  getPeers(): PeerInfo[] {
    this.prune(true);
    return this.peerList();
  }

  getPeer(id: string): PeerInfo | undefined {
    this.prune(true);
    const p = this.peers.get(id);
    return p ? this.toInfo(p) : undefined;
  }

  // ---- public: lifecycle --------------------------------------------------------------------

  /**
   * Open the sockets and announce. Resolves with the resulting status: 'running', or 'unavailable'
   * when the UDP port cannot be bound (spec §6 "Port in use"). Allowed when stopped or unavailable.
   */
  start(self: SelfInfo, identity: Identity, tcpPort: number): Promise<DiscoveryStatus> {
    return this.enqueue(async () => {
      if (this.status.state === 'running' || this.status.state === 'starting') throw new Error('Discovery already started');
      // Validate the announce content up front (throws ProtocolError for an unusable name/host/port).
      encodeAnnounce(identity, { ...self, tcpPort, ts: 0 }, this.limits);
      this.self = { ...self };
      this.identity = identity;
      this.tcpPort = tcpPort;
      this.setStatus({ state: 'starting', port: this.listenPort });
      if (await this.build()) this.announce();
      return this.state;
    });
  }

  /** Re-announce when name/host/editor/os or the TCP port changed (no-op otherwise). */
  updateSelf(self: SelfInfo, tcpPort: number): Promise<void> {
    return this.enqueue(async () => {
      if (!this.identity || this.status.state === 'stopped') return;
      const prev = this.self;
      const changed =
        !prev ||
        prev.name !== self.name ||
        prev.host !== self.host ||
        prev.editor !== self.editor ||
        prev.os !== self.os ||
        this.tcpPort !== tcpPort;
      if (!changed) return;
      encodeAnnounce(this.identity, { ...self, tcpPort, ts: 0 }, this.limits);
      this.self = { ...self };
      this.tcpPort = tcpPort;
      if (this.status.state === 'running') this.announce();
    });
  }

  /**
   * Send a best-effort bye, close every socket and cancel every timer. Clears the peer table (spec §1:
   * off means no sockets and no peer list). Safe to call repeatedly.
   */
  stop(): Promise<void> {
    return this.enqueue(async () => {
      if (this.status.state === 'stopped') return;
      const wasRunning = this.status.state === 'running';
      this.cancelTimers();
      this.refreshWanted = false;
      const net = this.net;
      const identity = this.identity;
      this.setStatus({ state: 'stopped', port: this.listenPort });
      if (wasRunning && net && identity) {
        try {
          const bye = encodeBye(identity, this.nextTs(), this.limits);
          await this.flush(this.fanoutVia(net, bye, 'bye'));
        } catch (e) {
          this.log(`bye failed: ${String(e)}`);
        }
      }
      await this.closeNet();
      this.self = undefined;
      this.identity = undefined;
      this.needsRebuild = false;
      this.loopbackOk = undefined;
      this.lastSendError = undefined;
      this.nonces.clear();
      this.tombstones.clear();
      this.seen = new LruSet(this.limits.discovery.lruEntries);
      this.manual.clear();
      this.lastQueryAt = undefined;
      const had = this.peers.size > 0;
      this.peers.clear();
      if (had) this.safeEmit('peers-changed', []);
      this.emitHealthIfChanged();
    });
  }

  /**
   * Diff the eligible interfaces against the open sockets and rebuild only if they changed or an error
   * marked the network (spec §2.3, §6). Also retries a failed bind ('unavailable'). Resolves true if
   * sockets were rebuilt (and re-announced). Called on window focus / panel visible / error events.
   */
  refreshNetwork(): Promise<boolean> {
    return this.enqueue(async () => {
      if (!this.identity || !this.self) return false;
      if (this.status.state === 'unavailable') {
        this.setStatus({ state: 'starting', port: this.listenPort });
        const ok = await this.build();
        if (ok) this.announce();
        return ok;
      }
      if (this.status.state !== 'running' || !this.net) return false;
      const sig = interfaceSignature(listEligibleInterfaces(this.nics(), this.limits));
      if (!this.needsRebuild && sig === this.net.sig) return false;
      await this.closeNet();
      if (await this.build()) this.announce();
      return true;
    });
  }

  // ---- public: refresh / queries ------------------------------------------------------------

  /**
   * Start or stop the single repeating refresh timer (tag 'discovery-refresh', every 20 s). It does NOT
   * send a query by itself when activated: call queryNow() for the immediate query on panel-visible.
   */
  setRefreshActive(active: boolean): void {
    this.refreshWanted = active;
    this.applyRefreshTimer();
  }

  /** Send one query now (multicast + directed broadcast, plus a unicast query per Connect-by-IP address). */
  queryNow(): void {
    const net = this.net;
    if (this.status.state !== 'running' || !net) return;
    this.prune(true);
    const now = this.scheduler.monotonic();
    this.lastQueryAt = now;
    const qn = this.rndBytes(QN_BYTES);
    this.nonces.set(b64(qn), { at: now });
    try {
      const buf = encodeQuery(qn, net.replyPort, this.limits);
      this.stats.queriesSent++;
      void this.fanoutVia(net, buf, 'query');
    } catch (e) {
      this.log(`query encode failed: ${String(e)}`);
    }
    for (const m of this.manual.values()) void this.queryManual(m.ip, m.port);
    this.settleTimer?.cancel();
    this.settleTimer = this.scheduler.timeout(this.limits.discovery.refreshSettleMs, () => {
      this.settleTimer = undefined;
      this.prune(false);
      this.emitPeersChanged();
    });
  }

  /**
   * Connect by IP (spec §6): validate, send a unicast query, remember the address so every refresh
   * re-queries it. The reply adds the peer tagged addedByIp. The query carries our dedicated reply
   * port, so the answer reaches this instance. Limitation: the unicast query itself goes to the
   * target's shared discovery port, so on a machine running two editors it reaches only one of them.
   * The maxManual slot is reserved before the awaited send (concurrent calls cannot exceed the cap)
   * and rolled back if the send fails.
   */
  async addManual(ip: string, port: number = this.limits.discovery.port): Promise<ManualResult> {
    if (typeof ip !== 'string') return { ok: false, reason: 'invalid-ip' };
    if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, reason: 'invalid-port' };
    const parsed = parseConnectInput(ip, port);
    if (!parsed.ok) return { ok: false, reason: parsed.reason };
    if (this.status.state !== 'running') return { ok: false, reason: 'unavailable' };
    const key = manualKey(parsed.ip, parsed.port);
    const isNew = !this.manual.has(key);
    if (isNew && this.manual.size >= this.limits.discovery.maxManual) return { ok: false, reason: 'too-many' };
    this.manual.set(key, { ip: parsed.ip, port: parsed.port });
    const err = await this.queryManual(parsed.ip, parsed.port);
    if (err) {
      if (isNew) this.manual.delete(key);
      return { ok: false, reason: 'send-failed', code: (err as NodeJS.ErrnoException).code };
    }
    return { ok: true, ip: parsed.ip, port: parsed.port };
  }

  removeManual(ip: string, port: number = this.limits.discovery.port): boolean {
    const key = manualKey(ip, port);
    if (!this.manual.delete(key)) return false;
    let changed = false;
    for (const p of this.peers.values()) if (p.manualKeys.delete(key)) changed = true;
    if (changed) this.emitPeersChanged();
    return true;
  }

  // ---- queue --------------------------------------------------------------------------------

  /** start/stop/refreshNetwork run strictly one after another. */
  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.op.then(fn, fn);
    this.op = run.catch(() => undefined);
    return run;
  }

  // ---- sockets ------------------------------------------------------------------------------

  private setStatus(next: DiscoveryStatus): void {
    const prev = this.status;
    this.status = next;
    if (prev.state !== next.state || prev.reason !== next.reason) this.safeEmit('state-changed', { ...next });
  }

  /** Build listener + reply socket + senders. Sets status running/unavailable. Returns true on running. */
  private async build(): Promise<boolean> {
    const d = this.limits.discovery;
    this.needsRebuild = false;
    this.lastSendError = undefined;
    this.loopbackOk = undefined;
    const eligible = listEligibleInterfaces(this.nics(), this.limits);
    const listener = this.factory({ reuseAddr: true, role: 'listener' });
    const reply = this.factory({ reuseAddr: false, role: 'reply' });
    const net: Network = {
      listener,
      reply,
      replyPort: 0,
      senders: [],
      eligible,
      sig: interfaceSignature(eligible),
      joined: 0,
      ready: false,
    };
    this.net = net;
    for (const [sock, where] of [[listener, 'listener'], [reply, 'reply']] as const) {
      sock.on('error', (err: Error) => this.onSocketError(net, where, err));
      sock.on('message', (msg: Buffer, rinfo: { address: string; port: number }) => this.onDatagram(net, msg, rinfo));
    }
    let binding: 'listener' | 'reply' = 'listener';
    try {
      await bindSocket(listener, d.port, '0.0.0.0');
      binding = 'reply';
      await bindSocket(reply, 0, '0.0.0.0');
      net.replyPort = reply.address().port;
    } catch (e) {
      await this.closeNet();
      const code = (e as NodeJS.ErrnoException).code;
      // Windows reports a shared-port bind that conflicts with another program's exclusive bind (or a port in a reserved range)
      // as EACCES, where Linux and macOS say EADDRINUSE: for the discovery port that is "in use" too.
      const inUse = code === 'EADDRINUSE' || (this.platform === 'win32' && code === 'EACCES' && binding === 'listener');
      // A failed bind is not a send error: leave no stale health state behind.
      this.needsRebuild = false;
      this.lastSendError = undefined;
      this.setStatus({
        state: 'unavailable',
        reason: inUse ? 'port-in-use' : 'bind-failed',
        message: inUse
          ? `Discovery unavailable on this computer (port ${d.port} in use)`
          : `Discovery unavailable on this computer (${code ?? String(e)})`,
        port: d.port,
      });
      this.applyRefreshTimer();
      this.emitHealthIfChanged();
      return false;
    }
    try {
      this.listenPort = listener.address().port;
    } catch {
      this.listenPort = d.port;
    }
    for (const iface of eligible) {
      try {
        listener.addMembership(d.group, iface.address);
        net.joined++;
      } catch (e) {
        this.log(`multicast join failed on ${iface.name} (${iface.address}): ${String(e)}`);
      }
    }
    const senders = await Promise.all(eligible.map((iface) => this.openSender(net, iface)));
    for (const s of senders) if (s) net.senders.push(s);
    // The network may have been torn down (stop) while binding.
    if (this.net !== net) {
      for (const s of net.senders) closeQuiet(s.sock);
      closeQuiet(listener);
      closeQuiet(reply);
      return false;
    }
    net.ready = true;
    this.setStatus({ state: 'running', port: this.listenPort });
    this.applyRefreshTimer();
    this.emitHealthIfChanged();
    return true;
  }

  /**
   * Open the sender for one interface. A failure here (address not bindable, option rejected) is logged
   * and the interface is skipped; it does NOT mark the network for rebuild, because the interface set
   * (net.sig) is unchanged and retrying on every focus event would only repeat the same failure. It is
   * retried whenever the eligible-interface signature changes.
   */
  private async openSender(net: Network, iface: EligibleInterface): Promise<Sender | undefined> {
    const d = this.limits.discovery;
    const sock = this.factory({ reuseAddr: false, role: 'sender' });
    sock.on('error', (err: Error) => this.onSocketError(net, `sender ${iface.address}`, err));
    try {
      await bindSocket(sock, 0, iface.address);
    } catch (e) {
      this.log(`sender bind failed on ${iface.name} (${iface.address}): ${String(e)}`);
      closeQuiet(sock);
      return undefined;
    }
    try {
      sock.setMulticastInterface(iface.address);
      sock.setMulticastTTL(d.ttl);
      sock.setBroadcast(true);
    } catch (e) {
      this.log(`sender setup failed on ${iface.name}: ${String(e)}`);
    }
    return { iface, sock };
  }

  private async closeNet(): Promise<void> {
    const net = this.net;
    this.net = undefined;
    if (!net) return;
    await Promise.all([net.listener, net.reply, ...net.senders.map((s) => s.sock)].map(closeSocket));
  }

  private onSocketError(net: Network, where: string, err: Error): void {
    if (net !== this.net || !net.ready) return; // errors while binding are handled by the bind promise
    this.log(`discovery socket error (${where}): ${err.message}`);
    this.needsRebuild = true;
    this.noteSendError(err, 'fanout', net);
    this.emitHealthIfChanged();
  }

  // ---- sending ------------------------------------------------------------------------------

  /**
   * Strictly increasing, one per packet we build (every copy of a packet that goes out on several interfaces shares it). Receivers
   * drop a second unsolicited announce with the same (id, ts, address) as a duplicate, so two different announces in one
   * millisecond (a rename right after another) would lose the later name at every peer that heard both.
   */
  private nextTs(): number {
    const ts = Math.max(Math.floor(this.scheduler.now()), this.lastOwnTs + 1);
    this.lastOwnTs = ts;
    return ts;
  }

  private announce(): void {
    const net = this.net;
    if (this.status.state !== 'running' || !net || !this.identity || !this.self) return;
    const ts = this.nextTs();
    let buf: Buffer;
    try {
      buf = encodeAnnounce(this.identity, { ...this.self, tcpPort: this.tcpPort, ts }, this.limits);
    } catch (e) {
      this.log(`announce encode failed: ${String(e)}`);
      return;
    }
    this.stats.announcesSent++;
    void this.fanoutVia(net, buf, 'announce');
    this.startLoopbackCheck(ts);
  }

  /** Datagram to the multicast group and to each interface's directed broadcast address. */
  private fanoutVia(net: Network, buf: Buffer, _what: string): Promise<unknown> {
    const d = this.limits.discovery;
    const sends: Array<Promise<Error | null>> = [];
    for (const s of net.senders) {
      sends.push(this.sendDatagram(net, s.sock, buf, this.listenPort, d.group, 'fanout'));
      if (s.iface.broadcast) sends.push(this.sendDatagram(net, s.sock, buf, this.listenPort, s.iface.broadcast, 'fanout'));
    }
    return Promise.all(sends);
  }

  private pickSocket(ip: string): UdpSocketLike | undefined {
    const net = this.net;
    if (!net) return undefined;
    const match = net.senders.find((s) => sameSubnet(ip, s.iface));
    if (match) return match.sock;
    // A loopback destination (Connect by IP to 127.0.0.1: another editor on this computer) is not reachable from a socket
    // bound to a LAN address on Windows (the send fails, EADDRNOTAVAIL: that address does not belong to the loopback
    // interface), where Linux and macOS route it anyway. The listener is bound to 0.0.0.0, so the OS picks a source address
    // that fits the route. Replies go to the reply port, which the query carries, so the source socket does not matter.
    if (isLoopbackIPv4(ip)) return net.listener;
    return net.senders[0]?.sock ?? net.listener;
  }

  private sendDatagram(
    net: Network,
    sock: UdpSocketLike,
    buf: Buffer,
    port: number,
    address: string,
    scope: 'fanout' | 'unicast',
  ): Promise<Error | null> {
    return new Promise((resolve) => {
      try {
        sock.send(buf, port, address, (err) => {
          if (err) this.noteSendError(err, scope, net);
          resolve(err ?? null);
        });
      } catch (e) {
        const err = e instanceof Error ? e : new Error(String(e));
        this.noteSendError(err, scope, net);
        resolve(err);
      }
    });
  }

  /** Multicast/broadcast failures feed the health hint and mark the network for rebuild. */
  private noteSendError(err: Error, scope: 'fanout' | 'unicast', net: Network): void {
    if (net !== this.net) return;
    if (scope === 'unicast') {
      this.log(`unicast send failed: ${err.message}`);
      return;
    }
    const code = (err as NodeJS.ErrnoException).code ?? 'UNKNOWN';
    this.lastSendError = { code, class: classifySendError(code), message: err.message };
    this.needsRebuild = true;
    this.emitHealthIfChanged();
  }

  private async queryManual(ip: string, port: number): Promise<Error | null> {
    const net = this.net;
    if (!net) return new Error('not running');
    const key = manualKey(ip, port);
    const qn = this.rndBytes(QN_BYTES);
    this.nonces.set(b64(qn), { at: this.scheduler.monotonic(), manualKey: key });
    const sock = this.pickSocket(ip);
    if (!sock) return new Error('no socket');
    try {
      const buf = encodeQuery(qn, net.replyPort, this.limits);
      this.stats.queriesSent++;
      return await this.sendDatagram(net, sock, buf, port, ip, 'unicast');
    } catch (e) {
      return e instanceof Error ? e : new Error(String(e));
    }
  }

  /** Wait for sends to finish, but never longer than byeFlushMs. */
  private flush(p: Promise<unknown>): Promise<void> {
    return new Promise((resolve) => {
      const cap = this.scheduler.timeout(this.limits.discovery.byeFlushMs, () => resolve());
      void p.then(() => {
        cap.cancel();
        resolve();
      });
    });
  }

  // ---- self-loopback health check -----------------------------------------------------------

  private startLoopbackCheck(ts: number): void {
    if (this.loopbackTimer) return; // a check is in flight; it will also observe this announce
    this.loopbackSinceTs = ts;
    this.loopbackTimer = this.scheduler.timeout(this.limits.discovery.selfLoopbackMs, () => {
      this.loopbackTimer = undefined;
      this.loopbackOk = false;
      this.emitHealthIfChanged();
    });
  }

  private onOwnAnnounce(pkt: AnnouncePacket): void {
    if (!this.loopbackTimer || pkt.ts < this.loopbackSinceTs) return;
    this.loopbackTimer.cancel();
    this.loopbackTimer = undefined;
    this.loopbackOk = true;
    this.lastSendError = undefined; // delivery is proven
    this.emitHealthIfChanged();
  }

  private computeHealth(): DiscoveryHealth {
    const net = this.net;
    const lastSendError = this.lastSendError ? { ...this.lastSendError } : undefined;
    return {
      loopbackOk: this.loopbackOk,
      lastSendError,
      interfaceCount: net?.senders.length ?? 0,
      multicastJoined: net?.joined ?? 0,
      needsRebuild: this.needsRebuild,
      suspect: this.loopbackOk === false || (lastSendError !== undefined && lastSendError.class !== 'other'),
    };
  }

  private emitHealthIfChanged(): void {
    const h = this.computeHealth();
    const key = JSON.stringify(h);
    if (key === this.lastHealthKey) return;
    this.lastHealthKey = key;
    this.safeEmit('health-changed', h);
  }

  // ---- timers -------------------------------------------------------------------------------

  private applyRefreshTimer(): void {
    const want = this.refreshWanted && this.status.state === 'running';
    if (want && !this.refreshTimer) {
      this.refreshTimer = this.scheduler.repeating(this.limits.discovery.refreshEveryMs, () => this.queryNow(), 'discovery-refresh');
    } else if (!want && this.refreshTimer) {
      this.refreshTimer.cancel();
      this.refreshTimer = undefined;
    }
  }

  private cancelTimers(): void {
    this.refreshTimer?.cancel();
    this.refreshTimer = undefined;
    this.settleTimer?.cancel();
    this.settleTimer = undefined;
    this.loopbackTimer?.cancel();
    this.loopbackTimer = undefined;
    for (const t of this.replyTimers) t.cancel();
    this.replyTimers.clear();
  }

  // ---- intake -------------------------------------------------------------------------------

  private onDatagram(net: Network, msg: Buffer, rinfo: { address: string; port: number }): void {
    if (net !== this.net || this.status.state !== 'running') return;
    try {
      this.handleDatagram(msg, rinfo.address, rinfo.port);
    } catch (e) {
      this.log(`discovery intake error: ${String(e)}`);
    }
  }

  private handleDatagram(msg: Buffer, ip: string, _srcPort: number): void {
    this.stats.received++;
    // Cheap checks first, all BEFORE any parsing or signature verification (spec §6).
    if (msg.length > this.limits.discovery.maxDatagramBytes) {
      this.stats.oversize++;
      return;
    }
    if (!this.intakeIp.tryTake(ip)) {
      this.stats.rateLimitedIp++;
      return;
    }
    if (!this.intakeGlobal.tryTake('*')) {
      this.stats.rateLimitedGlobal++;
      return;
    }
    const r = decodeDiscovery(msg, this.limits);
    if (!r.ok) {
      this.stats.invalid++;
      return;
    }
    const now = this.scheduler.monotonic();
    this.maybePrune(now);
    const pkt = r.value;
    switch (pkt.kind) {
      case 'announce':
        this.handleAnnounce(pkt, ip, now);
        break;
      case 'bye':
        this.handleBye(pkt, ip, now);
        break;
      case 'query':
        this.handleQuery(pkt, ip);
        break;
    }
  }

  private handleAnnounce(pkt: AnnouncePacket, ip: string, now: number): void {
    if (pkt.id === this.identity?.deviceId) {
      this.stats.ownIgnored++;
      this.onOwnAnnounce(pkt);
      return;
    }
    const qnB64 = pkt.qn ? b64(pkt.qn) : '';
    if (!this.seen.add(`a|${pkt.id}|${pkt.ts}|${ip}|${qnB64}`)) {
      this.stats.duplicates++;
      return;
    }
    const tomb = this.tombstones.peek(pkt.id);
    if (tomb) {
      if (now - tomb.at >= this.limits.discovery.peerExpiryMs) this.tombstones.delete(pkt.id);
      else if (pkt.ts <= tomb.ts) {
        // An old announce replayed after the peer said bye must not resurrect it.
        this.stats.replays++;
        return;
      }
    }
    let p = this.peers.get(pkt.id);
    if (p && pkt.ts < p.ts) {
      this.stats.replays++;
      return;
    }
    // qn is not bound to the replier's address: a confirming reply relayed from another IP inside the
    // nonce TTL also confirms that IP. Accepted on purpose; the handshake's identity check
    // (hash(pk) == intended id, spec §7) is the real authentication, and the TTL bounds the window.
    const nonce = pkt.qn ? this.liveNonce(qnB64, now) : undefined;
    const confirm = nonce !== undefined;

    const before = p ? this.viewSig(p) : undefined;
    let evicted = false;
    const hasIp = p?.candidates.some((c) => c.ip === ip) ?? false;
    if (!hasIp && this.countPeersWithIp(ip, pkt.id) >= this.limits.discovery.maxPeersPerIp) {
      // The per-IP cap is meant to stop one source filling the table. A confirming reply (it answers
      // our own fresh query) or a pinned device is not blocked by it: it displaces the oldest
      // unconfirmed, non-pinned peer on that IP instead. Source IPs are spoofable, so junk could
      // otherwise pre-fill the slots of an address a real peer will use.
      const victim = confirm || this.pinned(pkt.id) ? this.oldestUnconfirmedOnIp(ip, pkt.id) : undefined;
      if (!victim) {
        this.stats.perIpCapped++;
        return;
      }
      this.removePeer(victim.id);
      evicted = true;
    }
    if (!p) {
      if (this.peers.size >= this.limits.discovery.maxPeers) {
        if (!this.evictOne(confirm)) {
          this.stats.tableFull++;
          return;
        }
        evicted = true;
      }
      p = {
        id: pkt.id,
        publicKey: b64(pkt.publicKey),
        name: pkt.name,
        host: pkt.host,
        editor: pkt.editor,
        os: pkt.os,
        ts: pkt.ts,
        candidates: [],
        firstSeen: now,
        lastSeen: now,
        lastConfirmed: null,
        manualKeys: new Set(),
      };
      this.peers.set(p.id, p);
    }
    p.name = pkt.name;
    p.host = pkt.host;
    p.editor = pkt.editor;
    p.os = pkt.os;
    p.ts = pkt.ts;
    p.lastSeen = now;
    this.touchCandidate(p, ip, pkt.tcpPort, confirm, now);
    if (confirm) {
      p.lastConfirmed = now;
      if (nonce.manualKey && this.manual.has(nonce.manualKey)) p.manualKeys.add(nonce.manualKey);
    }
    if (before === undefined || evicted || before !== this.viewSig(p)) this.emitPeersChanged();
  }

  private handleBye(pkt: ByePacket, ip: string, _now: number): void {
    if (pkt.id === this.identity?.deviceId) {
      this.stats.ownIgnored++;
      return;
    }
    if (!this.seen.add(`b|${pkt.id}|${pkt.ts}|${ip}`)) {
      this.stats.duplicates++;
      return;
    }
    const p = this.peers.get(pkt.id);
    if (!p) return;
    if (pkt.ts < p.ts) {
      this.stats.replays++;
      return;
    }
    this.removePeer(pkt.id);
    this.tombstones.set(pkt.id, { ts: pkt.ts, at: this.scheduler.monotonic() });
    this.emitPeersChanged();
  }

  private handleQuery(pkt: QueryPacket, ip: string): void {
    this.stats.queriesReceived++;
    if (!this.identity || !this.self) return;
    // Our own query looping back through the multicast group.
    if (this.nonces.has(b64(pkt.qn))) {
      this.stats.ownIgnored++;
      return;
    }
    if (pkt.replyPort < this.limits.discovery.minReplyPort) return;
    // A spoofed query claiming a broadcast/multicast/zero source would turn our reply into LAN-wide
    // traffic: only ever answer a unicast source. Checked before the rate-limit budget is spent.
    if (!this.isUnicastSource(ip)) {
      this.stats.nonUnicastQueries++;
      return;
    }
    if (!this.replyKey.tryTake(`${ip}:${pkt.replyPort}`) || !this.replyGlobal.tryTake('*')) {
      this.stats.repliesRateLimited++;
      return;
    }
    const delay = this.rndInt(this.limits.discovery.replyDelayMaxMs + 1);
    this.stats.repliesScheduled++;
    const handle: TimerHandle = this.scheduler.timeout(delay, () => {
      this.replyTimers.delete(handle);
      this.sendReply(ip, pkt.replyPort, pkt.qn);
    });
    this.replyTimers.add(handle);
  }

  private isUnicastSource(ip: string): boolean {
    const n = parseIPv4(ip);
    if (n === undefined || n >>> 24 === 0 || n >>> 24 >= 224) return false; // 0.x, multicast, 255.255.255.255
    for (const i of this.net?.eligible ?? []) if (i.broadcast === ip) return false;
    return true;
  }

  private sendReply(ip: string, replyPort: number, qn: Buffer): void {
    const net = this.net;
    if (this.status.state !== 'running' || !net || !this.identity || !this.self) return;
    const sock = this.pickSocket(ip);
    if (!sock) return;
    try {
      const buf = encodeAnnounce(this.identity, { ...this.self, tcpPort: this.tcpPort, ts: this.nextTs(), qn }, this.limits);
      this.stats.repliesSent++;
      void this.sendDatagram(net, sock, buf, replyPort, ip, 'unicast');
    } catch (e) {
      this.log(`reply encode failed: ${String(e)}`);
    }
  }

  // ---- peer table ---------------------------------------------------------------------------

  private liveNonce(qnB64: string, now: number): NonceEntry | undefined {
    const e = this.nonces.peek(qnB64);
    if (!e) return undefined;
    if (now - e.at > this.limits.discovery.queryNonceTtlMs) {
      this.nonces.delete(qnB64);
      return undefined;
    }
    return e;
  }

  private countPeersWithIp(ip: string, exceptId: string): number {
    let n = 0;
    for (const p of this.peers.values()) {
      if (p.id !== exceptId && p.candidates.some((c) => c.ip === ip)) n++;
    }
    return n;
  }

  private touchCandidate(p: PeerRec, ip: string, port: number, confirm: boolean, now: number): void {
    const existing = p.candidates.find((c) => c.ip === ip && c.port === port);
    if (existing) {
      existing.lastSeen = now;
      if (confirm) existing.lastConfirmed = now;
      return;
    }
    const fresh: Candidate = { ip, port, lastConfirmed: confirm ? now : null, lastSeen: now };
    if (p.candidates.length < this.limits.discovery.maxCandidatesPerPeer) {
      p.candidates.push(fresh);
      return;
    }
    // Full: an unsolicited announce may only displace an unconfirmed candidate; a confirmation may
    // also displace the least recently confirmed one (spec §6: unsolicited never replaces a confirmed).
    let victim = -1;
    for (let i = 0; i < p.candidates.length; i++) {
      const c = p.candidates[i]!;
      if (c.lastConfirmed === null && (victim === -1 || c.lastSeen < p.candidates[victim]!.lastSeen)) victim = i;
    }
    if (victim === -1 && confirm) {
      for (let i = 0; i < p.candidates.length; i++) {
        if (victim === -1 || p.candidates[i]!.lastConfirmed! < p.candidates[victim]!.lastConfirmed!) victim = i;
      }
    }
    if (victim !== -1) p.candidates[victim] = fresh;
  }

  /**
   * Make room for a newcomer. An unconfirmed newcomer may displace only the oldest non-pinned
   * UNCONFIRMED peer (so a flood of spoofed identities cannot wipe confirmed peers); a confirmed
   * newcomer displaces unconfirmed peers first, then the oldest non-pinned confirmed one. Pinned
   * peers are never evicted. Returns false if nothing may be evicted (the newcomer is dropped).
   */
  private evictOne(newcomerConfirmed: boolean): boolean {
    let unconfirmed: PeerRec | undefined;
    let confirmed: PeerRec | undefined;
    for (const p of this.peers.values()) {
      if (this.pinned(p.id)) continue;
      if (p.lastConfirmed === null) {
        if (!unconfirmed || p.lastSeen < unconfirmed.lastSeen) unconfirmed = p;
      } else if (!confirmed || p.lastSeen < confirmed.lastSeen) confirmed = p;
    }
    const victim = unconfirmed ?? (newcomerConfirmed ? confirmed : undefined);
    if (!victim) return false;
    this.removePeer(victim.id);
    return true;
  }

  private oldestUnconfirmedOnIp(ip: string, exceptId: string): PeerRec | undefined {
    let victim: PeerRec | undefined;
    for (const p of this.peers.values()) {
      if (p.id === exceptId || p.lastConfirmed !== null || this.pinned(p.id)) continue;
      if (!p.candidates.some((c) => c.ip === ip)) continue;
      if (!victim || p.lastSeen < victim.lastSeen) victim = p;
    }
    return victim;
  }

  private pinned(id: string): boolean {
    try {
      return this.isPinned(id);
    } catch {
      return true; // when in doubt, protect it
    }
  }

  private removePeer(id: string): void {
    // The stored ts lives on the record, so it is forgotten with it (spec §6).
    this.peers.delete(id);
  }

  private maybePrune(now: number): void {
    if (now - this.lastPruneAt >= this.limits.discovery.pruneEveryMs) this.prune(true);
  }

  /** Drop peers unseen for peerExpiryMs. Lazy: runs on snapshot, query, settle and (throttled) intake. */
  private prune(emit: boolean): boolean {
    const now = this.scheduler.monotonic();
    this.lastPruneAt = now;
    let removed = false;
    for (const p of [...this.peers.values()]) {
      if (now - p.lastSeen >= this.limits.discovery.peerExpiryMs) {
        this.removePeer(p.id);
        removed = true;
      }
    }
    if (removed && emit) this.emitPeersChanged();
    return removed;
  }

  private isStale(p: PeerRec): boolean {
    // A confirmation can only follow one of our queries; with no round started yet (Connect by IP before
    // any refresh) a confirmed peer is fresh.
    if (p.lastConfirmed === null) return true;
    return this.lastQueryAt !== undefined && p.lastConfirmed < this.lastQueryAt;
  }

  private roundSettled(): boolean {
    return this.lastQueryAt === undefined || this.scheduler.monotonic() - this.lastQueryAt >= this.limits.discovery.refreshSettleMs;
  }

  private orderedCandidates(p: PeerRec): Candidate[] {
    return [...p.candidates].sort((a, b) => {
      const ac = a.lastConfirmed;
      const bc = b.lastConfirmed;
      if (ac !== null && bc !== null) return bc - ac || b.lastSeen - a.lastSeen;
      if (ac !== null) return -1;
      if (bc !== null) return 1;
      return b.lastSeen - a.lastSeen;
    });
  }

  private viewSig(p: PeerRec): string {
    return JSON.stringify([
      p.name,
      p.host,
      p.editor,
      p.os,
      this.orderedCandidates(p).map((c) => [c.ip, c.port, c.lastConfirmed !== null]),
      this.isStale(p),
      p.manualKeys.size > 0,
    ]);
  }

  private toInfo(p: PeerRec): PeerInfo {
    return {
      id: p.id,
      publicKey: p.publicKey,
      name: p.name,
      host: p.host,
      editor: p.editor,
      os: p.os,
      addresses: this.orderedCandidates(p).map((c) => ({ ip: c.ip, port: c.port, lastConfirmed: c.lastConfirmed })),
      addedByIp: p.manualKeys.size > 0,
      confirmed: p.lastConfirmed !== null,
      stale: this.isStale(p),
      firstSeen: p.firstSeen,
      lastSeen: p.lastSeen,
      lastConfirmed: p.lastConfirmed,
    };
  }

  private peerList(): PeerInfo[] {
    return [...this.peers.values()]
      .map((p) => this.toInfo(p))
      .sort((a, b) => {
        const an = a.name.toLowerCase();
        const bn = b.name.toLowerCase();
        return an < bn ? -1 : an > bn ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });
  }

  private emitPeersChanged(): void {
    this.safeEmit('peers-changed', this.peerList());
  }

  private safeEmit<K extends keyof DiscoveryEvents>(event: K, ...args: DiscoveryEvents[K]): void {
    try {
      (this as EventEmitter).emit(event, ...args);
    } catch (e) {
      this.log(`listener for ${event} threw: ${String(e)}`);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Socket promise helpers
// ---------------------------------------------------------------------------------------------

function bindSocket(sock: UdpSocketLike, port: number, address: string): Promise<void> {
  return new Promise((resolve, reject) => {
    let done = false;
    sock.on('error', (err: Error) => {
      if (done) return;
      done = true;
      reject(err);
    });
    try {
      sock.bind(port, address, () => {
        if (done) return;
        done = true;
        resolve();
      });
    } catch (e) {
      if (!done) {
        done = true;
        reject(e);
      }
    }
  });
}

function closeSocket(sock: UdpSocketLike): Promise<void> {
  return new Promise((resolve) => {
    try {
      sock.close(() => resolve());
    } catch {
      resolve();
    }
  });
}

function closeQuiet(sock: UdpSocketLike): void {
  try {
    sock.close();
  } catch {
    /* already closed */
  }
}
