// Integration test runner (spec §10): launches a REAL editor with the extension under development, in test mode,
// with a throwaway profile. Usage:
//
//   npm run test:integration                      # VS Code (the installed one, else the latest stable is downloaded)
//   OPENFILE_EDITOR=/path/to/Editor node test/integration/run.js   # another editor binary (for example Cursor)
//   OPENFILE_VSCODE_VERSION=1.90.0 node test/integration/run.js    # a specific VS Code version (downloaded; "stable" = latest)
// (OPENFILE_VAL_EXE is an alias of OPENFILE_EDITOR; the resolution lives in test/support/editor.js, shared with the e2e runner.)
//
// Everything lives under a temp directory (user-data-dir, extensions-dir, workspace), removed afterwards. The
// real discovery port 41917 is never used: OPENFILE_DISCOVERY_PORT (honoured only with OPENFILE_TEST=1) is a
// free UDP port picked here.
const fs = require('node:fs');
const os = require('node:os');
const dgram = require('node:dgram');
const path = require('node:path');
const { runTests } = require('@vscode/test-electron');
const { locateEditor } = require('../support/editor');

const root = path.resolve(__dirname, '..', '..');

function freeUdpPort() {
  return new Promise((resolve, reject) => {
    const s = dgram.createSocket('udp4');
    s.once('error', reject);
    s.bind(0, '0.0.0.0', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'openfile-it-'));
  const userDataDir = path.join(tmp, 'user-data');
  const extensionsDir = path.join(tmp, 'extensions');
  const workspace = path.join(tmp, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const port = await freeUdpPort();
  const resultFile = path.join(tmp, 'result.json');

  const opts = {
    extensionDevelopmentPath: root,
    extensionTestsPath: path.join(root, 'out', 'test', 'integration', 'suite', 'index.js'),
    extensionTestsEnv: {
      OPENFILE_TEST: '1',
      OPENFILE_DISCOVERY_PORT: String(port),
      OPENFILE_IT_TMP: tmp,
      OPENFILE_IT_RESULT: resultFile,
    },
    launchArgs: [
      workspace,
      '--user-data-dir', userDataDir,
      '--extensions-dir', extensionsDir,
      '--disable-extensions',
      '--disable-workspace-trust',
      '--skip-welcome',
      '--skip-release-notes',
      '--disable-telemetry',
      '--new-window',
      // No desktop keyring on a headless Linux runner: use the basic password store so SecretStorage does not wait for D-Bus.
      ...(process.platform === 'linux' ? ['--password-store=basic'] : []),
    ],
  };
  let located;
  try {
    located = await locateEditor('integration');
  } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    console.error(e && e.message ? e.message : e);
    process.exit(e && e.exitCode ? e.exitCode : 1);
  }
  opts.vscodeExecutablePath = located.exe;
  console.log(`[integration] editor: ${located.exe} (${located.source}), discovery port ${port}, profile ${tmp}`);

  let code = 0;
  try {
    await runTests(opts);
    // Zero tests is a failure, never a pass: the suite reports how many ran (a launcher that detaches, or an editor that
    // loaded nothing, leaves no result file or an empty one).
    let result;
    try {
      result = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
    } catch {
      /* no result */
    }
    if (!result || !(result.tests > 0)) {
      console.error('[integration] failed: the editor exited without running any tests (no result from the suite).');
      code = 1;
    } else {
      console.log(`[integration] ${result.passes} passing, ${result.failures} failing, ${result.pending} pending`);
    }
  } catch (e) {
    console.error('[integration] failed:', e && e.message ? e.message : e);
    code = 1;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
  process.exit(code);
}

main();
