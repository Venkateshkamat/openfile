// Child process for p3-race.test.ts (spawned, never run by mocha). Like hub/race-child.ts but with
// PRODUCTION limits (or explicit overrides) so timing-sensitive behaviour is observed as shipped.
// argv[2] = JSON config {appName, storage, run, home, limits?}. stdin commands: go, status, crash, exit.
import readline from 'node:readline';
import { DEFAULT_LIMITS, withLimits, type LimitOverrides } from '../../../src/core/limits';
import { startHub, type HubHandle } from '../../../src/hub/election';

interface Config {
  appName: string;
  storage: string;
  run: string;
  home: string;
  limits?: LimitOverrides;
}
const cfg = JSON.parse(process.argv[2]!) as Config;
const out = (o: Record<string, unknown>): void => void process.stdout.write(JSON.stringify({ pid: process.pid, t: Date.now(), ...o }) + '\n');
let hub: HubHandle | undefined;

async function start(): Promise<void> {
  const t0 = Date.now();
  hub = await startHub({
    appName: cfg.appName,
    globalStoragePath: cfg.storage,
    endpointEnv: { env: {}, tmpdir: () => cfg.run, homedir: () => cfg.home },
    limits: cfg.limits ? withLimits(cfg.limits) : DEFAULT_LIMITS,
    listeners: {
      onRole: (e) => out({ ev: 'role', role: e.role, previous: e.previous, reason: e.reason, hubId: e.hubId }),
      onWarning: (w) => out({ ev: 'warning', kind: w.kind, message: w.message }),
      onClient: (peer) => peer.onRequest(() => ({ data: { leader: process.pid } })),
    },
  });
  out({ ev: 'started', role: hub.role, hubId: hub.hubId, ms: Date.now() - t0 });
}

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  void (async () => {
    const cmd = line.trim();
    try {
      if (cmd === 'go') await start();
      else if (cmd === 'status') out({ ev: 'status', role: hub?.role, clients: hub?.clients().length ?? 0, hubId: hub?.hubId, gen: hub?.generation });
      else if (cmd === 'crash') process.kill(process.pid, 'SIGKILL');
      else if (cmd === 'freeze') process.kill(process.pid, 'SIGSTOP');
      else if (cmd === 'exit') {
        await hub?.dispose();
        process.exit(0);
      }
    } catch (e) {
      out({ ev: 'error', message: e instanceof Error ? e.message : String(e) });
    }
  })();
});
out({ ev: 'ready' });
