// Node-side launcher for the e2e tests (plain Node, NOT run inside the editor). Starts a real VS Code / Cursor with a
// throwaway profile, the extension under development in test mode and a tiny second development extension that loads the
// harness (harness.ts), then drives it over HTTP and, for VS Code, over CDP. Portable across macOS, Linux and Windows.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

export const ROOT = path.resolve(__dirname, '..', '..', '..'); // out/test/e2e -> the repository root
export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Where every temp dir of an e2e run lives: the runner's own directory (so it can be removed and checked), else the OS temp dir. */
export const TMP_BASE = (): string => process.env.OPENFILE_E2E_TMP || os.tmpdir();

/**
 * A new temp directory under TMP_BASE. Keep the paths short: VS Code puts a Unix socket (`<user-data-dir>/1.xxx-main.sock`) in
 * the user data dir, and a Unix socket path is limited to about 104 bytes (macOS' /var/folders/... temp dir is already 50).
 * On Windows the real (long) path is used, so short 8.3 names never differ from what a process command line shows.
 */
export function mkTmp(prefix: string): string {
  const d = fs.mkdtempSync(path.join(TMP_BASE(), prefix));
  return process.platform === 'win32' ? fs.realpathSync.native(d) : d;
}

/** Path equality as the OS sees it: real paths, and case-insensitive on Windows (VS Code reports `c:\` where Node says `C:\`). */
export function samePath(a: string, b: string): boolean {
  const norm = (p: string): string => {
    let r = path.resolve(p);
    try {
      r = fs.realpathSync.native(r);
    } catch {
      /* not there (yet) */
    }
    return process.platform === 'win32' ? r.toLowerCase() : r;
  };
  return norm(a) === norm(b);
}

const lc = (s: string): string => (process.platform === 'win32' ? s.toLowerCase() : s);

/** Every process (pid, command line) on this machine. ps on macOS/Linux, PowerShell (CIM) on Windows. Empty if the tool is missing. */
export function listProcesses(): Array<{ pid: number; cmd: string }> {
  try {
    if (process.platform === 'win32') {
      const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '$ErrorActionPreference = "SilentlyContinue"; Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId)`t$($_.CommandLine)" }'], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
      return out
        .split(/\r?\n/)
        .map((l) => {
          const i = l.indexOf('\t');
          return { pid: Number(l.slice(0, i)), cmd: l.slice(i + 1) };
        })
        .filter((x) => Number.isInteger(x.pid) && x.pid > 0);
    }
    const out = execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
    return out
      .split('\n')
      .map((l) => {
        const m = /^\s*(\d+)\s+(.*)$/.exec(l);
        return m ? { pid: Number(m[1]), cmd: m[2]! } : undefined;
      })
      .filter((x): x is { pid: number; cmd: string } => !!x);
  } catch {
    return [];
  }
}

/** Pids whose command line mentions `dir` (this process excluded). Only ever used with a temp directory this run created. */
export function pidsMatching(dir: string): number[] {
  const needle = lc(dir);
  return listProcesses()
    .filter((p) => p.pid !== process.pid && lc(p.cmd).includes(needle))
    .map((p) => p.pid);
}

export function killPid(pid: number, sig: 'SIGTERM' | 'SIGKILL'): void {
  try {
    if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    else process.kill(pid, sig);
  } catch {
    /* already gone */
  }
}

/** Kills every process whose command line mentions `dir`: SIGTERM, then SIGKILL. Returns how many it had to kill. */
export function killMatching(dir: string): number {
  let n = 0;
  for (const sig of ['SIGTERM', 'SIGKILL'] as const) {
    const pids = pidsMatching(dir);
    if (pids.length === 0) break;
    n = Math.max(n, pids.length);
    for (const pid of pids) killPid(pid, sig);
    const t0 = Date.now();
    while (Date.now() - t0 < 1500 && pidsMatching(dir).length > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
  return n;
}

/** Every Editor that is running now, so the runner can kill them when it is interrupted. */
export const LIVE_EDITORS = new Set<Editor>();
export function killAllEditors(): void {
  for (const e of LIVE_EDITORS) killMatching(e.root);
}

export function freeUdpPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = dgram.createSocket('udp4');
    s.once('error', reject);
    s.bind(0, '0.0.0.0', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

export function freeTcpPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = http.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });
}

export async function until<T>(fn: () => Promise<T | undefined | false> | T | undefined | false, what: string, timeoutMs = 30_000, everyMs = 150): Promise<T> {
  const t0 = Date.now();
  let last: unknown;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      last = e;
    }
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting for ${what}${last ? `: ${String(last)}` : ''}`);
    await sleep(everyMs);
  }
}

interface Registry {
  pid: number;
  port: number;
  token: string;
  folder: string | null;
}

function post(reg: Registry, urlPath: string, body: unknown, timeoutMs = 120_000): Promise<{ ok: boolean; value?: unknown; error?: string }> {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body ?? {});
    const req = http.request({ host: '127.0.0.1', port: reg.port, path: urlPath, method: 'POST', headers: { 'x-token': reg.token, 'content-length': Buffer.byteLength(data) }, timeout: timeoutMs }, (res) => {
      let s = '';
      res.on('data', (c: Buffer) => (s += c.toString('utf8')));
      res.on('end', () => {
        try {
          resolve(JSON.parse(s) as { ok: boolean; value?: unknown; error?: string });
        } catch (e) {
          reject(new Error(`bad harness reply: ${s.slice(0, 200)}`));
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('harness request timed out')));
    req.on('error', reject);
    req.end(data);
  });
}

export class Win {
  constructor(
    readonly reg: Registry,
    readonly folder: string,
  ) {}

  async cmd<T = unknown>(id: string, ...args: unknown[]): Promise<T> {
    const r = await post(this.reg, '/cmd', { id, args });
    if (!r.ok) throw new Error(`command ${id} failed: ${r.error}`);
    return r.value as T;
  }

  /** Runs an async function body in the extension host with (vscode, require). */
  async eval<T = unknown>(code: string): Promise<T> {
    const r = await post(this.reg, '/eval', { code });
    if (!r.ok) throw new Error(`eval failed: ${r.error}`);
    return r.value as T;
  }

  async info(): Promise<{ role: string; hubId: string; windowId: string; panelVisible: boolean; focused: boolean; resolveCount: number; online: boolean; phase: string }> {
    return this.cmd('openfile.test.info');
  }

  engine(): Promise<any> {
    return this.cmd('openfile.test.engineSnapshot');
  }

  describe(reveal = true): Promise<any> {
    return this.cmd('openfile.test.snapshot', { reveal });
  }

  async shutdown(): Promise<void> {
    await post(this.reg, '/shutdown', {}, 5000).catch(() => undefined);
  }
}

export interface LaunchOptions {
  exe: string;
  /** Extra env for the editor. */
  env?: Record<string, string>;
  testMode?: boolean;
  cdp?: boolean;
  /** user settings.json content */
  settings?: Record<string, unknown>;
  /** the extension under development; undefined = this repo; null = a stub extension (baseline) */
  extension?: string | null;
  discoveryPort?: number;
  extraArgs?: string[];
  keepRoot?: boolean;
}

export class Editor {
  readonly root: string;
  readonly userData: string;
  readonly extensionsDir: string;
  readonly registry: string;
  readonly windows: Win[] = [];
  cdpPort = 0;
  discoveryPort = 0;
  proc: ChildProcess | undefined;
  log = '';
  private nextWs = 1;
  private readonly seenRegs = new Set<string>();
  readonly opts: LaunchOptions;
  private extPath = ROOT;
  private harnessExt = '';

  constructor(opts: LaunchOptions) {
    this.opts = opts;
    this.root = mkTmp('ofv-');
    this.userData = path.join(this.root, 'user-data');
    this.extensionsDir = path.join(this.root, 'extensions');
    this.registry = path.join(this.root, 'reg');
    if (process.platform !== 'win32' && Buffer.byteLength(path.join(this.userData, '1.999-main.sock')) > 100) {
      throw new Error(`the temp path ${this.userData} is too long for the editor's IPC socket (about 104 bytes at most): set OPENFILE_E2E_TMP to a shorter directory`);
    }
    fs.mkdirSync(path.join(this.userData, 'User'), { recursive: true });
    fs.mkdirSync(this.extensionsDir, { recursive: true });
    fs.mkdirSync(this.registry, { recursive: true });
  }

  env(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const k of Object.keys(env)) if (k.startsWith('VSCODE_') || k === 'ELECTRON_RUN_AS_NODE' || k.startsWith('OPENFILE_')) delete env[k];
    env.OPENFILE_E2E_REG = this.registry;
    if (this.opts.testMode !== false) {
      env.OPENFILE_TEST = '1';
      env.OPENFILE_DISCOVERY_PORT = String(this.discoveryPort);
    }
    return { ...env, ...this.opts.env };
  }

  args(folder: string): string[] {
    // The harness is a tiny second development extension (not extensionTestsPath): an editor that runs "tests" quits when its
    // first window's extension host ends, which would make crash / restart tests of that window impossible.
    const a = [
      folder,
      `--extensionDevelopmentPath=${this.extPath}`,
      `--extensionDevelopmentPath=${this.harnessExt}`,
      `--user-data-dir=${this.userData}`,
      `--extensions-dir=${this.extensionsDir}`,
      '--disable-extensions',
      '--disable-workspace-trust',
      '--skip-welcome',
      '--skip-release-notes',
      '--disable-telemetry',
      '--no-sandbox',
      '--disable-gpu-sandbox',
      '--disable-updates',
      '--new-window',
      // A headless Linux runner has no desktop keyring: use the basic password store so SecretStorage does not wait for D-Bus.
      ...(process.platform === 'linux' ? ['--password-store=basic'] : []),
      ...(this.opts.extraArgs ?? []),
    ];
    if (this.cdpPort) a.push(`--remote-debugging-port=${this.cdpPort}`);
    return a;
  }

  /** Starts the editor with its first window and waits for the harness. */
  async start(): Promise<Win> {
    this.discoveryPort = this.opts.discoveryPort ?? (await freeUdpPort());
    if (this.opts.cdp) this.cdpPort = await freeTcpPort();
    if (this.opts.extension === null) {
      this.extPath = path.join(this.root, 'stub-ext');
      fs.mkdirSync(this.extPath, { recursive: true });
      fs.writeFileSync(path.join(this.extPath, 'package.json'), JSON.stringify({ name: 'stub', publisher: 'val', version: '0.0.1', engines: { vscode: '^1.90.0' } }));
    } else if (this.opts.extension) this.extPath = this.opts.extension;
    this.harnessExt = path.join(this.root, 'harness-ext');
    fs.mkdirSync(this.harnessExt, { recursive: true });
    fs.writeFileSync(path.join(this.harnessExt, 'package.json'), JSON.stringify({ name: 'ofval-harness', publisher: 'val', version: '0.0.1', engines: { vscode: '^1.90.0' }, main: './extension.js', activationEvents: ['*'], extensionKind: ['ui'] }));
    fs.writeFileSync(
      path.join(this.harnessExt, 'extension.js'),
      `exports.activate = () => { void require(${JSON.stringify(path.join(ROOT, 'out', 'test', 'e2e', 'harness.js'))}).run(); };\n`,
    );
    const settings = {
      'telemetry.telemetryLevel': 'off',
      'workbench.startupEditor': 'none',
      'security.workspace.trust.enabled': false,
      'update.mode': 'none',
      'extensions.autoCheckUpdates': false,
      'workbench.tips.enabled': false,
      'window.restoreWindows': 'none',
      'window.newWindowDimensions': 'default',
      'files.hotExit': 'off',
      ...(this.opts.settings ?? {}),
    };
    fs.writeFileSync(path.join(this.userData, 'User', 'settings.json'), JSON.stringify(settings, null, 2));
    const folder = this.newFolder();
    this.proc = spawn(this.opts.exe, this.args(folder), { env: this.env(), stdio: ['ignore', 'pipe', 'pipe'], cwd: this.root });
    LIVE_EDITORS.add(this);
    this.proc.stdout?.on('data', (d: Buffer) => (this.log += d.toString('utf8')));
    this.proc.stderr?.on('data', (d: Buffer) => (this.log += d.toString('utf8')));
    return this.waitWindow(folder);
  }

  private newFolder(): string {
    const f = path.join(this.root, `ws${this.nextWs++}`);
    fs.mkdirSync(f, { recursive: true });
    return f;
  }

  /** Opens another window of the SAME editor process (same user data dir => same OpenFile hub), via the first window. */
  async openWindow(): Promise<Win> {
    const folder = this.newFolder();
    const opener = this.windows[0];
    if (!opener) throw new Error('start() first');
    await opener.eval(`vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(${JSON.stringify(folder)}), { forceNewWindow: true }); return 1;`);
    return this.waitWindow(folder);
  }

  /** After a window's extension host restarted: wait for its new harness (same folder). */
  async reattach(old: Win): Promise<Win> {
    const i = this.windows.indexOf(old);
    const reg = await until(
      () => {
        for (const f of fs.readdirSync(this.registry)) {
          if (this.seenRegs.has(f)) continue;
          const r = JSON.parse(fs.readFileSync(path.join(this.registry, f), 'utf8')) as Registry;
          if (r.folder && samePath(r.folder, old.folder)) {
            this.seenRegs.add(f);
            return r;
          }
        }
        return undefined;
      },
      `the new harness of ${old.folder}`,
      60_000,
      250,
    );
    const w = new Win(reg, old.folder);
    if (i >= 0) this.windows[i] = w;
    else this.windows.push(w);
    if (this.opts.extension !== null) await w.eval(`const e = vscode.extensions.getExtension('venkateshkamat.openfile'); await e.activate(); return e.isActive;`);
    return w;
  }

  private async waitWindow(folder: string): Promise<Win> {
    const reg = await until(
      () => {
        for (const f of fs.readdirSync(this.registry)) {
          if (this.seenRegs.has(f)) continue;
          const r = JSON.parse(fs.readFileSync(path.join(this.registry, f), 'utf8')) as Registry;
          if (r.folder && !samePath(r.folder, folder)) continue;
          this.seenRegs.add(f);
          return r;
        }
        return undefined;
      },
      `the harness of ${folder}`,
      90_000,
      250,
    );
    const w = new Win(reg, folder);
    this.windows.push(w);
    if (this.opts.extension !== null) await w.eval(`const e = vscode.extensions.getExtension('venkateshkamat.openfile'); if (!e) throw new Error('openfile not installed'); await e.activate(); return e.isActive;`);
    return w;
  }

  /** The main process (and every child) belongs to this editor iff its command line mentions our temp root. */
  pids(): number[] {
    return pidsMatching(this.root);
  }

  /** Closes every window and process but keeps the profile, then starts again with the same user data dir. */
  async restart(): Promise<Win> {
    await this.stop(true);
    this.windows.length = 0;
    this.seenRegs.clear();
    for (const f of fs.readdirSync(this.registry)) fs.rmSync(path.join(this.registry, f), { force: true });
    this.proc = undefined;
    return this.start();
  }

  async stop(keepProfile = false): Promise<void> {
    for (const w of [...this.windows].reverse()) await w.shutdown();
    await sleep(500);
    const dead = (): boolean => this.proc === undefined || this.proc.exitCode !== null || this.proc.signalCode !== null;
    const t0 = Date.now();
    while (!dead() && Date.now() - t0 < 8000) await sleep(200);
    for (const sig of ['SIGTERM', 'SIGKILL'] as const) {
      const pids = this.pids();
      if (pids.length === 0) break;
      for (const pid of pids) killPid(pid, sig);
      await sleep(1000);
    }
    LIVE_EDITORS.delete(this);
    if (!keepProfile && !this.opts.keepRoot) fs.rmSync(this.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

// ---------------------------------------------------------------------------------------------
// CDP (VS Code only)
// ---------------------------------------------------------------------------------------------

export interface CdpClient {
  send(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<any>;
  on(h: (m: any) => void): void;
  close(): void;
}

/**
 * A minimal RFC 6455 client (text frames only) so CDP works on every Node version CI may use: the global WebSocket only exists
 * from Node 22.
 */
function wsConnect(url: string, onText: (s: string) => void, onClose: () => void): Promise<{ send(s: string): void; close(): void }> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const key = crypto.randomBytes(16).toString('base64');
    const req = http.request({ host: u.hostname, port: u.port, path: u.pathname + u.search, headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Key': key, 'Sec-WebSocket-Version': '13' } });
    req.on('error', reject);
    req.on('response', (res) => reject(new Error(`cdp ws upgrade refused: HTTP ${res.statusCode}`)));
    req.on('upgrade', (res, socket, head) => {
      let buf: Buffer = head.length ? Buffer.from(head) : Buffer.alloc(0);
      let msg: Buffer[] = [];
      const frame = (op: number, payload: Buffer): Buffer => {
        const mask = crypto.randomBytes(4);
        const n = payload.length;
        const hdr = n < 126 ? Buffer.from([0x80 | op, 0x80 | n]) : n < 65536 ? Buffer.from([0x80 | op, 0x80 | 126, n >> 8, n & 255]) : (() => { const h = Buffer.alloc(10); h[0] = 0x80 | op; h[1] = 0x80 | 127; h.writeBigUInt64BE(BigInt(n), 2); return h; })();
        const body = Buffer.alloc(n);
        for (let i = 0; i < n; i++) body[i] = payload[i]! ^ mask[i & 3]!;
        return Buffer.concat([hdr, mask, body]);
      };
      const pump = (): void => {
        for (;;) {
          if (buf.length < 2) return;
          const fin = (buf[0]! & 0x80) !== 0;
          const op = buf[0]! & 0x0f;
          let len = buf[1]! & 0x7f;
          let off = 2;
          if (len === 126) {
            if (buf.length < 4) return;
            len = buf.readUInt16BE(2);
            off = 4;
          } else if (len === 127) {
            if (buf.length < 10) return;
            len = Number(buf.readBigUInt64BE(2));
            off = 10;
          }
          if (buf.length < off + len) return;
          const payload = buf.subarray(off, off + len);
          buf = buf.subarray(off + len);
          if (op === 0x8) {
            socket.end();
            return;
          }
          if (op === 0x9) socket.write(frame(0xa, Buffer.from(payload)));
          else if (op === 0x1 || op === 0x0) {
            msg.push(Buffer.from(payload));
            if (fin) {
              const text = Buffer.concat(msg).toString('utf8');
              msg = [];
              onText(text);
            }
          }
        }
      };
      socket.on('data', (d: Buffer) => {
        buf = Buffer.concat([buf, d]);
        pump();
      });
      socket.on('close', onClose);
      socket.on('error', () => undefined);
      pump();
      resolve({
        send: (s) => void socket.write(frame(0x1, Buffer.from(s, 'utf8'))),
        close: () => void socket.end(frame(0x8, Buffer.alloc(0))),
      });
    });
    req.end();
  });
}

export async function cdpConnect(port: number): Promise<CdpClient> {
  const ver = (await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()) as { webSocketDebuggerUrl: string };
  let id = 0;
  const pending = new Map<number, { res: (v: any) => void; rej: (e: Error) => void }>();
  const handlers: Array<(m: any) => void> = [];
  const ws = await wsConnect(
    ver.webSocketDebuggerUrl,
    (text) => {
      const msg = JSON.parse(text);
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id)!;
        pending.delete(msg.id);
        if (msg.error) p.rej(new Error(`${msg.error.code} ${msg.error.message}`));
        else p.res(msg.result);
      } else if (msg.method) for (const h of handlers) h(msg);
    },
    () => {
      for (const p of pending.values()) p.rej(new Error('cdp connection closed'));
      pending.clear();
    },
  );
  return {
    send(method, params = {}, sessionId) {
      const myId = ++id;
      ws.send(JSON.stringify({ id: myId, method, params, ...(sessionId ? { sessionId } : {}) }));
      return new Promise((res, rej) => pending.set(myId, { res, rej }));
    },
    on(h) {
      handlers.push(h);
    },
    close() {
      ws.close();
    },
  };
}

export async function webviewTargets(c: CdpClient): Promise<Array<{ targetId: string; url: string }>> {
  const { targetInfos } = await c.send('Target.getTargets');
  return (targetInfos as Array<{ type: string; url: string; targetId: string }>).filter((t) => t.type === 'iframe' && t.url.startsWith('vscode-webview://'));
}

/** The session of the webview iframe whose document is OpenFile's (it has #scroller). */
export async function openfileSession(c: CdpClient, timeoutMs = 20_000): Promise<string> {
  // A slow runner (Windows CI) can take several seconds to create the webview's target after the view opens: keep looking.
  const t0 = Date.now();
  for (;;) {
    for (const t of await webviewTargets(c)) {
      const { sessionId } = await c.send('Target.attachToTarget', { targetId: t.targetId, flatten: true });
      // VS Code wraps the content in an inner iframe; the outer target document hosts it. Look for #scroller anywhere.
      const r = await c.send('Runtime.evaluate', { expression: `!!document.getElementById('scroller') || !!document.querySelector('iframe')`, returnByValue: true }, sessionId).catch(() => undefined);
      if (r?.result?.value) return sessionId as string;
    }
    if (Date.now() - t0 > timeoutMs) throw new Error('no OpenFile webview target');
    await sleep(250);
  }
}

export async function dragDrop(c: CdpClient, sessionId: string, x: number, y: number, files: string[], opts: { steps?: number; delay?: number } = {}): Promise<void> {
  const steps = opts.steps ?? 2;
  const delay = opts.delay ?? 50;
  const data = { items: [], files, dragOperationsMask: 1 | 2 | 16 };
  await c.send('Input.dispatchDragEvent', { type: 'dragEnter', x, y, data }, sessionId);
  for (let i = 0; i < steps; i++) {
    await sleep(delay);
    await c.send('Input.dispatchDragEvent', { type: 'dragOver', x: x + i, y, data }, sessionId);
  }
  await sleep(delay);
  await c.send('Input.dispatchDragEvent', { type: 'drop', x: x + steps, y, data }, sessionId);
}

/** Evaluate inside the OpenFile document (VS Code nests it in #active-frame). */
export async function evalInWebview<T = unknown>(c: CdpClient, session: string, expression: string): Promise<T> {
  const wrapped = `(async () => { const F = document.getElementById('active-frame'); const W = F ? F.contentWindow : window; const D = W.document; ${expression} })()`;
  const r = await c.send('Runtime.evaluate', { expression: wrapped, returnByValue: true, awaitPromise: true }, session);
  if (r.exceptionDetails) throw new Error(`webview eval: ${JSON.stringify(r.exceptionDetails).slice(0, 600)}`);
  return r.result.value as T;
}

/**
 * Replaces the dialog/message APIs in the extension host (the harness shares OpenFile's `vscode` object) so a
 * test can see every message, answer input boxes and drive the Send Files quick pick. Idempotent.
 */
export const UI_RECORDER = `
if (!globalThis.__val) {
  const V = (globalThis.__val = { msgs: [], inputs: [], qps: [], opens: [], picks: [], nextOpen: undefined, nextPick: undefined, pending: [] });
  const mk = (kind) => (message, ...rest) => {
    const buttons = rest.filter((x) => typeof x === 'string');
    const rec = { id: V.msgs.length, kind, message, buttons, answered: undefined };
    V.msgs.push(rec);
    return new Promise((resolve) => { rec.resolve = resolve; });
  };
  vscode.window.showInformationMessage = mk('info');
  vscode.window.showWarningMessage = mk('warning');
  vscode.window.showErrorMessage = mk('error');
  vscode.window.showInputBox = (opts) => new Promise((resolve) => { V.inputs.push({ opts, resolve, validate: opts && opts.validateInput }); });
  vscode.window.showOpenDialog = async (o) => { V.opens.push(o); const r = V.nextOpen; V.nextOpen = undefined; return r; };
  // Send Files… on Windows and Linux first asks "Files or Folder?" (one dialog picks both only on macOS): answer Files, unless a test says otherwise.
  vscode.window.showQuickPick = async (items, opts) => { const list = await items; V.picks.push({ items: list, opts }); const r = V.nextPick ?? list.find((i) => i.folders === false) ?? list[0]; V.nextPick = undefined; return r; };
  vscode.window.createQuickPick = () => {
    const l = { accept: [], hide: [] };
    const qp = {
      items: [], activeItems: [], selectedItems: [], busy: false, placeholder: '', title: '', matchOnDescription: false, ignoreFocusOut: false, shown: false, disposed: false, itemsHistory: [],
      show() { qp.shown = true; },
      hide() { qp.shown = false; for (const f of l.hide) f(); },
      dispose() { qp.disposed = true; },
      onDidAccept: (f) => (l.accept.push(f), { dispose() {} }),
      onDidHide: (f) => (l.hide.push(f), { dispose() {} }),
      onDidChangeActive: () => ({ dispose() {} }), onDidChangeSelection: () => ({ dispose() {} }), onDidChangeValue: () => ({ dispose() {} }), onDidTriggerButton: () => ({ dispose() {} }),
      _accept() { for (const f of l.accept) f(); },
    };
    let items = [];
    Object.defineProperty(qp, 'items', { get: () => items, set: (v) => { items = v; qp.itemsHistory.push(v.map((i) => i.label)); } });
    let busy = false; qp.busyHistory = [];
    Object.defineProperty(qp, 'busy', { get: () => busy, set: (v) => { busy = v; qp.busyHistory.push(v); } });
    qp.placeholders = []; let ph = '';
    Object.defineProperty(qp, 'placeholder', { get: () => ph, set: (v) => { ph = v; qp.placeholders.push(v); } });
    V.qps.push(qp);
    return qp;
  };
}
return true;`;
