// Release checks used by .github/workflows/ci.yml and publish.yml (and runnable locally). Adapted from the Stonks project.
//
//   node scripts/check-release.js version <tag>      the tag (a leading "v" is ignored) must equal package.json's version
//   node scripts/check-release.js deps               package.json must declare no runtime dependencies
//   node scripts/check-release.js changelog          CHANGELOG.md must have an entry for package.json's version
//   node scripts/check-release.js vsix <file.vsix>   the .vsix must contain exactly the files an extension needs at runtime
//   node scripts/check-release.js [build [tag]]      all of the above: builds the .vsix (npx vsce package, into a temp
//                                                    folder that is removed) and checks it; the tag check only with a tag.
//                                                    This is `npm run check-release`.
//
// Exits with a non-zero code and a "::error::" message (a GitHub Actions annotation) when a check fails.
// It has no dependencies; the zip directory is read with Node's own fs.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');

/** "v1.2.3" -> "1.2.3". */
function normalizeTag(tag) {
  return String(tag ?? '').trim().replace(/^v/, '');
}

/** Compares a release tag with the version in package.json. Returns { ok, version, message }. */
function checkVersion(tag, packageVersion) {
  const wanted = normalizeTag(tag);
  if (!wanted) {
    return { ok: false, version: packageVersion, message: 'No release tag was given.' };
  }
  if (wanted !== packageVersion) {
    return {
      ok: false,
      version: packageVersion,
      message: `The release tag "${tag}" (version ${wanted}) does not match the version in package.json (${packageVersion}). Bump the version, push, and create the release from a tag that matches.`
    };
  }
  return { ok: true, version: packageVersion, message: `Tag ${tag} matches package.json version ${packageVersion}.` };
}

/** package.json must have no runtime dependencies: the extension is one esbuild bundle. Returns { ok, message }. */
function checkDeps(pkg) {
  const bad = [];
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies', 'bundledDependencies', 'bundleDependencies', 'extensionDependencies', 'extensionPack']) {
    const v = pkg[field];
    if (Array.isArray(v) ? v.length > 0 : v && typeof v === 'object' && Object.keys(v).length > 0) bad.push(field);
  }
  if (bad.length) return { ok: false, message: `package.json declares runtime dependencies (${bad.join(', ')}). OpenFile has none: bundle code with esbuild and keep tooling in devDependencies.` };
  return { ok: true, message: 'package.json declares no runtime dependencies.' };
}

/**
 * CHANGELOG.md must have a "## [x.y.z]" (or "## x.y.z") heading for the version, followed by nothing, a date
 * ("- 2026-12-14") or "Unreleased", so the owner can date the entry when releasing. Returns { ok, unreleased, message }.
 */
function checkChangelog(text, version) {
  const esc = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^##\\s+\\[?${esc}\\]?(?:\\s*[-\\u2013\\u2014]\\s*(\\d{4}-\\d{2}-\\d{2}|unreleased))?\\s*$`, 'im');
  const m = re.exec(text);
  if (!m) return { ok: false, unreleased: false, message: `CHANGELOG.md has no "## [${version}]" entry (an optional " - YYYY-MM-DD" or " - Unreleased" may follow).` };
  const section = text.slice(m.index + m[0].length).split(/^##\s/m)[0];
  if (!/^\s*[-*]\s+\S/m.test(section)) return { ok: false, unreleased: false, message: `The CHANGELOG.md entry for ${version} lists nothing (expected "- " bullets).` };
  const unreleased = !m[1] || /unreleased/i.test(m[1]);
  return { ok: true, unreleased, message: `CHANGELOG.md has an entry for ${version}${unreleased ? ' (not dated yet)' : ` (${m[1]})`}.` };
}

/** What may be inside the .vsix: the generated files, the standard docs and the runtime files (case-insensitive for the docs). */
const ALLOWED_VSIX_ENTRIES = [
  /^\[Content_Types\]\.xml$/,
  /^extension\.vsixmanifest$/,
  /^extension\/package\.json$/,
  /^extension\/(readme|changelog)\.md$/i,
  /^extension\/licen[sc]e(\.txt|\.md)?$/i,
  /^extension\/media\/icon\.png$/,
  /^extension\/media\/activity\.svg$/,
  /^extension\/dist\/extension\.js$/,
  /^extension\/dist\/media\/(panel\.css|panel\.js)$/
];

/** Names that are rejected even if a pattern above were ever widened: sources, tests, docs, design files, screenshots, maps, secrets. */
const FORBIDDEN_NAMES =
  /(^|\/)(src|test|docs|design|scripts|out|node_modules|screenshots|\.vscode|\.vscode-test|\.venv|\.claude|\.github)\/|(^|\/)(CLAUDE\.md|\.env[^/]*|\.gitignore|tsconfig[^/]*\.json|esbuild\.js|package-lock\.json)$|\.(pem|key|map|ts|py|vsix)$/i;

/** Files the extension cannot work without, and the docs the stores show. */
const REQUIRED_VSIX_ENTRIES = [
  '[Content_Types].xml',
  'extension.vsixmanifest',
  'extension/package.json',
  'extension/dist/extension.js',
  'extension/dist/media/panel.js',
  'extension/dist/media/panel.css',
  'extension/media/icon.png',
  'extension/media/activity.svg'
];
const REQUIRED_DOCS = [
  { name: 'README.md', re: /^extension\/readme\.md$/i },
  { name: 'CHANGELOG.md', re: /^extension\/changelog\.md$/i },
  { name: 'LICENSE', re: /^extension\/licen[sc]e(\.txt|\.md)?$/i }
];

/** Checks the list of file names in a .vsix. Returns { ok, unexpected, missing }. */
function checkVsixEntries(entries) {
  const names = entries.filter((n) => !n.endsWith('/'));
  const unexpected = names.filter((n) => FORBIDDEN_NAMES.test(n) || !ALLOWED_VSIX_ENTRIES.some((re) => re.test(n)));
  const missing = [
    ...REQUIRED_VSIX_ENTRIES.filter((n) => !names.includes(n)),
    ...REQUIRED_DOCS.filter((d) => !names.some((n) => d.re.test(n))).map((d) => d.name)
  ];
  return { ok: unexpected.length === 0 && missing.length === 0, unexpected, missing };
}

/** The file names of a zip (.vsix), read from its central directory. */
function listZipEntries(file) {
  const buf = fs.readFileSync(file);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error(`${file} is not a zip file`);
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const names = [];
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error(`${file}: broken zip directory`);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    names.push(buf.toString('utf8', p + 46, p + 46 + nameLen));
    p += 46 + nameLen + extraLen + commentLen;
  }
  return names;
}

function readPackage() {
  return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
}

/** Prints the .vsix's entries and checks them. Returns true when it contains exactly the expected files. */
function verifyVsix(file) {
  const entries = listZipEntries(file);
  console.log(`${file} contains ${entries.length} entries:`);
  entries.forEach((e) => console.log(`  ${e}`));
  const r = checkVsixEntries(entries);
  if (!r.ok) {
    fail(
      [r.unexpected.length ? `Unexpected files in the package: ${r.unexpected.join(', ')}.` : '', r.missing.length ? `Missing files: ${r.missing.join(', ')}.` : '']
        .filter(Boolean)
        .join(' ')
    );
    return false;
  }
  console.log('The package contains only the expected files.');
  return true;
}

function fail(message) {
  console.error(`::error::${message}`);
  process.exitCode = 1;
}

/** `vsce package` with the vsce this project depends on, run with Node itself (no shell, so it is the same on every OS). */
function buildVsix(out) {
  const vscePkgFile = require.resolve('@vscode/vsce/package.json', { paths: [ROOT] });
  const vscePkg = JSON.parse(fs.readFileSync(vscePkgFile, 'utf8'));
  const bin = typeof vscePkg.bin === 'string' ? vscePkg.bin : vscePkg.bin.vsce;
  const r = spawnSync(process.execPath, [path.join(path.dirname(vscePkgFile), bin), 'package', '--out', out], { cwd: ROOT, stdio: 'inherit' });
  return r.status === 0 && fs.existsSync(out);
}

function checkVersionCmd(tag, pkg) {
  const r = checkVersion(tag, pkg.version);
  if (!r.ok) {
    fail(r.message);
    return false;
  }
  console.log(r.message);
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `version=${r.version}\n`);
  return true;
}

function checkDepsCmd(pkg) {
  const r = checkDeps(pkg);
  if (r.ok) console.log(r.message);
  else fail(r.message);
  return r.ok;
}

function checkChangelogCmd(pkg) {
  const r = checkChangelog(fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8'), pkg.version);
  if (!r.ok) {
    fail(r.message);
    return false;
  }
  console.log(r.message);
  if (r.unreleased && process.env.GITHUB_ACTIONS) console.log(`::warning::The CHANGELOG.md entry for ${pkg.version} has no date yet.`);
  return true;
}

function main(argv) {
  const [mode = 'build', arg] = argv;
  const pkg = readPackage();
  if (mode === 'version') {
    checkVersionCmd(arg, pkg);
  } else if (mode === 'deps') {
    checkDepsCmd(pkg);
  } else if (mode === 'changelog') {
    checkChangelogCmd(pkg);
  } else if (mode === 'vsix' && arg) {
    verifyVsix(arg);
  } else if (mode === 'build') {
    const steps = [() => checkDepsCmd(pkg), () => checkChangelogCmd(pkg)];
    if (arg) steps.unshift(() => checkVersionCmd(arg, pkg));
    for (const step of steps) if (!step()) return;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openfile-release-'));
    try {
      const out = path.join(dir, `openfile-${pkg.version}.vsix`);
      if (!buildVsix(out)) return fail('vsce package failed.');
      verifyVsix(out);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  } else {
    fail('Usage: node scripts/check-release.js [build [tag]] | version <tag> | deps | changelog | vsix <file.vsix>');
  }
}

if (require.main === module) {
  main(process.argv.slice(2));
}

module.exports = { normalizeTag, checkVersion, checkDeps, checkChangelog, checkVsixEntries, listZipEntries, ALLOWED_VSIX_ENTRIES, FORBIDDEN_NAMES };
