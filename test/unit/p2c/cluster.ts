// Test cluster: several "windows" of ONE editor profile, each with a REAL hub (Unix sockets in a temp
// sandbox) and an EngineController, sharing one globalStorage dir and one secrets dir (like SecretStorage).

import fs from 'node:fs';
import path from 'node:path';
import { Engine, type EngineApi, type EngineEvent, type EngineSettings } from '../../../src/core/engine';
import { withLimits, type LimitOverrides, type Limits } from '../../../src/core/limits';
import { RealScheduler } from '../../../src/core/scheduler';
import { EngineController, type CreateEngineContext } from '../../../src/core/rpc';
import { startHub, type HubHandle } from '../../../src/hub/election';
import { FileSecrets } from '../../peer/peer';
import { FAST, makeSandbox, waitFor, type Sandbox } from '../hub/util';
import { fakeExec } from './helpers';

export const APP = 'OpenFile P2c Test';

export const LOOPBACK = (): Record<string, Array<{ address: string; netmask: string; family: string; internal: boolean }>> => ({
  lo: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', internal: false }],
});

export interface Win {
  id: string;
  hub: HubHandle;
  ctl: EngineController;
  /** Everything this window saw (no progress events). */
  events: EngineEvent[];
  close(): Promise<void>;
  /** Simulate a crash: the hub goes away without a clean engine stop first. */
  kill(): Promise<void>;
}

export class Cluster {
  readonly sandbox: Sandbox;
  readonly secrets: string;
  readonly downloads: string;
  readonly settings: EngineSettings;
  readonly limits: Limits;
  readonly windows: Win[] = [];
  private n = 0;

  constructor(overrides: LimitOverrides = {}) {
    this.sandbox = makeSandbox('ofc');
    this.secrets = path.join(this.sandbox.root, 'secrets');
    this.downloads = path.join(this.sandbox.root, 'recv');
    fs.mkdirSync(this.secrets, { recursive: true });
    this.settings = { discoverable: true, saveLocation: this.downloads };
    this.limits = withLimits({ discovery: { port: 0 }, ...overrides }, FAST);
  }

  private makeEngine(ctx: CreateEngineContext): Engine {
    return new Engine({
      hubId: ctx.hubId,
      storageDir: ctx.storageDir,
      scheduler: new RealScheduler(false),
      secrets: new FileSecrets(this.secrets),
      settings: { get: () => ({ ...this.settings }), write: (p) => void Object.assign(this.settings, p) },
      editor: 'Cursor',
      limits: this.limits,
      platform: { homedir: () => this.sandbox.home, env: {}, exec: fakeExec([], 'Cluster-host'), hostname: () => 'Cluster-host' },
      discovery: { networkInterfaces: LOOPBACK },
      transfer: { host: '127.0.0.1' },
      link: ctx.link,
      initialName: ctx.initialName,
    });
  }

  /** Open a new window: start its hub, wait for a role, attach a controller. */
  async open(label = `w${this.n + 1}`): Promise<Win> {
    this.n++;
    const id = `${label}-${String(this.n).padStart(4, '0')}`.padEnd(8, '0');
    const hub = await startHub({
      appName: APP,
      globalStoragePath: this.sandbox.storage,
      endpointEnv: this.sandbox.env,
      limits: this.limits,
    });
    const ctl = new EngineController({
      hub,
      globalStoragePath: this.sandbox.storage,
      windowId: id,
      createEngine: (ctx) => this.makeEngine(ctx),
      limits: this.limits,
    });
    const events: EngineEvent[] = [];
    ctl.onEvent((e) => {
      if (e.type !== 'progress') events.push(e);
    });
    ctl.start();
    let closed = false;
    const w: Win = {
      id,
      hub,
      ctl,
      events,
      close: async () => {
        if (closed) return;
        closed = true;
        await ctl.stop();
        await hub.dispose();
      },
      kill: async () => {
        if (closed) return;
        closed = true;
        await hub.dispose(); // the sockets die first: clients see a dead leader, not a tidy goodbye
        await ctl.stop();
      },
    };
    this.windows.push(w);
    return w;
  }

  /** Wait until the window has a backing engine that finished starting. */
  async ready(w: Win, ms = 8000): Promise<EngineApi> {
    await waitFor(
      () => {
        const s = w.ctl.getSnapshot();
        return w.ctl.role !== 'electing' && s.link.status === 'ok' && s.phase === 'running';
      },
      ms,
      `window ${w.id} ready`,
    );
    return w.ctl;
  }

  async dispose(): Promise<void> {
    for (const w of this.windows.splice(0).reverse()) await w.close().catch(() => undefined);
    await this.sandbox.cleanupAsync();
  }
}

export { waitFor };
