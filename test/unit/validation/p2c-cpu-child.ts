// Child process for p2c-cli.test.ts (spawned, never run by mocha): runs the real headless-peer CLI code path
// (runCli) on the REAL network interfaces with an ephemeral discovery port, then reports the CPU time the
// process used while idle. argv[2] = JSON {mode:'hidden'|'visible', warmupMs, measureMs, storage}.

import { runCli } from '../../peer/peer';

interface Config {
  mode: 'hidden' | 'visible';
  warmupMs: number;
  measureMs: number;
  storage: string;
  loopback?: boolean;
}
const cfg = JSON.parse(process.argv[2]!) as Config;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const lines: string[] = [];
let feed: ((l: string) => void) | undefined;

async function main(): Promise<void> {
  const argv = ['--storage', cfg.storage, '--discovery-port', '0', '--name', 'Cpu', ...(cfg.loopback ? ['--loopback'] : [])];
  const peer = await runCli(argv, {}, {
    out: (l) => void lines.push(l),
    onLine: (h) => void (feed = h),
    exit: () => undefined,
  });
  await sleep(cfg.warmupMs);
  if (cfg.mode === 'visible') feed!('{"cmd":"visible","visible":true,"focused":true}');
  const c0 = process.cpuUsage();
  const t0 = process.hrtime.bigint();
  await sleep(cfg.measureMs);
  const c = process.cpuUsage(c0);
  const wallMs = Number(process.hrtime.bigint() - t0) / 1e6;
  const handles = (process as unknown as { _getActiveHandles(): unknown[] })._getActiveHandles().length;
  const online = peer.snapshot().online;
  process.stdout.write(
    JSON.stringify({ mode: cfg.mode, userMs: c.user / 1000, systemMs: c.system / 1000, totalMs: (c.user + c.system) / 1000, wallMs, handles, online, events: lines.length }) + '\n',
  );
  await peer.stop();
  process.exit(0);
}
void main();
