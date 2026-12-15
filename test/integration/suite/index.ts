// Runs inside the editor's extension host: collects every *.test.js next to this file and runs it with mocha.
import fs from 'node:fs';
import path from 'node:path';
import Mocha from 'mocha';

export function run(): Promise<void> {
  const mocha = new Mocha({ ui: 'bdd', timeout: 60_000, color: false });
  // Files run in name order: 01-smoke needs the fresh profile that later files go on to name.
  for (const f of fs.readdirSync(__dirname).sort()) if (f.endsWith('.test.js')) mocha.addFile(path.join(__dirname, f));
  return new Promise<void>((resolve, reject) => {
    try {
      const runner = mocha.run((failures) => {
        // Tell run.js how many tests really ran: an editor that never ran the suite must not look like a pass.
        const out = process.env.OPENFILE_IT_RESULT;
        if (out) {
          const { passes, failures: failed, pending } = runner.stats ?? { passes: 0, failures: 0, pending: 0 };
          fs.writeFileSync(out, JSON.stringify({ passes, failures: failed, pending, tests: passes + failed }));
        }
        if (failures > 0) reject(new Error(`${failures} integration test(s) failed.`));
        else resolve();
      });
    } catch (e) {
      reject(e);
    }
  });
}
