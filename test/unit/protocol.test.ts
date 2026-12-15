import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fc from 'fast-check';
import { describe, it } from 'mocha';
import { Identity, deviceIdFromPublicKey } from '../../src/core/crypto';
import {
  BARE_CONTROL_TYPES,
  ProtocolError,
  b64,
  decodeBase64Strict,
  decodeDiscovery,
  discoverySignedInput,
  encodeAnnounce,
  encodeAuthPayload,
  encodeBye,
  encodeControl,
  encodeQuery,
  parseAuthPayload,
  parseControl,
  type DiscoveryPacket,
} from '../../src/core/protocol';
import { withLimits } from '../../src/core/limits';
import { cp } from './helpers';

const id = Identity.generate();

function authJson(over: Record<string, unknown> = {}, drop: string[] = []): Buffer {
  const base: Record<string, unknown> = {
    pk: b64(id.publicKey),
    sig: b64(Buffer.alloc(64, 1)),
    name: 'Alice',
    host: 'MBP',
    editor: 'VS Code',
    ...over,
  };
  for (const d of drop) delete base[d];
  return Buffer.from(JSON.stringify(base));
}

describe('strict base64', () => {
  it('accepts canonical padded base64 of the exact length only', () => {
    const raw = randomBytes(32);
    assert.deepEqual(decodeBase64Strict(raw.toString('base64'), 32), raw);
    assert.equal(decodeBase64Strict(raw.toString('base64'), 31), undefined);
    assert.equal(decodeBase64Strict(raw.toString('base64url'), 32), undefined, 'unpadded url alphabet is not canonical');
  });

  it('rejects non-canonical spellings, whitespace, url alphabet, missing padding, non-strings', () => {
    const good = Buffer.alloc(16, 1).toString('base64'); // 24 chars ending ==
    assert.ok(decodeBase64Strict(good, 16));
    assert.equal(decodeBase64Strict(good.slice(0, -2), 16), undefined);
    assert.equal(decodeBase64Strict(good + '\n', 16), undefined);
    assert.equal(decodeBase64Strict(' ' + good.slice(1), 16), undefined);
    assert.equal(decodeBase64Strict(good.replace('AQ==', 'AR=='), 16), undefined, 'non-zero trailing bits');
    assert.equal(decodeBase64Strict(Buffer.from([0xfb, 0xff, 0xbf]).toString('base64url') + 'A', 4), undefined);
    for (const v of [undefined, null, 5, {}, []]) assert.equal(decodeBase64Strict(v, 16), undefined);
  });
});

describe('auth payload', () => {
  it('round trips and is compact JSON with base64 key/signature', () => {
    const enc = encodeAuthPayload({
      publicKey: id.publicKey,
      signature: Buffer.alloc(64, 7),
      name: 'Alice',
      host: 'MBP',
      editor: 'VS Code',
    });
    assert.equal(enc.toString(), JSON.stringify(JSON.parse(enc.toString())), 'compact JSON');
    assert.deepEqual(Object.keys(JSON.parse(enc.toString()) as object), ['pk', 'sig', 'name', 'host', 'editor']);
    const r = parseAuthPayload(enc);
    assert.ok(r.ok);
    assert.deepEqual(r.value.publicKey, id.publicKey);
    assert.deepEqual(r.value.signature, Buffer.alloc(64, 7));
    assert.equal(r.value.name, 'Alice');
  });

  it('worst-case names fit the 2 KiB encrypted auth frame', () => {
    const four = cp(0x1d538); // 4-byte UTF-8
    const enc = encodeAuthPayload({
      publicKey: id.publicKey,
      signature: Buffer.alloc(64),
      name: four.repeat(32),
      host: four.repeat(64),
      editor: four.repeat(32),
    });
    assert.ok(enc.length + 17 <= 2048, String(enc.length));
  });

  const negatives: Array<[string, Buffer]> = [
    ['not json', Buffer.from('nope')],
    ['array', Buffer.from('[]')],
    ['null', Buffer.from('null')],
    ['invalid utf-8', Buffer.from([0x7b, 0xff, 0x7d])],
    ['missing pk', authJson({}, ['pk'])],
    ['missing sig', authJson({}, ['sig'])],
    ['missing name', authJson({}, ['name'])],
    ['extra key', authJson({ extra: 1 })],
    ['pk wrong length', authJson({ pk: b64(Buffer.alloc(31)) })],
    ['pk not base64', authJson({ pk: '!!!' })],
    ['pk number', authJson({ pk: 5 })],
    ['sig wrong length', authJson({ sig: b64(Buffer.alloc(63)) })],
    ['name empty', authJson({ name: '' })],
    ['name only zero-width', authJson({ name: cp(0x200b, 0x200d) })],
    ['name number', authJson({ name: 5 })],
    ['host empty', authJson({ host: '   ' })],
    ['editor missing text', authJson({ editor: null })],
  ];
  for (const [name, buf] of negatives) {
    it(`rejects: ${name}`, () => {
      const r = parseAuthPayload(buf);
      assert.equal(r.ok, false);
    });
  }

  it('sanitizes and caps remote text', () => {
    const r = parseAuthPayload(authJson({ name: cp(0x202e) + '  Eve' + cp(0x200b) + 'X' + 'y'.repeat(100) }));
    assert.ok(r.ok);
    assert.equal(r.value.name.length, 32);
    assert.ok(r.value.name.startsWith('EveXyyy'));
  });
});

describe('control messages', () => {
  it('bare messages round trip and are exactly {"t":...}', () => {
    for (const type of BARE_CONTROL_TYPES) {
      const enc = encodeControl({ type });
      assert.equal(enc.toString(), JSON.stringify({ t: type }));
      const r = parseControl(enc);
      assert.ok(r.ok);
      assert.deepEqual(r.value, { type });
    }
    assert.deepEqual([...BARE_CONTROL_TYPES].sort(), ['accept', 'busy', 'cancel', 'decline', 'done', 'expired', 'invalid', 'nospace', 'verifying']);
  });

  it('offer round trips through full validation', () => {
    const tid = randomBytes(16);
    const enc = encodeControl({
      type: 'offer',
      transferId: tid,
      totalBytes: 12,
      entries: [
        { path: 'a', kind: 'dir', size: 0 },
        { path: 'a/b.txt', kind: 'file', size: 12 },
      ],
    });
    const r = parseControl(enc);
    assert.ok(r.ok && r.value.type === 'offer');
    assert.deepEqual(r.value.transferId, tid);
    assert.equal(r.value.entries.length, 2);
  });

  it('an offer with an illegal path is reported as invalid-offer with the rule', () => {
    const j = (o: unknown) => Buffer.from(JSON.stringify(o));
    const tid = b64(randomBytes(16));
    const r = parseControl(j({ t: 'offer', transferId: tid, totalBytes: 1, entries: [{ path: '../x', kind: 'file', size: 1 }] }));
    assert.deepEqual(r, { ok: false, reason: 'invalid-offer', detail: 'dot-segment' });
  });

  it('complete round trips and sanitizes names', () => {
    const enc = encodeControl({ type: 'complete', delivered: ['a.txt', 'dir'], failed: [{ name: 'x', reason: 'disk full' }] });
    const r = parseControl(enc);
    assert.ok(r.ok && r.value.type === 'complete');
    assert.deepEqual(r.value.delivered, ['a.txt', 'dir']);
    const evil = parseControl(
      Buffer.from(JSON.stringify({ t: 'complete', delivered: ['ok' + cp(0x202e) + 'gpj.exe'], failed: [{ name: 'n', reason: 'r' + cp(0) }] })),
    );
    assert.ok(evil.ok && evil.value.type === 'complete');
    assert.equal(evil.value.delivered[0], 'okgpj.exe');
    assert.equal(evil.value.failed[0]!.reason, 'r');
  });

  const j = (o: unknown) => Buffer.from(JSON.stringify(o));
  const tid = b64(randomBytes(16));
  const negatives: Array<[string, Buffer]> = [
    ['garbage', Buffer.from('xx')],
    ['array', j([])],
    ['no type', j({})],
    ['unknown type', j({ t: 'launch-missiles' })],
    ['type not string', j({ t: 5 })],
    ['bare with extra key', j({ t: 'accept', extra: true })],
    ['done with payload', j({ t: 'done', n: 1 })],
    ['offer missing entries', j({ t: 'offer', transferId: tid, totalBytes: 0 })],
    ['offer extra key', j({ t: 'offer', transferId: tid, totalBytes: 1, entries: [{ path: 'a', kind: 'file', size: 1 }], x: 1 })],
    ['offer bad transferId', j({ t: 'offer', transferId: 'abc', totalBytes: 1, entries: [{ path: 'a', kind: 'file', size: 1 }] })],
    ['offer transferId wrong length', j({ t: 'offer', transferId: b64(randomBytes(15)), totalBytes: 1, entries: [{ path: 'a', kind: 'file', size: 1 }] })],
    ['complete missing failed', j({ t: 'complete', delivered: [] })],
    ['complete failed not objects', j({ t: 'complete', delivered: [], failed: ['x'] })],
    ['complete failed extra key', j({ t: 'complete', delivered: [], failed: [{ name: 'a', reason: 'b', z: 1 }] })],
    ['complete delivered non-string', j({ t: 'complete', delivered: [1], failed: [] })],
    ['complete delivered empty after sanitize', j({ t: 'complete', delivered: [cp(0x200b)], failed: [] })],
  ];
  for (const [name, buf] of negatives) {
    it(`rejects: ${name}`, () => {
      assert.equal(parseControl(buf).ok, false);
    });
  }

  it('encode refuses unknown types and bad transfer ids', () => {
    assert.throws(() => encodeControl({ type: 'nuke' as never }), ProtocolError);
    assert.throws(() => encodeControl({ type: 'offer', transferId: Buffer.alloc(3), entries: [], totalBytes: 0 }), ProtocolError);
  });

  it('parseControl never throws on arbitrary bytes', () => {
    fc.assert(fc.property(fc.uint8Array({ maxLength: 300 }), (bytes) => void parseControl(bytes)), { numRuns: 500 });
    fc.assert(
      fc.property(fc.jsonValue(), (v) => {
        const r = parseControl(Buffer.from(JSON.stringify(v)));
        assert.equal(typeof r.ok, 'boolean');
      }),
      { numRuns: 500 },
    );
  });
});

describe('discovery packets', () => {
  const fields = { name: 'Alice', host: 'MBP', editor: 'VS Code', os: 'darwin', tcpPort: 51234, ts: 1_700_000_000_000 };

  it('announce round trips and verifies', () => {
    const enc = encodeAnnounce(id, fields);
    const r = decodeDiscovery(enc);
    assert.ok(r.ok);
    const p = r.value as Extract<DiscoveryPacket, { kind: 'announce' }>;
    assert.equal(p.kind, 'announce');
    assert.equal(p.id, id.deviceId);
    assert.deepEqual(p.publicKey, id.publicKey);
    assert.equal(p.name, 'Alice');
    assert.equal(p.tcpPort, 51234);
    assert.equal(p.ts, 1_700_000_000_000);
    assert.equal(p.qn, undefined);
  });

  it('announce echoing a query nonce', () => {
    const qn = randomBytes(16);
    const r = decodeDiscovery(encodeAnnounce(id, { ...fields, qn }));
    assert.ok(r.ok && r.value.kind === 'announce');
    assert.deepEqual(r.value.qn, qn);
  });

  it('wire format is {"p":"<payload json string>","s":"<b64 sig>"}', () => {
    const w = JSON.parse(encodeAnnounce(id, fields).toString()) as { p: string; s: string };
    assert.deepEqual(Object.keys(w), ['p', 's']);
    assert.equal(typeof w.p, 'string');
    const inner = JSON.parse(w.p) as { v: number; kind: string };
    assert.equal(inner.v, 1);
    assert.equal(inner.kind, 'announce');
    // signature covers "openfile/v1 " + kind + "\n" + p exactly
    const { verifySignature } = require('../../src/core/crypto') as typeof import('../../src/core/crypto');
    assert.ok(verifySignature(id.publicKey, Buffer.from('openfile/v1 announce\n' + w.p), Buffer.from(w.s, 'base64')));
    assert.deepEqual(discoverySignedInput('announce', w.p), Buffer.from('openfile/v1 announce\n' + w.p));
  });

  it('query is unsigned and validated', () => {
    const qn = randomBytes(16);
    const enc = encodeQuery(qn, 40000);
    assert.deepEqual(Object.keys(JSON.parse(enc.toString()) as object), ['p']);
    const r = decodeDiscovery(enc);
    assert.ok(r.ok && r.value.kind === 'query');
    assert.deepEqual(r.value.qn, qn);
    assert.equal(r.value.replyPort, 40000);
  });

  it('query: replyPort below 1024, qn of wrong length, extra signature are refused', () => {
    assert.throws(() => encodeQuery(randomBytes(16), 1023), ProtocolError);
    assert.throws(() => encodeQuery(randomBytes(15), 5000), ProtocolError);
    const good = JSON.parse(encodeQuery(randomBytes(16), 5000).toString()) as { p: string };
    const mk = (mut: (p: Record<string, unknown>) => void, extra: Record<string, unknown> = {}) => {
      const p = JSON.parse(good.p) as Record<string, unknown>;
      mut(p);
      return Buffer.from(JSON.stringify({ p: JSON.stringify(p), ...extra }));
    };
    assert.equal(decodeDiscovery(mk((p) => (p.replyPort = 80))).ok, false);
    assert.equal(decodeDiscovery(mk((p) => (p.replyPort = 70000))).ok, false);
    assert.equal(decodeDiscovery(mk((p) => (p.replyPort = 1024.5))).ok, false);
    assert.equal(decodeDiscovery(mk((p) => (p.qn = 'AAAA'))).ok, false);
    assert.equal(decodeDiscovery(mk(() => undefined, { s: 'AAAA' })).ok, false, 'a query must not carry s');
    assert.equal(decodeDiscovery(mk((p) => (p.extra = 1))).ok, false);
  });

  it('bye round trips', () => {
    const r = decodeDiscovery(encodeBye(id, 1234));
    assert.ok(r.ok && r.value.kind === 'bye');
    assert.equal(r.value.id, id.deviceId);
    assert.equal(r.value.ts, 1234);
  });

  function wrapper(enc: Buffer): { p: string; s: string } {
    return JSON.parse(enc.toString()) as { p: string; s: string };
  }
  const rewrap = (w: Record<string, unknown>) => Buffer.from(JSON.stringify(w));

  it('rejects a forged signature, a flipped payload byte, and a signature from another key', () => {
    const w = wrapper(encodeAnnounce(id, fields));
    const badSig = Buffer.from(w.s, 'base64');
    badSig[0]! ^= 1;
    assert.deepEqual(decodeDiscovery(rewrap({ p: w.p, s: badSig.toString('base64') })), { ok: false, reason: 'bad-signature', detail: undefined });
    const tampered = w.p.replace('Alice', 'Mallo');
    assert.equal(decodeDiscovery(rewrap({ p: tampered, s: w.s })).ok, false);
    const other = Identity.generate();
    const sigByOther = other.sign(discoverySignedInput('announce', w.p)).toString('base64');
    assert.equal(decodeDiscovery(rewrap({ p: w.p, s: sigByOther })).ok, false);
  });

  it('rejects a signature that was made for a different kind (cross-kind replay)', () => {
    const bye = wrapper(encodeBye(id, 5));
    // re-label the bye payload as an announce payload is impossible without changing p; instead sign
    // the right payload with the wrong kind label
    const p = JSON.stringify({ v: 1, kind: 'bye', id: id.deviceId, pk: b64(id.publicKey), ts: 5 });
    const s = id.sign(discoverySignedInput('announce', p)).toString('base64');
    assert.equal(decodeDiscovery(rewrap({ p, s })).ok, false);
    assert.ok(decodeDiscovery(rewrap({ p: bye.p, s: bye.s })).ok);
  });

  it('rejects id/pk mismatch even with a valid signature by the claimed pk', () => {
    const victim = Identity.generate();
    const p = JSON.stringify({
      v: 1, kind: 'announce', id: victim.deviceId, pk: b64(id.publicKey), name: 'x', host: 'h', editor: 'e', os: 'darwin', tcpPort: 5000, ts: 1,
    });
    const s = id.sign(discoverySignedInput('announce', p)).toString('base64');
    const r = decodeDiscovery(rewrap({ p, s }));
    assert.deepEqual(r, { ok: false, reason: 'id-mismatch', detail: undefined });
  });

  it('rejects an id that is not 32 lowercase hex characters', () => {
    const mk = (idv: unknown) => {
      const p = JSON.stringify({ v: 1, kind: 'bye', id: idv, pk: b64(id.publicKey), ts: 1 });
      return rewrap({ p, s: id.sign(discoverySignedInput('bye', p)).toString('base64') });
    };
    assert.equal(decodeDiscovery(mk(id.deviceId.toUpperCase())).ok, false);
    assert.equal(decodeDiscovery(mk(id.deviceId.slice(2))).ok, false);
    assert.equal(decodeDiscovery(mk(5)).ok, false);
    assert.ok(decodeDiscovery(mk(id.deviceId)).ok);
    assert.equal(deviceIdFromPublicKey(id.publicKey), id.deviceId);
  });

  it('rejects oversized datagrams before parsing', () => {
    assert.deepEqual(decodeDiscovery(Buffer.alloc(1201, 0x20)), { ok: false, reason: 'too-large', detail: undefined });
    const big = Buffer.from(JSON.stringify({ p: 'x'.repeat(1300) }));
    assert.equal(decodeDiscovery(big).ok, false);
    // exactly at the limit is parsed (and fails for other reasons, not size)
    const r = decodeDiscovery(Buffer.alloc(1200, 0x20));
    assert.ok(!r.ok && r.reason !== 'too-large');
  });

  it('an unknown version is reported as such (callers ignore it)', () => {
    const p = JSON.stringify({ v: 2, kind: 'bye', id: id.deviceId, pk: b64(id.publicKey), ts: 1 });
    const s = id.sign(discoverySignedInput('bye', p)).toString('base64');
    assert.deepEqual(decodeDiscovery(rewrap({ p, s })), { ok: false, reason: 'version', detail: undefined });
  });

  it('rejects unsigned announce/bye, unknown kind, malformed wrappers and payload fields', () => {
    const w = wrapper(encodeAnnounce(id, fields));
    assert.equal(decodeDiscovery(rewrap({ p: w.p })).ok, false, 'announce without s');
    assert.equal(decodeDiscovery(rewrap({ p: w.p, s: w.s, extra: 1 })).ok, false);
    assert.equal(decodeDiscovery(rewrap({ p: 5, s: w.s })).ok, false);
    assert.equal(decodeDiscovery(Buffer.from('not json')).ok, false);
    assert.equal(decodeDiscovery(Buffer.from('[]')).ok, false);
    assert.equal(decodeDiscovery(Buffer.from([0xff, 0xfe])).ok, false);
    const mutate = (m: (p: Record<string, unknown>) => void) => {
      const p = JSON.parse(w.p) as Record<string, unknown>;
      m(p);
      const ps = JSON.stringify(p);
      return rewrap({ p: ps, s: id.sign(discoverySignedInput('announce', ps)).toString('base64') });
    };
    // all of these are validly signed: only field validation can stop them
    assert.ok(decodeDiscovery(mutate(() => undefined)).ok);
    assert.equal(decodeDiscovery(mutate((p) => (p.kind = 'hello'))).ok, false);
    assert.equal(decodeDiscovery(mutate((p) => delete p.name)).ok, false);
    assert.equal(decodeDiscovery(mutate((p) => (p.extra = 1))).ok, false);
    assert.equal(decodeDiscovery(mutate((p) => (p.tcpPort = 0))).ok, false);
    assert.equal(decodeDiscovery(mutate((p) => (p.tcpPort = 65536))).ok, false);
    assert.equal(decodeDiscovery(mutate((p) => (p.tcpPort = 1.5))).ok, false);
    assert.equal(decodeDiscovery(mutate((p) => (p.tcpPort = '5000'))).ok, false);
    assert.equal(decodeDiscovery(mutate((p) => (p.ts = -1))).ok, false);
    assert.equal(decodeDiscovery(mutate((p) => (p.ts = 1.5))).ok, false);
    assert.equal(decodeDiscovery(mutate((p) => (p.ts = 2 ** 60))).ok, false);
    assert.equal(decodeDiscovery(mutate((p) => (p.name = ''))).ok, false);
    assert.equal(decodeDiscovery(mutate((p) => (p.name = cp(0x200b)))).ok, false);
    assert.equal(decodeDiscovery(mutate((p) => (p.host = 7))).ok, false);
    assert.equal(decodeDiscovery(mutate((p) => (p.qn = 'AAAA'))).ok, false);
    assert.equal(decodeDiscovery(mutate((p) => (p.pk = b64(Buffer.alloc(31))))).ok, false);
  });

  it('remote text is sanitized on receipt (bidi override, zero-width, control characters)', () => {
    const p = JSON.stringify({
      v: 1, kind: 'announce', id: id.deviceId, pk: b64(id.publicKey),
      name: cp(0x202e) + 'Sam' + cp(0x200b, 7) + 'Z', host: 'h', editor: 'e', os: 'linux', tcpPort: 5000, ts: 1,
    });
    const r = decodeDiscovery(rewrap({ p, s: id.sign(discoverySignedInput('announce', p)).toString('base64') }));
    assert.ok(r.ok && r.value.kind === 'announce');
    assert.equal(r.value.name, 'SamZ');
  });

  it('a lone surrogate in p is refused (so signed bytes equal received bytes)', () => {
    const raw = '{"p":"{\\"v\\":1,\\"kind\\":\\"bye\\",\\"x\\":\\"\\ud800\\"}","s":"AA=="}';
    assert.equal(decodeDiscovery(Buffer.from(raw)).ok, false);
  });

  it('worst-case 4-byte UTF-8 name, host and editor still fit in one datagram (<= 1200 B)', () => {
    const four = cp(0x1d538);
    const enc = encodeAnnounce(id, {
      name: four.repeat(32),
      host: four.repeat(64),
      editor: four.repeat(32),
      os: 'win32',
      tcpPort: 65535,
      ts: Number.MAX_SAFE_INTEGER,
      qn: randomBytes(16),
    });
    assert.ok(enc.length <= 1200, `announce is ${enc.length} bytes`);
    const r = decodeDiscovery(enc);
    assert.ok(r.ok && r.value.kind === 'announce');
    assert.equal([...r.value.name].length, 32);
    assert.equal([...r.value.host].length, 64);
  });

  it('worst case with characters that JSON must escape (quotes, backslashes) also fits', () => {
    const enc = encodeAnnounce(id, {
      name: '"'.repeat(32),
      host: '\\'.repeat(64),
      editor: '"'.repeat(32),
      os: 'darwin',
      tcpPort: 65535,
      ts: Number.MAX_SAFE_INTEGER,
      qn: randomBytes(16),
    });
    assert.ok(enc.length <= 1200, `announce is ${enc.length} bytes`);
    assert.ok(decodeDiscovery(enc).ok);
  });

  it('encode throws ProtocolError for bad local input and for packets over the limit', () => {
    assert.throws(() => encodeAnnounce(id, { ...fields, name: '' }), ProtocolError);
    assert.throws(() => encodeAnnounce(id, { ...fields, tcpPort: 0 }), ProtocolError);
    assert.throws(() => encodeAnnounce(id, { ...fields, ts: -1 }), ProtocolError);
    assert.throws(() => encodeAnnounce(id, { ...fields, qn: Buffer.alloc(3) }), ProtocolError);
    assert.throws(() => encodeBye(id, 1.5), ProtocolError);
    const tiny = withLimits({ discovery: { maxDatagramBytes: 100 } });
    assert.throws(() => encodeAnnounce(id, fields, tiny), ProtocolError);
  });

  it('decodeDiscovery never throws and never accepts random garbage', () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 1300 }), (bytes) => {
        const r = decodeDiscovery(bytes);
        assert.equal(r.ok, false);
      }),
      { numRuns: 1000 },
    );
    fc.assert(
      fc.property(fc.jsonValue(), (v) => {
        const r = decodeDiscovery(Buffer.from(JSON.stringify(v)));
        assert.equal(r.ok, false);
      }),
      { numRuns: 500 },
    );
  });

  it('single-byte mutation of a valid announce is never accepted as the same identity with different content', () => {
    const enc = encodeAnnounce(id, fields);
    const original = decodeDiscovery(enc);
    assert.ok(original.ok);
    for (let i = 0; i < enc.length; i++) {
      const m = Buffer.from(enc);
      m[i] = m[i]! ^ 0x01;
      const r = decodeDiscovery(m);
      if (r.ok) {
        // may survive only if it decodes to exactly the same packet (e.g. whitespace-insensitive spots)
        assert.deepEqual(r.value, original.value, `mutation at ${i} changed accepted content`);
      }
    }
  });
});
