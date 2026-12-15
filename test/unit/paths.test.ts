import assert from 'node:assert/strict';
import fc from 'fast-check';
import { describe, it } from 'mocha';
import { withLimits } from '../../src/core/limits';
import {
  PathError,
  checkWindowsPathLength,
  codePointLength,
  collisionName,
  foldKey,
  hasStrippedChars,
  pathRejection,
  prepareOfferEntries,
  sanitizeDisplayText,
  sanitizeSegment,
  validateOffer,
  type OfferEntry,
  type OfferRejection,
  type RawEntry,
} from '../../src/core/paths';
import { cp } from './helpers';

const bytes = (s: string) => Buffer.byteLength(s, 'utf8');
const f = (path: string, size = 1): OfferEntry => ({ path, kind: 'file', size });
const d = (path: string): OfferEntry => ({ path, kind: 'dir', size: 0 });
const total = (es: OfferEntry[]) => es.reduce((n, e) => n + e.size, 0);

function reject(entries: unknown, totalBytes: unknown, reason: OfferRejection, limits?: Parameters<typeof validateOffer>[2]): void {
  const r = validateOffer(entries, totalBytes, limits);
  assert.equal(r.ok, false, `expected rejection ${reason}`);
  if (!r.ok) assert.equal(r.reason, reason);
}
function rejectEntries(es: unknown[], reason: OfferRejection, t?: number): void {
  reject(es, t ?? (Array.isArray(es) ? total(es as OfferEntry[]) || 0 : 0), reason);
}
function accept(es: OfferEntry[], limits?: Parameters<typeof validateOffer>[2]) {
  const r = validateOffer(es, total(es), limits);
  assert.ok(r.ok, JSON.stringify(r));
  return r;
}

describe('display text sanitizer (spec section 5)', () => {
  it('removes C0, DEL and C1 controls', () => {
    assert.equal(sanitizeDisplayText('a\u0000b\u0007c\u001bd\u007fe\u0085f\u009fg', 50), 'abcdefg');
    assert.equal(sanitizeDisplayText('line1\nline2\r\ttab', 50), 'line1line2tab');
  });

  it('removes bidi controls U+202A-202E and U+2066-2069', () => {
    for (const c of [0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069]) {
      assert.equal(sanitizeDisplayText('a' + cp(c) + 'b', 50), 'ab', c.toString(16));
    }
    assert.equal(sanitizeDisplayText('invoice' + cp(0x202e) + 'gpj.exe', 50), 'invoicegpj.exe');
  });

  it('removes zero-width U+200B-200F and U+FEFF', () => {
    for (let c = 0x200b; c <= 0x200f; c++) assert.equal(sanitizeDisplayText('a' + cp(c) + 'b', 50), 'ab', c.toString(16));
    assert.equal(sanitizeDisplayText('a' + cp(0xfeff) + 'b', 50), 'ab');
  });

  it('also removes the extra invisibles we chose (SPEC-QUESTION list)', () => {
    for (const c of [0x061c, 0x180e, 0x2028, 0x2029, 0x2060, 0x2064]) {
      assert.equal(sanitizeDisplayText('a' + cp(c) + 'b', 50), 'ab', c.toString(16));
    }
  });

  it('trims, caps at N code points (not UTF-16 units) and trims again', () => {
    assert.equal(sanitizeDisplayText('   Sam   ', 32), 'Sam');
    assert.equal(sanitizeDisplayText('abcdef', 3), 'abc');
    assert.equal(sanitizeDisplayText('ab   cdef', 3), 'ab');
    const astral = cp(0x1f600);
    assert.equal(sanitizeDisplayText(astral.repeat(40), 32), astral.repeat(32));
    assert.equal(codePointLength(sanitizeDisplayText(astral.repeat(40), 32)), 32);
  });

  it('repairs lone surrogates and keeps valid pairs', () => {
    const r = sanitizeDisplayText('a' + '\ud800' + 'b' + '\udc00', 10);
    assert.ok(r.isWellFormed());
    assert.equal(r, 'a' + cp(0xfffd) + 'b' + cp(0xfffd));
    assert.equal(sanitizeDisplayText(cp(0x1f600), 5), cp(0x1f600));
  });

  it('returns empty for non-strings and for text that is all removed characters', () => {
    for (const v of [undefined, null, 5, {}, []]) assert.equal(sanitizeDisplayText(v, 5), '');
    assert.equal(sanitizeDisplayText(cp(0x200b, 0x202e, 0), 5), '');
  });

  it('hasStrippedChars agrees with the sanitizer', () => {
    assert.ok(hasStrippedChars('a\u0001'));
    assert.ok(hasStrippedChars(cp(0x2066)));
    assert.ok(!hasStrippedChars('plain text 123 ' + cp(0x1f600)));
  });

  it('property: output has no stripped characters, is well-formed, bounded and idempotent', () => {
    fc.assert(
      fc.property(fc.string({ unit: 'binary', maxLength: 120 }), fc.integer({ min: 1, max: 64 }), (s, max) => {
        const out = sanitizeDisplayText(s, max);
        assert.ok(!hasStrippedChars(out));
        assert.ok(out.isWellFormed());
        assert.ok(codePointLength(out) <= max);
        assert.equal(out, out.trim());
        assert.equal(sanitizeDisplayText(out, max), out);
      }),
      { numRuns: 1500 },
    );
  });
});

describe('segment sanitizer', () => {
  it('keeps ordinary names unchanged', () => {
    for (const n of ['a.txt', 'README', '.bashrc', 'my file (1).tar.gz', 'caf\u00e9', cp(0x1f600) + '.png', 'a b', 'CONSOLE', 'COM10', 'nul-x']) {
      assert.equal(sanitizeSegment(n), n);
    }
  });

  it('replaces path separators and Windows-forbidden characters', () => {
    assert.equal(sanitizeSegment('a/b'), 'a_b');
    assert.equal(sanitizeSegment('a\\b'), 'a_b');
    assert.equal(sanitizeSegment('a<b>c:d"e|f?g*h'), 'a_b_c_d_e_f_g_h');
  });

  it('removes controls, NUL, bidi and zero-width characters', () => {
    assert.equal(sanitizeSegment('a\u0000b'), 'ab');
    assert.equal(sanitizeSegment('exe' + cp(0x202e) + 'txt.'), 'exetxt');
    assert.equal(sanitizeSegment('a' + cp(0x200b) + 'b'), 'ab');
  });

  it('strips trailing dots and spaces but keeps a leading dot', () => {
    assert.equal(sanitizeSegment('name. . '), 'name');
    assert.equal(sanitizeSegment('.hidden'), '.hidden');
    assert.equal(sanitizeSegment('a.txt.'), 'a.txt');
  });

  it('never yields empty, "." or ".."', () => {
    for (const bad of ['', '.', '..', '...', ' ', '  .  ', '\u0000', cp(0x200b), '/', '\\', '. .']) {
      const s = sanitizeSegment(bad);
      assert.ok(s !== '' && s !== '.' && s !== '..', JSON.stringify(bad));
      assert.equal(sanitizeSegment(s), s);
    }
  });

  it('prefixes Windows reserved device names, with or without extension, any case', () => {
    for (const n of ['CON', 'con', 'PRN', 'AUX', 'NUL', 'COM1', 'com9', 'LPT1', 'lpt9', 'COM0', 'LPT0', 'CON.txt', 'nul.tar.gz', 'aux.', 'CON ', 'con .txt', 'COM' + cp(0xb9), 'LPT' + cp(0xb2), 'CONIN$', 'CONOUT$']) {
      const s = sanitizeSegment(n);
      assert.ok(s.startsWith('_'), `${JSON.stringify(n)} -> ${s}`);
      assert.equal(sanitizeSegment(s), s);
    }
  });

  it('truncates to 240 UTF-8 bytes, keeping the extension and never splitting a character', () => {
    const long = 'a'.repeat(300) + '.txt';
    const s = sanitizeSegment(long);
    assert.equal(bytes(s), 240);
    assert.ok(s.endsWith('.txt'));
    const wide = cp(0x1f600).repeat(100); // 4 bytes each
    const w = sanitizeSegment(wide);
    assert.ok(bytes(w) <= 240 && w.isWellFormed());
    assert.equal(bytes(w), 240);
    const three = 'x'.repeat(239) + cp(0x20ac); // 239 + 3 bytes
    assert.ok(bytes(sanitizeSegment(three)) <= 240);
    assert.equal(bytes(sanitizeSegment('b'.repeat(240))), 240, '240 bytes is allowed as is');
  });

  it('property: always a valid, idempotent segment', () => {
    fc.assert(
      fc.property(fc.string({ unit: 'binary', maxLength: 400 }), (raw) => {
        const s = sanitizeSegment(raw);
        assert.ok(s.length > 0 && s !== '.' && s !== '..');
        assert.ok(bytes(s) <= 240);
        assert.equal(pathRejection(s), undefined, `${JSON.stringify(raw)} -> ${JSON.stringify(s)}`);
        assert.equal(sanitizeSegment(s), s);
      }),
      { numRuns: 3000 },
    );
  });

  it('property: nasty alphabets (separators, reserved names, dots, spaces, bidi) stay valid', () => {
    const alphabet = fc.constantFrom('.', ' ', '/', '\\', ':', '*', 'C', 'O', 'N', 'U', 'L', 'M', '1', '\u0000', cp(0x202e), cp(0x200b), '\ud800', 'a', cp(0x1f600), 'e' + cp(0x301));
    fc.assert(
      fc.property(fc.array(alphabet, { maxLength: 300 }), (parts) => {
        const s = sanitizeSegment(parts.join(''));
        assert.equal(pathRejection(s), undefined);
        assert.equal(sanitizeSegment(s), s);
      }),
      { numRuns: 3000 },
    );
  });
});

describe('collisionName (spec section 7 examples)', () => {
  it('uses the last extension', () => {
    assert.equal(collisionName('a.txt', 1), 'a (1).txt');
    assert.equal(collisionName('a.tar.gz', 1), 'a.tar (1).gz');
    assert.equal(collisionName('photo.final.JPG', 12), 'photo.final (12).JPG');
  });

  it('dotfiles have no extension', () => {
    assert.equal(collisionName('.bashrc', 1), '.bashrc (1)');
    assert.equal(collisionName('.gitignore', 3), '.gitignore (3)');
  });

  it('names without an extension', () => {
    assert.equal(collisionName('README', 2), 'README (2)');
    assert.equal(collisionName('a.', 1), 'a. (1)');
  });

  it('up to 999 and never exceeds the byte limit', () => {
    assert.equal(collisionName('a.txt', 999), 'a (999).txt');
    const long = sanitizeSegment('x'.repeat(300) + '.txt');
    const c = collisionName(long, 999);
    assert.ok(bytes(c) <= 240, String(bytes(c)));
    assert.ok(c.endsWith(' (999).txt'));
    assert.equal(pathRejection(c), undefined);
    const wide = sanitizeSegment(cp(0x1f600).repeat(100));
    assert.ok(bytes(collisionName(wide, 5)) <= 240);
    assert.ok(collisionName(wide, 5).isWellFormed());
  });

  it('rejects non-positive or non-integer n', () => {
    for (const n of [0, -1, 1.5, NaN]) assert.throws(() => collisionName('a', n), PathError);
  });

  it('property: result of collisionName on a sanitized name is a valid segment', () => {
    fc.assert(
      fc.property(fc.string({ unit: 'binary', maxLength: 300 }), fc.integer({ min: 1, max: 999 }), (raw, n) => {
        const c = collisionName(sanitizeSegment(raw), n);
        assert.equal(pathRejection(c), undefined, JSON.stringify(c));
      }),
      { numRuns: 2000 },
    );
  });
});

describe('validateOffer: accepts', () => {
  it('a typical offer with files, nested dirs, an empty dir and a zero-byte file', () => {
    const es = [d('docs'), f('docs/a.txt', 10), f('docs/sub/b.bin', 20), d('empty'), f('zero', 0), f('top.txt', 5)];
    const r = accept(es);
    assert.ok(r.ok);
    assert.equal(r.totalBytes, 35);
    assert.equal(r.entries.length, 6);
    assert.equal(r.totalPathBytes, es.reduce((n, e) => n + bytes(e.path), 0));
  });

  it('boundary values: 10,000 entries, 1,024-byte path, 64 segments, 240-byte segment, 2,000,000,000 bytes', () => {
    accept(Array.from({ length: 10_000 }, (_, i) => f(`f${i}`, 0)));
    accept([f(['a'.repeat(100), 'b'.repeat(100), 'c'.repeat(100), 'd'.repeat(100), 'e'.repeat(100), 'f'.repeat(100), 'g'.repeat(100), 'h'.repeat(100), 'i'.repeat(100), 'j'.repeat(100), 'k'.repeat(10)].join('/').slice(0, 1024))]);
    accept([f(Array.from({ length: 64 }, (_, i) => String(i)).join('/'))]);
    accept([f('x'.repeat(240))]);
    accept([f('a', 2_000_000_000)]);
    accept([f('a', 1_000_000_000), f('b', 1_000_000_000)]);
  });

  it('missing parent directories are implied and legal', () => {
    accept([f('a/b/c.txt')]);
  });

  it('a dir and a file with different names, and a file under a dir entry', () => {
    accept([d('a'), f('a/x'), f('b')]);
  });
});

describe('validateOffer: rejects (every spec section 7 rule)', () => {
  describe('structure', () => {
    it('entries not an array', () => {
      for (const v of [undefined, null, 'x', 5, {}, { length: 1 }]) reject(v, 0, 'not-array');
    });
    it('empty offer', () => reject([], 0, 'empty-offer'));
    it('more than 10,000 entries', () => {
      rejectEntries(Array.from({ length: 10_001 }, (_, i) => f(`f${i}`, 0)), 'too-many-entries');
    });
    it('entry is not an object', () => {
      for (const v of [null, 5, 'a', [], [1, 2, 3]]) rejectEntries([v], 'bad-entry', 0);
    });
    it('entry has missing or extra keys', () => {
      rejectEntries([{ path: 'a', kind: 'file' }], 'bad-entry', 0);
      rejectEntries([{ path: 'a', size: 1 }], 'bad-entry', 0);
      rejectEntries([{ kind: 'file', size: 1 }], 'bad-entry', 0);
      rejectEntries([{ path: 'a', kind: 'file', size: 1, extra: 1 }], 'bad-entry', 1);
    });
    it('kind must be file or dir', () => {
      for (const k of ['symlink', 'FILE', '', null, 1]) rejectEntries([{ path: 'a', kind: k, size: 0 }], 'bad-kind', 0);
    });
  });

  describe('paths', () => {
    it('traversal: ../x', () => rejectEntries([f('../x')], 'dot-segment'));
    it('traversal: a/../../b', () => rejectEntries([f('a/../../b')], 'dot-segment'));
    it('traversal: a/..', () => rejectEntries([f('a/..')], 'dot-segment'));
    it('dot segment: ./a and a/./b', () => {
      rejectEntries([f('./a')], 'dot-segment');
      rejectEntries([f('a/./b')], 'dot-segment');
    });
    it('absolute: /etc/x', () => rejectEntries([f('/etc/x')], 'absolute-path'));
    it('windows drive: C:\\x', () => rejectEntries([f('C:\\x')], 'absolute-path'));
    it('windows drive with forward slash: C:/x and c:x', () => {
      rejectEntries([f('C:/x')], 'absolute-path');
      rejectEntries([f('c:x')], 'absolute-path');
    });
    it('UNC and backslash paths: a\\b, \\\\host\\share', () => {
      rejectEntries([f('a\\b')], 'backslash');
      rejectEntries([f('\\\\host\\share\\x')], 'backslash');
    });
    it('empty path, empty segments: "", "a//b", "a/", "a/b/"', () => {
      rejectEntries([f('')], 'empty-segment');
      rejectEntries([f('a//b')], 'empty-segment');
      rejectEntries([f('a/')], 'empty-segment');
      rejectEntries([f('a/b/')], 'empty-segment');
    });
    it('path is not a string', () => {
      for (const p of [5, null, undefined, ['a'], { toString: () => 'a' }]) rejectEntries([{ path: p, kind: 'file', size: 0 }], 'bad-path-type', 0);
    });
    it('NUL in a segment', () => {
      rejectEntries([f('a\u0000b')], 'nul');
      rejectEntries([f('a/\u0000')], 'nul');
    });
    it('C0 and C1 controls, DEL', () => {
      for (const c of ['\u0001', '\u001f', '\u007f', '\u0080', '\u009f', '\n', '\t']) rejectEntries([f('a' + c + 'b')], 'unsanitized-segment');
    });
    it('bidi and zero-width characters', () => {
      for (const c of [0x202e, 0x202a, 0x2066, 0x2069, 0x200b, 0x200d, 0x200f, 0xfeff]) {
        rejectEntries([f('a' + cp(c) + 'b')], 'unsanitized-segment');
      }
    });
    it('lone surrogates (ill-formed Unicode)', () => {
      rejectEntries([f('a\ud800b')], 'ill-formed-unicode');
      rejectEntries([f('\udc00')], 'ill-formed-unicode');
      rejectEntries([f('x/a\ud800')], 'ill-formed-unicode');
    });
    it('Windows-forbidden characters < > : " | ? *', () => {
      for (const c of '<>:"|?*') rejectEntries([f('x/a' + c + 'b')], 'unsanitized-segment');
    });
    it('trailing dot or space in a segment', () => {
      rejectEntries([f('a.')], 'unsanitized-segment');
      rejectEntries([f('a ')], 'unsanitized-segment');
      rejectEntries([f('dir./x')], 'unsanitized-segment');
    });
    it('Windows reserved device names', () => {
      for (const n of ['CON', 'nul', 'com1', 'LPT9', 'aux.txt', 'dir/PRN']) rejectEntries([f(n)], 'unsanitized-segment');
    });
    it('segment of 241 UTF-8 bytes (and wide characters over the byte limit)', () => {
      rejectEntries([f('a'.repeat(241))], 'segment-too-long');
      rejectEntries([f('d/' + 'a'.repeat(241))], 'segment-too-long');
      rejectEntries([f(cp(0x1f600).repeat(61))], 'segment-too-long'); // 244 bytes
      accept([f(cp(0x1f600).repeat(60))]); // exactly 240 bytes
    });
    it('path of 1,025 bytes', () => {
      const p = Array.from({ length: 5 }, () => 'a'.repeat(205)).join('/'); // 1029
      rejectEntries([f(p)], 'path-too-long');
      const wide = (cp(0x1f600).repeat(60) + '/').repeat(5) + 'a'; // 1,206 bytes but only 606 UTF-16 units
      rejectEntries([f(wide)], 'path-too-long');
    });
    it('65 segments', () => {
      rejectEntries([f(Array.from({ length: 65 }, () => 'a').join('/'))], 'too-many-segments');
    });
  });

  describe('sizes and totals', () => {
    it('NaN, Infinity, negative, float, string, null, huge', () => {
      for (const size of [NaN, Infinity, -Infinity, -1, 1.5, 0.1, '5', null, undefined, 2 ** 53, 2 ** 60, 1e300, true, {}]) {
        rejectEntries([{ path: 'a', kind: 'file', size }], 'bad-size', 0);
      }
    });
    it('a single size above 2,000,000,000', () => {
      rejectEntries([{ path: 'a', kind: 'file', size: 2_000_000_001 }], 'bad-size', 0);
    });
    it('dir entries must have size 0', () => {
      rejectEntries([{ path: 'a', kind: 'dir', size: 1 }], 'dir-has-size', 1);
    });
    it('totalBytes invalid: NaN, negative, float, string, missing, unsafe', () => {
      for (const t of [NaN, -1, 1.5, '1', null, undefined, 2 ** 53, Infinity]) reject([f('a', 1)], t, 'bad-total');
    });
    it('totalBytes above 2,000,000,000', () => {
      reject([f('a', 1)], 2_000_000_001, 'total-too-large');
    });
    it('sum of sizes above 2,000,000,000 even when totalBytes agrees', () => {
      reject([f('a', 1_500_000_000), f('b', 1_500_000_000)], 3_000_000_000, 'total-too-large');
    });
    it('sum of sizes differs from totalBytes (both directions)', () => {
      reject([f('a', 5), f('b', 5)], 9, 'total-mismatch');
      reject([f('a', 5), f('b', 5)], 11, 'total-mismatch');
      reject([d('a')], 1, 'total-mismatch');
    });
    it('sum exactly 2,000,000,000 is fine, 2,000,000,001 is not', () => {
      accept([f('a', 1_999_999_999), f('b', 1)]);
      reject([f('a', 1_999_999_999), f('b', 2)], 2_000_000_001, 'total-too-large');
    });
  });

  describe('total path bytes', () => {
    it('more than 1 MiB of path bytes in total, each path individually legal', () => {
      // 10,000 entries x 105 bytes = 1.05 MB > 1 MiB (1,048,576)
      const es = Array.from({ length: 10_000 }, (_, i) => f(`${String(i).padStart(5, '0')}${'x'.repeat(100)}`, 0));
      rejectEntries(es, 'path-bytes-total');
    });
    it('just under the limit is accepted', () => {
      // 10,000 x 104 = 1,040,000 < 1,048,576
      accept(Array.from({ length: 10_000 }, (_, i) => f(`${String(i).padStart(5, '0')}${'x'.repeat(99)}`, 0)));
    });
    it('is computed by the receiver in UTF-8 bytes, not characters', () => {
      const limits = withLimits({ offer: { maxTotalPathBytes: 20 } });
      reject([f('abcdefghij'), f('klmnopqrstu')], 2, 'path-bytes-total', limits);
      reject([f(cp(0x1f600).repeat(3)), f(cp(0x1f600).repeat(3))], 2, 'path-bytes-total', limits);
      accept([f('abcdefghij'), f('klmnopqrst')], limits);
    });
  });

  describe('duplicates and prefix conflicts', () => {
    it('exact duplicate', () => rejectEntries([f('a'), f('a')], 'duplicate'));
    it('dir and file with the same path', () => rejectEntries([d('a'), f('a', 0)], 'duplicate'));
    it('duplicate after lower-casing', () => rejectEntries([f('A.txt'), f('a.TXT')], 'duplicate'));
    it('duplicate after lower-casing in a parent directory', () => rejectEntries([f('Dir/x'), f('dir/x')], 'duplicate'));
    it('duplicate after NFC normalization (precomposed vs combining)', () => {
      rejectEntries([f('caf\u00e9'), f('cafe' + cp(0x301))], 'duplicate');
      rejectEntries([f('d/\u00e9'), f('d/e' + cp(0x301))], 'duplicate');
    });
    it('duplicate after NFC and case together', () => {
      rejectEntries([f('CAF\u00c9'), f('cafe' + cp(0x301))], 'duplicate');
    });
    it('a file used as a directory: a and a/b', () => rejectEntries([f('a'), f('a/b')], 'prefix-conflict'));
    it('prefix conflict regardless of order', () => rejectEntries([f('a/b'), f('a')], 'prefix-conflict'));
    it('deep prefix conflict: a/b file with a/b/c/d', () => rejectEntries([f('a/b'), f('a/b/c/d')], 'prefix-conflict'));
    it('prefix conflict through case folding: File and file/x', () => rejectEntries([f('File'), f('file/x')], 'prefix-conflict'));
    it('a dir entry as parent is fine, siblings with a shared name prefix are fine', () => {
      accept([d('a'), f('a/b'), f('ab'), f('a b')]);
    });
  });

  it('never throws on arbitrary JSON', () => {
    fc.assert(
      fc.property(fc.jsonValue(), fc.jsonValue(), (a, b) => {
        const r = validateOffer(a, b);
        assert.equal(typeof r.ok, 'boolean');
      }),
      { numRuns: 1500 },
    );
  });

  it('never throws on arbitrary entry-shaped objects', () => {
    const entry = fc.record({
      path: fc.oneof(fc.string({ unit: 'binary', maxLength: 60 }), fc.constantFrom('a', 'a/b', '..', '/x', 'C:\\x')),
      kind: fc.constantFrom('file', 'dir', 'x'),
      size: fc.oneof(fc.integer({ min: -5, max: 50 }), fc.double(), fc.constant(NaN)),
    });
    fc.assert(
      fc.property(fc.array(entry, { maxLength: 8 }), fc.oneof(fc.integer({ min: -2, max: 200 }), fc.double()), (es, t) => {
        const r = validateOffer(es, t);
        assert.equal(typeof r.ok, 'boolean');
      }),
      { numRuns: 2000 },
    );
  });

  it('property: whenever an offer is accepted, every path is clean', () => {
    fc.assert(
      fc.property(fc.array(fc.string({ unit: 'binary', maxLength: 30 }), { minLength: 1, maxLength: 6 }), (paths) => {
        const es = paths.map((p) => f(p, 1));
        const r = validateOffer(es, es.length);
        if (r.ok) {
          for (const e of r.entries) {
            assert.ok(!e.path.includes('\\') && !e.path.startsWith('/'));
            for (const seg of e.path.split('/')) assert.ok(seg !== '' && seg !== '.' && seg !== '..');
          }
        }
      }),
      { numRuns: 2000 },
    );
  });

  it('honours overridden limits', () => {
    const tiny = withLimits({ offer: { maxEntries: 2, maxSegments: 2, maxSegmentBytes: 5, maxPathBytes: 8, maxTotalBytes: 10 } });
    reject([f('a'), f('b'), f('c')], 3, 'too-many-entries', tiny);
    reject([f('a/b/c')], 1, 'too-many-segments', tiny);
    reject([f('abcdef')], 1, 'segment-too-long', tiny);
    reject([f('abcde/abcde')], 1, 'path-too-long', tiny);
    reject([f('a', 11)], 11, 'total-too-large', tiny);
  });
});

describe('prepareOfferEntries (sender side)', () => {
  const raw = (segments: string[], size = 1, kind: 'file' | 'dir' = 'file'): RawEntry => ({ segments, kind, size });
  function prepareOk(entries: RawEntry[]) {
    const p = prepareOfferEntries(entries);
    const v = validateOffer(p.entries, p.totalBytes);
    assert.ok(v.ok, JSON.stringify(v));
    return p;
  }

  it('passes clean entries through unchanged', () => {
    const p = prepareOk([raw(['docs'], 0, 'dir'), raw(['docs', 'a.txt'], 5), raw(['b.bin'], 7)]);
    assert.deepEqual(
      p.entries.map((e) => e.path),
      ['docs', 'docs/a.txt', 'b.bin'],
    );
    assert.equal(p.totalBytes, 12);
    assert.equal(p.renamed, 0);
  });

  it('sanitizes every segment', () => {
    const p = prepareOk([raw(['a:b', 'c?.txt'], 1), raw(['CON'], 1)]);
    assert.deepEqual(
      p.entries.map((e) => e.path),
      ['a_b/c_.txt', '_CON'],
    );
    assert.equal(p.renamed, 3);
  });

  it('suffixes siblings that collide after sanitization', () => {
    const p = prepareOk([raw(['x?.txt']), raw(['x*.txt']), raw(['x|.txt'])]);
    assert.deepEqual(
      p.entries.map((e) => e.path),
      ['x_.txt', 'x_ (1).txt', 'x_ (2).txt'],
    );
  });

  it('suffixes siblings that differ only by case or Unicode normalization', () => {
    const p = prepareOk([raw(['A.TXT']), raw(['a.txt']), raw(['caf\u00e9']), raw(['cafe' + cp(0x301)])]);
    assert.deepEqual(p.entries.map((e) => e.path), ['A.TXT', 'a (1).txt', 'caf\u00e9', 'cafe' + cp(0x301) + ' (1)']);
  });

  it('dedupes at every depth and keeps children under the right (renamed) parent', () => {
    const p = prepareOk([
      raw(['d'], 0, 'dir'),
      raw(['D'], 0, 'dir'),
      raw(['d', 'f.txt']),
      raw(['D', 'f.txt']),
      raw(['D', 'F.TXT']),
      raw(['D', 'sub', 'g'], 1),
      raw(['d', 'sub', 'G'], 1),
      raw(['d', 'sub', 'g'], 1),
    ]);
    assert.deepEqual(p.entries.map((e) => e.path), [
      'd',
      'D (1)',
      'd/f.txt',
      'D (1)/f.txt',
      'D (1)/F (1).TXT',
      'D (1)/sub/g',
      'd/sub/G',
      'd/sub/g (1)',
    ]);
  });

  it('two entries sharing raw ancestors share the sanitized ancestor', () => {
    const p = prepareOk([raw(['a:b', 'x']), raw(['a:b', 'y']), raw(['a_b', 'z'])]);
    assert.deepEqual(p.entries.map((e) => e.path), ['a_b/x', 'a_b/y', 'a_b (1)/z']);
  });

  it('dirs get size 0 and totals ignore them', () => {
    const p = prepareOfferEntries([raw(['d'], 99, 'dir'), raw(['d', 'f'], 4)]);
    assert.deepEqual(p.entries[0], { path: 'd', kind: 'dir', size: 0 });
    assert.equal(p.totalBytes, 4);
  });

  it('collision suffixes stay within the segment byte limit', () => {
    const base = 'n'.repeat(250);
    const p = prepareOk([raw([base + '.a']), raw([base + '.b']), raw([base + '.a'.slice(0, 2) + 'q'])]);
    for (const e of p.entries) assert.ok(bytes(e.path) <= 240);
    assert.equal(new Set(p.entries.map((e) => foldKey(e.path))).size, 3);
  });

  it('allows 999 collision suffixes in one directory and refuses the 1,000th', () => {
    // Distinct raw names that all sanitize to "x": zero-width characters are deleted.
    const same = (n: number) => Array.from({ length: n }, (_, i) => raw(['x' + cp(0x200b).repeat(i)], 1));
    const ok = prepareOfferEntries(same(1000)); // x, x (1) ... x (999)
    assert.equal(ok.entries[999]!.path, 'x (999)');
    assert.equal(validateOffer(ok.entries, ok.totalBytes).ok, true);
    assert.throws(() => prepareOfferEntries(same(1001)), PathError);
  });

  it('rejects the same raw path listed twice', () => {
    assert.throws(() => prepareOfferEntries([raw(['a']), raw(['a'])]), PathError);
    assert.throws(() => prepareOfferEntries([raw(['d'], 0, 'dir'), raw(['d'], 0, 'dir')]), PathError);
  });

  it('rejects an entry with no segments', () => {
    assert.throws(() => prepareOfferEntries([raw([])]), PathError);
  });

  it('property: sanitize+dedupe output always passes the receiver validator', () => {
    const segment = fc.oneof(
      fc.string({ unit: 'binary', maxLength: 25 }),
      fc.constantFrom('a', 'A', 'b', 'CON', 'x?', 'x*', '..', '.', 'caf\u00e9', 'cafe' + cp(0x301), ' ', '\\'),
    );
    const entry = fc.record({
      segments: fc.array(segment, { minLength: 1, maxLength: 5 }),
      kind: fc.constantFrom('file' as const, 'dir' as const),
      size: fc.integer({ min: 0, max: 1000 }),
    });
    fc.assert(
      fc.property(fc.array(entry, { minLength: 1, maxLength: 25 }), (entries) => {
        // A file cannot also be a directory on a real disk, so make raw prefixes of dirs only
        const fixed = entries.map((e) => ({ ...e, kind: 'file' as const }));
        const seenDirs = new Set<string>();
        for (const e of fixed) {
          for (let i = 1; i < e.segments.length; i++) seenDirs.add(JSON.stringify(e.segments.slice(0, i)));
        }
        const input: RawEntry[] = [];
        const seenPaths = new Set<string>();
        for (const e of fixed) {
          const key = JSON.stringify(e.segments);
          if (seenDirs.has(key) || seenPaths.has(key)) continue;
          seenPaths.add(key);
          input.push(e);
        }
        if (input.length === 0) return;
        const p = prepareOfferEntries(input);
        const v = validateOffer(p.entries, p.totalBytes);
        assert.ok(v.ok, JSON.stringify(v) + JSON.stringify(p.entries));
      }),
      { numRuns: 2000 },
    );
  });
});

describe('Windows path length check', () => {
  const entries = [{ path: 'a.txt' }, { path: 'dir/sub/file.bin' }];

  it('passes short paths and reports the longest lengths', () => {
    const r = checkWindowsPathLength({ tempDir: 'C:\\Users\\sam\\Downloads\\.openfile-AbC123', destDir: 'C:\\Users\\sam\\Downloads', entries });
    assert.ok(r.ok);
    assert.equal(r.longestTemp, 'C:\\Users\\sam\\Downloads\\.openfile-AbC123'.length + 1 + 'dir/sub/file.bin'.length);
    assert.equal(r.longestFinal, 'C:\\Users\\sam\\Downloads'.length + 1 + 'dir/sub/file.bin'.length + 6);
  });

  it('fails when the temp path would exceed 250 characters', () => {
    const dest = 'C:\\' + 'd'.repeat(200);
    const r = checkWindowsPathLength({ tempDir: dest + '\\.openfile-AbC123', destDir: dest, entries: [{ path: 'x'.repeat(40) }] });
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.which, 'temp');
  });

  it('fails when only the final path is too long (collision suffix reserve counts)', () => {
    // temp dir shorter than the destination by construction (a custom shorter temp root)
    const r = checkWindowsPathLength({ tempDir: 'C:\\t', destDir: 'C:\\' + 'd'.repeat(200), entries: [{ path: 'y'.repeat(45) }] });
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.which, 'final');
  });

  it('exactly 250 is allowed, 251 is not', () => {
    const dest = 'C:\\' + 'd'.repeat(100);
    const base = dest.length + 1;
    const okLen = 250 - base - 6;
    assert.ok(checkWindowsPathLength({ tempDir: 'C:\\t', destDir: dest, entries: [{ path: 'p'.repeat(okLen) }] }).ok);
    assert.equal(checkWindowsPathLength({ tempDir: 'C:\\t', destDir: dest, entries: [{ path: 'p'.repeat(okLen + 1) }] }).ok, false);
  });

  it('ignores trailing separators on the directories', () => {
    const a = checkWindowsPathLength({ tempDir: 'C:\\t\\', destDir: 'C:\\d\\', entries });
    const b = checkWindowsPathLength({ tempDir: 'C:\\t', destDir: 'C:\\d', entries });
    assert.deepEqual(a, b);
  });
});

describe('foldKey', () => {
  it('NFC then lower case', () => {
    assert.equal(foldKey('CAF\u00c9'), foldKey('cafe' + cp(0x301)));
    assert.notEqual(foldKey('a'), foldKey('b'));
  });
});
