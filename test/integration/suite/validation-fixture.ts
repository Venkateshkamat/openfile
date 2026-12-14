// Shared fixtures for the Phase 4 validation e2e tests (node side).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HeadlessPeer, type PeerOptions } from '../../peer/peer';
import { Editor, EDITORS, UI_RECORDER, freeUdpPort, until, type LaunchOptions, type Win } from './validation-launch';

export const EXE = process.env.OPENFILE_VAL_EXE || EDITORS.vscode;
export const IN_EDITOR = !!process.env.OPENFILE_IT_TMP;
export const suite: Mocha.SuiteFunction = ((globalThis as any).describe ? (IN_EDITOR ? (globalThis as any).describe.skip : (globalThis as any).describe) : undefined) as Mocha.SuiteFunction;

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
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ofval-rig-'));
  const saved = path.join(tmp, 'saved');
  fs.mkdirSync(saved, { recursive: true });
  const { name = 'Tester', openPanel = true, ...launch } = opts;
  const ed = new Editor({ exe: EXE, cdp: !/Cursor/.test(EXE), ...launch, settings: { 'openfile.saveLocation': saved, ...(launch.settings ?? {}) }, env: { ...(openPanel ? { OPENFILE_VAL_OPEN_PANEL: '1' } : {}), ...(launch.env ?? {}) } });
  const w = await ed.start();
  await until(async () => (await w.info()).phase === 'running', 'engine running', 60_000);
  await w.eval(UI_RECORDER);
  if (name) {
    const r = await w.cmd<{ ok: boolean; error?: string }>('openfile.test.setName', name);
    if (!r.ok) throw new Error(`setName: ${r.error}`);
    await until(async () => (await w.engine()).online, 'the engine to go online', 30_000);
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
      fs.rmSync(tmp, { recursive: true, force: true });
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
