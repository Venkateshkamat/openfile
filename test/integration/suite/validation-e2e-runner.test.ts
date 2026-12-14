// Phase 4 validation (node side): the documented way to run the integration suite on Cursor must actually run it.
// Run:  npx mocha --no-config --timeout 300000 out/test/integration/suite/validation-e2e-runner.test.js
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './validation-launch';
import { IN_EDITOR, suite } from './validation-fixture';

const CURSOR_CLI = '/Applications/Cursor.app/Contents/Resources/app/bin/cursor';

suite('p4 validation: integration runner on Cursor', function () {
  this.timeout(300_000);

  (fs.existsSync(CURSOR_CLI) && !IN_EDITOR ? it : it.skip)('[BUG][medium] OPENFILE_EDITOR=<Cursor>/bin/cursor (the wrapper script) must run the suite, or fail; it must never exit 0 with zero tests run', () => {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'test/integration/run.js')], {
      cwd: ROOT,
      encoding: 'utf8',
      env: { ...process.env, OPENFILE_EDITOR: CURSOR_CLI },
      timeout: 240_000,
    });
    const out = `${r.stdout}\n${r.stderr}`;
    const ran = /\d+ passing/.test(out);
    assert.ok(ran || r.status !== 0, `exit code ${r.status} but no test ran (a false green): the CLI wrapper returns before the editor finishes; run.js must resolve the real Electron binary (Contents/MacOS/Cursor) or detect "0 tests"`);
  });
});
