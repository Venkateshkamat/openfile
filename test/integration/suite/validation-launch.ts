// Node-side launcher for the Phase 4 validation tests (plain Node, NOT run inside the editor). Starts a real
// VS Code / Cursor with a throwaway profile, the extension under development in test mode and the validation
// harness (validation-harness.ts) as its "tests", then drives it over HTTP and, for VS Code, over CDP.
import { spawn, type ChildProcess } from 'node:child_process';
import dgram from 'node:dgram';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

export const ROOT = path.resolve(__dirname, '..', '..', '..', '..');
export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export const EDITORS = {
  vscode: '/Applications/Visual Studio Code.app/Contents/MacOS/Code',
  cursor: '/Applications/Cursor.app/Contents/MacOS/Cursor',
} as const;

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
    this.root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofval-'));
    this.userData = path.join(this.root, 'user-data');
    this.extensionsDir = path.join(this.root, 'extensions');
    this.registry = path.join(this.root, 'reg');
    fs.mkdirSync(path.join(this.userData, 'User'), { recursive: true });
    fs.mkdirSync(this.extensionsDir, { recursive: true });
    fs.mkdirSync(this.registry, { recursive: true });
  }

  env(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const k of Object.keys(env)) if (k.startsWith('VSCODE_') || k === 'ELECTRON_RUN_AS_NODE' || k.startsWith('OPENFILE_')) delete env[k];
    env.OPENFILE_VAL_REG = this.registry;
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
      '--new-window',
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
      `exports.activate = () => { void require(${JSON.stringify(path.join(ROOT, 'out', 'test', 'integration', 'suite', 'validation-harness.js'))}).run(); };\n`,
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
          if (r.folder && fs.realpathSync(r.folder) === fs.realpathSync(old.folder)) {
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
          if (r.folder && path.resolve(r.folder) !== path.resolve(folder) && fs.realpathSync(r.folder) !== fs.realpathSync(folder)) continue;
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
    try {
      const out = require('node:child_process').execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }) as string;
      return out
        .split('\n')
        .filter((l) => l.includes(this.root))
        .map((l) => Number(l.trim().split(/\s+/)[0]))
        .filter((n) => Number.isInteger(n) && n !== process.pid);
    } catch {
      return [];
    }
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
      for (const pid of pids) {
        try {
          process.kill(pid, sig);
        } catch {
          /* gone */
        }
      }
      await sleep(1000);
    }
    if (!keepProfile && !this.opts.keepRoot) fs.rmSync(this.root, { recursive: true, force: true });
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

export async function cdpConnect(port: number): Promise<CdpClient> {
  const ver = (await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()) as { webSocketDebuggerUrl: string };
  const WS = (globalThis as any).WebSocket as new (url: string) => any;
  return new Promise<CdpClient>((resolve, reject) => {
    const ws = new WS(ver.webSocketDebuggerUrl);
    let id = 0;
    const pending = new Map<number, { res: (v: any) => void; rej: (e: Error) => void }>();
    const handlers: Array<(m: any) => void> = [];
    ws.onmessage = (e: { data: string }) => {
      const msg = JSON.parse(e.data);
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id)!;
        pending.delete(msg.id);
        if (msg.error) p.rej(new Error(`${msg.error.code} ${msg.error.message}`));
        else p.res(msg.result);
      } else if (msg.method) for (const h of handlers) h(msg);
    };
    ws.onerror = () => reject(new Error('cdp ws error'));
    ws.onopen = () =>
      resolve({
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
      });
  });
}

export async function webviewTargets(c: CdpClient): Promise<Array<{ targetId: string; url: string }>> {
  const { targetInfos } = await c.send('Target.getTargets');
  return (targetInfos as Array<{ type: string; url: string; targetId: string }>).filter((t) => t.type === 'iframe' && t.url.startsWith('vscode-webview://'));
}

/** The session of the webview iframe whose document is OpenFile's (it has #scroller). */
export async function openfileSession(c: CdpClient): Promise<string> {
  for (const t of await webviewTargets(c)) {
    const { sessionId } = await c.send('Target.attachToTarget', { targetId: t.targetId, flatten: true });
    // VS Code wraps the content in an inner iframe; the outer target document hosts it. Look for #scroller anywhere.
    const r = await c.send('Runtime.evaluate', { expression: `!!document.getElementById('scroller') || !!document.querySelector('iframe')`, returnByValue: true }, sessionId).catch(() => undefined);
    if (r?.result?.value) return sessionId as string;
  }
  throw new Error('no OpenFile webview target');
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
  const V = (globalThis.__val = { msgs: [], inputs: [], qps: [], opens: [], nextOpen: undefined, pending: [] });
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
