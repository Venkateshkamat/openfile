// Headless test peer: a full OpenFile Engine (real UDP/TCP sockets, a file-based "secrets" adapter, a
// temp storage dir) with a configurable auto-accept / decline / verify policy. Two uses:
//
//   * as a LIBRARY (`HeadlessPeer`) in unit and end-to-end tests (test/unit/p2c);
//   * as a CLI for the Phase 5 integration tests against the real extension:
//
//       node out/test/peer/peer.js --storage /tmp/peer1 --name Alex --auto accept --loopback
//
//     prints one JSON object per line on stdout (events), and reads one JSON command per line on stdin.
//
// Options (flag, or env OPENFILE_PEER_<FLAG IN UPPER_SNAKE>):
//   --storage <dir>           state.json, key file, default downloads (required for the CLI)
//   --name <text>             display name to set when the profile is unnamed (default "Peer")
//   --editor <text>           editor label (default "Cursor")
//   --computer-name <text>    host name announced (default: the real computer name)
//   --discovery-port <n>      UDP port (default 41917; 0 = ephemeral)
//   --loopback                use only 127.0.0.1 (no multicast; use `connect` commands)
//   --transfer-host <ip>      TCP bind address (default 0.0.0.0, or 127.0.0.1 with --loopback)
//   --save-location <dir>     received files go here (default: <storage>/received)
//   --no-discoverable         start with Discoverable off
//   --auto <accept|decline|verify>   shorthand: accept = prompt accept + confirm yes; decline = prompt decline;
//                             verify = confirm code yes, prompts ignored
//   --prompt <accept|decline|ignore>  what to do with an incoming request (default ignore)
//   --confirm <yes|no|ignore>         what to answer when asked "Does X's screen show 123 456?" (default yes)
//   --delay-ms <n>            wait this long before answering (default 0)
//   --hub-id <id>             hub id (default: sha256 of the resolved --storage path, 12 hex; names the key slot)
//
// Stdin commands (JSON, one per line; every command may carry "id", echoed in the "reply" event):
//   {"cmd":"send","peer":"<id|name>","paths":["/abs/a","/abs/dir"]}
//   {"cmd":"connect","ip":"127.0.0.1:41917"}
//   {"cmd":"policy","prompt":"accept","confirm":"yes","delayMs":0}
//   {"cmd":"name","name":"Alex"}   {"cmd":"discoverable","on":false}   {"cmd":"forget","peer":"<id|name>"}
//   {"cmd":"cancel","transferId":"..."}   {"cmd":"peers"}   {"cmd":"snapshot"}   {"cmd":"refresh"}
//   {"cmd":"visible","visible":true,"focused":true}   {"cmd":"quit"}
//
// Events on stdout: ready, peers, prompt, confirm, progress, notice (transfer-result, warning, ...),
// reply, error. The process exits on "quit" or when stdin closes.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { Engine, type EngineApi, type EngineEvent, type EngineSettings, type PeerView, type SendStartResult, type Notice } from '../../src/core/engine';
import type { EngineSnapshot } from '../../src/core/engine';
import { withLimits, type LimitOverrides } from '../../src/core/limits';
import type { SecretsAdapter } from '../../src/core/keystore';
import type { PlatformDeps, ExecFn } from '../../src/core/platform';
import { createExec } from '../../src/core/platform';
import { RealScheduler, type Scheduler } from '../../src/core/scheduler';
import type { SocketFactory } from '../../src/core/discovery';

// ---------------------------------------------------------------------------------------------
// File-based secrets adapter
// ---------------------------------------------------------------------------------------------

/** SecretsAdapter backed by one file per key in a directory (mode 0600). `get` of a missing key is a definitive "absent". */
export class FileSecrets implements SecretsAdapter {
  constructor(private readonly dir: string) {}

  private file(key: string): string {
    return path.join(this.dir, `${key.replace(/[^A-Za-z0-9._-]/g, '_')}.secret`);
  }

  async get(key: string): Promise<string | undefined> {
    try {
      return await fsp.readFile(this.file(key), 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw e;
    }
  }

  async store(key: string, value: string): Promise<void> {
    await fsp.mkdir(this.dir, { recursive: true });
    const tmp = `${this.file(key)}.tmp-${randomBytes(4).toString('hex')}`;
    await fsp.writeFile(tmp, value, { mode: 0o600 });
    await fsp.rename(tmp, this.file(key));
  }
}

// ---------------------------------------------------------------------------------------------
// Auto policy
// ---------------------------------------------------------------------------------------------

export type PromptPolicy = 'accept' | 'decline' | 'ignore';
export type ConfirmPolicy = 'yes' | 'no' | 'ignore';

export interface Policy {
  prompt: PromptPolicy;
  confirm: ConfirmPolicy;
  delayMs: number;
}

/** Answers prompts and code questions of ONE window according to a policy, driven by state events (no polling). */
export class AutoPolicy {
  private readonly seen = new Set<string>();
  private readonly sub: { dispose(): void };

  constructor(
    private readonly api: EngineApi,
    private readonly scheduler: Scheduler,
    public policy: Policy,
  ) {
    this.sub = api.onEvent((e) => {
      if (e.type === 'state') this.consider(e.snapshot);
    });
    this.consider(api.getSnapshot());
  }

  setPolicy(p: Partial<Policy>): void {
    this.policy = { ...this.policy, ...p };
    this.consider(this.api.getSnapshot());
  }

  consider(s: EngineSnapshot): void {
    for (const t of s.transfers) {
      if (t.direction === 'send' && t.state === 'confirm' && t.windowId === this.api.windowId && this.policy.confirm !== 'ignore') {
        const key = `c:${t.id}`;
        if (this.seen.has(key)) continue;
        this.seen.add(key);
        const matches = this.policy.confirm === 'yes';
        this.later(() => void this.api.confirmCode(t.id, matches));
      }
    }
    for (const p of s.prompts) {
      if (this.policy.prompt === 'ignore') continue;
      const key = `p:${p.id}`;
      if (this.seen.has(key)) continue;
      this.seen.add(key);
      // "accept" on a request that needs verification means "Accept · code matches" (explicit since Phase 2c fix round)
      const answer = this.policy.prompt === 'accept' ? (p.needsVerification ? 'accept-verified' : 'accept') : 'decline';
      this.later(() => void this.api.answerPrompt(p.id, answer));
    }
  }

  private later(fn: () => void): void {
    if (this.policy.delayMs > 0) this.scheduler.timeout(this.policy.delayMs, fn);
    else queueMicrotask(fn);
  }

  dispose(): void {
    this.sub.dispose();
  }
}

// ---------------------------------------------------------------------------------------------
// HeadlessPeer
// ---------------------------------------------------------------------------------------------

export interface PeerOptions {
  storageDir: string;
  name?: string;
  editor?: string;
  computerName?: string;
  discoveryPort?: number;
  loopback?: boolean;
  transferHost?: string;
  saveLocation?: string;
  discoverable?: boolean;
  policy?: Partial<Policy>;
  hubId?: string;
  windowId?: string;
  limits?: LimitOverrides;
  scheduler?: Scheduler;
  /** Extra platform deps (tests inject env / homedir / exec). */
  platform?: PlatformDeps;
  secrets?: SecretsAdapter;
  createSocket?: SocketFactory;
  log?: (level: 'debug' | 'info' | 'warn', message: string, error?: unknown) => void;
  /** Passed straight to the Engine (tests). */
  transfer?: ConstructorParameters<typeof Engine>[0]['transfer'];
}

const LOOPBACK_NICS = (): Record<string, Array<{ address: string; netmask: string; family: string; internal: boolean }>> => ({
  lo: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', internal: false }],
});

export class HeadlessPeer {
  readonly engine: Engine;
  readonly api: EngineApi;
  readonly scheduler: Scheduler;
  readonly settings: EngineSettings;
  readonly events: EngineEvent[] = [];
  readonly notices: Notice[] = [];
  readonly auto: AutoPolicy;
  readonly storageDir: string;
  private readonly waiters = new Set<(e: EngineEvent) => void>();
  private readonly listeners = new Set<(e: EngineEvent) => void>();

  private constructor(readonly opts: PeerOptions) {
    this.storageDir = opts.storageDir;
    this.scheduler = opts.scheduler ?? new RealScheduler(false);
    this.settings = {
      discoverable: opts.discoverable ?? true,
      saveLocation: opts.saveLocation ?? path.join(opts.storageDir, 'received'),
    };
    const limits = withLimits((opts.limits ?? {}) as LimitOverrides, withLimits({ discovery: { port: opts.discoveryPort ?? 41917 } }));
    const real = createExec(this.scheduler);
    const exec: ExecFn =
      opts.platform?.exec ??
      (async (file, args, o) => {
        if (file === 'scutil' && opts.computerName) return { stdout: `${opts.computerName}\n` };
        return real(file, args, o);
      });
    const platform: PlatformDeps = { ...opts.platform, exec, hostname: opts.platform?.hostname ?? (opts.computerName ? () => opts.computerName! : undefined) };
    this.engine = new Engine({
      // Stable per storage dir (it names the key slot), so one --storage keeps one identity across runs.
      hubId: opts.hubId ?? createHash('sha256').update(path.resolve(opts.storageDir)).digest('hex').slice(0, 12),
      storageDir: path.join(opts.storageDir, 'state'),
      scheduler: this.scheduler,
      secrets: opts.secrets ?? new FileSecrets(path.join(opts.storageDir, 'secrets')),
      settings: {
        get: () => ({ ...this.settings }),
        write: (patch) => void Object.assign(this.settings, patch),
      },
      editor: opts.editor ?? 'Cursor',
      limits,
      platform,
      discovery: { createSocket: opts.createSocket, networkInterfaces: opts.loopback ? LOOPBACK_NICS : undefined },
      transfer: { host: opts.transferHost ?? (opts.loopback ? '127.0.0.1' : undefined), ...opts.transfer },
      log: opts.log,
    });
    this.api = this.engine.window(opts.windowId ?? `peer-${randomBytes(4).toString('hex')}`);
    this.api.onEvent((e) => this.onEvent(e));
    this.auto = new AutoPolicy(this.api, this.scheduler, { prompt: 'ignore', confirm: 'yes', delayMs: 0, ...opts.policy });
  }

  /** Start the engine; sets the name when the profile is unnamed (and `name` is given). */
  static async create(opts: PeerOptions): Promise<HeadlessPeer> {
    await fsp.mkdir(opts.storageDir, { recursive: true });
    const p = new HeadlessPeer(opts);
    await p.engine.start();
    if (p.api.getSnapshot().onboardingNeeded && opts.name !== undefined) {
      const r = await p.api.setName(opts.name);
      if (!r.ok) throw new Error(`could not set the name: ${r.error}`);
    }
    return p;
  }

  private onEvent(e: EngineEvent): void {
    if (e.type !== 'progress') {
      this.events.push(e);
      if (this.events.length > 2000) this.events.splice(0, this.events.length - 1000);
    }
    if (e.type === 'notice') this.notices.push(e.notice);
    for (const w of [...this.waiters]) w(e);
    for (const l of [...this.listeners]) l(e);
  }

  /** Subscribe to every event (the CLI prints them). */
  subscribe(l: (e: EngineEvent) => void): { dispose(): void } {
    this.listeners.add(l);
    return { dispose: () => void this.listeners.delete(l) };
  }

  snapshot(): EngineSnapshot {
    return this.api.getSnapshot();
  }

  get id(): string {
    const id = this.snapshot().self.id;
    if (!id) throw new Error('identity not ready');
    return id;
  }

  /** The TCP and UDP ports (for Connect by IP between two peers on loopback). */
  get ports(): { tcp: number | undefined; udp: number } {
    const d = this.engine.debug();
    return { tcp: d.serverPort, udp: d.discoveryPort };
  }

  /** Resolve when `pred(snapshot)` holds (checked now and on every state event). Event driven, no polling. */
  waitFor<T>(pred: (s: EngineSnapshot) => T | undefined | false, what = 'condition', timeoutMs = 10_000): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const check = (): boolean => {
        const v = pred(this.api.getSnapshot());
        if (v) {
          done();
          resolve(v);
          return true;
        }
        return false;
      };
      const w = (e: EngineEvent): void => {
        if (e.type === 'state') check();
      };
      const timer = this.scheduler.timeout(timeoutMs, () => {
        done();
        reject(new Error(`timed out waiting for ${what}`));
      });
      const done = (): void => {
        timer.cancel();
        this.waiters.delete(w);
      };
      this.waiters.add(w);
      check();
    });
  }

  /** Resolve with the first notice matching `pred` (already received ones count). */
  waitNotice<N extends Notice = Notice>(pred: (n: Notice) => boolean, what = 'notice', timeoutMs = 10_000): Promise<N> {
    return new Promise<N>((resolve, reject) => {
      for (const n of this.notices) {
        if (pred(n)) {
          resolve(n as N);
          return;
        }
      }
      const w = (e: EngineEvent): void => {
        if (e.type === 'notice' && pred(e.notice)) {
          done();
          resolve(e.notice as N);
        }
      };
      const timer = this.scheduler.timeout(timeoutMs, () => {
        done();
        reject(new Error(`timed out waiting for ${what}`));
      });
      const done = (): void => {
        timer.cancel();
        this.waiters.delete(w);
      };
      this.waiters.add(w);
    });
  }

  /** The transfer-result notice for `transferId`. */
  waitResult(transferId: string, timeoutMs = 20_000): Promise<Extract<Notice, { kind: 'transfer-result' }>> {
    return this.waitNotice<Extract<Notice, { kind: 'transfer-result' }>>(
      (n) => n.kind === 'transfer-result' && n.transferId === transferId,
      `result of ${transferId}`,
      timeoutMs,
    );
  }

  findPeer(match: string, s: EngineSnapshot = this.snapshot()): PeerView | undefined {
    return s.peers.find((p) => p.id === match) ?? s.peers.find((p) => p.name === match || p.label === match);
  }

  /** Connect by IP to another peer (loopback tests) and wait until it shows up in the list. */
  async connectTo(other: HeadlessPeer, timeoutMs = 10_000): Promise<PeerView> {
    const port = other.ports.udp;
    const id = other.id;
    const r = await this.api.connectByIp(`127.0.0.1:${port}`);
    if (!r.ok) throw new Error(`connectByIp failed: ${r.error}`);
    return this.waitFor((s) => s.peers.find((p) => p.id === id), `peer ${other.snapshot().self.name} to appear`, timeoutMs);
  }

  /** Send disk paths to a peer (by id or name) and wait for the transfer's final notice. */
  async sendPaths(
    match: string,
    paths: string[],
    timeoutMs = 20_000,
  ): Promise<{ start: SendStartResult; result?: Extract<Notice, { kind: 'transfer-result' }> }> {
    const peer = this.findPeer(match);
    if (!peer) throw new Error(`no peer matching ${match}`);
    const start = await this.api.send(peer.id, { kind: 'paths', paths });
    if (!start.ok) return { start };
    return { start, result: await this.waitResult(start.transferId, timeoutMs) };
  }

  async stop(): Promise<void> {
    this.auto.dispose();
    this.api.dispose();
    await this.engine.stop();
  }
}

// ---------------------------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------------------------

export interface CliIo {
  out(line: string): void;
  onLine(handler: (line: string) => void, onEnd: () => void): void;
  exit(code: number): void;
}

const FLAGS_WITH_VALUE = new Set([
  'storage',
  'name',
  'editor',
  'computer-name',
  'discovery-port',
  'transfer-host',
  'save-location',
  'auto',
  'prompt',
  'confirm',
  'delay-ms',
  'hub-id',
]);
const BOOLEAN_FLAGS = new Set(['loopback', 'no-discoverable']);

export function parseArgs(argv: readonly string[], env: NodeJS.ProcessEnv): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (const key of [...FLAGS_WITH_VALUE, ...BOOLEAN_FLAGS]) {
    const v = env[`OPENFILE_PEER_${key.toUpperCase().replace(/-/g, '_')}`];
    if (v !== undefined) out[key] = BOOLEAN_FLAGS.has(key) ? v !== '0' && v !== 'false' && v !== '' : v;
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith('--')) throw new Error(`unexpected argument ${a}`);
    const key = a.slice(2);
    if (BOOLEAN_FLAGS.has(key)) out[key] = true;
    else if (FLAGS_WITH_VALUE.has(key)) {
      const v = argv[++i];
      if (v === undefined) throw new Error(`--${key} needs a value`);
      out[key] = v;
    } else throw new Error(`unknown option ${a}`);
  }
  return out;
}

export function policyFromArgs(args: Record<string, string | boolean>): Policy {
  const p: Policy = { prompt: 'ignore', confirm: 'yes', delayMs: 0 };
  const auto = args.auto;
  if (auto === 'accept') Object.assign(p, { prompt: 'accept', confirm: 'yes' });
  else if (auto === 'decline') Object.assign(p, { prompt: 'decline' });
  else if (auto === 'verify') Object.assign(p, { prompt: 'ignore', confirm: 'yes' });
  else if (auto !== undefined) throw new Error('--auto must be accept, decline or verify');
  if (typeof args.prompt === 'string') {
    if (!['accept', 'decline', 'ignore'].includes(args.prompt)) throw new Error('--prompt must be accept, decline or ignore');
    p.prompt = args.prompt as PromptPolicy;
  }
  if (typeof args.confirm === 'string') {
    if (!['yes', 'no', 'ignore'].includes(args.confirm)) throw new Error('--confirm must be yes, no or ignore');
    p.confirm = args.confirm as ConfirmPolicy;
  }
  if (typeof args['delay-ms'] === 'string') p.delayMs = Math.max(0, Number(args['delay-ms']) || 0);
  return p;
}

export async function runCli(argv: readonly string[], env: NodeJS.ProcessEnv, io: CliIo): Promise<HeadlessPeer> {
  const args = parseArgs(argv, env);
  const createdStorage = typeof args.storage !== 'string';
  const storage = typeof args.storage === 'string' ? args.storage : fs.mkdtempSync(path.join(os.tmpdir(), 'openfile-peer-'));
  const peer = await HeadlessPeer.create({
    storageDir: storage,
    name: typeof args.name === 'string' ? args.name : 'Peer',
    editor: typeof args.editor === 'string' ? args.editor : 'Cursor',
    computerName: typeof args['computer-name'] === 'string' ? args['computer-name'] : undefined,
    discoveryPort: typeof args['discovery-port'] === 'string' ? Number(args['discovery-port']) : undefined,
    loopback: args.loopback === true,
    transferHost: typeof args['transfer-host'] === 'string' ? args['transfer-host'] : undefined,
    saveLocation: typeof args['save-location'] === 'string' ? args['save-location'] : undefined,
    discoverable: args['no-discoverable'] === true ? false : true,
    policy: policyFromArgs(args),
    hubId: typeof args['hub-id'] === 'string' ? args['hub-id'] : undefined,
  });
  const emit = (event: string, data: Record<string, unknown> = {}): void => io.out(JSON.stringify({ event, ...data }));

  let lastPeers = '';
  const announced = new Set<string>();
  peer.subscribe((e) => {
    if (e.type === 'progress') emit('progress', { transferId: e.transferId, bytes: e.bytes, totalBytes: e.totalBytes });
    else if (e.type === 'notice') emit('notice', { notice: e.notice });
    else {
      const s = e.snapshot;
      const peersJson = JSON.stringify(s.peers.map((p) => [p.id, p.name, p.trust, p.stale]));
      if (peersJson !== lastPeers) {
        lastPeers = peersJson;
        emit('peers', { peers: s.peers });
      }
      for (const p of s.prompts) if (!announced.has(p.id)) (announced.add(p.id), emit('prompt', { prompt: p }));
      for (const t of s.transfers) {
        if (t.state === 'confirm' && !announced.has(`c:${t.id}`)) (announced.add(`c:${t.id}`), emit('confirm', { transferId: t.id, sas: t.sas, peerLabel: t.peerLabel }));
      }
    }
  });

  const s0 = peer.snapshot();
  emit('ready', {
    id: s0.self.id,
    name: s0.self.name,
    online: s0.online,
    offlineReason: s0.offlineReason,
    tcpPort: peer.ports.tcp,
    discoveryPort: peer.ports.udp,
    storage,
    saveLocation: peer.settings.saveLocation,
  });

  const handle = async (cmd: Record<string, unknown>): Promise<unknown> => {
    const need = (k: string): string => {
      const v = cmd[k];
      if (typeof v !== 'string') throw new Error(`"${k}" must be a string`);
      return v;
    };
    switch (cmd.cmd) {
      case 'send': {
        const m = need('peer');
        // Nothing refreshes a headless peer by itself (no panel), so its table may have expired: ask again and give the
        // answers a moment to arrive before giving up.
        await peer.api.refresh();
        let found = peer.findPeer(m);
        if (!found) found = await peer.waitFor((s) => peer.findPeer(m, s), `a peer matching ${m}`, 2000).catch(() => undefined);
        if (!found) return { ok: false, error: `no peer matching ${m}` };
        const paths = cmd.paths;
        if (!Array.isArray(paths) || !paths.every((x) => typeof x === 'string')) throw new Error('"paths" must be an array of strings');
        return peer.api.send(found.id, { kind: 'paths', paths: paths as string[] });
      }
      case 'connect':
        return peer.api.connectByIp(need('ip'));
      case 'policy': {
        // the same checks as the --prompt / --confirm flags
        const p: Partial<Policy> = {};
        if (cmd.prompt !== undefined) {
          const v = need('prompt');
          if (!['accept', 'decline', 'ignore'].includes(v)) throw new Error('"prompt" must be accept, decline or ignore');
          p.prompt = v as PromptPolicy;
        }
        if (cmd.confirm !== undefined) {
          const v = need('confirm');
          if (!['yes', 'no', 'ignore'].includes(v)) throw new Error('"confirm" must be yes, no or ignore');
          p.confirm = v as ConfirmPolicy;
        }
        if (cmd.delayMs !== undefined) {
          if (typeof cmd.delayMs !== 'number' || !Number.isFinite(cmd.delayMs) || cmd.delayMs < 0) throw new Error('"delayMs" must be a number >= 0');
          p.delayMs = cmd.delayMs;
        }
        peer.auto.setPolicy(p);
        return { ok: true, policy: peer.auto.policy };
      }
      case 'name':
        return peer.api.setName(need('name'));
      case 'discoverable':
        return peer.api.setDiscoverable(cmd.on === true);
      case 'forget': {
        const m = need('peer');
        const id = peer.findPeer(m)?.id ?? m;
        return peer.api.forgetDevice(id);
      }
      case 'cancel':
        return peer.api.cancelTransfer(need('transferId'));
      case 'peers':
        return { ok: true, peers: peer.snapshot().peers };
      case 'snapshot':
        return { ok: true, snapshot: peer.snapshot() };
      case 'refresh':
        await peer.api.refresh();
        return { ok: true };
      case 'visible':
        peer.api.setPanelVisible(cmd.visible !== false, cmd.focused !== false);
        return { ok: true };
      case 'quit':
        return { ok: true };
      default:
        throw new Error(`unknown command ${String(cmd.cmd)}`);
    }
  };

  let quitting = false;
  const quit = async (code: number): Promise<void> => {
    if (quitting) return;
    quitting = true;
    await peer.stop().catch(() => undefined);
    // a storage dir the CLI made itself holds an identity key: it does not outlive the process
    if (createdStorage) fs.rmSync(storage, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    io.exit(code);
  };

  io.onLine(
    (line) => {
      if (line.trim() === '') return;
      let cmd: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(line);
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('a command must be a JSON object');
        cmd = parsed as Record<string, unknown>;
      } catch (e) {
        emit('error', { message: `bad command: ${e instanceof Error ? e.message : String(e)}` });
        return;
      }
      handle(cmd).then(
        (result) => {
          emit('reply', { id: cmd.id, cmd: cmd.cmd, result });
          if (cmd.cmd === 'quit') void quit(0);
        },
        (e) => emit('reply', { id: cmd.id, cmd: cmd.cmd, error: e instanceof Error ? e.message : String(e) }),
      );
    },
    () => void quit(0),
  );
  return peer;
}

if (require.main === module) {
  const io: CliIo = {
    out: (line) => void process.stdout.write(`${line}\n`),
    onLine: (handler, onEnd) => {
      let buf = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (chunk: string) => {
        buf += chunk;
        let i: number;
        while ((i = buf.indexOf('\n')) !== -1) {
          handler(buf.slice(0, i));
          buf = buf.slice(i + 1);
        }
      });
      process.stdin.on('end', onEnd);
    },
    exit: (code) => process.exit(code),
  };
  runCli(process.argv.slice(2), process.env, io).catch((e) => {
    process.stderr.write(`${e instanceof Error ? e.stack : String(e)}\n`);
    process.exit(1);
  });
}
