import assert from 'node:assert/strict';
import { describe, it } from 'mocha';
import {
  CryptoError,
  Identity,
  aesGcmOpen,
  aesGcmSeal,
  deviceIdFromPublicKey,
  frameNonce,
  hkdfSha256,
  shortFingerprint,
  verifySignature,
  x25519FromPrivate,
  x25519SharedSecret,
  generateX25519,
} from '../../src/core/crypto';
import { hex } from './helpers';

describe('known-answer vectors', () => {
  describe('Ed25519 (RFC 8032 section 7.1)', () => {
    const vectors = [
      {
        name: 'TEST 1 (empty message)',
        seed: '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60',
        pub: 'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a',
        msg: '',
        sig: 'e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b',
      },
      {
        name: 'TEST 2 (one byte)',
        seed: '4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb',
        pub: '3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c',
        msg: '72',
        sig: '92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00',
      },
    ];
    for (const v of vectors) {
      it(`${v.name}: raw seed import, public key, signature, verification`, () => {
        const id = Identity.fromSeed(hex(v.seed));
        assert.equal(id.publicKey.toString('hex'), v.pub);
        assert.equal(id.sign(hex(v.msg)).toString('hex'), v.sig);
        assert.ok(verifySignature(hex(v.pub), hex(v.msg), hex(v.sig)));
        // any single-bit change must fail
        const badSig = hex(v.sig);
        badSig[10]! ^= 1;
        assert.equal(verifySignature(hex(v.pub), hex(v.msg), badSig), false);
        assert.equal(verifySignature(hex(v.pub), Buffer.concat([hex(v.msg), Buffer.from([0])]), hex(v.sig)), false);
      });
    }

    it('serialize/deserialize round trips and exports the same seed', () => {
      const id = Identity.generate();
      const back = Identity.deserialize(id.serialize());
      assert.equal(back.deviceId, id.deviceId);
      assert.deepEqual(back.exportSeed(), id.exportSeed());
      assert.deepEqual(back.sign(Buffer.from('x')), id.sign(Buffer.from('x')));
    });

    it('deserialize rejects junk with CryptoError', () => {
      for (const bad of ['', 'nope', '{}', '{"v":2,"seed":"AAAA"}', '{"v":1,"seed":"AAAA"}', '{"v":1,"seed":5}', 'null']) {
        assert.throws(() => Identity.deserialize(bad), CryptoError);
      }
    });

    it('verifySignature never throws on malformed input', () => {
      assert.equal(verifySignature(Buffer.alloc(5), Buffer.alloc(1), Buffer.alloc(64)), false);
      assert.equal(verifySignature(Buffer.alloc(32), Buffer.alloc(1), Buffer.alloc(63)), false);
      assert.equal(verifySignature(Buffer.alloc(32), Buffer.alloc(1), Buffer.alloc(64)), false);
      assert.equal(verifySignature(Buffer.alloc(32, 0xff), Buffer.alloc(1), Buffer.alloc(64, 0xff)), false);
    });

    it('device id is the first 16 bytes of SHA-256(pk) as hex; fingerprint is # + 4 hex', () => {
      const pk = hex('d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a');
      const id = deviceIdFromPublicKey(pk);
      assert.match(id, /^[0-9a-f]{32}$/);
      // first 16 bytes of sha256(pk), computed independently with python hashlib
      assert.equal(id, '21fe31dfa154a261626bf854046fd227');
      assert.equal(shortFingerprint(id), '#21fe');
      assert.equal(shortFingerprint(id), '#' + id.slice(0, 4));
    });
  });

  describe('X25519 (RFC 7748 section 6.1)', () => {
    const alicePriv = '77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a';
    const alicePub = '8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a';
    const bobPriv = '5dab087e624a8a4b79e17f8b83800ee66f3bb1292618b6fd1c2f8b27ff88e0eb';
    const bobPub = 'de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f';
    const shared = '4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742';

    it('raw private import yields the RFC public keys and shared secret both ways', () => {
      const a = x25519FromPrivate(hex(alicePriv));
      const b = x25519FromPrivate(hex(bobPriv));
      assert.equal(a.publicKey.toString('hex'), alicePub);
      assert.equal(b.publicKey.toString('hex'), bobPub);
      assert.equal(x25519SharedSecret(a, b.publicKey).toString('hex'), shared);
      assert.equal(x25519SharedSecret(b, a.publicKey).toString('hex'), shared);
    });

    it('rejects small-order peer keys (all-zero shared secret)', () => {
      const a = generateX25519();
      const lowOrder = [
        '0000000000000000000000000000000000000000000000000000000000000000',
        '0100000000000000000000000000000000000000000000000000000000000000',
        'e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800',
        '5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157',
      ];
      for (const p of lowOrder) {
        assert.throws(() => x25519SharedSecret(a, hex(p)), CryptoError, p);
      }
    });

    it('rejects wrong-length keys', () => {
      const a = generateX25519();
      assert.throws(() => x25519SharedSecret(a, Buffer.alloc(31)), CryptoError);
      assert.throws(() => x25519FromPrivate(Buffer.alloc(33)), CryptoError);
    });
  });

  describe('HKDF-SHA256 (RFC 5869)', () => {
    it('test case 1 (basic)', () => {
      const okm = hkdfSha256(
        Buffer.alloc(22, 0x0b),
        hex('000102030405060708090a0b0c'),
        hex('f0f1f2f3f4f5f6f7f8f9'),
        42,
      );
      assert.equal(
        okm.toString('hex'),
        '3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865',
      );
    });

    it('test case 3 (empty salt and info)', () => {
      const okm = hkdfSha256(Buffer.alloc(22, 0x0b), Buffer.alloc(0), Buffer.alloc(0), 42);
      assert.equal(
        okm.toString('hex'),
        '8da4e775a563c18f715f802a063c5a31b8a11f5c5ee1879ec3454e5f3c738d2d9d201395faa4b61a96c8',
      );
    });

    it('accepts string info as UTF-8', () => {
      assert.deepEqual(
        hkdfSha256(Buffer.alloc(32, 1), Buffer.alloc(32, 2), 'openfile/v1 c2s', 32),
        hkdfSha256(Buffer.alloc(32, 1), Buffer.alloc(32, 2), Buffer.from('openfile/v1 c2s'), 32),
      );
    });
  });

  describe('AES-256-GCM (NIST / McGrew-Viega test cases 15 and 16)', () => {
    const key = hex('feffe9928665731c6d6a8f9467308308feffe9928665731c6d6a8f9467308308');
    const iv = hex('cafebabefacedbaddecaf888');
    const p60 = hex(
      'd9313225f88406e5a55909c5aff5269a86a7a9531534f7da2e4c303d8a318a721c3c0c95956809532fcf0e2449a6b525b16aedf5aa0de657ba637b39',
    );
    const aad = hex('feedfacedeadbeeffeedfacedeadbeefabaddad2');

    it('test case 16 (with AAD): seal matches ciphertext and tag', () => {
      const out = aesGcmSeal(key, iv, aad, p60);
      assert.equal(
        out.toString('hex'),
        '522dc1f099567d07f47f37a32a84427d643a8cdcbfe5c0c97598a2bd2555d1aa8cb08e48590dbb3da7b08b1056828838c5f61e6393ba7a0abcc9f662' +
          '76fc6ece0f4e1768cddf8853bb2d551b',
      );
      assert.deepEqual(aesGcmOpen(key, iv, aad, out), p60);
    });

    it('test case 15 (no AAD, 64-byte plaintext)', () => {
      const p64 = Buffer.concat([p60, hex('1aafd255')]);
      const out = aesGcmSeal(key, iv, Buffer.alloc(0), p64);
      assert.equal(
        out.toString('hex'),
        '522dc1f099567d07f47f37a32a84427d643a8cdcbfe5c0c97598a2bd2555d1aa8cb08e48590dbb3da7b08b1056828838c5f61e6393ba7a0abcc9f662898015ad' +
          'b094dac5d93471bdec1a502270e3cc6c',
      );
    });

    it('open fails on wrong AAD, wrong key, flipped tag bit', () => {
      const out = aesGcmSeal(key, iv, aad, p60);
      assert.throws(() => aesGcmOpen(key, iv, Buffer.from('x'), out), CryptoError);
      assert.throws(() => aesGcmOpen(Buffer.alloc(32), iv, aad, out), CryptoError);
      const t = Buffer.from(out);
      t[t.length - 1]! ^= 1;
      assert.throws(() => aesGcmOpen(key, iv, aad, t), CryptoError);
    });

    it('frame nonce layout is 4 zero bytes then u64 big-endian counter', () => {
      assert.equal(frameNonce(0n).toString('hex'), '000000000000000000000000');
      assert.equal(frameNonce(1n).toString('hex'), '000000000000000000000001');
      assert.equal(frameNonce(0x0102030405060708n).toString('hex'), '000000000102030405060708');
      assert.equal(frameNonce((1n << 64n) - 1n).toString('hex'), '00000000ffffffffffffffff');
    });
  });
});
