// e2e: the documented way to run the integration suite on Cursor must actually run it, and a command-line launcher must never
// make the run look green. Run:  npm run test:e2e -- runner
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, mkTmp } from './launch';
import { skipWith, suite } from './fixture';

const CURSOR_CLI = '/Applications/Cursor.app/Contents/Resources/app/bin/cursor';

suite('e2e: integration runner on Cursor', function () {
  this.timeout(300_000);

  it('[BUG][medium] OPENFILE_EDITOR=<Cursor>/bin/cursor (the wrapper script) must run the suite, or fail; it must never exit 0 with zero tests run', function () {
    if (process.platform !== 'darwin') skipWith(this, 'integration runner on Cursor', 'the Cursor.app bundle layout (bin/cursor wrapper next to Contents/MacOS/Cursor) exists on macOS only');
    if (!fs.existsSync(CURSOR_CLI)) skipWith(this, 'integration runner on Cursor', `Cursor is not installed at ${CURSOR_CLI}`);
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

  it('a command-line launcher script as OPENFILE_EDITOR is refused (exit 2) instead of "passing" with nothing run', function () {
    const dir = mkTmp('ofl-');
    try {
      const win = process.platform === 'win32';
      const script = path.join(dir, win ? 'code.cmd' : 'code');
      fs.writeFileSync(script, win ? '@echo off\r\nexit /b 0\r\n' : '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      const r = spawnSync(process.execPath, [path.join(ROOT, 'test/integration/run.js')], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, OPENFILE_EDITOR: script }, timeout: 60_000 });
      const out = `${r.stdout}\n${r.stderr}`;
      assert.equal(r.status, 2, out);
      assert.match(out, /command-line launcher/);
      assert.ok(!/\d+ passing/.test(out), out);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
