// Phase 4 validation: packaging (spec section 11). `vsce ls` shows what would ship; only the allow-listed files may.
// Needs a production build first (`npm run package`): dev builds also write source maps, which the `files` glob
// `dist/media/*` would happily include, so the .vsix is only clean when it is built through vscode:prepublish.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'mocha';

const ROOT = path.resolve(__dirname, '../../../..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as Record<string, any>;

/** `vsce ls`, run through this Node (not `npx`: on Windows that is npx.cmd, which execFileSync cannot start without a shell). */
const vsceLs = (): string => execFileSync(process.execPath, [path.join(ROOT, 'node_modules', '@vscode', 'vsce', 'vsce'), 'ls', '--no-dependencies'], { cwd: ROOT, encoding: 'utf8' });

describe('p4 validation: packaging', function () {
  this.timeout(120_000);

  it('package.json has a files allow-list, a prepublish hook that builds production output, and no runtime dependencies', () => {
    assert.ok(Array.isArray(pkg.files) && pkg.files.length > 0);
    assert.equal(pkg.scripts['vscode:prepublish'], 'npm run package');
    assert.match(pkg.scripts.package, /esbuild\.js --production/);
    assert.equal(pkg.dependencies, undefined, 'no runtime npm dependencies (spec section 11)');
    assert.equal(pkg.main, './dist/extension.js');
    assert.ok(fs.existsSync(path.join(ROOT, 'media/icon.png')) && fs.existsSync(path.join(ROOT, 'media/activity.svg')));
    for (const f of ['README.md', 'CHANGELOG.md', 'LICENSE']) assert.ok(fs.existsSync(path.join(ROOT, f)), f);
  });

  it('[hardening] `files` globs cannot let a source map into the .vsix even after a dev build (dist/media/* matches panel.js.map; a real `vsce package` is clean because vscode:prepublish builds production first)', () => {
    const out = vsceLs();
    const files = out.split('\n').map((l) => l.trim()).filter(Boolean);
    const maps = files.filter((f) => /\.map$/.test(f));
    assert.deepEqual(maps, [], `source maps would ship: ${maps.join(', ')} (add "!**/*.map" to files, or a .vscodeignore)`);
  });

  it('`vsce ls` lists only allow-listed files: no src/, test/, design/, docs/, scripts/, node_modules, tsconfig, esbuild config', () => {
    const out = vsceLs();
    const files = out.split('\n').map((l) => l.trim()).filter(Boolean);
    const allowed = new Set(['package.json', 'dist/extension.js', 'dist/media/panel.js', 'dist/media/panel.css', 'media/icon.png', 'media/activity.svg', 'README.md', 'CHANGELOG.md', 'LICENSE', 'LICENSE.txt', 'readme.md', 'changelog.md']);
    const extra = files.filter((f) => !allowed.has(f) && !/\.map$/.test(f));
    assert.deepEqual(extra, []);
    for (const must of ['package.json', 'dist/extension.js', 'dist/media/panel.js', 'dist/media/panel.css', 'media/icon.png', 'media/activity.svg']) assert.ok(files.includes(must), `${must} missing`);
  });
});
