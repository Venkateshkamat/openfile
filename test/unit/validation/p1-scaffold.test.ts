// Phase 1 validation: scaffold (package.json, tsconfig, .gitignore, media, built bundle).
// Tests prefixed [BUG] demonstrate a defect and are expected to FAIL until it is fixed.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'mocha';

// out/test/unit/validation -> repo root
const ROOT = path.resolve(__dirname, '../../../..');
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const pkg = JSON.parse(read('package.json')) as Record<string, any>;

describe('p1 validation: package.json (spec section 11 / Phase 1 brief)', () => {
  it('identity: name, publisher, license, icon, repository', () => {
    assert.equal(pkg.name, 'openfile');
    assert.equal(pkg.displayName, 'OpenFile');
    assert.equal(pkg.publisher, 'venkateshkamat');
    assert.equal(pkg.license, 'MIT');
    assert.equal(pkg.icon, 'media/icon.png');
    assert.ok(fs.existsSync(path.join(ROOT, pkg.icon)));
    assert.ok(fs.existsSync(path.join(ROOT, 'LICENSE')));
    assert.ok(pkg.repository?.url);
    assert.ok(pkg.galleryBanner?.color && pkg.galleryBanner?.theme);
  });

  it('engines.vscode is ^1.90.0 and @types/vscode is pinned to exactly 1.90.0', () => {
    assert.equal(pkg.engines.vscode, '^1.90.0');
    assert.equal(pkg.devDependencies['@types/vscode'], '1.90.0');
    const lock = JSON.parse(read('package-lock.json')) as { packages: Record<string, { version?: string }> };
    assert.equal(lock.packages['node_modules/@types/vscode']?.version, '1.90.0');
  });

  it('extensionKind ui, untrusted-workspace and virtual-workspace capabilities (spec 3.8)', () => {
    assert.deepEqual(pkg.extensionKind, ['ui']);
    assert.deepEqual(pkg.capabilities, { untrustedWorkspaces: { supported: true }, virtualWorkspaces: true });
  });

  it('activation is onStartupFinished only, and main points at the esbuild output', () => {
    assert.deepEqual(pkg.activationEvents, ['onStartupFinished']);
    assert.equal(pkg.main, './dist/extension.js');
  });

  it('no runtime dependencies of any kind', () => {
    for (const k of ['dependencies', 'optionalDependencies', 'peerDependencies', 'bundledDependencies', 'bundleDependencies']) {
      assert.equal(pkg[k], undefined, k);
    }
    const lock = JSON.parse(read('package-lock.json')) as { packages: Record<string, { dev?: boolean }> };
    const prod = Object.entries(lock.packages).filter(([k, v]) => k !== '' && !v.dev && !(v as { devOptional?: boolean }).devOptional);
    // everything installed is dev-only (the extension bundle contains only our code)
    assert.deepEqual(prod.map(([k]) => k).filter((k) => !/node_modules\/(?:@types\/|undici-types)/.test(k)), []);
  });

  it('scripts the CI and the brief rely on exist', () => {
    for (const s of ['compile', 'package', 'build:tests', 'test', 'test:interop', 'vscode:prepublish', 'typecheck']) assert.ok(pkg.scripts[s], s);
    assert.match(pkg.scripts['vscode:prepublish'], /package/);
    assert.match(pkg.scripts.package, /--production/);
    assert.match(pkg.scripts['test:interop'], /build:tests/);
  });

  it('[BUG][major] every `files` allow-list entry matches something (vsce package fails otherwise)', () => {
    // `vsce package` aborts with: "The following include patterns in the files property do not match any
    // files packaged in the extension: README.md". README.md does not exist in the repository.
    const missing: string[] = [];
    for (const entry of pkg.files as string[]) {
      if (entry.startsWith('dist/')) continue; // produced by the build
      if (entry.includes('*')) continue;
      if (!fs.existsSync(path.join(ROOT, entry))) missing.push(entry);
    }
    assert.deepEqual(missing, []);
  });

  it('`files` allow-list ships nothing but the bundle, media, README/CHANGELOG/LICENSE (no src, tests, venv, docs, maps)', () => {
    for (const entry of pkg.files as string[]) {
      assert.ok(
        /^(dist\/extension\.js|dist\/media\/panel\.(?:js|css)|media\/icon\.png|media\/activity\.svg|README\.md|CHANGELOG\.md|LICENSE)$/.test(entry),
        `unexpected files entry ${entry}`,
      );
    }
  });
});

describe('p1 validation: tsconfig, mocha, gitignore, media', () => {
  it('tsconfig is strict and compiles tests to out/', () => {
    const ts = JSON.parse(read('tsconfig.json')) as { compilerOptions: Record<string, unknown> };
    assert.equal(ts.compilerOptions.strict, true);
    assert.equal(ts.compilerOptions.module, 'commonjs');
    assert.equal(ts.compilerOptions.outDir, 'out');
  });

  it('.mocharc.json runs out/test/unit/**/*.test.js (so test/unit/validation and hub tests are included)', () => {
    const m = JSON.parse(read('.mocharc.json')) as { spec: string; timeout: number };
    assert.equal(m.spec, 'out/test/unit/**/*.test.js');
    assert.ok(m.timeout >= 20000);
  });

  it('.gitignore covers .venv, dist, out, node_modules, *.vsix, CLAUDE.md, .claude/', () => {
    const lines = new Set(read('.gitignore').split('\n').map((l) => l.trim().replace(/^\//, '')));
    const has = (...alts: string[]) => alts.some((a) => lines.has(a));
    assert.ok(has('.venv/', '.venv'), '.venv');
    assert.ok(has('dist/', 'dist'), 'dist');
    assert.ok(has('out/', 'out'), 'out');
    assert.ok(has('node_modules/', 'node_modules'), 'node_modules');
    assert.ok(has('*.vsix'), '*.vsix');
    assert.ok(has('CLAUDE.md'), 'CLAUDE.md');
    assert.ok(has('.claude/', '.claude'), '.claude/');
    assert.ok(has('.vscode-test/', '.vscode-test'), '.vscode-test');
  });

  it('icon.png is a 256x256 RGBA PNG; activity.svg is monochrome (currentColor, no hard-coded colours)', () => {
    const png = fs.readFileSync(path.join(ROOT, 'media/icon.png'));
    assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    assert.equal(png.readUInt32BE(16), 256);
    assert.equal(png.readUInt32BE(20), 256);
    assert.equal(png[24], 8, 'bit depth');
    assert.equal(png[25], 6, 'RGBA');
    const svg = read('media/activity.svg');
    assert.match(svg, /currentColor/);
    assert.ok(!/#[0-9a-fA-F]{3,8}\b|rgb\(|fill="(?!none|currentColor)/.test(svg), 'hard-coded colour in activity.svg');
    assert.ok(!/<script|on\w+=/.test(svg));
  });

  it('the production bundle (when present) requires nothing but vscode and node built-ins', () => {
    const f = path.join(ROOT, 'dist/extension.js');
    if (!fs.existsSync(f)) return;
    const code = fs.readFileSync(f, 'utf8');
    const reqs = [...code.matchAll(/require\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1]!);
    for (const r of reqs) assert.ok(r === 'vscode' || r.startsWith('node:') || require('node:module').builtinModules.includes(r), `bundle requires ${r}`);
  });

  it('esbuild.js: node20 cjs bundle with vscode external, minified without source maps in production, clean dist', () => {
    const e = read('esbuild.js');
    assert.match(e, /external:\s*\[\s*'vscode'\s*\]/);
    assert.match(e, /target:\s*'node20'/);
    assert.match(e, /format:\s*'cjs'/);
    assert.match(e, /minify:\s*production/);
    assert.match(e, /sourcemap:\s*!production/);
    assert.match(e, /rmSync\(path\.join\(__dirname, 'dist'\)/);
  });
});
