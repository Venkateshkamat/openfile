// Phase 1 validation (adversarial): paths.ts sanitizers, collision naming, offer validation.
// Tests prefixed [BUG] / [HARDENING] demonstrate a defect and are expected to FAIL until fixed.
import assert from 'node:assert/strict';
import { describe, it } from 'mocha';
import {
  checkWindowsPathLength,
  collisionName,
  foldKey,
  hasStrippedChars,
  pathRejection,
  prepareOfferEntries,
  sanitizeDisplayText,
  sanitizeSegment,
  validateOffer,
  type RawEntry,
} from '../../../src/core/paths';

const bytes = (s: string) => Buffer.byteLength(s, 'utf8');
const f = (path: string, size = 0) => ({ path, kind: 'file', size });

describe('p1 validation: collisionName', () => {
  it('spec examples', () => {
    assert.equal(collisionName('a.tar.gz', 1), 'a.tar (1).gz');
    assert.equal(collisionName('.bashrc', 1), '.bashrc (1)');
    assert.equal(collisionName('README', 2), 'README (2)');
    assert.equal(collisionName('a.b.c', 999), 'a.b (999).c');
    assert.equal(collisionName('.a.b', 3), '.a (3).b');
  });

  it('[BUG][minor] result stays <= 240 bytes (and valid) when the extension is nearly as long as the segment', () => {
    // A 237-byte name 'a.<235 x>' is a legal segment, but collisionName cannot shrink the extension, so
    // `a (1).<235 x>` is 241 bytes. The sender then builds an offer its own validator rejects.
    for (const extBytes of [232, 233, 234, 235, 236, 237, 238, 239]) {
      const name = 'a.' + 'b'.repeat(extBytes - 1); // extension = '.' + (extBytes - 1) chars => extBytes bytes
      if (bytes(name) > 240) continue;
      assert.equal(sanitizeSegment(name), name, 'precondition: legal segment');
      for (const n of [1, 9, 99, 999]) {
        const c = collisionName(name, n);
        assert.ok(bytes(c) <= 240, `ext ${extBytes} bytes, n=${n}: result is ${bytes(c)} bytes`);
        assert.equal(pathRejection(c), undefined, `ext ${extBytes}, n=${n}`);
      }
    }
  });

  it('[BUG][minor] prepareOfferEntries output with two siblings that share a long-extension name passes validateOffer', () => {
    const name = 'a.' + 'b'.repeat(235);
    const raw: RawEntry[] = [
      { segments: [name], kind: 'file', size: 1 },
      { segments: [name.toUpperCase()], kind: 'file', size: 1 },
    ];
    const p = prepareOfferEntries(raw);
    const r = validateOffer(p.entries, p.totalBytes);
    assert.equal(r.ok, true, JSON.stringify(r));
  });

  it('never exceeds the limit and stays a valid segment for ordinary names (multi-byte stems and extensions)', () => {
    const names = ['x'.repeat(240), '\u{1F600}'.repeat(60), 'a.' + '\u00e9'.repeat(100), '\u00e9'.repeat(120), 'f.' + 'z'.repeat(31), '.' + 'q'.repeat(239)];
    for (const raw of names) {
      const name = sanitizeSegment(raw);
      for (const n of [1, 10, 100, 999]) {
        const c = collisionName(name, n);
        assert.ok(bytes(c) <= 240, `${n}: ${bytes(c)}`);
        assert.equal(pathRejection(c), undefined);
      }
    }
  });

  it('rejects n < 1, fractional, NaN, Infinity', () => {
    for (const n of [0, -1, 1.5, NaN, Infinity]) assert.throws(() => collisionName('a', n));
  });
});

describe('p1 validation: sanitizers (exhaustive and adversarial)', function () {
  this.timeout(60_000);

  it('sanitizeSegment: every BMP code point alone and in context yields an idempotent, validator-clean segment', () => {
    for (let cp = 0; cp <= 0xffff; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      const ch = String.fromCharCode(cp);
      for (const s of [ch, 'a' + ch, ch + 'a', 'a' + ch + '.', ch + '.txt', 'CON' + ch]) {
        const x = sanitizeSegment(s);
        assert.equal(sanitizeSegment(x), x, `not idempotent for U+${cp.toString(16)}`);
        assert.equal(pathRejection(x), undefined, `U+${cp.toString(16)} -> rejected as ${pathRejection(x)}`);
      }
    }
  });

  it('sanitizeSegment: lone surrogates (high, low, reversed pair, truncated emoji) become well-formed', () => {
    for (const s of ['\ud800', '\udc00', '\udc00\ud800', 'a\ud83d', '\ud83dx', '\u{1F600}'.slice(0, 1)]) {
      const x = sanitizeSegment(s);
      assert.ok(x.isWellFormed());
      assert.equal(pathRejection(x), undefined);
    }
  });

  it('sanitizeDisplayText: no stripped character survives for any code point, and it is idempotent', () => {
    for (let cp = 0; cp <= 0x10ffff; cp += 1) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      const ch = String.fromCodePoint(cp);
      const out = sanitizeDisplayText('a' + ch + 'b', 32);
      assert.equal(hasStrippedChars(out), false, `U+${cp.toString(16)}`);
      assert.equal(sanitizeDisplayText(out, 32), out);
      assert.ok(out.isWellFormed());
    }
  });

  it('sanitizeDisplayText: the cap counts code points, never splits a surrogate pair, result is re-trimmed', () => {
    const emoji = '\u{1F600}';
    assert.equal(sanitizeDisplayText(emoji.repeat(40), 32), emoji.repeat(32));
    assert.equal(sanitizeDisplayText('a'.repeat(31) + ' ' + 'b'.repeat(10), 32), 'a'.repeat(31));
    assert.equal(sanitizeDisplayText('   ', 32), '');
    assert.equal(sanitizeDisplayText(undefined, 32), '');
    assert.equal(sanitizeDisplayText({ toString: () => 'x' }, 32), '');
  });

  it('[HARDENING][minor] other invisible format characters adjacent to the stripped ranges are removed too', () => {
    // Spec lists U+202A-202E and U+2066-2069 only; the implementer added U+2060-2064 but left the
    // rest of the same Unicode block: U+2065 (reserved, default-ignorable) and U+206A-206F (deprecated
    // format controls), plus the invisible Tag characters U+E0001, U+E0020-E007F ("ASCII smuggling").
    const survivors: string[] = [];
    for (const cp of [0x2065, 0x206a, 0x206b, 0x206c, 0x206d, 0x206e, 0x206f, 0xe0001, 0xe0041, 0xe007f]) {
      const out = sanitizeDisplayText('a' + String.fromCodePoint(cp) + 'b', 32);
      if (out !== 'ab') survivors.push('U+' + cp.toString(16));
    }
    assert.deepEqual(survivors, []);
  });

  it('Windows reserved names are prefixed in every spelling, and the result is not itself reserved', () => {
    const inputs = [
      'CON',
      'con',
      'Con.txt',
      'con .txt',
      'NUL.',
      'nul..',
      'AUX.tar.gz',
      'PRN ',
      'COM1',
      'com9.log',
      'COM\u00b9',
      'LPT\u00b2.txt',
      'LPT0',
      'COM0',
      'CONIN$',
      'conout$.x',
    ];
    for (const i of inputs) {
      const x = sanitizeSegment(i);
      assert.ok(x.startsWith('_'), `${JSON.stringify(i)} -> ${JSON.stringify(x)}`);
      assert.equal(sanitizeSegment(x), x);
      assert.equal(pathRejection(x), undefined);
      assert.notEqual(pathRejection(i), undefined, `raw ${JSON.stringify(i)} must be rejected by the validator`);
    }
    for (const ok of ['COM10', 'CONSOLE', 'NULL', 'AUXILIARY.txt', 'LPT10', 'COMA']) assert.equal(sanitizeSegment(ok), ok);
  });

  it('truncation never leaves a trailing dot/space and never breaks the extension of an ordinary long name', () => {
    const long = 'n'.repeat(230) + ' .' + 'x'.repeat(10);
    const out = sanitizeSegment(long);
    assert.ok(bytes(out) <= 240);
    assert.ok(out.endsWith('.' + 'x'.repeat(10)));
    const dotty = 'a'.repeat(238) + '..' + 'b'.repeat(5);
    assert.equal(pathRejection(sanitizeSegment(dotty)), undefined);
  });
});

describe('p1 validation: validateOffer', function () {
  this.timeout(60_000);

  it('[BUG][minor] negative zero is not accepted as a size or total (or is normalised to +0)', () => {
    const r = validateOffer([f('a', -0)], -0);
    if (r.ok) {
      assert.ok(Object.is(r.totalBytes, 0), 'totalBytes is -0');
      assert.ok(Object.is(r.entries[0]!.size, 0), 'entry size is -0');
    }
  });

  it('numbers: 1e21, 2^53+1, Infinity, NaN, strings, booleans, null, objects, floats are all refused', () => {
    const bad: unknown[] = [1e21, 2 ** 53 + 1, 2 ** 53, Infinity, -Infinity, NaN, '1', '0', true, null, {}, [], 0.5, 1e-7, -1, 2_000_000_001];
    for (const v of bad) {
      assert.equal(validateOffer([f('a', v as number)], 0).ok, false, `size ${String(v)}`);
      assert.equal(validateOffer([f('a', 0)], v as number).ok, false, `total ${String(v)}`);
    }
  });

  it('JSON number spellings that are integers (1e2, 1.0, 5E0) are accepted as the integer they denote, nothing else sneaks through', () => {
    const entries = JSON.parse('[{"path":"a","kind":"file","size":1e2},{"path":"b","kind":"file","size":1.0}]') as unknown[];
    const r = validateOffer(entries, JSON.parse('101'));
    assert.equal(r.ok, true);
    assert.equal(validateOffer(JSON.parse('[{"path":"a","kind":"file","size":1e21}]'), 1e21).ok, false);
    assert.equal(validateOffer(JSON.parse('[{"path":"a","kind":"file","size":9007199254740993}]'), 9007199254740992).ok, false);
  });

  it('prototype pollution: __proto__ / constructor / prototype keys in entries are refused and nothing leaks', () => {
    const texts = [
      '[{"path":"a","kind":"file","size":0,"__proto__":{"polluted":1}}]',
      '[{"path":"a","kind":"file","__proto__":{"size":0}}]',
      '[{"path":"a","kind":"file","size":0,"constructor":{"prototype":{"polluted":1}}}]',
      '[{"__proto__":"x","kind":"file","size":0}]',
      '[{"path":"__proto__","kind":"file","size":0}]',
    ];
    for (const t of texts) {
      const r = validateOffer(JSON.parse(t), 0);
      if (t.includes('"path":"__proto__"')) assert.equal(r.ok, true, 'a file literally named __proto__ is a legal name');
      else assert.equal(r.ok, false, t);
    }
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
    assert.equal(Object.prototype.hasOwnProperty.call(Object.prototype, 'polluted'), false);
  });

  it('a file named __proto__ / constructor / toString survives the dedupe maps (Map, not plain objects)', () => {
    const p = prepareOfferEntries([
      { segments: ['__proto__'], kind: 'dir', size: 0 },
      { segments: ['__proto__', 'constructor'], kind: 'file', size: 3 },
      { segments: ['toString'], kind: 'file', size: 4 },
      { segments: ['hasOwnProperty'], kind: 'file', size: 5 },
    ]);
    assert.deepEqual(p.entries.map((e) => e.path), ['__proto__', '__proto__/constructor', 'toString', 'hasOwnProperty']);
    assert.equal(validateOffer(p.entries, p.totalBytes).ok, true);
  });

  it('sparse arrays, array-likes and holes never throw', () => {
    assert.equal(validateOffer(new Array(3), 0).ok, false);
    assert.equal(validateOffer({ length: 1, 0: f('a') }, 0).ok, false);
    assert.equal(validateOffer([f('a'), undefined, f('b')], 0).ok, false);
    assert.equal(validateOffer([[]], 0).ok, false);
  });

  it('NFD vs NFC and case variants are duplicates at every depth; dotless i, sharp s and final sigma also collide (fixed-point case folding)', () => {
    const nfc = '\u00e9';
    const nfd = 'e\u0301';
    assert.equal(validateOffer([f('d/' + nfc), f('D/' + nfd.toUpperCase())], 0).ok, false);
    assert.equal(validateOffer([f(nfc), f(nfd)], 0).ok, false);
    // Orchestrator decision: foldKey = NFC + toUpperCase().toLowerCase() to a fixed point, so these collide.
    assert.equal(validateOffer([f('\u0131'), f('I')], 0).ok, false, 'dotless i vs I');
    assert.equal(validateOffer([f('stra\u00dfe'), f('STRASSE')], 0).ok, false, 'sharp s vs SS');
    assert.equal(validateOffer([f('\u03c3'), f('\u03c2')], 0).ok, false, 'sigma vs final sigma');
    // Kelvin sign and Angstrom sign normalise/lowercase onto plain letters and ARE caught.
    assert.equal(validateOffer([f('\u212a'), f('k')], 0).ok, false);
    assert.equal(validateOffer([f('\u212b'), f('\u00e5')], 0).ok, false);
  });

  it('prefix conflicts are found through case/normalisation and for implied intermediate directories', () => {
    assert.equal(validateOffer([f('Caf\u00e9'), f('cafe\u0301/x')], 0).ok, false);
    assert.equal(validateOffer([f('a/b/c'), f('a/b')], 0).ok, false);
    assert.equal(validateOffer([f('a/b/c'), { path: 'A/B', kind: 'dir', size: 0 }], 0).ok, true);
  });

  it('structure mutants: wrong key names, extra keys, key order irrelevant, kind casing, size as string', () => {
    const cases: [unknown, boolean][] = [
      [{ kind: 'file', path: 'a', size: 0 }, true],
      [{ path: 'a', kind: 'File', size: 0 }, false],
      [{ path: 'a', kind: 'dir ', size: 0 }, false],
      [{ path: 'a', kind: 'file', size: '0' }, false],
      [{ path: 'a', kind: 'file', sizes: 0 }, false],
      [{ path: 'a', kind: 'file', size: 0, mode: 0o777 }, false],
      [{ Path: 'a', kind: 'file', size: 0 }, false],
      [{ path: ['a'], kind: 'file', size: 0 }, false],
    ];
    for (const [e, ok] of cases) assert.equal(validateOffer([e], 0).ok, ok, JSON.stringify(e));
  });

  it('rejections report a reason and never throw for hostile paths of every flavour', () => {
    const hostile = [
      '..',
      '../',
      '/..',
      'a/../b',
      'a/./b',
      '...',
      'a/...',
      '\\\\?\\C:\\x',
      '//server/share',
      'C:',
      'c:/x',
      'a:b',
      'a\u0000b',
      'a\nb',
      'a\u202eb',
      'a\u200bb',
      'a\ufeffb',
      '\u0085',
      'CON',
      'aux.txt',
      'a/NUL/b',
      'trailing.',
      'trailing ',
      'a/b/',
      '/a',
      'a//b',
      ' ',
      '',
      'x'.repeat(241),
      Array(65).fill('a').join('/'),
      'a/' + 'b'.repeat(241),
    ];
    for (const p of hostile) {
      const r = validateOffer([f(p)], 0);
      assert.equal(r.ok, false, JSON.stringify(p));
    }
  });

  it('worst-case CPU: 10,000 entries x 64 segments and 1 MiB of 240-byte segments are rejected quickly', () => {
    const seg = Array(63).fill('a').join('/');
    const many = Array.from({ length: 10_000 }, (_, i) => f(`d${i}/${seg}`));
    const t0 = Date.now();
    assert.equal(validateOffer(many, 0).ok, false);
    const wide = Array.from({ length: 10_000 }, (_, i) => f(`${'x'.repeat(200)}${i}/${'y'.repeat(200)}`));
    assert.equal(validateOffer(wide, 0).ok, false);
    assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0} ms`);
  });

  it('exactly 1,048,576 total path bytes is accepted and one more byte is refused', () => {
    // 1,024 entries x 1,024-byte paths (5 segments of 204 bytes + 4 slashes) = 1 MiB exactly.
    const mk = (i: number) => [`d${String(i).padStart(4, '0')}`.padEnd(204, 'x'), ...Array(4).fill('y'.repeat(204))].join('/');
    const ok = Array.from({ length: 1024 }, (_, i) => f(mk(i)));
    assert.equal(bytes(ok[0]!.path), 1024);
    const r = validateOffer(ok, 0);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(validateOffer([...ok, f('z')], 0).ok, false);
    const last = validateOffer([...ok, f('z')], 0);
    assert.ok(!last.ok && last.reason === 'path-bytes-total');
  });
});

describe('p1 validation: prepareOfferEntries -> validateOffer agreement (fuzz)', function () {
  this.timeout(60_000);

  const atoms = ['a', 'A', 'b', '.', ' ', '..', '\u00e9', 'e\u0301', 'E\u0301', '\u{1F600}', 'CON', 'con', '_', '.txt', '.TXT', '.gz', ' (1)', '\u00a0', 'COM1', '\u202e', '\u0000', ':', '\u0130', '\u0131', 'I', 'i', '\u00df', 'SS', '\u03a3', '\u03c3', '\u03c2', '\u212a', 'k'];

  it('whatever the sender prepares from hostile raw names (including case/Unicode siblings) the receiver accepts', () => {
    let seed = 42;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    for (let round = 0; round < 400; round++) {
      const raw: RawEntry[] = [];
      const seen = new Set<string>();
      const count = 1 + Math.floor(rnd() * 25);
      for (let i = 0; i < count; i++) {
        const depth = 1 + Math.floor(rnd() * 3);
        const segs: string[] = [];
        for (let d = 0; d < depth; d++) {
          let s = '';
          const n = 1 + Math.floor(rnd() * 4);
          for (let k = 0; k < n; k++) s += atoms[Math.floor(rnd() * atoms.length)];
          segs.push(s);
        }
        const key = JSON.stringify(segs);
        if (seen.has(key)) continue;
        seen.add(key);
        raw.push({ segments: segs, kind: rnd() < 0.3 ? 'dir' : 'file', size: Math.floor(rnd() * 1000) });
      }
      // a raw entry that is both a dir-parent and a file would be a disk impossibility; drop file-parents
      const filePaths = new Set(raw.filter((r) => r.kind === 'file').map((r) => JSON.stringify(r.segments)));
      const clean = raw.filter((r) => {
        for (let k = 1; k < r.segments.length; k++) if (filePaths.has(JSON.stringify(r.segments.slice(0, k)))) return false;
        return true;
      });
      if (clean.length === 0) continue;
      const p = prepareOfferEntries(clean);
      const v = validateOffer(p.entries, p.totalBytes);
      assert.equal(v.ok, true, `round ${round}: ${JSON.stringify(v)} for ${JSON.stringify(p.entries.map((e) => e.path))}`);
    }
  });
});

describe('p1 validation: foldKey and Windows path length', () => {
  it('foldKey is NFC then toLowerCase and is idempotent over the whole BMP', () => {
    for (let cp = 0; cp <= 0xffff; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      const k = foldKey(String.fromCharCode(cp));
      assert.equal(foldKey(k), k, `U+${cp.toString(16)}`);
    }
  });

  it('checkWindowsPathLength counts UTF-16 units and reserves 6 for " (999)"', () => {
    const entries = [{ path: 'a'.repeat(10) }];
    const r = checkWindowsPathLength({ tempDir: 'C:\\d\\.openfile-abc', destDir: 'C:\\d', entries });
    assert.equal(r.ok, true);
    if (r.ok) {
      assert.equal(r.longestTemp, 'C:\\d\\.openfile-abc'.length + 1 + 10);
      assert.equal(r.longestFinal, 'C:\\d'.length + 1 + 10 + 6);
    }
    const emoji = checkWindowsPathLength({ tempDir: 'C:\\t', destDir: 'C:\\d', entries: [{ path: '\u{1F600}'.repeat(125) }] });
    assert.equal(emoji.ok, false, '125 emoji = 250 UTF-16 units + base exceeds 250');
  });
});
