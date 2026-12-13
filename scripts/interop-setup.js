// Creates the project-local .venv and installs `cryptography` for the Python interop tests.
//   npm run interop:setup
'use strict';
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const venv = path.join(root, '.venv');
const isWin = process.platform === 'win32';
const py = path.join(venv, isWin ? 'Scripts' : 'bin', isWin ? 'python.exe' : 'python');

function run(cmd, args) {
  const r = spawnSync(cmd, args, { stdio: 'inherit', cwd: root });
  if (r.status !== 0) {
    console.error(`command failed: ${cmd} ${args.join(' ')}`);
    process.exit(r.status || 1);
  }
}

if (!fs.existsSync(py)) {
  const sys = isWin ? 'python' : 'python3';
  run(sys, ['-m', 'venv', venv]);
}
run(py, ['-m', 'pip', 'install', '--quiet', '--disable-pip-version-check', 'cryptography']);
run(py, ['-c', 'import cryptography; print("cryptography", cryptography.__version__)']);
