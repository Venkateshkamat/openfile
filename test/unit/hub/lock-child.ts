// Child process for lock.test.ts (spawned, never run by mocha). argv[2] = JSON {lockPath}.
// stdin: go -> try acquireLock once and print {ev:'result', kind}; exit -> release (if held) and exit.
import readline from 'node:readline';
import { DEFAULT_LIMITS } from '../../../src/core/limits';
import { RealScheduler } from '../../../src/core/scheduler';
import { acquireLock, defaultLockFs, defaultPidAlive, releaseLock } from '../../../src/hub/lock';

const cfg = JSON.parse(process.argv[2]!) as { lockPath: string };
const out = (o: Record<string, unknown>): void => void process.stdout.write(JSON.stringify({ pid: process.pid, ...o }) + '\n');
let held: string | undefined;

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  void (async () => {
    const cmd = line.trim();
    if (cmd === 'go') {
      const r = await acquireLock(cfg.lockPath, {
        fs: defaultLockFs(),
        scheduler: new RealScheduler(),
        limits: DEFAULT_LIMITS,
        pidAlive: defaultPidAlive,
      });
      if (r.kind === 'held') held = r.nonce;
      out({ ev: 'result', kind: r.kind, ...(r.kind === 'failed' ? { why: r.why } : {}) });
    } else if (cmd === 'exit') {
      if (held) await releaseLock(cfg.lockPath, held, defaultLockFs());
      process.exit(0);
    }
  })();
});
out({ ev: 'ready' });
