// A single Engine on fakes: FakeScheduler, fake discovery sockets (p2a FakeNetwork), in-memory secrets,
// real temp storage. TCP is still real (127.0.0.1, ephemeral) so a raw sender can talk to it.

import fs from 'node:fs';
import path from 'node:path';
import { Engine, type EngineApi, type EngineEvent, type EngineSettings, type Notice } from '../../../src/core/engine';
import { Identity } from '../../../src/core/keys';
import type { SecretsAdapter } from '../../../src/core/keystore';
import { withLimits, type LimitOverrides, type Limits } from '../../../src/core/limits';
import { FakeScheduler, RealScheduler, type Scheduler } from '../../../src/core/scheduler';
import { emptyState, STATE_FILE, type PersistedState } from '../../../src/core/store';
import { scanDiskPaths, sendTransfer, type SendHandle } from '../../../src/core/transfer';
import { FakeNetwork } from '../p2a/fakes';
import { fakeExec, makeTmp } from './helpers';

export class MemSecrets implements SecretsAdapter {
  readonly map = new Map<string, string>();
  mode: 'ok' | 'hang' | 'error' = 'ok';
  gets = 0;
  async get(key: string): Promise<string | undefined> {
    this.gets++;
    if (this.mode === 'hang') return new Promise<string | undefined>(() => undefined);
    if (this.mode === 'error') throw new Error('keychain unavailable');
    return this.map.get(key);
  }
  async store(key: string, value: string): Promise<void> {
    if (this.mode === 'hang') return new Promise<void>(() => undefined);
    if (this.mode === 'error') throw new Error('keychain unavailable');
    this.map.set(key, value);
  }
}

export interface Rig {
  engine: Engine;
  api: EngineApi;
  sched: FakeScheduler;
  net: FakeNetwork;
  secrets: MemSecrets;
  settings: EngineSettings;
  dir: string;
  downloads: string;
  home: string;
  limits: Limits;
  events: EngineEvent[];
  notices: Notice[];
  logs: string[];
  /** Let the throttled state flush happen (fake time). */
  settle(): Promise<void>;
}

export interface RigOptions {
  limits?: LimitOverrides;
  /** Pre-seed state.json. */
  state?: Partial<PersistedState>;
  settings?: Partial<EngineSettings>;
  secrets?: MemSecrets;
  dir?: string;
  start?: boolean;
  windowId?: string;
  editor?: string;
  platform?: NodeJS.Platform;
}

export async function makeRig(o: RigOptions = {}): Promise<Rig> {
  const dir = o.dir ?? makeTmp('ofrig');
  const home = path.join(dir, 'home');
  const downloads = path.join(dir, 'recv');
  fs.mkdirSync(home, { recursive: true });
  if (o.state) {
    fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'state', STATE_FILE), JSON.stringify({ ...emptyState(), ...o.state }));
  }
  const sched = new FakeScheduler();
  const net = new FakeNetwork();
  const secrets = o.secrets ?? new MemSecrets();
  const settings: EngineSettings = { discoverable: true, saveLocation: downloads, ...o.settings };
  const limits = withLimits(o.limits ?? {});
  const logs: string[] = [];
  const engine = new Engine({
    hubId: 'righub',
    storageDir: path.join(dir, 'state'),
    scheduler: sched,
    secrets,
    settings: { get: () => ({ ...settings }), write: (p) => void Object.assign(settings, p) },
    editor: o.editor ?? 'VS Code',
    limits,
    platform: { homedir: () => home, env: {}, exec: fakeExec([], 'Rig-Mac'), hostname: () => 'Rig-Mac', ...(o.platform ? { platform: o.platform } : {}) },
    discovery: { createSocket: net.factory, networkInterfaces: net.nics },
    transfer: { host: '127.0.0.1' },
    log: (level, m, e) => logs.push(`${level}: ${m}${e ? ` (${String(e)})` : ''}`),
  });
  keepClockMovingDuringStop(engine, sched);
  const api = engine.window(o.windowId ?? 'window-0001');
  const events: EngineEvent[] = [];
  const notices: Notice[] = [];
  api.onEvent((e) => {
    events.push(e);
    if (e.type === 'notice') notices.push(e.notice);
  });
  const rig: Rig = {
    engine,
    api,
    sched,
    net,
    secrets,
    settings,
    dir,
    downloads,
    home,
    limits,
    events,
    notices,
    logs,
    settle: async () => {
      for (let i = 0; i < 3; i++) {
        await new Promise((r) => setImmediate(r));
        sched.advance(150);
      }
      await new Promise((r) => setImmediate(r));
    },
  };
  if (o.start !== false) await engine.start();
  return rig;
}

/**
 * stop() may wait on the injected clock: a Windows rename retry (100/300/900 ms, when an antivirus scan holds state.json for a
 * moment) or the bye flush limit. Nothing advances a FakeScheduler after a test, so without this a stop() that hit such a wait
 * would hang the after-each hook (seen on Windows CI). Advance it while stop() is pending; the test is over by then.
 */
export function keepClockMovingDuringStop(engine: Engine, sched: FakeScheduler): void {
  const stop = engine.stop.bind(engine);
  engine.stop = async () => {
    let done = false;
    const p = stop().finally(() => {
      done = true;
    });
    while (!done) {
      await new Promise((r) => setTimeout(r, 20));
      if (!done) sched.advance(500);
    }
    return p;
  };
}

/** A raw sender (no engine) talking to `engine`'s TCP port. Its timers are real. */
export async function rawSend(
  engine: Engine,
  paths: string[],
  o: { identity?: Identity; name?: string; confirm?: boolean; pinned?: boolean; limits?: Limits; scheduler?: Scheduler } = {},
): Promise<{ handle: SendHandle; identity: Identity }> {
  const identity = o.identity ?? Identity.generate();
  const source = await scanDiskPaths(paths);
  const handle = sendTransfer({
    identity,
    self: { name: o.name ?? 'Rex', host: `${o.name ?? 'Rex'}-host`, editor: 'VS Code' },
    expectedDeviceId: engine.identity!.deviceId,
    candidates: [{ host: '127.0.0.1', port: engine.tcpPort! }],
    source,
    scheduler: o.scheduler ?? new RealScheduler(false),
    limits: o.limits,
    isPinned: () => o.pinned ?? false,
    isFlagged: () => false,
    confirmCode: async () => o.confirm ?? true,
  });
  return { handle, identity };
}

export function until<T>(fn: () => T | undefined | false, what = 'condition', ms = 5000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const start = Date.now();
    const tick = (): void => {
      const v = fn();
      if (v) return resolve(v);
      if (Date.now() - start > ms) return reject(new Error(`timed out waiting for ${what}`));
      setTimeout(tick, 5);
    };
    tick();
  });
}

/** Advance a FakeScheduler in steps, letting real socket I/O settle between steps (keepalives need both sides to run). */
export async function advanceSettling(sched: FakeScheduler, totalMs: number, stepMs = 5000, settleMs = 15): Promise<void> {
  let left = totalMs;
  while (left > 0) {
    const s = Math.min(stepMs, left);
    sched.advance(s);
    left -= s;
    await new Promise((r) => setTimeout(r, settleMs));
  }
}
