// Phase 1 validation (adversarial): protocol.ts parsers (base64, auth, control, discovery).
// Tests prefixed [BUG] demonstrate a defect and are expected to FAIL until it is fixed.
import assert from 'node:assert/strict';
import { describe, it } from 'mocha';
import { Identity } from '../../../src/core/keys';
import {
  b64,
  decodeBase64Strict,
  decodeDiscovery,
  discoverySignedInput,
  encodeAnnounce,
  encodeAuthPayload,
  encodeControl,
  parseAuthPayload,
  parseControl,
  QN_BYTES,
} from '../../../src/core/protocol';
import { DEFAULT_LIMITS } from '../../../src/core/limits';

const id = Identity.generate();
const text = (o: unknown) => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o), 'utf8');

function announceText(overrides: Record<string, string> = {}): string {
  const v: Record<string, string> = {
    v: '1',
    kind: '"announce"',
    id: JSON.stringify(id.deviceId),
    pk: JSON.stringify(b64(id.publicKey)),
    name: '"N"',
    host: '"H"',
    editor: '"E"',
    os: '"darwin"',
    tcpPort: '1234',
    ts: '1',
    ...overrides,
  };
  return '{' + Object.entries(v).map(([k, x]) => JSON.stringify(k) + ':' + x).join(',') + '}';
}

function signedWire(kind: 'announce' | 'bye' | 'query', p: string, extraWrapper = ''): Buffer {
  const s = b64(id.sign(discoverySignedInput(kind, p)));
  return Buffer.from(`{"p":${JSON.stringify(p)},"s":"${s}"${extraWrapper}}`, 'utf8');
}

describe('p1 validation: decodeBase64Strict', () => {
  const sizes = [16, 32, 64];
  it('accepts only the canonical spelling for 16, 32 and 64 bytes', () => {
    for (const n of sizes) {
      const buf = Buffer.alloc(n, 0xfb); // 0xfb produces '+' and '/' in the output
      const s = buf.toString('base64');
      assert.deepEqual(decodeBase64Strict(s, n), buf);
      assert.equal(decodeBase64Strict(s, n + 1), undefined);
      assert.equal(decodeBase64Strict(s, n - 1), undefined);
    }
  });

  it('rejects url-safe alphabet, missing/extra/embedded padding, whitespace anywhere, NUL, lookalikes', () => {
    for (const n of sizes) {
      const s = Buffer.alloc(n, 0xfb).toString('base64');
      const variants = [
        s.replace(/\+/g, '-').replace(/\//g, '_'),
        s.replace(/=+$/, ''),
        s + '=',
        s + '==',
        s.slice(0, 4) + '=' + s.slice(5),
        ' ' + s,
        s + ' ',
        s + '\n',
        s + '\r\n',
        s.slice(0, 8) + '\n' + s.slice(8),
        s.slice(0, 8) + ' ' + s.slice(8),
        s.slice(0, 8) + '\t' + s.slice(8),
        s.slice(0, 8) + '\0' + s.slice(8),
        s.slice(0, -2) + '＝' + s.slice(-1), // fullwidth '='
        s.replace('+', '＋'),
        s.slice(0, 3) + 'а' + s.slice(4), // cyrillic a
        s.replace(/./, 'A​').slice(0, s.length + 1),
      ];
      for (const v of variants) assert.equal(decodeBase64Strict(v, n), undefined, JSON.stringify(v));
    }
  });

  it('rejects non-zero trailing bits (non-canonical but "valid" for lenient decoders)', () => {
    // 32 bytes -> 43 data chars + '='. The last data char carries 4 bits + 2 zero bits.
    const good = Buffer.alloc(32, 0).toString('base64'); // 'AAAA...A='
    assert.equal(good.slice(-2), 'A=');
    for (const bad of ['B', 'C', 'D', 'F', '/']) assert.equal(decodeBase64Strict(good.slice(0, -2) + bad + '=', 32), undefined, bad);
    // 16 bytes -> 22 data chars + '=='; last char carries 2 bits + 4 zero bits.
    const g16 = Buffer.alloc(16, 0).toString('base64');
    for (const bad of ['B', 'C', 'R', 'f', '/']) assert.equal(decodeBase64Strict(g16.slice(0, -3) + bad + '==', 16), undefined, bad);
  });

  it('non-string inputs of every JSON kind and exotic objects never throw', () => {
    const odd: unknown[] = [undefined, null, 0, 1, true, [], ['AAAA'], {}, { toString: () => 'AAAA' }, Buffer.alloc(32), new Uint8Array(32), Symbol.iterator, 1n];
    for (const v of odd) assert.equal(decodeBase64Strict(v, 32), undefined);
  });
});

describe('p1 validation: auth payload', () => {
  const good = () => ({
    pk: b64(id.publicKey),
    sig: b64(Buffer.alloc(64, 1)),
    name: 'N',
    host: 'H',
    editor: 'E',
  });

  it('accepts the exact shape and rejects any added, missing, renamed or duplicated key', () => {
    assert.equal(parseAuthPayload(text(good())).ok, true);
    for (const k of ['pk', 'sig', 'name', 'host', 'editor']) {
      const o: Record<string, unknown> = good();
      delete o[k];
      assert.equal(parseAuthPayload(text(o)).ok, false, `missing ${k}`);
    }
    assert.equal(parseAuthPayload(text({ ...good(), extra: 1 })).ok, false);
    assert.equal(parseAuthPayload(text({ ...good(), os: 'x' })).ok, false);
    assert.equal(parseAuthPayload(text('{"pk":"a","pk":"b"}')).ok, false);
  });

  it('prototype pollution attempts in the auth JSON are refused and leave Object.prototype alone', () => {
    const base = JSON.stringify(good());
    for (const extra of ['"__proto__":{"polluted":true}', '"constructor":{"prototype":{"polluted":true}}', '"prototype":{}']) {
      const t = base.slice(0, -1) + ',' + extra + '}';
      assert.equal(parseAuthPayload(text(t)).ok, false, extra);
    }
    // a payload consisting ONLY of __proto__ is a non-empty object with the wrong keys
    assert.equal(parseAuthPayload(text('{"__proto__":{"pk":"x"}}')).ok, false);
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
  });

  it('non-object JSON, arrays, scalars, deep nesting, BOM, bad UTF-8 and trailing garbage are refused without throwing', () => {
    const inputs: Buffer[] = [
      text('null'),
      text('[]'),
      text('"x"'),
      text('1'),
      text(''),
      text('{'),
      text(JSON.stringify(good()) + 'x'),
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), text(good())]),
      Buffer.concat([text('{"pk":"'), Buffer.from([0xff, 0xfe]), text('"}')]),
      Buffer.concat([text('{"pk":"'), Buffer.from([0xc0, 0x80]), text('"}')]),
      Buffer.concat([text('{"pk":"'), Buffer.from([0xed, 0xa0, 0x80]), text('"}')]),
      text('['.repeat(200_000) + ']'.repeat(200_000)),
      text('{"a":'.repeat(50_000) + '1' + '}'.repeat(50_000)),
    ];
    for (const b of inputs) assert.equal(parseAuthPayload(b).ok, false);
  });

  it('names that sanitise to nothing, or are not strings, are refused; long names are capped at 32 code points', () => {
    for (const bad of ['', ' ', '‮', '​​', '\u0000', 5, null, ['a'], {}]) {
      assert.equal(parseAuthPayload(text({ ...good(), name: bad })).ok, false, JSON.stringify(bad));
    }
    const r = parseAuthPayload(text({ ...good(), name: '\u{1F600}'.repeat(40) }));
    assert.ok(r.ok);
    if (r.ok) assert.equal([...r.value.name].length, 32);
  });

  it('encodeAuthPayload output always fits the 2 KiB frame including type byte and tag', () => {
    const e = encodeAuthPayload({
      publicKey: id.publicKey,
      signature: Buffer.alloc(64),
      name: '"'.repeat(100),
      host: '\\'.repeat(100),
      editor: '\u{1F600}'.repeat(100),
    });
    assert.ok(e.length + 17 <= DEFAULT_LIMITS.frame.authBody);
  });
});

describe('p1 validation: control messages', () => {
  it('prototype-pollution and odd discriminators', () => {
    const inputs = [
      '{"t":"accept","__proto__":{"polluted":true}}',
      '{"__proto__":{"t":"accept"}}',
      '{"t":"__proto__"}',
      '{"t":"constructor"}',
      '{"t":"toString"}',
      '{"t":"hasOwnProperty"}',
      '{"t":["accept"]}',
      '{"t":{"toString":"accept"}}',
      '{"t":"ACCEPT"}',
      '{"t":"accept "}',
      '{"T":"accept"}',
      '{}',
      '{"t":null}',
      '{"t":"offer"}',
      '{"t":"complete"}',
      '{"t":"accept","t":"accept","x":1}',
    ];
    for (const t of inputs) assert.equal(parseControl(text(t)).ok, false, t);
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
  });

  it('duplicate keys: last one wins in JSON.parse, so a duplicate discriminator cannot smuggle a second meaning', () => {
    const r = parseControl(text('{"t":"cancel","t":"accept"}'));
    assert.ok(r.ok);
    if (r.ok) assert.equal(r.value.type, 'accept');
  });

  it('every bare type round trips and rejects any extra field', () => {
    for (const t of ['verifying', 'accept', 'decline', 'busy', 'expired', 'nospace', 'invalid', 'cancel', 'done'] as const) {
      const r = parseControl(encodeControl({ type: t }));
      assert.deepEqual(r.ok && r.value, { type: t });
      assert.equal(parseControl(text({ t, extra: 1 })).ok, false);
    }
  });

  it('offer: transferId must be exactly 16 canonical base64 bytes; offers inherit every path rule', () => {
    const entries = [{ path: 'a', kind: 'file', size: 3 }];
    const mk = (tid: unknown) => text({ t: 'offer', transferId: tid, entries, totalBytes: 3 });
    assert.equal(parseControl(mk(b64(Buffer.alloc(16, 1)))).ok, true);
    for (const bad of [b64(Buffer.alloc(15)), b64(Buffer.alloc(17)), Buffer.alloc(16).toString('base64url'), 'AAAA', 1, null, [], b64(Buffer.alloc(16, 1)) + '\n']) {
      assert.equal(parseControl(mk(bad)).ok, false, JSON.stringify(bad));
    }
    assert.equal(parseControl(text({ t: 'offer', transferId: b64(Buffer.alloc(16)), entries: [{ path: '../x', kind: 'file', size: 0 }], totalBytes: 0 })).ok, false);
  });

  it('a maximal legal offer (10,000 entries, ~1 MiB of paths) encodes well inside the 4 MiB control frame and re-parses', () => {
    const entries = Array.from({ length: 10_000 }, (_, i) => ({ path: `dir${i}/` + 'n'.repeat(90) + i, kind: 'file' as const, size: 1 }));
    const wire = encodeControl({ type: 'offer', transferId: Buffer.alloc(16, 9), entries, totalBytes: 10_000 });
    assert.ok(wire.length < 4 * 1024 * 1024 - 17, `${wire.length}`);
    assert.equal(parseControl(wire).ok, true);
  });

  it('complete: bounds, element types and key sets', () => {
    const ok = (delivered: unknown, failed: unknown) => parseControl(text({ t: 'complete', delivered, failed })).ok;
    assert.equal(ok(['a'], [{ name: 'b', reason: 'disk full' }]), true);
    assert.equal(ok(Array(10_000).fill('a'), []), true);
    assert.equal(ok(Array(10_001).fill('a'), []), false);
    assert.equal(ok([], Array(10_001).fill({ name: 'a', reason: '' })), false);
    assert.equal(ok([1], []), false);
    assert.equal(ok([null], []), false);
    assert.equal(ok(['‮'], []), false, 'name that sanitises to nothing');
    assert.equal(ok([], [{ name: 'a' }]), false);
    assert.equal(ok([], [{ name: 'a', reason: 1 }]), false);
    assert.equal(ok([], [{ name: 'a', reason: 'x', extra: 1 }]), false);
    assert.equal(ok([], ['a']), false);
    assert.equal(ok([], [[]]), false);
    assert.equal(ok('a', []), false);
    assert.equal(ok({}, []), false);
    assert.equal(parseControl(text('{"t":"complete","delivered":[],"failed":[],"x":1}')).ok, false);
  });

  it('complete: reasons are sanitised (controls, bidi) before they can reach the UI', () => {
    const r = parseControl(text({ t: 'complete', delivered: ['a‮b'], failed: [{ name: 'n\u0000', reason: 'x​y\u0007' }] }));
    assert.ok(r.ok && r.value.type === 'complete');
    if (r.ok && r.value.type === 'complete') {
      assert.deepEqual(r.value.delivered, ['ab']);
      assert.deepEqual(r.value.failed, [{ name: 'n', reason: 'xy' }]);
    }
  });

  it('hostile byte blobs never throw (UTF-8 edge cases, BOM, deep nesting, huge numbers)', () => {
    const blobs: Buffer[] = [
      Buffer.alloc(0),
      Buffer.from([0xff]),
      Buffer.from([0xc0, 0xaf]),
      Buffer.from([0xef, 0xbb, 0xbf, 0x7b, 0x7d]),
      text('['.repeat(1_000_000)),
      text('{"t":"offer","transferId":"' + 'A'.repeat(1_000_000) + '"}'),
      text('{"t":"offer","entries":' + '['.repeat(100_000) + ']'.repeat(100_000) + ',"totalBytes":0,"transferId":"AAAAAAAAAAAAAAAAAAAAAA=="}'),
      text('{"t":"offer","entries":[],"totalBytes":1e999,"transferId":"AAAAAAAAAAAAAAAAAAAAAA=="}'),
    ];
    for (const b of blobs) assert.equal(parseControl(b).ok, false);
  });
});

describe('p1 validation: discovery packets', () => {
  it('[BUG][minor] a signed announce with "ts":-0 is not accepted as a non-canonical timestamp (or is normalised to +0)', () => {
    const r = decodeDiscovery(signedWire('announce', announceText({ ts: '-0' })));
    if (r.ok && r.value.kind === 'announce') assert.ok(Object.is(r.value.ts, 0), 'ts is -0');
  });

  it('numeric edge cases for ts / tcpPort', () => {
    const attempt = (over: Record<string, string>) => decodeDiscovery(signedWire('announce', announceText(over))).ok;
    assert.equal(attempt({ tcpPort: '1' }), true);
    assert.equal(attempt({ tcpPort: '65535' }), true);
    assert.equal(attempt({ tcpPort: '1e2' }), true, 'integer-valued JSON spelling');
    for (const bad of ['0', '-1', '65536', '1.5', '1e21', '"1234"', 'null', 'true', '[]', '{}', '1e999', '9007199254740993']) {
      assert.equal(attempt({ tcpPort: bad }), false, `tcpPort ${bad}`);
    }
    assert.equal(attempt({ ts: String(Number.MAX_SAFE_INTEGER) }), true);
    for (const bad of ['-1', '9007199254740992', '9007199254740993', '1e21', '1.5', '"1"', 'null', 'true', '1e999']) {
      assert.equal(attempt({ ts: bad }), false, `ts ${bad}`);
    }
  });

  it('v must be exactly the number 1', () => {
    for (const v of ['2', '0', '"1"', 'true', 'null', '1.5', '[1]']) {
      const r = decodeDiscovery(signedWire('announce', announceText({ v })));
      assert.ok(!r.ok && r.reason === 'version', v);
    }
    assert.equal(decodeDiscovery(signedWire('announce', announceText({ v: '1.0' }))).ok, true);
  });

  it('the datagram limit is exactly 1,200 bytes: 1,200 decodes, 1,201 is dropped before parsing', () => {
    const make = (pad: number) => signedWire('announce', announceText() + ' '.repeat(pad));
    const base = make(0).length;
    const at = make(1200 - base);
    const over = make(1201 - base);
    assert.equal(at.length, 1200);
    assert.equal(over.length, 1201);
    assert.equal(decodeDiscovery(at).ok, true);
    const r = decodeDiscovery(over);
    assert.ok(!r.ok && r.reason === 'too-large');
  });

  it('prototype keys in the wrapper or payload are refused', () => {
    const p = announceText();
    for (const extra of [',"__proto__":{"polluted":1}', ',"constructor":{}', ',"s":"x"']) {
      assert.equal(decodeDiscovery(signedWire('announce', p, extra)).ok, false, extra);
    }
    const injected = p.slice(0, -1) + ',"__proto__":{"polluted":1}}';
    assert.equal(decodeDiscovery(signedWire('announce', injected)).ok, false);
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
  });

  it('signature is bound to the exact bytes of p: whitespace, key order and escapes all change validity', () => {
    const p = announceText();
    const s = b64(id.sign(discoverySignedInput('announce', p)));
    const wire = (pp: string) => Buffer.from(JSON.stringify({ p: pp, s }));
    assert.equal(decodeDiscovery(wire(p)).ok, true);
    assert.equal(decodeDiscovery(wire(p + ' ')).ok, false);
    assert.equal(decodeDiscovery(wire(p.replace('"N"', '"\\u004e"'))).ok, false);
    assert.equal(decodeDiscovery(wire(p.replace('"v":1,', '"v":1 ,'))).ok, false);
  });

  it('a signature made for another kind or another id is refused; a bye cannot be replayed as an announce', () => {
    const other = Identity.generate();
    const p = announceText();
    const wrongKind = b64(id.sign(discoverySignedInput('bye', p)));
    assert.equal(decodeDiscovery(Buffer.from(JSON.stringify({ p, s: wrongKind }))).ok, false);
    const wrongKey = b64(other.sign(discoverySignedInput('announce', p)));
    assert.equal(decodeDiscovery(Buffer.from(JSON.stringify({ p, s: wrongKey }))).ok, false);
    const bye = JSON.stringify({ v: 1, kind: 'bye', id: id.deviceId, pk: b64(id.publicKey), ts: 5 });
    const byeSig = b64(id.sign(discoverySignedInput('bye', bye)));
    const asAnnounce = bye.replace('"bye"', '"announce"');
    assert.equal(decodeDiscovery(Buffer.from(JSON.stringify({ p: asAnnounce, s: byeSig }))).ok, false);
    assert.equal(decodeDiscovery(Buffer.from(JSON.stringify({ p: bye, s: byeSig }))).ok, true);
  });

  it('hash(pk) must equal id even when the signature is valid for the presented key', () => {
    const other = Identity.generate();
    const p = announceText({ id: JSON.stringify(other.deviceId) });
    const r = decodeDiscovery(signedWire('announce', p));
    assert.ok(!r.ok && r.reason === 'id-mismatch');
    const upper = announceText({ id: JSON.stringify(id.deviceId.toUpperCase()) });
    assert.equal(decodeDiscovery(signedWire('announce', upper)).ok, false);
  });

  it('small-order / all-zero / wrong-length public keys with a matching id are refused, never thrown on', () => {
    const { createHash } = require('node:crypto') as typeof import('node:crypto');
    for (const pk of [Buffer.alloc(32, 0), Buffer.from('01' + '00'.repeat(31), 'hex'), Buffer.alloc(31, 7), Buffer.alloc(33, 7)]) {
      const idHex = createHash('sha256').update(pk).digest().subarray(0, 16).toString('hex');
      const p = announceText({ id: JSON.stringify(idHex), pk: JSON.stringify(b64(pk)) });
      const r = decodeDiscovery(Buffer.from(JSON.stringify({ p, s: b64(Buffer.alloc(64, 1)) })));
      assert.equal(r.ok, false);
    }
  });

  it('query: exact keys, replyPort bounds (1024..65535), qn exactly 16 bytes, unsigned wrapper only', () => {
    const q = (o: Record<string, unknown>, wrapExtra: Record<string, unknown> = {}) => decodeDiscovery(text({ p: JSON.stringify({ v: 1, kind: 'query', ...o }), ...wrapExtra }));
    const qn = b64(Buffer.alloc(QN_BYTES, 3));
    assert.equal(q({ qn, replyPort: 1024 }).ok, true);
    assert.equal(q({ qn, replyPort: 65535 }).ok, true);
    for (const bad of [1023, 0, 65536, -1, 1024.5, '2000', null, 1e21]) assert.equal(q({ qn, replyPort: bad }).ok, false, String(bad));
    assert.equal(q({ qn: b64(Buffer.alloc(15)), replyPort: 2000 }).ok, false);
    assert.equal(q({ qn, replyPort: 2000, extra: 1 }).ok, false);
    assert.equal(q({ qn, replyPort: 2000 }, { s: 'x' }).ok, false);
    assert.equal(q({ replyPort: 2000 }).ok, false);
  });

  it('wrapper shapes: p not a string, p huge nested JSON, wrapper not an object, binary garbage', () => {
    const shapes: Buffer[] = [
      text('{"p":1}'),
      text('{"p":null,"s":"x"}'),
      text('{"p":["x"],"s":"x"}'),
      text('[]'),
      text('"x"'),
      text('{"p":"' + '['.repeat(1100) + '"}'),
      text(JSON.stringify({ p: '{"a":'.repeat(150) + '1' + '}'.repeat(150), s: 'x' })),
      Buffer.from([0x7b, 0xff, 0x7d]),
      Buffer.alloc(1200, 0x7b),
      Buffer.alloc(0),
    ];
    for (const b of shapes) assert.equal(decodeDiscovery(b).ok, false);
  });

  it('encoders: worst-case announce (every text field full of 4-byte or JSON-escaped characters, max qn) is at most 1,200 bytes', () => {
    for (const ch of ['\u{1F600}', '"', '\\']) {
      const wire = encodeAnnounce(id, {
        name: ch.repeat(32),
        host: ch.repeat(64),
        editor: ch.repeat(32),
        os: ch.repeat(16),
        tcpPort: 65535,
        ts: Number.MAX_SAFE_INTEGER,
        qn: Buffer.alloc(QN_BYTES, 1),
      });
      assert.ok(wire.length <= 1200, `${JSON.stringify(ch)}: ${wire.length}`);
      assert.equal(decodeDiscovery(wire).ok, true);
    }
  });

  it('fuzz: one flipped byte anywhere in a valid announce is never accepted as the same device with different content', () => {
    const wire = encodeAnnounce(id, { name: 'Alice', host: 'Mac', editor: 'VS Code', os: 'darwin', tcpPort: 4444, ts: 77 });
    const orig = decodeDiscovery(wire);
    assert.ok(orig.ok);
    for (let i = 0; i < wire.length; i++) {
      for (const bit of [0x01, 0x20, 0x80]) {
        const m = Buffer.from(wire);
        m[i]! ^= bit;
        const r = decodeDiscovery(m);
        if (r.ok) assert.deepEqual(r.value, orig.value, `byte ${i} bit ${bit}`);
      }
    }
  });
});
