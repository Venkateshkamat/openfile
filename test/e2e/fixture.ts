// Shared fixtures for the node-side e2e tests (run by test/e2e/run.js; `npm run test:e2e`).
//
//   OPENFILE_EDITOR    the editor binary (alias OPENFILE_VAL_EXE); the runner always sets it
//   OPENFILE_E2E_CDP   1 / 0 forces "this editor has CDP" on / off (default: every editor but Cursor, whose production build
//                      rejects --remote-debugging-port)
//   OPENFILE_E2E_SLOW  1 runs the slow suites (cpu budgets, the 5 minute request expiry); off by default
//   OPENFILE_E2E_OUT   where screenshots and cpu-results.json go (default <repo>/out/e2e)
//
// Every editor started here gets its own free OPENFILE_DISCOVERY_PORT (never the real 41917) and openfile.saveLocation in a temp dir.
// Peers are headless engines on loopback that the editor learns by "Connect by IP" (127.0.0.1:<port>), so nothing here needs
// multicast: a CI runner without it behaves like any other.
import fs from 'node:fs';
import path from 'node:path';
import { HeadlessPeer, type PeerOptions } from '../peer/peer';
import { Editor, ROOT, UI_RECORDER, freeUdpPort, mkTmp, until, type LaunchOptions, type Win } from './launch';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const support = require(path.join(ROOT, 'test', 'support', 'editor.js')) as { editorFromEnv(): string | undefined; findInstalledVsCode(): string | undefined };

/** The editor binary under test ('' when none is configured: the runner resolves one, or downloads VS Code, before the tests load). */
export const EXE: string = support.editorFromEnv() ?? support.findInstalledVsCode() ?? '';

export const HAS_CDP: boolean = process.env.OPENFILE_E2E_CDP ? process.env.OPENFILE_E2E_CDP === '1' : !/cursor/i.test(path.basename(EXE));
export const SLOW: boolean = process.env.OPENFILE_E2E_SLOW === '1';
export const ARTIFACTS: string = process.env.OPENFILE_E2E_OUT || path.join(ROOT, 'out', 'e2e');

export const NO_CDP_REASON = `needs CDP (Chrome DevTools Protocol), which ${path.basename(EXE) || 'this editor'} does not offer (set OPENFILE_E2E_CDP=1 to force)`;
export const SLOW_REASON = 'slow suite: set OPENFILE_E2E_SLOW=1 to run it';

export interface Skip {
  where: string;
  reason: string;
}
/** Every skip with its reason, printed by the runner at the end. */
export const SKIPS: Skip[] = ((globalThis as any).__OPENFILE_E2E_SKIPS ??= []);

/** Records a partial skip (part of a test is not run on this platform) with its reason, without skipping the test. */
export function noteSkip(where: string, reason: string): void {
  SKIPS.push({ where, reason });
  console.log(`[skip] ${where}: ${reason}`);
}

/** Skips from a hook or test with a reason that is recorded (printed in the run summary). */
export function skipWith(ctx: Mocha.Context, where: string, reason: string): never {
  SKIPS.push({ where, reason });
  console.log(`[skip] ${where}: ${reason}`);
  return ctx.skip();
}

/** `describe`, looked up at call time (this module is also loaded by the runner before mocha defines its globals). */
export const suite = ((title: string, fn: (this: Mocha.Suite) => void) => describe(title, fn)) as Mocha.SuiteFunction;

/** A suite that needs CDP: skipped, with the reason on record, on an editor without it. */
export function cdpSuite(title: string, fn: (this: Mocha.Suite) => void): Mocha.Suite {
  return describe(title, function (this: Mocha.Suite) {
    before(function () {
      if (!HAS_CDP) skipWith(this, title, NO_CDP_REASON);
    });
    fn.call(this);
  });
}

/** A slow suite: opt-in with OPENFILE_E2E_SLOW=1. `cdp` also requires CDP. */
export function slowSuite(title: string, fn: (this: Mocha.Suite) => void, opts: { cdp?: boolean } = {}): Mocha.Suite {
  return describe(title, function (this: Mocha.Suite) {
    before(function () {
      if (!SLOW) skipWith(this, title, SLOW_REASON);
      if (opts.cdp && !HAS_CDP) skipWith(this, title, NO_CDP_REASON);
    });
    fn.call(this);
  });
}

/** `truncate -s`, portable: a sparse (or lazily zero-filled) file of `bytes` without writing them. */
export function sparse(file: string, bytes: number): string {
  const fd = fs.openSync(file, 'w');
  try {
    fs.ftruncateSync(fd, bytes);
  } finally {
    fs.closeSync(fd);
  }
  return file;
}

export interface Rig {
  ed: Editor;
  w: Win;
  tmp: string;
  saved: string;
  peers: HeadlessPeer[];
  stop(): Promise<void>;
}

/** An editor with a named profile whose received files go to a temp dir (never the real Downloads folder). */
export async function startRig(opts: Partial<LaunchOptions> & { name?: string; openPanel?: boolean } = {}): Promise<Rig> {
  if (!EXE) throw new Error('no editor: set OPENFILE_EDITOR (or run through `npm run test:e2e`)');
  const tmp = mkTmp('ofr-');
  const saved = path.join(tmp, 'saved');
  fs.mkdirSync(saved, { recursive: true });
  const { name = 'Tester', openPanel = true, ...launch } = opts;
  const ed = new Editor({ exe: EXE, ...launch, cdp: HAS_CDP && launch.cdp !== false, settings: { 'openfile.saveLocation': saved, ...(launch.settings ?? {}) }, env: { ...(openPanel ? { OPENFILE_E2E_OPEN_PANEL: '1' } : {}), ...(launch.env ?? {}) } });
  let w: Win;
  try {
    w = await ed.start();
    await until(async () => (await w.info()).phase === 'running', 'engine running', 60_000);
    await w.eval(UI_RECORDER);
    if (name) {
      const r = await w.cmd<{ ok: boolean; error?: string }>('openfile.test.setName', name);
      if (!r.ok) throw new Error(`setName: ${r.error}`);
      await until(async () => (await w.engine()).online, 'the engine to go online', 30_000);
    }
  } catch (e) {
    await ed.stop().catch(() => undefined);
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    throw e;
  }
  const peers: HeadlessPeer[] = [];
  return {
    ed,
    w,
    tmp,
    saved,
    peers,
    async stop() {
      for (const p of peers.splice(0)) await p.stop().catch(() => undefined);
      await ed.stop();
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
}

/** A headless peer on loopback that the editor knows about (Connect by IP) and that knows the editor. */
export async function addPeer(rig: Rig, name: string, opts: Partial<PeerOptions> = {}): Promise<HeadlessPeer> {
  const dir = path.join(rig.tmp, `peer-${rig.peers.length}-${Math.random().toString(16).slice(2, 6)}`);
  const peer = await HeadlessPeer.create({
    storageDir: dir,
    name,
    editor: 'Cursor',
    computerName: `${name.slice(0, 20)}-Mac`,
    discoveryPort: await freeUdpPort(),
    loopback: true,
    saveLocation: path.join(dir, 'received'),
    policy: { prompt: 'ignore', confirm: 'yes' },
    hubId: `val${rig.peers.length}${Math.random().toString(16).slice(2, 8)}`,
    ...opts,
  });
  rig.peers.push(peer);
  const r = await rig.w.cmd<{ ok: boolean; error?: string }>('openfile.test.connectByIp', `127.0.0.1:${peer.ports.udp}`);
  if (!r.ok) throw new Error(`connectByIp: ${r.error}`);
  await until(async () => (await rig.w.engine()).peers.some((p: { id: string }) => p.id === peer.id), `peer ${name} to be listed`, 30_000);
  const mine = (await rig.w.engine()).self.id as string;
  await peer.api.connectByIp(`127.0.0.1:${rig.ed.discoveryPort}`);
  await peer.waitFor((s) => s.peers.some((p) => p.id === mine), 'the peer to see the editor', 30_000);
  return peer;
}

export function mkfiles(dir: string, spec: Record<string, string | number | null>): void {
  for (const [rel, v] of Object.entries(spec)) {
    const p = path.join(dir, rel);
    if (v === null) fs.mkdirSync(p, { recursive: true });
    else {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, typeof v === 'number' ? Buffer.alloc(v, 0x5a) : v);
    }
  }
}

/** Every path below `dir` (relative, '/' separated, dirs end with '/') with a content hash for files. */
export function tree(dir: string): Record<string, string> {
  const { createHash } = require('node:crypto') as typeof import('node:crypto');
  const out: Record<string, string> = {};
  const walk = (d: string, rel: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        out[`${r.normalize('NFC')}/`] = 'dir';
        walk(path.join(d, e.name), r);
      } else out[r.normalize('NFC')] = createHash('sha256').update(fs.readFileSync(path.join(d, e.name))).digest('hex');
    }
  };
  walk(dir, '');
  return out;
}
