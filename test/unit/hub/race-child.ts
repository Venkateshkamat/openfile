// Child process for the multi-process hub tests (spawned by race.test.ts, never run by mocha).
// argv[2] = JSON config. Protocol: one JSON object per line on stdout; commands as lines on stdin:
//   go            start the hub (so the parent can release all children at once)
//   status        print {ev:'status', role, clients, hubId, generation}
//   ping          client: request 'ping' from the leader and print {ev:'pong', from}
//   crash         SIGKILL ourselves (leaves a stale socket file on POSIX)
//   exit          dispose the hub and exit 0
import readline from 'node:readline';
import { withLimits } from '../../../src/core/limits';
import { startHub, type HubHandle } from '../../../src/hub/election';

interface Config {
  appName: string;
  storage: string;
  run: string;
  home: string;
}

const cfg = JSON.parse(process.argv[2]!) as Config;
const out = (o: Record<string, unknown>): void => void process.stdout.write(JSON.stringify({ pid: process.pid, ...o }) + '\n');

let hub: HubHandle | undefined;

async function start(): Promise<void> {
  hub = await startHub({
    appName: cfg.appName,
    globalStoragePath: cfg.storage,
    endpointEnv: { env: {}, tmpdir: () => cfg.run, homedir: () => cfg.home },
    limits: withLimits({ ipc: { backoffMinMs: 5, backoffMaxMs: 40, reelectMaxMs: 40 } }),
    listeners: {
      onRole: (e) => out({ ev: 'role', role: e.role, previous: e.previous, reason: e.reason }),
      onWarning: (w) => out({ ev: 'warning', kind: w.kind, message: w.message }),
      onClient: (peer) => {
        peer.onRequest((m) => (m === 'ping' ? { data: { leader: process.pid } } : undefined));
        void peer.notify('welcome', { leader: process.pid });
        out({ ev: 'client-connected', peer: peer.peerInstanceId });
        peer.onClose(() => out({ ev: 'client-gone', peer: peer.peerInstanceId }));
      },
      onLink: (peer) => {
        peer.onEvent((m, d) => {
          if (m === 'welcome') out({ ev: 'welcome', leader: (d as { leader: number }).leader });
        });
      },
    },
  });
  out({ ev: 'started', role: hub.role, hubId: hub.hubId, generation: hub.generation });
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  void (async () => {
    const cmd = line.trim();
    try {
      if (cmd === 'go') await start();
      else if (cmd === 'status') {
        out({
          ev: 'status',
          role: hub?.role,
          clients: hub?.clients().length ?? 0,
          hubId: hub?.hubId,
          generation: hub?.generation,
        });
      } else if (cmd === 'ping') {
        const link = hub?.link;
        if (!link) out({ ev: 'pong', error: 'no link' });
        else {
          const r = await link.request<{ leader: number }>('ping');
          out({ ev: 'pong', from: r.data?.leader });
        }
      } else if (cmd === 'crash') process.kill(process.pid, 'SIGKILL');
      else if (cmd === 'exit') {
        await hub?.dispose();
        process.exit(0);
      }
    } catch (e) {
      out({ ev: 'error', message: e instanceof Error ? e.message : String(e) });
    }
  })();
});
rl.on('close', () => {
  void (async () => {
    await hub?.dispose();
    process.exit(0);
  })();
});
out({ ev: 'ready' });
