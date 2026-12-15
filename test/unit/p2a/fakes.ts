// Shared fakes for the Phase 2a tests: a dgram-like socket, a fake network (interface table + socket
// factory), packet builders and small async helpers.

import { EventEmitter } from 'node:events';
import { Identity } from '../../../src/core/keys';
import {
  decodeDiscovery,
  encodeAnnounce,
  encodeBye,
  encodeQuery,
  type AnnounceFields,
  type DiscoveryPacket,
} from '../../../src/core/protocol';
import type { Limits } from '../../../src/core/limits';
import { DEFAULT_LIMITS } from '../../../src/core/limits';
import { FakeScheduler } from '../../../src/core/scheduler';
import {
  Discovery,
  type DiscoveryOptions,
  type InterfaceInfoLike,
  type NetworkInterfacesLike,
  type SelfInfo,
  type SocketFactory,
  type UdpSocketLike,
} from '../../../src/core/discovery';

export interface Sent {
  buf: Buffer;
  port: number;
  address: string;
}

export function errno(code: string, message = code): NodeJS.ErrnoException {
  const e = new Error(message) as NodeJS.ErrnoException;
  e.code = code;
  return e;
}

export class FakeSocket extends EventEmitter implements UdpSocketLike {
  bound: { address: string; port: number } | undefined;
  closed = false;
  readonly sent: Sent[] = [];
  readonly memberships: Array<{ group: string; iface: string | undefined }> = [];
  multicastInterface: string | undefined;
  ttl: number | undefined;
  broadcast: boolean | undefined;
  /** Callbacks of sends held back by deferSends. */
  readonly pendingCallbacks: Array<() => void> = [];
  deferSends = false;

  constructor(
    readonly net: FakeNetwork,
    readonly opts: { reuseAddr: boolean; role?: 'listener' | 'reply' | 'sender' },
    readonly id: number,
  ) {
    super();
  }

  get isListener(): boolean {
    return this.opts.reuseAddr;
  }

  get role(): 'listener' | 'reply' | 'sender' {
    return this.opts.role ?? (this.opts.reuseAddr ? 'listener' : 'sender');
  }

  bind(port: number, address: string, callback?: () => void): void {
    const err = this.net.bindError?.(this, port, address);
    if (err) {
      this.emit('error', err);
      return;
    }
    this.bound = { address, port: port === 0 ? this.net.nextEphemeral++ : port };
    callback?.();
  }

  send(msg: Uint8Array, port: number, address: string, callback?: (error: Error | null) => void): void {
    if (this.closed) throw errno('ERR_SOCKET_DGRAM_NOT_RUNNING', 'Not running');
    this.sent.push({ buf: Buffer.from(msg), port, address });
    const err = this.net.sendError?.(this, port, address) ?? null;
    if (this.deferSends) this.pendingCallbacks.push(() => callback?.(err));
    else callback?.(err);
  }

  close(callback?: () => void): void {
    if (this.closed) throw errno('ERR_SOCKET_DGRAM_NOT_RUNNING', 'Not running');
    this.closed = true;
    callback?.();
  }

  addMembership(group: string, iface?: string): void {
    const err = this.net.membershipError?.(group, iface);
    if (err) throw err;
    this.memberships.push({ group, iface });
  }

  setMulticastInterface(addr: string): void {
    this.multicastInterface = addr;
  }

  setMulticastTTL(ttl: number): void {
    this.ttl = ttl;
  }

  setBroadcast(flag: boolean): void {
    this.broadcast = flag;
  }

  address(): { address: string; port: number } {
    if (!this.bound) throw new Error('not bound');
    return this.bound;
  }

  /** Simulate a datagram arriving at this socket. */
  deliver(buf: Buffer | Uint8Array, fromIp: string, fromPort = 50000): void {
    this.emit('message', Buffer.from(buf), { address: fromIp, port: fromPort });
  }
}

export const ETH0: InterfaceInfoLike = { address: '192.168.1.10', netmask: '255.255.255.0', family: 'IPv4', internal: false };

export function defaultInterfaces(): Record<string, InterfaceInfoLike[]> {
  return {
    lo0: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', internal: true }],
    en0: [{ ...ETH0 }],
  };
}

export class FakeNetwork {
  interfaces: Record<string, InterfaceInfoLike[]> = defaultInterfaces();
  readonly sockets: FakeSocket[] = [];
  nextEphemeral = 50001;
  bindError: ((s: FakeSocket, port: number, address: string) => Error | undefined) | undefined;
  sendError: ((s: FakeSocket, port: number, address: string) => Error | null | undefined) | undefined;
  membershipError: ((group: string, iface: string | undefined) => Error | undefined) | undefined;

  readonly factory: SocketFactory = (opts) => {
    const s = new FakeSocket(this, opts, this.sockets.length);
    this.sockets.push(s);
    return s;
  };

  readonly nics = (): NetworkInterfacesLike => this.interfaces;

  /** Open (not closed) listener sockets, newest last. */
  get listeners(): FakeSocket[] {
    return this.sockets.filter((s) => s.isListener && !s.closed);
  }

  get listener(): FakeSocket {
    const l = this.listeners;
    if (l.length === 0) throw new Error('no open listener');
    return l[l.length - 1]!;
  }

  /** Per-interface multicast/broadcast senders (excludes the listener and the dedicated reply socket). */
  get senders(): FakeSocket[] {
    return this.sockets.filter((s) => s.role === 'sender' && !s.closed);
  }

  /** The dedicated unicast reply socket (bound 0.0.0.0:ephemeral). */
  get reply(): FakeSocket {
    const r = this.sockets.filter((s) => s.role === 'reply' && !s.closed);
    if (r.length === 0) throw new Error('no open reply socket');
    return r[r.length - 1]!;
  }

  sender(ip: string): FakeSocket {
    const s = this.senders.find((x) => x.bound?.address === ip);
    if (!s) throw new Error(`no sender for ${ip}`);
    return s;
  }

  /** Every datagram sent so far through any socket, in order. */
  allSent(): Sent[] {
    return this.sockets.flatMap((s) => s.sent);
  }

  clearSent(): void {
    for (const s of this.sockets) s.sent.length = 0;
  }

  /** Deliver a datagram to the current listener. */
  deliver(buf: Buffer | Uint8Array, fromIp: string, fromPort?: number): void {
    this.listener.deliver(buf, fromIp, fromPort);
  }
}

export const SELF: SelfInfo = { name: 'Me', host: 'Me-Mac', editor: 'VS Code', os: 'macOS' };
export const SELF_TCP = 45000;

export interface Harness {
  sched: FakeScheduler;
  net: FakeNetwork;
  d: Discovery;
  me: Identity;
  limits: Limits;
  ints: number[];
}

let counter = 0;

/** A Discovery wired to fakes. `ints` records every randomInt argument; randomInt returns `randomIntValue`. */
export function harness(opts: Partial<DiscoveryOptions> & { randomIntValue?: number } = {}): Harness & { setRandomInt(v: number): void } {
  const sched = new FakeScheduler();
  const net = new FakeNetwork();
  const me = Identity.generate();
  let randomIntValue = opts.randomIntValue ?? 0;
  const ints: number[] = [];
  const limits = opts.limits ?? DEFAULT_LIMITS;
  const d = new Discovery({
    scheduler: sched,
    createSocket: net.factory,
    networkInterfaces: net.nics,
    randomBytes: (n) => {
      const b = Buffer.alloc(n);
      b.writeUInt32BE(++counter, n - 4);
      b[0] = 0xa5;
      return b;
    },
    randomInt: (max) => {
      ints.push(max);
      return randomIntValue;
    },
    ...opts,
    limits,
  });
  return { sched, net, d, me, limits, ints, setRandomInt: (v) => void (randomIntValue = v) };
}

export async function started(opts: Partial<DiscoveryOptions> = {}): Promise<ReturnType<typeof harness>> {
  const h = harness(opts);
  await h.d.start(SELF, h.me, SELF_TCP);
  return h;
}

/** Let promise continuations run (Discovery's socket work is promise based). */
export async function tick(n = 5): Promise<void> {
  for (let i = 0; i < n; i++) await Promise.resolve();
}

export interface Remote {
  id: Identity;
  fields: AnnounceFields;
}

export function remote(name = 'Alex', over: Partial<AnnounceFields> = {}): Remote {
  return {
    id: Identity.generate(),
    fields: { name, host: `${name}-host`, editor: 'Cursor', os: 'Windows', tcpPort: 46000, ts: 1_700_000_000_000, ...over },
  };
}

export function announce(r: Remote, over: Partial<AnnounceFields> = {}, limits: Limits = DEFAULT_LIMITS): Buffer {
  return encodeAnnounce(r.id, { ...r.fields, ...over }, limits);
}

export function bye(r: Remote, ts: number): Buffer {
  return encodeBye(r.id, ts);
}

export function query(qn: Buffer, replyPort = 41917): Buffer {
  return encodeQuery(qn, replyPort);
}

export function qnOf(n: number): Buffer {
  const b = Buffer.alloc(16);
  b.writeUInt32BE(n, 12);
  b[0] = 0x11;
  return b;
}

export function decode(s: Sent): DiscoveryPacket {
  const r = decodeDiscovery(s.buf);
  if (!r.ok) throw new Error(`undecodable datagram: ${r.reason}`);
  return r.value;
}

export function sentOfKind(sent: Sent[], kind: DiscoveryPacket['kind']): Sent[] {
  return sent.filter((s) => {
    const r = decodeDiscovery(s.buf);
    return r.ok && r.value.kind === kind;
  });
}

/** The qn of the most recent query sent by this harness. */
export function lastQueryQn(h: { net: FakeNetwork }): Buffer {
  const qs = sentOfKind(h.net.allSent(), 'query');
  if (qs.length === 0) throw new Error('no query sent');
  const p = decode(qs[qs.length - 1]!);
  if (p.kind !== 'query') throw new Error('not a query');
  return p.qn;
}
