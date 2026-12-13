import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'mocha';

// out/test/unit -> repo root
const ROOT = path.resolve(__dirname, '../../..');
const SRC = path.join(ROOT, 'src');

function walk(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else if (/\.(ts|js|tsx)$/.test(e.name)) out.push(p);
  }
  return out;
}

/** Drop comments and string/template literal contents so prose cannot trigger or hide a match. */
function stripCommentsAndStrings(src: string): string {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    const n = src[i + 1];
    if (c === '/' && n === '/') {
      while (i < src.length && src[i] !== '\n') i++;
    } else if (c === '/' && n === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++;
      i += 2;
    } else if (c === '"' || c === "'" || c === '`') {
      const q = c;
      out += q;
      i++;
      while (i < src.length && src[i] !== q) {
        if (src[i] === '\\') i++;
        i++;
      }
      out += q;
      i++;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

const rel = (p: string) => path.relative(ROOT, p).split(path.sep).join('/');

describe('source scans (spec sections 2.1 and 4)', () => {
  it('finds the source tree (sanity)', () => {
    assert.ok(walk(SRC).length >= 8);
  });

  it('src/core and src/hub never import vscode', () => {
    const files = [...walk(path.join(SRC, 'core')), ...walk(path.join(SRC, 'hub'))];
    assert.ok(files.length > 0);
    const importRe = /(?:from\s*['"]vscode['"]|require\(\s*['"]vscode['"]\s*\)|import\(\s*['"]vscode['"]\s*\)|import\s*['"]vscode['"])/;
    for (const f of files) {
      // check the raw text (import paths are strings), minus comments only
      const noComments = fs.readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
      assert.ok(!importRe.test(noComments), `${rel(f)} imports vscode`);
    }
  });

  it('no global setTimeout/setInterval/setImmediate outside core/scheduler.ts (and webview/timers.ts)', () => {
    const allowed = new Set(['src/core/scheduler.ts', 'src/webview/timers.ts']);
    const banned =
      /(?:^|[^\w$.])(?:globalThis\.|global\.|window\.)?(setTimeout|setInterval|setImmediate)\s*[(<]|(?:from|require\()\s*['"](?:node:)?timers(?:\/promises)?['"]|\b(?:requestAnimationFrame|requestIdleCallback)\s*\(/;
    const offenders: string[] = [];
    for (const f of walk(SRC)) {
      if (allowed.has(rel(f))) continue;
      if (banned.test(stripCommentsAndStrings(fs.readFileSync(f, 'utf8')))) offenders.push(rel(f));
    }
    assert.deepEqual(offenders, []);
  });

  it('the scan itself catches what it should (self-test of the pattern)', () => {
    const banned = /(?:^|[^\w$.])(?:globalThis\.|global\.|window\.)?(setTimeout|setInterval|setImmediate)\s*[(<]/;
    for (const s of ['setTimeout(f, 1)', 'x; setInterval (f, 1)', 'globalThis.setTimeout(f)', 'window.setTimeout(f)', 'const t = setImmediate(f)']) {
      assert.ok(banned.test(stripCommentsAndStrings(s)), s);
    }
    for (const s of ['scheduler.timeout(1, f)', '// setTimeout(f)', 'const s = "setTimeout(f)"', 'clearTimeout(t)', 'mysetTimeout(x)', 'obj.setTimeout(f)']) {
      assert.ok(!banned.test(stripCommentsAndStrings(s)), s);
    }
  });

  it('scheduler.ts is the only file that calls timer primitives', () => {
    const text = stripCommentsAndStrings(fs.readFileSync(path.join(SRC, 'core', 'scheduler.ts'), 'utf8'));
    assert.match(text, /setTimeout\(/);
    assert.match(text, /setInterval\(/);
  });

  it('core has zero runtime npm dependencies (only node: built-ins and relative imports)', () => {
    const importRe = /(?:from\s*|require\(\s*)['"]([^'"]+)['"]/g;
    for (const f of walk(path.join(SRC, 'core'))) {
      const text = fs.readFileSync(f, 'utf8');
      for (const m of text.matchAll(importRe)) {
        const spec = m[1]!;
        assert.ok(spec.startsWith('.') || spec.startsWith('node:'), `${rel(f)} imports ${spec}`);
      }
    }
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { dependencies?: object };
    assert.equal(pkg.dependencies, undefined);
  });
});
