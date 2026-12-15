// Finds the editor binary for the integration runner (test/integration/run.js) and the e2e runner (test/e2e/run.js), so both
// resolve it the same way on every platform.
//
//   OPENFILE_EDITOR=/path/to/editor-binary   the editor to run (Cursor, an installed or downloaded VS Code, ...)
//   OPENFILE_VAL_EXE=...                     alias of OPENFILE_EDITOR (kept for the old validation scripts)
//   OPENFILE_VSCODE_VERSION=1.90.0|stable    download that VS Code (into ./.vscode-test) instead of using an installed one
//
// With none of them set, an installed VS Code is used when there is one, else the latest stable VS Code is downloaded.
const fs = require('node:fs');
const path = require('node:path');

/** The one name of the editor variable, with the old name as an alias. */
function editorFromEnv(env = process.env) {
  return env.OPENFILE_EDITOR || env.OPENFILE_VAL_EXE || undefined;
}

function isScriptLauncher(abs) {
  if (process.platform === 'win32' && /\.(cmd|bat|ps1)$/i.test(abs)) return true;
  try {
    const fd = fs.openSync(abs, 'r');
    const b = Buffer.alloc(2);
    fs.readSync(fd, b, 0, 2, 0);
    fs.closeSync(fd);
    return b.toString('latin1') === '#!';
  } catch {
    return false; // unreadable: let the launch report it
  }
}

/** Installed VS Code candidates per platform; only real binaries (a command-line launcher script is not one). */
function findInstalledVsCode() {
  const local = process.env.LOCALAPPDATA || '';
  const candidates = {
    darwin: ['/Applications/Visual Studio Code.app/Contents/MacOS/Code', '/Applications/Visual Studio Code.app/Contents/MacOS/Electron'],
    win32: [path.join(local, 'Programs', 'Microsoft VS Code', 'Code.exe'), path.join(process.env.ProgramFiles || '', 'Microsoft VS Code', 'Code.exe')],
    linux: ['/usr/share/code/code'],
  }[process.platform] || [];
  return candidates.find((p) => p && fs.existsSync(p) && !isScriptLauncher(p));
}

/**
 * OPENFILE_EDITOR must be the editor's real binary. A command-line launcher (Cursor's bin/cursor, VS Code's bin/code, code.cmd) is
 * a script that hands over to a running or new instance and exits at once, so a run would "pass" with nothing run.
 * On macOS a launcher inside <Name>.app is resolved to <Name>.app/Contents/MacOS/<Name>; anywhere else it is refused.
 * Throws an Error with `exitCode = 2` when the path cannot be used.
 */
function resolveEditor(p, tag = 'editor') {
  if (!p) return undefined;
  const fail = (msg) => Object.assign(new Error(`[${tag}] ${msg}`), { exitCode: 2 });
  const abs = path.resolve(p);
  if (!fs.existsSync(abs)) throw fail(`OPENFILE_EDITOR does not exist: ${abs}`);
  if (!isScriptLauncher(abs)) return abs; // a real binary
  const m = /^(.*?\.app)\//.exec(abs);
  if (process.platform === 'darwin' && m) {
    const dir = path.join(m[1], 'Contents', 'MacOS');
    const name = path.basename(m[1], '.app');
    const candidates = [name, ...(fs.existsSync(dir) ? fs.readdirSync(dir) : [])];
    for (const c of candidates) {
      const f = path.join(dir, c);
      if (fs.existsSync(f) && !isScriptLauncher(f)) {
        console.log(`[${tag}] ${abs} is a command-line launcher; using the editor binary ${f}`);
        return f;
      }
    }
  }
  throw fail(
    `OPENFILE_EDITOR (${abs}) is a command-line launcher script: it returns before the editor runs anything.\n` +
      `[${tag}] Point it at the editor binary (macOS: <Name>.app/Contents/MacOS/<Name>; Windows: <dir>\\Code.exe; Linux: the Electron binary).`,
  );
}

/**
 * The editor to run: OPENFILE_EDITOR (alias OPENFILE_VAL_EXE), else the version in OPENFILE_VSCODE_VERSION (downloaded), else an
 * installed VS Code, else the latest stable VS Code (downloaded). Returns { exe, source }.
 */
async function locateEditor(tag = 'editor') {
  const explicit = resolveEditor(editorFromEnv(), tag);
  if (explicit) return { exe: explicit, source: 'OPENFILE_EDITOR' };
  const version = process.env.OPENFILE_VSCODE_VERSION;
  const installed = version ? undefined : findInstalledVsCode();
  if (installed) return { exe: installed, source: 'installed VS Code' };
  const { downloadAndUnzipVSCode } = require('@vscode/test-electron');
  const v = version || 'stable';
  const exe = await downloadAndUnzipVSCode(v);
  return { exe, source: `downloaded VS Code ${v}` };
}

module.exports = { editorFromEnv, findInstalledVsCode, resolveEditor, locateEditor };
