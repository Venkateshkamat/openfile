// Phase 1 validation (adversarial): handshake state machines, FrameCipher, key handling.
// Tests prefixed [BUG] demonstrate a defect and are expected to FAIL until it is fixed.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, it } from 'mocha';
import {
  ClientHandshake,
  CryptoError,
  FRAME_CONTROL,
  FRAME_DATA,
  FRAME_KEEPALIVE,
  FrameCipher,
  Identity,
  ServerHandshake,
  aesGcmSeal,
  clientAuthSigInput,
  commitDigest,
  deriveSession,
  formatSas,
  frameNonce,
  generateX25519,
  serverAuthSigInput,
  transcriptHash,
  x25519SharedSecret,
} from '../../../src/core/crypto';
import { encodeFrame } from '../../../src/core/framing';
import { DEFAULT_LIMITS } from '../../../src/core/limits';
import { encodeAuthPayload } from '../../../src/core/protocol';
import { ALICE, BOB, hex, makePair, runHandshake } from '../helpers';

function code(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof CryptoError, `expected CryptoError, got ${e instanceof Error ? e.constructor.name + ': ' + e.message : String(e)}`);
    return e.code;
  }
  return 'NO-THROW';
}

/** Client at the point where it has sent reveal+auth, with a test-known ephemeral so we can forge frames. */
function forge() {
  const clientId = Identity.generate();
  const serverId = Identity.generate();
  const ephC = generateX25519();
  const client = new ClientHandshake({ identity: clientId, self: ALICE, expectedDeviceId: serverId.deviceId, ephemeral: ephC });
  const server = new ServerHandshake({ identity: serverId, self: BOB });
  const f1 = client.start();
  const hello = server.receive(f1).send[0]!;
  const [reveal, auth] = client.receive(hello).send;
  const h = transcriptHash(f1, hello, reveal!);
  const sec = deriveSession(x25519SharedSecret(ephC, hello.subarray(6, 38)), h);
  return {
    clientId,
    serverId,
    client,
    server,
    hello,
    reveal: reveal!,
    auth: auth!,
    h,
    asClient: () => new FrameCipher(sec.keyC2S, sec.keyS2C),
    asServer: () => new FrameCipher(sec.keyS2C, sec.keyC2S),
  };
}

describe('p1 validation: handshake state machine misuse', () => {
  it('[BUG][minor] a completed handshake stays "finished" when a stray extra frame is handed to receive()', () => {
    const { client, server } = makePair();
    runHandshake(client, server);
    assert.equal(code(() => client.receive(Buffer.alloc(10))), 'state');
    assert.equal(code(() => server.receive(Buffer.alloc(10))), 'state');
    assert.equal(client.finished, true, 'client flipped from done to failed');
    assert.equal(server.finished, true, 'server flipped from done to failed');
  });

  it('[BUG][minor] the server refuses an authentic client auth frame larger than the 2 KiB state limit', () => {
    // The FrameReader enforces 2 KiB, but the handshake is the component that knows the state; a caller
    // that hands it a bigger (authentic, whitespace-padded) auth frame gets it processed.
    const f = forge();
    f.server.receive(f.reveal);
    const payload = encodeAuthPayload({
      publicKey: f.clientId.publicKey,
      signature: f.clientId.sign(clientAuthSigInput(f.h, f.clientId.publicKey)),
      ...ALICE,
    });
    const padded = Buffer.concat([payload, Buffer.alloc(2100, 0x20)]);
    const frame = f.asClient().seal(FRAME_CONTROL, padded);
    assert.ok(frame.length - 4 > DEFAULT_LIMITS.frame.authBody);
    assert.notEqual(code(() => f.server.receive(frame)), 'NO-THROW', 'auth frame of ' + (frame.length - 4) + ' bytes accepted');
  });

  it('[BUG][minor] the client refuses an authentic server auth frame larger than the 2 KiB state limit', () => {
    const f = forge();
    const payload = encodeAuthPayload({
      publicKey: f.serverId.publicKey,
      signature: f.serverId.sign(serverAuthSigInput(f.h, f.clientId.publicKey, f.serverId.publicKey)),
      ...BOB,
    });
    const frame = f.asServer().seal(FRAME_CONTROL, Buffer.concat([payload, Buffer.alloc(2100, 0x20)]));
    assert.notEqual(code(() => f.client.receive(frame)), 'NO-THROW');
  });

  it('frames out of order or duplicated are refused and kill the machine', () => {
    // reveal before commit
    {
      const f = forge();
      const fresh = new ServerHandshake({ identity: f.serverId, self: BOB });
      assert.equal(code(() => fresh.receive(f.reveal)), 'handshake-frame');
      assert.equal(code(() => fresh.receive(f.reveal)), 'state');
    }
    // commit twice
    {
      const p = makePair();
      const f1 = p.client.start();
      p.server.receive(f1);
      assert.equal(code(() => p.server.receive(f1)), 'handshake-frame');
    }
    // client auth before reveal
    {
      const f = forge();
      const fresh = new ServerHandshake({ identity: f.serverId, self: BOB });
      fresh.receive(encodeFrame(Buffer.concat([Buffer.from([1, 1]), Buffer.alloc(32)])));
      assert.equal(code(() => fresh.receive(f.auth)), 'handshake-frame');
    }
    // hello delivered to the client twice
    {
      const p = makePair();
      const hello = p.server.receive(p.client.start()).send[0]!;
      p.client.receive(hello);
      assert.equal(code(() => p.client.receive(hello)), 'frame', 'second hello is parsed as an encrypted frame and fails');
    }
    // server auth delivered twice
    {
      const p = makePair();
      const f1 = p.client.start();
      const hello = p.server.receive(f1).send[0]!;
      const [reveal, auth] = p.client.receive(hello).send;
      p.server.receive(reveal!);
      const sauth = p.server.receive(auth!).send[0]!;
      p.client.receive(sauth);
      assert.equal(code(() => p.client.receive(sauth)), 'state');
    }
  });

  it('start() is single-shot and receive() before start() is refused', () => {
    const c = makePair().client;
    assert.equal(code(() => c.receive(Buffer.alloc(70))), 'state');
    const d = makePair().client;
    d.start();
    assert.equal(code(() => d.start()), 'state');
  });

  it('non-buffer garbage given to receive() surfaces as CryptoError, never TypeError/RangeError', () => {
    const junk: unknown[] = [undefined, null, 'string', 42, {}, [], { length: 70 }, new Uint8Array(0), new Uint8Array(70), Buffer.alloc(70, 0xff)];
    for (const j of junk) {
      const p = makePair();
      assert.notEqual(code(() => p.server.receive(j as Uint8Array)), 'NO-THROW');
      const q = makePair();
      q.client.start();
      assert.notEqual(code(() => q.client.receive(j as Uint8Array)), 'NO-THROW');
    }
  });

  it('a bad expectedDeviceId (undefined, uppercase, wrong length) fails closed with a CryptoError', () => {
    for (const bad of [undefined as unknown as string, 'ABCDEF', '', 'x'.repeat(100)]) {
      const clientId = Identity.generate();
      const serverId = Identity.generate();
      const client = new ClientHandshake({ identity: clientId, self: ALICE, expectedDeviceId: bad });
      const server = new ServerHandshake({ identity: serverId, self: BOB });
      assert.notEqual(code(() => runHandshake(client, server)), 'NO-THROW');
    }
    const serverId = Identity.generate();
    const upper = serverId.deviceId.toUpperCase();
    const client = new ClientHandshake({ identity: Identity.generate(), self: ALICE, expectedDeviceId: upper });
    assert.equal(code(() => runHandshake(client, new ServerHandshake({ identity: serverId, self: BOB }))), 'identity-mismatch');
  });
});

describe('p1 validation: in-transit tampering of the handshake transcript', function () {
  this.timeout(60_000);

  /** Flip one byte of frame `which` (0 commit, 1 hello, 2 reveal, 3 client auth, 4 server auth) and run to the end. */
  function attempt(which: number, pos: number): 'rejected' | 'completed' {
    const { client, server } = makePair();
    const flip = (n: number, f: Buffer): Buffer => {
      if (n !== which) return f;
      const c = Buffer.from(f);
      c[pos] = c[pos]! ^ 0x01;
      return c;
    };
    try {
      const f1 = flip(0, client.start());
      const hello = flip(1, server.receive(f1).send[0]!);
      const [reveal, auth] = client.receive(hello).send;
      server.receive(flip(2, reveal!));
      const sauth = server.receive(flip(3, auth!)).send[0]!;
      client.receive(flip(4, sauth));
      return 'completed';
    } catch (e) {
      assert.ok(e instanceof CryptoError, String(e));
      return 'rejected';
    }
  }

  it('flipping any single bit of any handshake frame (commit, hello, reveal, both auth frames) makes the handshake fail', () => {
    const sizes = [38, 70, 70];
    for (let which = 0; which < 3; which++) {
      for (let pos = 0; pos < sizes[which]!; pos++) assert.equal(attempt(which, pos), 'rejected', `frame ${which} byte ${pos}`);
    }
    for (let pos = 0; pos < 4 + 1 + 150; pos += 3) {
      assert.equal(attempt(3, pos), 'rejected', `client auth byte ${pos}`);
      assert.equal(attempt(4, pos), 'rejected', `server auth byte ${pos}`);
    }
  });

  it('a recorded client flight (commit, reveal, auth) replayed to a fresh server never completes', () => {
    const a = makePair();
    const f1 = a.client.start();
    const hello = a.server.receive(f1).send[0]!;
    const [reveal, auth] = a.client.receive(hello).send;
    const fresh = new ServerHandshake({ identity: a.serverId, self: BOB });
    fresh.receive(f1);
    fresh.receive(reveal!); // commit/reveal are self-consistent, so this step passes
    assert.equal(code(() => fresh.receive(auth!)), 'frame', 'new server nonce => new H => new keys => old auth cannot decrypt');
    assert.equal(fresh.finished, false);
  });

  it('a relay that substitutes the server hello (own ephemeral and nonce) is detected when the client finishes', () => {
    const alice = Identity.generate();
    const bob = Identity.generate();
    const client = new ClientHandshake({ identity: alice, self: ALICE, expectedDeviceId: bob.deviceId });
    const server = new ServerHandshake({ identity: bob, self: BOB });
    const f1 = client.start();
    const realHello = server.receive(f1).send[0]!;
    const evil = generateX25519();
    const fakeHello = encodeFrame(Buffer.concat([Buffer.from([2, 1]), evil.publicKey, randomBytes(32)]));
    const [reveal, auth] = client.receive(fakeHello).send;
    // Bob never sees the fake hello; he sees the reveal consistent with the commit, but H differs.
    server.receive(reveal!);
    assert.equal(code(() => server.receive(auth!)), 'frame');
    void realHello;
  });

  it('zero-shared-secret: every small-order X25519 public key is refused on both sides (any encoding)', () => {
    const low = [
      '00'.repeat(32),
      '01' + '00'.repeat(31),
      'e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800',
      '5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157',
      'ec' + 'ff'.repeat(30) + '7f',
      'ed' + 'ff'.repeat(30) + '7f',
      'ee' + 'ff'.repeat(30) + '7f',
    ];
    const variants = [...low, ...low.map((h) => h.slice(0, 62) + (parseInt(h.slice(62), 16) | 0x80).toString(16).padStart(2, '0'))];
    for (const h of variants) {
      const point = hex(h);
      // server side: client commits to the small-order key and reveals it
      const s = new ServerHandshake({ identity: Identity.generate(), self: BOB });
      const nonce = Buffer.alloc(32, 9);
      s.receive(encodeFrame(Buffer.concat([Buffer.from([1, 1]), commitDigest(point, nonce)])));
      const sc = code(() => s.receive(encodeFrame(Buffer.concat([Buffer.from([3, 1]), point, nonce]))));
      assert.ok(sc === 'zero-shared-secret' || sc === 'bad-peer-key', `${h}: server -> ${sc}`);
      assert.equal(s.sas, undefined);
      // client side: server hello carries the small-order key
      const c = new ClientHandshake({ identity: Identity.generate(), self: ALICE, expectedDeviceId: 'a'.repeat(32) });
      c.start();
      const cc = code(() => c.receive(encodeFrame(Buffer.concat([Buffer.from([2, 1]), point, nonce]))));
      assert.ok(cc === 'zero-shared-secret' || cc === 'bad-peer-key', `${h}: client -> ${cc}`);
      assert.equal(c.sas, undefined);
    }
  });

  it('SAS: always six digits (leading zeros kept), formats as "ddd ddd", and does not depend on either identity key', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 3000; i++) {
      const { sas } = deriveSession(randomBytes(32), randomBytes(32));
      assert.match(sas, /^\d{6}$/);
      assert.match(formatSas(sas), /^\d{3} \d{3}$/);
      seen.add(sas[0]!);
    }
    assert.ok(seen.has('0'), 'codes starting with 0 occur and keep their padding');
    assert.equal(seen.size, 10, 'first digit roughly uniform');
  });

  it('keys: c2s != s2c, both derive from (ss, H) and change when either changes', () => {
    const ss = randomBytes(32);
    const h = randomBytes(32);
    const a = deriveSession(ss, h);
    assert.notDeepEqual(a.keyC2S, a.keyS2C);
    const h2 = Buffer.from(h);
    h2[0]! ^= 1;
    const b = deriveSession(ss, h2);
    assert.notDeepEqual(a.keyC2S, b.keyC2S);
    assert.notDeepEqual(a.keyS2C, b.keyS2C);
    const ss2 = Buffer.from(ss);
    ss2[31]! ^= 1;
    assert.notDeepEqual(a.keyC2S, deriveSession(ss2, h).keyC2S);
  });
});

describe('p1 validation: FrameCipher', () => {
  const pair = (opts: ConstructorParameters<typeof FrameCipher>[2] = {}) => {
    const k1 = randomBytes(32);
    const k2 = randomBytes(32);
    return { a: new FrameCipher(k1, k2, opts), b: new FrameCipher(k2, k1, opts), k1, k2 };
  };

  it('after ANY failed open the cipher is dead in both directions and the counters do not move', () => {
    const { a, b } = pair();
    const good0 = a.seal(FRAME_CONTROL, Buffer.from('0'));
    const bad = Buffer.from(good0);
    bad[bad.length - 1]! ^= 1;
    assert.equal(code(() => b.open(bad)), 'frame');
    assert.equal(b.received, 0n);
    assert.equal(code(() => b.open(good0)), 'frame', 'even the genuine frame is refused now');
    assert.equal(code(() => b.seal(FRAME_CONTROL, Buffer.from('x'))), 'frame', 'and it will not send either');
    assert.equal(b.sent, 0n);
  });

  it('every frame in a long stream uses a distinct nonce: identical plaintexts never yield identical frames', () => {
    const { a } = pair();
    const seen = new Set<string>();
    for (let i = 0; i < 2000; i++) seen.add(a.seal(FRAME_KEEPALIVE).toString('hex'));
    assert.equal(seen.size, 2000);
    assert.equal(a.sent, 2000n);
  });

  it('data payload boundary: 65,536 accepted, 65,537 refused on seal AND on open; control boundary at 4 MiB - 17', () => {
    const { a, b, k1 } = pair();
    assert.equal(b.open(a.seal(FRAME_DATA, Buffer.alloc(65536))).payload.length, 65536);
    assert.equal(code(() => a.seal(FRAME_DATA, Buffer.alloc(65537))), 'frame');
    const plain = Buffer.concat([Buffer.from([FRAME_DATA]), Buffer.alloc(65537)]);
    const header = Buffer.alloc(4);
    header.writeUInt32BE(plain.length + 16);
    const forged = Buffer.concat([header, aesGcmSeal(k1, frameNonce(1n), header, plain)]);
    assert.equal(code(() => b.open(forged)), 'frame');
    const x = pair();
    const maxControl = 4 * 1024 * 1024 - 17;
    assert.equal(x.b.open(x.a.seal(FRAME_CONTROL, Buffer.alloc(maxControl, 0x61))).payload.length, maxControl);
    assert.equal(code(() => x.a.seal(FRAME_CONTROL, Buffer.alloc(maxControl + 1))), 'frame');
  });

  it('open() on garbage types and sizes is always a CryptoError', () => {
    const { b } = pair();
    const garbage: unknown[] = [undefined, null, 'abc', 5, {}, [], new Uint8Array(3), Buffer.alloc(20), Buffer.alloc(4 + 17, 0), Buffer.alloc(100, 0xff)];
    for (const g of garbage) {
      const c = pair().b;
      assert.equal(code(() => c.open(g as Uint8Array)), 'frame');
    }
    void b;
  });

  it('frames cut from the middle of a larger buffer (non-zero byteOffset views) open correctly', () => {
    const { a, b } = pair();
    const f = a.seal(FRAME_CONTROL, Buffer.from('offset test'));
    const big = Buffer.concat([Buffer.alloc(13, 0xee), f, Buffer.alloc(9, 0xdd)]);
    const view = big.subarray(13, 13 + f.length);
    assert.notEqual(view.byteOffset, 0);
    assert.equal(b.open(view).payload.toString(), 'offset test');
  });

  it('a frame whose header length disagrees with the buffer is refused even if the AAD would verify the claimed length', () => {
    const { a, b } = pair();
    const f = a.seal(FRAME_CONTROL, Buffer.from('trailing bytes'));
    assert.equal(code(() => b.open(Buffer.concat([f, Buffer.alloc(16)]))), 'frame');
  });

  it('constructor rejects wrong key lengths', () => {
    assert.throws(() => new FrameCipher(Buffer.alloc(16), Buffer.alloc(32)), CryptoError);
    assert.throws(() => new FrameCipher(Buffer.alloc(32), Buffer.alloc(0)), CryptoError);
  });

  it('interleaved bidirectional traffic keeps independent counters', () => {
    const { a, b } = pair();
    for (let i = 0; i < 50; i++) {
      assert.equal(b.open(a.seal(FRAME_CONTROL, Buffer.from(`a${i}`))).payload.toString(), `a${i}`);
      if (i % 3 === 0) assert.equal(a.open(b.seal(FRAME_DATA, Buffer.from(`b${i}`))).payload.toString(), `b${i}`);
    }
    assert.equal(a.sent, 50n);
    assert.equal(b.received, 50n);
    assert.equal(b.sent, 17n);
    assert.equal(a.received, 17n);
  });
});

describe('p1 validation: Identity / keys', () => {
  it('deserialize accepts only canonical v1 records for 32-byte seeds', () => {
    const id = Identity.generate();
    const good = id.serialize();
    assert.equal(Identity.deserialize(good).deviceId, id.deviceId);
    const seed = id.exportSeed().toString('base64');
    for (const bad of [
      '',
      'null',
      '[]',
      '"x"',
      '{}',
      '{"v":2,"seed":"' + seed + '"}',
      '{"v":"1","seed":"' + seed + '"}',
      '{"v":1}',
      '{"v":1,"seed":5}',
      '{"v":1,"seed":""}',
      '{"v":1,"seed":"' + Buffer.alloc(31).toString('base64') + '"}',
      '{"v":1,"seed":"' + Buffer.alloc(33).toString('base64') + '"}',
      '{"v":1,"seed":"not base64!"}',
    ]) {
      assert.throws(() => Identity.deserialize(bad), (e) => e instanceof CryptoError && e.code === 'bad-key-store', bad);
    }
  });

  it('Identity.fromSeed copies its input and exportSeed returns a copy', () => {
    const seed = randomBytes(32);
    const id = Identity.fromSeed(seed);
    const before = id.deviceId;
    seed.fill(0);
    assert.equal(id.deviceId, before);
    const s1 = id.exportSeed();
    s1.fill(0);
    assert.equal(Identity.fromSeed(id.exportSeed()).deviceId, before);
    assert.throws(() => Identity.fromSeed(Buffer.alloc(31)), CryptoError);
  });

  it('serialized key material is never printed by toString / JSON / inspect of an Identity', () => {
    const id = Identity.generate();
    const seedB64 = id.exportSeed().toString('base64');
    const seedHex = id.exportSeed().toString('hex');
    const dumps = [String(id), JSON.stringify(id), require('node:util').inspect(id, { depth: 5, showHidden: true })] as string[];
    for (const d of dumps) {
      assert.ok(!d.includes(seedB64) && !d.includes(seedHex));
    }
  });

  it('signatures are deterministic Ed25519 and do not verify under another key, message, or with flipped bits', () => {
    const a = Identity.generate();
    const b = Identity.generate();
    const msg = Buffer.from('message');
    const sig = a.sign(msg);
    assert.deepEqual(a.sign(msg), sig);
    const { verifySignature } = require('../../../src/core/keys') as typeof import('../../../src/core/keys');
    assert.equal(verifySignature(a.publicKey, msg, sig), true);
    assert.equal(verifySignature(b.publicKey, msg, sig), false);
    assert.equal(verifySignature(a.publicKey, Buffer.from('messagf'), sig), false);
    for (let i = 0; i < 64; i += 7) {
      const s = Buffer.from(sig);
      s[i]! ^= 1;
      assert.equal(verifySignature(a.publicKey, msg, s), false);
    }
    assert.equal(verifySignature(a.publicKey, msg, Buffer.alloc(64)), false);
    assert.equal(verifySignature(Buffer.alloc(32), msg, sig), false);
    assert.equal(verifySignature(null as unknown as Uint8Array, msg, sig), false);
  });
});
