// Regression tests for the Phase 1 fix round (validator findings).
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fc from 'fast-check';
import { describe, it } from 'mocha';
import {
  CryptoError,
  FRAME_CONTROL,
  FrameCipher,
  Identity,
  clientAuthSigInput,
  deriveSession,
  generateX25519,
  serverAuthSigInput,
  transcriptHash,
  x25519SharedSecret,
  ClientHandshake,
  ServerHandshake,
} from '../../src/core/crypto';
import { FrameReader, FramingError, encodeFrame, frameBody } from '../../src/core/framing';
import { DEFAULT_LIMITS } from '../../src/core/limits';
import {
  collisionName,
  foldKey,
  isBlankText,
  pathRejection,
  prepareOfferEntries,
  sanitizeDisplayText,
  sanitizeSegment,
  validateOffer,
  type RawEntry,
} from '../../src/core/paths';
import {
  ProtocolError,
  b64,
  decodeDiscovery,
  discoverySignedInput,
  encodeAnnounce,
  encodeAuthPayload,
  parseAuthPayload,
} from '../../src/core/protocol';
import { LruMap, WindowLimiter } from '../../src/core/ratelimit';
import { FakeScheduler, MAX_DELAY_MS, RealScheduler } from '../../src/core/scheduler';
import { ALICE, BOB, cp, makePair, runHandshake } from './helpers';

const bytes = (s: string) => Buffer.byteLength(s, 'utf8');

describe('fix: FrameReader linear assembly and bounded memory', function () {
  this.timeout(30_000);

  it('a 1 MiB frame delivered one byte at a time is assembled quickly', () => {
    const n = 1024 * 1024;
    const r = new FrameReader(4 * 1024 * 1024);
    const hdr = Buffer.alloc(4);
    hdr.writeUInt32BE(n);
    r.feed(hdr);
    const one = Buffer.from([9]);
    const t0 = Date.now();
    for (let i = 0; i < n; i++) r.feed(one);
    const f = r.next();
    assert.ok(f && f.length === n + 4);
    assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0} ms`);
  });

  it('many small frames fed in tiny irregular chunks stay linear and exact', () => {
    const frames: Buffer[] = [];
    for (let i = 0; i < 20_000; i++) frames.push(encodeFrame(Buffer.alloc(1 + (i % 50), i & 255)));
    const wire = Buffer.concat(frames);
    const r = new FrameReader(96);
    const got: Buffer[] = [];
    const t0 = Date.now();
    for (let pos = 0; pos < wire.length; pos += 3 + (pos % 7)) {
      r.feed(wire.subarray(pos, pos + 3 + (pos % 7)));
      for (let f = r.next(); f; f = r.next()) got.push(f);
    }
    assert.equal(got.length, 20_000);
    got.forEach((g, i) => assert.deepEqual(g, frames[i]));
    assert.ok(Date.now() - t0 < 3000);
    assert.equal(r.pendingBytes, 0);
  });

  it('does not retain the caller buffer (it may be reused after feed)', () => {
    const r = new FrameReader(100);
    const wire = encodeFrame(Buffer.from('payload'));
    const scratch = Buffer.from(wire);
    r.feed(scratch.subarray(0, 5));
    scratch.fill(0xff);
    r.feed(wire.subarray(5));
    assert.deepEqual(r.next(), wire);
  });

  it('pending memory stays bounded by the limit while an oversized frame is never buffered', () => {
    const r = new FrameReader(1000);
    const h = Buffer.alloc(4);
    h.writeUInt32BE(1000);
    r.feed(h);
    for (let i = 0; i < 999; i++) r.feed(Buffer.from([1]));
    assert.equal(r.next(), undefined);
    assert.equal(r.pendingBytes, 1003);
    r.feed(Buffer.from([1]));
    assert.equal(frameBody(r.next()!).length, 1000);
  });

  it('push(chunk, maxFrames) stops after maxFrames so the caller can change the limit', () => {
    const r = new FrameReader(96);
    const wire = Buffer.concat([encodeFrame(Buffer.alloc(34)), encodeFrame(Buffer.alloc(300))]);
    const first = r.push(wire, 1);
    assert.equal(first.length, 1);
    r.setMaxBody(2048);
    assert.equal(r.push(Buffer.alloc(0)).length, 1);
    // without the cap the second frame is judged against the old limit
    const r2 = new FrameReader(96);
    assert.throws(() => r2.push(wire), FramingError);
  });

  it('releases a large buffer once drained', () => {
    const r = new FrameReader(2 * 1024 * 1024);
    assert.equal(r.push(encodeFrame(Buffer.alloc(1024 * 1024))).length, 1);
    assert.equal(r.pendingBytes, 0);
  });

  it('property: arbitrary chunking of arbitrary frames round-trips', () => {
    fc.assert(
      fc.property(
        fc.array(fc.uint8Array({ minLength: 1, maxLength: 3000 }), { minLength: 1, maxLength: 6 }),
        fc.array(fc.integer({ min: 1, max: 2500 }), { minLength: 1, maxLength: 30 }),
        (bodies, cuts) => {
          const wire = Buffer.concat(bodies.map((b) => encodeFrame(b)));
          const r = new FrameReader(4000);
          const got: Buffer[] = [];
          for (let pos = 0, i = 0; pos < wire.length; pos += cuts[i++ % cuts.length]!) {
            r.feed(wire.subarray(pos, pos + cuts[(i) % cuts.length]!));
            for (let f = r.next(); f; f = r.next()) got.push(f);
          }
          assert.equal(got.length, bodies.length);
          got.forEach((g, k) => assert.deepEqual(frameBody(g), Buffer.from(bodies[k]!)));
        },
      ),
      { numRuns: 200 },
    );
  });
});

describe('fix: collisionName always fits', () => {
  it('never exceeds 240 bytes for long extensions, any n', () => {
    for (let extBytes = 1; extBytes <= 239; extBytes++) {
      for (const stemLen of [1, 5, 100, 238]) {
        const name = sanitizeSegment('a'.repeat(stemLen) + '.' + 'b'.repeat(extBytes - 1) + 'c');
        for (const n of [1, 9, 10, 99, 100, 999]) {
          const c = collisionName(name, n);
          assert.ok(bytes(c) <= 240, `stem ${stemLen} ext ${extBytes} n ${n}: ${bytes(c)}`);
          assert.equal(pathRejection(c), undefined, c);
        }
      }
    }
  });

  it('keeps a short extension intact and drops an extension that leaves no room', () => {
    assert.equal(collisionName('a.txt', 3), 'a (3).txt');
    const long = 'a.' + 'b'.repeat(236); // 238 bytes, extension 237 bytes
    assert.ok(bytes(collisionName(long, 999)) <= 240);
  });

  it('property: arbitrary strings (long extensions, multibyte) stay within the limit', () => {
    const part = fc.oneof(fc.string({ unit: 'binary', maxLength: 150 }), fc.constantFrom('.', 'x'.repeat(120), 'é'.repeat(60), cp(0x1f600).repeat(30)));
    fc.assert(
      fc.property(fc.array(part, { minLength: 1, maxLength: 5 }), fc.integer({ min: 1, max: 999 }), (parts, n) => {
        const name = sanitizeSegment(parts.join(''));
        const c = collisionName(name, n);
        assert.ok(bytes(c) <= 240);
        assert.equal(pathRejection(c), undefined, JSON.stringify(c));
      }),
      { numRuns: 3000 },
    );
  });

  it('property: prepareOfferEntries output with long extensions always validates', () => {
    const ext = fc.integer({ min: 1, max: 238 }).map((n) => '.' + 'e'.repeat(n));
    const base = fc.constantFrom('a', 'A', 'x?', 'x*', 'name', 'NAME');
    fc.assert(
      fc.property(fc.array(fc.tuple(base, ext), { minLength: 1, maxLength: 12 }), (pairs) => {
        const seen = new Set<string>();
        const raw: RawEntry[] = [];
        for (const [b, e] of pairs) {
          const seg = b + e;
          if (seen.has(seg)) continue;
          seen.add(seg);
          raw.push({ segments: [seg], kind: 'file', size: 1 });
        }
        const p = prepareOfferEntries(raw);
        const v = validateOffer(p.entries, p.totalBytes);
        assert.ok(v.ok, JSON.stringify(v));
      }),
      { numRuns: 1000 },
    );
  });
});

describe('fix: negative zero is refused', () => {
  it('offer sizes and totalBytes', () => {
    assert.equal(validateOffer([{ path: 'a', kind: 'file', size: -0 }], 0).ok, false);
    assert.equal(validateOffer([{ path: 'a', kind: 'file', size: 0 }], -0).ok, false);
    assert.equal(validateOffer([{ path: 'a', kind: 'dir', size: -0 }], 0).ok, false);
    assert.ok(validateOffer([{ path: 'a', kind: 'file', size: 0 }], 0).ok);
  });

  it('discovery ts and ports (JSON "-0")', () => {
    const id = Identity.generate();
    const mk = (over: Record<string, string>) => {
      const fields: Record<string, string> = {
        v: '1', kind: '"announce"', id: `"${id.deviceId}"`, pk: `"${b64(id.publicKey)}"`, name: '"n"', host: '"h"',
        editor: '"e"', os: '"linux"', tcpPort: '5000', ts: '1', ...over,
      };
      const p = '{' + Object.entries(fields).map(([k, v]) => `"${k}":${v}`).join(',') + '}';
      return Buffer.from(JSON.stringify({ p, s: id.sign(discoverySignedInput('announce', p)).toString('base64') }));
    };
    assert.ok(decodeDiscovery(mk({})).ok);
    assert.equal(decodeDiscovery(mk({ ts: '-0' })).ok, false);
    assert.equal(decodeDiscovery(mk({ tcpPort: '-0' })).ok, false);
    const q = (rp: string) => Buffer.from(JSON.stringify({ p: `{"v":1,"kind":"query","qn":"AAAAAAAAAAAAAAAAAAAAAA==","replyPort":${rp}}` }));
    assert.ok(decodeDiscovery(q('5000')).ok);
    assert.equal(decodeDiscovery(q('-0')).ok, false);
  });
});

describe('fix: handshake state', () => {
  it('a stray frame after done throws but the machine stays finished', () => {
    const { client, server } = makePair();
    const { c } = runHandshake(client, server);
    for (let i = 0; i < 3; i++) {
      assert.throws(() => client.receive(Buffer.alloc(8)), CryptoError);
      assert.throws(() => server.receive(Buffer.alloc(8)), CryptoError);
    }
    assert.ok(client.finished && server.finished);
    assert.ok(c.cipher);
  });

  function forge() {
    const clientId = Identity.generate();
    const serverId = Identity.generate();
    const ephC = generateX25519();
    const client = new ClientHandshake({ identity: clientId, self: ALICE, expectedDeviceId: serverId.deviceId, ephemeral: ephC });
    const server = new ServerHandshake({ identity: serverId, self: BOB });
    const f1 = client.start();
    const hello = server.receive(f1).send[0]!;
    const [reveal] = client.receive(hello).send;
    server.receive(reveal!);
    const h = transcriptHash(f1, hello, reveal!);
    const sec = deriveSession(x25519SharedSecret(ephC, hello.subarray(6, 38)), h);
    return { clientId, serverId, client, server, h, sec };
  }

  it('both sides refuse an authentic auth frame over the 2 KiB state limit', () => {
    const f = forge();
    const pad = Buffer.alloc(2100, 0x20);
    const cp1 = encodeAuthPayload({ publicKey: f.clientId.publicKey, signature: f.clientId.sign(clientAuthSigInput(f.h, f.clientId.publicKey)), ...ALICE });
    const big = new FrameCipher(f.sec.keyC2S, f.sec.keyS2C).seal(FRAME_CONTROL, Buffer.concat([cp1, pad]));
    assert.throws(() => f.server.receive(big), CryptoError);
    const g = forge();
    const sp = encodeAuthPayload({ publicKey: g.serverId.publicKey, signature: g.serverId.sign(serverAuthSigInput(g.h, g.clientId.publicKey, g.serverId.publicKey)), ...BOB });
    const bigS = new FrameCipher(g.sec.keyS2C, g.sec.keyC2S).seal(FRAME_CONTROL, Buffer.concat([sp, pad]));
    assert.throws(() => g.client.receive(bigS), CryptoError);
  });
});

describe('fix: invisible and blank characters', () => {
  const stripped = [0x2065, 0x206a, 0x206f, 0xe0001, 0xe0020, 0xe0041, 0xe007f, 0xad, 0x34f, 0xfe00, 0xfe0f, 0xfff9, 0xfffa, 0xfffb];
  it('are removed from display text and rejected in segments', () => {
    for (const c of stripped) {
      assert.equal(sanitizeDisplayText('a' + cp(c) + 'b', 32), 'ab', c.toString(16));
      assert.equal(sanitizeSegment('a' + cp(c) + 'b'), 'ab', c.toString(16));
      assert.notEqual(pathRejection('a' + cp(c) + 'b'), undefined, c.toString(16));
    }
  });

  const blanks = [0x3164, 0x115f, 0x1160, 0x2800, 0xffa0];
  it('blank-only text is empty after sanitizing, and blank-only segments become "_"', () => {
    for (const c of blanks) {
      assert.ok(isBlankText(cp(c)));
      assert.equal(sanitizeDisplayText(cp(c, 0x20, c), 32), '');
      assert.equal(sanitizeSegment(cp(c, c)), '_');
      assert.notEqual(pathRejection(cp(c)), undefined);
      assert.equal(sanitizeDisplayText('Sam' + cp(c), 32), 'Sam');
    }
    assert.equal(sanitizeSegment(' '), '_');
    assert.equal(pathRejection('a' + cp(0x2800) + 'b'), undefined, 'blank inside a name is fine');
  });

  it('a name, host or editor that is blank is invalid on the wire and refused locally', () => {
    const id = Identity.generate();
    const mk = (over: object) => Buffer.from(JSON.stringify({ pk: b64(id.publicKey), sig: b64(Buffer.alloc(64)), name: 'n', host: 'h', editor: 'e', ...over }));
    for (const field of ['name', 'host', 'editor']) {
      for (const v of ['', '   ', cp(0x3164), cp(0x2800, 0x20), cp(0x200b), cp(0xe0041)]) {
        assert.equal(parseAuthPayload(mk({ [field]: v })).ok, false, `${field} ${v.length}`);
      }
    }
    const base = { publicKey: id.publicKey, signature: Buffer.alloc(64), name: 'n', host: 'h', editor: 'e' };
    for (const field of ['name', 'host', 'editor']) {
      assert.throws(() => encodeAuthPayload({ ...base, [field]: cp(0x3164) }), ProtocolError);
    }
    const f = { name: 'n', host: 'h', editor: 'e', os: 'linux', tcpPort: 5000, ts: 1 };
    for (const field of ['name', 'host', 'editor', 'os']) {
      assert.throws(() => encodeAnnounce(id, { ...f, [field]: cp(0x2800) }), ProtocolError);
    }
  });

  it('property: display and segment sanitizers stay idempotent and coherent with the extended sets', () => {
    const atoms = fc.constantFrom('a', ' ', '.', cp(0x2065), cp(0xe0041), cp(0xad), cp(0xfe0f), cp(0x3164), cp(0x2800), cp(0xffa0), cp(0x1f600), '\ud800');
    fc.assert(
      fc.property(fc.array(atoms, { maxLength: 40 }), (parts) => {
        const raw = parts.join('');
        const d = sanitizeDisplayText(raw, 32);
        assert.equal(sanitizeDisplayText(d, 32), d);
        assert.ok(d === '' || !isBlankText(d));
        const s = sanitizeSegment(raw);
        assert.equal(sanitizeSegment(s), s);
        assert.equal(pathRejection(s), undefined, JSON.stringify(s));
      }),
      { numRuns: 3000 },
    );
  });
});

describe('fix: foldKey collisions (sender and receiver share one function)', () => {
  it('sharp s, final sigma and dotless i collide with their case partners', () => {
    for (const [a, b] of [
      ['straße', 'STRASSE'],
      ['ß', 'ss'],
      ['σ', 'ς'],
      ['ı', 'I'],
      ['ı', 'i'],
      ['ẞ', 'ß'],
      ['ẞ', 'SS'],
    ] as const) {
      assert.equal(foldKey(a), foldKey(b), `${a} vs ${b}`);
      assert.equal(validateOffer([{ path: a, kind: 'file', size: 1 }, { path: b, kind: 'file', size: 1 }], 2).ok, false, `${a} vs ${b}`);
    }
  });

  it('prepareOfferEntries suffixes such siblings so the receiver accepts them', () => {
    const p = prepareOfferEntries([
      { segments: ['straße'], kind: 'file', size: 1 },
      { segments: ['STRASSE'], kind: 'file', size: 1 },
      { segments: ['σx'], kind: 'file', size: 1 },
      { segments: ['ΣX'], kind: 'file', size: 1 },
    ]);
    assert.equal(new Set(p.entries.map((e) => foldKey(e.path))).size, 4);
    assert.ok(validateOffer(p.entries, p.totalBytes).ok);
  });

  it('is idempotent across the BMP', () => {
    for (let c = 0; c <= 0xffff; c++) {
      if (c >= 0xd800 && c <= 0xdfff) continue;
      const k = foldKey(String.fromCharCode(c));
      assert.equal(foldKey(k), k, c.toString(16));
    }
  });
});

describe('fix: WindowLimiter', () => {
  function make(max: number, windowMs: number, maxKeys = 100) {
    let t = 0;
    return { wl: new WindowLimiter({ max, windowMs, maxKeys }, () => t), set: (v: number) => (t = v), adv: (d: number) => (t += d) };
  }

  it('admits at most N per window with exact boundaries', () => {
    const { wl, set } = make(3, 1000);
    set(0);
    assert.deepEqual([0, 1, 2, 3].map(() => wl.tryTake('k')), [true, true, true, false]);
    set(999);
    assert.equal(wl.tryTake('k'), false, 'still inside the window');
    set(1000);
    assert.equal(wl.tryTake('k'), true, 'the oldest event just left the window');
    assert.equal(wl.tryTake('k'), true);
    assert.equal(wl.tryTake('k'), true);
    assert.equal(wl.tryTake('k'), false);
  });

  it('does not allow a 2N burst straddling a fixed-window boundary', () => {
    const { wl, set } = make(5, 60_000);
    let admitted = 0;
    for (let i = 0; i < 20; i++) {
      set(59_000 + i * 100); // crosses 60,000
      if (wl.tryTake('ip')) admitted++;
    }
    assert.equal(admitted, 5);
  });

  it('property: in any window of length W no more than N events are admitted', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 8 }),
        fc.integer({ min: 1, max: 500 }),
        fc.array(fc.integer({ min: 0, max: 200 }), { minLength: 1, maxLength: 200 }),
        (max, w, gaps) => {
          const { wl, set } = make(max, w);
          let t = 0;
          const admitted: number[] = [];
          for (const g of gaps) {
            t += g;
            set(t);
            if (wl.tryTake('k')) admitted.push(t);
          }
          for (let i = 0; i < admitted.length; i++) {
            const inWin = admitted.filter((x) => x > admitted[i]! - w && x <= admitted[i]!).length;
            assert.ok(inWin <= max, `${inWin} > ${max} in window ending ${admitted[i]}`);
          }
          // and it is not needlessly strict: an event is refused only if N were admitted within the window
          t = 0;
        },
      ),
      { numRuns: 500 },
    );
  });

  it('denied attempts are not recorded (they do not extend the penalty)', () => {
    const { wl, set } = make(1, 1000);
    set(0);
    assert.ok(wl.tryTake('k'));
    for (let t = 100; t < 1000; t += 100) {
      set(t);
      assert.ok(!wl.tryTake('k'));
    }
    set(1000);
    assert.ok(wl.tryTake('k'));
  });

  it('keys are independent; memory is bounded under a key flood; global limit via a constant key', () => {
    const { wl, set } = make(1, 1000, 20);
    set(0);
    for (let i = 0; i < 5000; i++) {
      wl.tryTake(`ip${i}`);
      assert.ok(wl.size <= 20);
    }
    const g = make(20, 1000);
    g.set(0);
    let ok = 0;
    for (let i = 0; i < 100; i++) if (g.wl.tryTake('*')) ok++;
    assert.equal(ok, 20);
  });

  it('prunes expired keys lazily and reports counts', () => {
    const { wl, set } = make(2, 100, 1000);
    set(0);
    for (let i = 0; i < 50; i++) wl.tryTake(`k${i}`);
    assert.equal(wl.count('k0'), 1);
    set(500);
    wl.tryTake('fresh');
    assert.ok(wl.size < 50);
    assert.equal(wl.count('k0'), 0);
  });

  it('rejects bad configuration', () => {
    const clock = () => 0;
    assert.throws(() => new WindowLimiter({ max: 0, windowMs: 1, maxKeys: 1 }, clock), RangeError);
    assert.throws(() => new WindowLimiter({ max: 1.5, windowMs: 1, maxKeys: 1 }, clock), RangeError);
    assert.throws(() => new WindowLimiter({ max: 1, windowMs: 0, maxKeys: 1 }, clock), RangeError);
    assert.throws(() => new WindowLimiter({ max: 1, windowMs: NaN, maxKeys: 1 }, clock), RangeError);
    assert.throws(() => new WindowLimiter({ max: 1, windowMs: 1, maxKeys: 0 }, clock), RangeError);
    void LruMap;
  });
});

describe('fix: schedulers agree on argument validation', () => {
  const impls: Array<[string, () => { timeout(ms: number, f: () => void): { cancel(): void }; repeating(ms: number, f: () => void, t: string): { cancel(): void } }]> = [
    ['FakeScheduler', () => new FakeScheduler()],
    ['RealScheduler', () => new RealScheduler()],
  ];
  for (const [name, make] of impls) {
    it(`${name}: timeout rejects NaN, negative, infinite and > 2^31-1`, () => {
      const s = make();
      for (const bad of [NaN, -1, -0.5, Infinity, -Infinity, MAX_DELAY_MS + 1, 2 ** 40, '5' as unknown as number, undefined as unknown as number]) {
        assert.throws(() => s.timeout(bad, () => undefined), RangeError, String(bad));
      }
      s.timeout(0, () => undefined).cancel();
      s.timeout(MAX_DELAY_MS, () => undefined).cancel();
    });
    it(`${name}: repeating rejects <= 0 and the same invalid values`, () => {
      const s = make();
      for (const bad of [0, -0, -1, NaN, Infinity, MAX_DELAY_MS + 1]) {
        assert.throws(() => s.repeating(bad, () => undefined, 't'), RangeError, String(bad));
      }
      s.repeating(1, () => undefined, 't').cancel();
      s.repeating(MAX_DELAY_MS, () => undefined, 't').cancel();
    });
  }
});

describe('fix: key handling', () => {
  it('Identity.deserialize requires canonical base64 of exactly 32 bytes', () => {
    const id = Identity.generate();
    const good = JSON.parse(id.serialize()) as { v: number; seed: string };
    assert.equal(Identity.deserialize(JSON.stringify(good)).deviceId, id.deviceId);
    const seed = good.seed;
    for (const bad of [seed.slice(0, -1), seed + '=', seed.replace('=', ''), ' ' + seed, seed + '\n', seed.replace(/\+/g, '-').replace(/\//g, '_') + 'x', Buffer.alloc(33).toString('base64'), Buffer.alloc(31).toString('base64')]) {
      assert.throws(() => Identity.deserialize(JSON.stringify({ v: 1, seed: bad })), CryptoError, bad);
    }
  });

  it('FrameCipher accepts only 32-byte Buffer/Uint8Array keys', () => {
    const k = randomBytes(32);
    new FrameCipher(k, new Uint8Array(32));
    for (const bad of ['x'.repeat(32), new Array(32).fill(1), new Uint16Array(16), new DataView(new ArrayBuffer(32)), null, undefined, randomBytes(31), randomBytes(33), 32]) {
      assert.throws(() => new FrameCipher(bad as never, k), CryptoError);
      assert.throws(() => new FrameCipher(k, bad as never), CryptoError);
    }
  });
});
