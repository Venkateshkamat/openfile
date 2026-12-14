// Integration test runner (spec §10): launches a REAL editor with the extension under development, in test mode,
// with a throwaway profile. Usage:
//
//   npm run test:integration                      # VS Code (the installed one, else the latest stable is downloaded)
//   OPENFILE_EDITOR=/path/to/Editor node test/integration/run.js   # another editor binary (for example Cursor)
//   OPENFILE_VSCODE_VERSION=1.90.0 node test/integration/run.js    # a specific VS Code version (downloaded)
//
// Everything lives under a temp directory (user-data-dir, extensions-dir, workspace), removed afterwards. The
// real discovery port 41917 is never used: OPENFILE_DISCOVERY_PORT (honoured only with OPENFILE_TEST=1) is a
// free UDP port picked here.
const fs = require('node:fs');
const os = require('node:os');
const dgram = require('node:dgram');
const path = require('node:path');
const { runTests } = require('@vscode/test-electron');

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

function findInstalledVsCode() {
  const candidates = {
    darwin: ['/Applications/Visual Studio Code.app/Contents/MacOS/Code', '/Applications/Visual Studio Code.app/Contents/MacOS/Electron'],
    win32: [path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Microsoft VS Code', 'Code.exe')],
    linux: ['/usr/share/code/code', '/usr/bin/code'],
  }[process.platform] || [];
  return candidates.find((p) => p && fs.existsSync(p));
}

/**
 * OPENFILE_EDITOR must be the editor's real binary. A command-line launcher (Cursor's bin/cursor, VS Code's bin/code) is a
 * shell script that hands over to a running or new instance and exits at once, so the run would "pass" with nothing run.
 * On macOS a launcher inside <Name>.app is resolved to <Name>.app/Contents/MacOS/<Name>; anywhere else it is refused.
 */
function resolveEditor(p) {
  if (!p) return undefined;
  const abs = path.resolve(p);
  if (!fs.existsSync(abs)) {
    console.error(`[integration] OPENFILE_EDITOR does not exist: ${abs}`);
    process.exit(2);
  }
  let head = '';
  try {
    const fd = fs.openSync(abs, 'r');
    const b = Buffer.alloc(2);
    fs.readSync(fd, b, 0, 2, 0);
    fs.closeSync(fd);
    head = b.toString('latin1');
  } catch {
    /* unreadable: let the launch report it */
  }
  if (head !== '#!') return abs; // a real binary
  const m = /^(.*?\.app)\//.exec(abs);
  if (process.platform === 'darwin' && m) {
    const dir = path.join(m[1], 'Contents', 'MacOS');
    const name = path.basename(m[1], '.app');
    const candidates = [name, ...(fs.existsSync(dir) ? fs.readdirSync(dir) : [])];
    for (const c of candidates) {
      const f = path.join(dir, c);
      if (fs.existsSync(f)) {
        console.log(`[integration] ${abs} is a command-line launcher; using the editor binary ${f}`);
        return f;
      }
    }
  }
  console.error(`[integration] OPENFILE_EDITOR (${abs}) is a command-line launcher script: it returns before the editor runs anything.`);
  console.error('[integration] Point it at the editor binary (on macOS: <Name>.app/Contents/MacOS/<Name>).');
  process.exit(2);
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
    ],
  };
  const exe = resolveEditor(process.env.OPENFILE_EDITOR) || (process.env.OPENFILE_VSCODE_VERSION ? undefined : findInstalledVsCode());
  if (exe) opts.vscodeExecutablePath = exe;
  else opts.version = process.env.OPENFILE_VSCODE_VERSION || 'stable';
  console.log(`[integration] editor: ${exe || `downloaded ${opts.version}`}, discovery port ${port}, profile ${tmp}`);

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
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  process.exit(code);
}

main();
