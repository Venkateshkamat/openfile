import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, it } from 'mocha';
import {
  CryptoError,
  FRAME_CONTROL,
  FRAME_DATA,
  FRAME_KEEPALIVE,
  FrameCipher,
  aesGcmSeal,
  frameNonce,
} from '../../src/core/crypto';
import { withLimits } from '../../src/core/limits';

function pair(opts: ConstructorParameters<typeof FrameCipher>[2] = {}) {
  const kc = randomBytes(32);
  const ks = randomBytes(32);
  return { a: new FrameCipher(kc, ks, opts), b: new FrameCipher(ks, kc, opts), kc, ks };
}

function fails(fn: () => unknown): void {
  assert.throws(fn, (e: unknown) => e instanceof CryptoError && e.code === 'frame' && e.message === 'cryptographic failure');
}

describe('FrameCipher', () => {
  it('round trips control, data and keepalive frames', () => {
    const { a, b } = pair();
    assert.deepEqual(b.open(a.seal(FRAME_CONTROL, Buffer.from('{"t":"done"}'))), {
      type: FRAME_CONTROL,
      payload: Buffer.from('{"t":"done"}'),
    });
    const data = randomBytes(65536);
    assert.deepEqual(b.open(a.seal(FRAME_DATA, data)).payload, data);
    assert.deepEqual(b.open(a.seal(FRAME_KEEPALIVE)), { type: FRAME_KEEPALIVE, payload: Buffer.alloc(0) });
    assert.equal(a.sent, 3n);
    assert.equal(b.received, 3n);
  });

  it('frame layout: u32 length (body incl. 16-byte tag) then ciphertext', () => {
    const { a } = pair();
    const f = a.seal(FRAME_DATA, Buffer.from('abc'));
    assert.equal(f.readUInt32BE(0), 1 + 3 + 16);
    assert.equal(f.length, 4 + 1 + 3 + 16);
    // a full-size data frame has body length 64 KiB + 17
    assert.equal(a.seal(FRAME_DATA, Buffer.alloc(65536)).readUInt32BE(0), 65536 + 17);
  });

  it('matches the spec layout: nonce 4 zero bytes || u64 BE counter, AAD = length header', () => {
    const { a, b, kc, ks } = pair();
    void ks;
    // hand-build frame #0 and frame #1 per spec, bypassing seal(); b must accept them in order
    const build = (ctr: bigint, type: number, payload: Buffer): Buffer => {
      const plain = Buffer.concat([Buffer.from([type]), payload]);
      const header = Buffer.alloc(4);
      header.writeUInt32BE(plain.length + 16);
      const nonce = Buffer.alloc(12);
      nonce.writeBigUInt64BE(ctr, 4);
      return Buffer.concat([header, aesGcmSeal(kc, nonce, header, plain)]);
    };
    assert.deepEqual(b.open(build(0n, 1, Buffer.from('zero'))).payload, Buffer.from('zero'));
    assert.deepEqual(b.open(build(1n, 2, Buffer.from('one'))).payload, Buffer.from('one'));
    // and seal() output equals the hand-built bytes (GCM is deterministic for a fixed nonce)
    assert.deepEqual(a.seal(FRAME_CONTROL, Buffer.from('zero')), build(0n, 1, Buffer.from('zero')));
    assert.deepEqual(a.seal(FRAME_DATA, Buffer.from('one')), build(1n, 2, Buffer.from('one')));
    assert.equal(frameNonce(1n).toString('hex'), '000000000000000000000001');
  });

  it('rejects a flipped bit anywhere in the frame (header, ciphertext, tag) and then stays dead', () => {
    const base = pair().a.seal(FRAME_CONTROL, Buffer.from('hello world'));
    for (let i = 0; i < base.length; i++) {
      const { a, b } = pair();
      const f = a.seal(FRAME_CONTROL, Buffer.from('hello world'));
      f[i]! ^= 0x01;
      fails(() => b.open(f));
      // poisoned: even a genuine next frame is refused
      fails(() => b.open(a.seal(FRAME_CONTROL, Buffer.from('next'))));
    }
  });

  it('rejects replay of an already-accepted frame', () => {
    const { a, b } = pair();
    const f = a.seal(FRAME_CONTROL, Buffer.from('once'));
    b.open(f);
    fails(() => b.open(f));
  });

  it('rejects reordered frames', () => {
    const { a, b } = pair();
    const f0 = a.seal(FRAME_CONTROL, Buffer.from('first'));
    const f1 = a.seal(FRAME_CONTROL, Buffer.from('second'));
    fails(() => b.open(f1));
    void f0;
  });

  it('rejects a dropped frame (counter gap)', () => {
    const { a, b } = pair();
    a.seal(FRAME_CONTROL, Buffer.from('lost'));
    const f1 = a.seal(FRAME_CONTROL, Buffer.from('arrives'));
    fails(() => b.open(f1));
  });

  it('rejects truncated and extended frames', () => {
    for (const mutate of [
      (f: Buffer) => f.subarray(0, f.length - 1),
      (f: Buffer) => f.subarray(0, 4),
      (f: Buffer) => f.subarray(0, 3),
      (f: Buffer) => f.subarray(0, 4 + 16),
      (f: Buffer) => Buffer.concat([f, Buffer.from([0])]),
      (f: Buffer) => Buffer.alloc(0),
    ]) {
      const { a, b } = pair();
      fails(() => b.open(mutate(a.seal(FRAME_CONTROL, Buffer.from('truncate me')))));
    }
  });

  it('rejects a frame reflected back to its sender (keys differ per direction)', () => {
    const { a } = pair();
    fails(() => a.open(a.seal(FRAME_CONTROL, Buffer.from('mirror'))));
  });

  it('rejects frames from another session', () => {
    const x = pair();
    const y = pair();
    fails(() => y.b.open(x.a.seal(FRAME_CONTROL, Buffer.from('x'))));
  });

  it('rejects an unknown type byte even when authentic', () => {
    const { b, kc } = pair();
    const plain = Buffer.from([9, 1, 2]);
    const header = Buffer.alloc(4);
    header.writeUInt32BE(plain.length + 16);
    const f = Buffer.concat([header, aesGcmSeal(kc, frameNonce(0n), header, plain)]);
    fails(() => b.open(f));
  });

  it('rejects an authentic non-empty keepalive and an oversized data payload', () => {
    const { b, kc } = pair();
    const craft = (ctr: bigint, type: number, payload: Buffer): Buffer => {
      const plain = Buffer.concat([Buffer.from([type]), payload]);
      const header = Buffer.alloc(4);
      header.writeUInt32BE(plain.length + 16);
      return Buffer.concat([header, aesGcmSeal(kc, frameNonce(ctr), header, plain)]);
    };
    fails(() => b.open(craft(0n, FRAME_KEEPALIVE, Buffer.from('x'))));
    const c = pair();
    fails(() => c.b.open((() => {
      const plain = Buffer.concat([Buffer.from([FRAME_DATA]), Buffer.alloc(65537)]);
      const header = Buffer.alloc(4);
      header.writeUInt32BE(plain.length + 16);
      return Buffer.concat([header, aesGcmSeal(c.kc, frameNonce(0n), header, plain)]);
    })()));
  });

  it('seal refuses oversize payloads and non-empty keepalives', () => {
    const { a } = pair();
    assert.throws(() => a.seal(FRAME_DATA, Buffer.alloc(65537)), CryptoError);
    assert.throws(() => a.seal(FRAME_KEEPALIVE, Buffer.from('x')), CryptoError);
    assert.throws(() => a.seal(7 as never, Buffer.alloc(0)), CryptoError);
    assert.equal(a.sent, 0n, 'failed seals must not consume a counter value');
  });

  it('counters advance per direction independently and only on success', () => {
    const { a, b } = pair();
    a.seal(FRAME_CONTROL, Buffer.from('1'));
    const f = a.seal(FRAME_CONTROL, Buffer.from('2'));
    assert.equal(a.sent, 2n);
    assert.equal(b.received, 0n);
    fails(() => b.open(f)); // counter 1 presented where 0 expected
    assert.equal(b.received, 0n);
  });

  it('aborts before the counter could overflow (send side)', () => {
    const { a } = pair({ counterLimit: 2n });
    a.seal(FRAME_CONTROL, Buffer.from('0'));
    a.seal(FRAME_CONTROL, Buffer.from('1'));
    assert.throws(() => a.seal(FRAME_CONTROL, Buffer.from('2')), (e) => e instanceof CryptoError && e.code === 'counter-exhausted');
    assert.equal(a.sent, 2n);
    assert.throws(() => a.seal(FRAME_CONTROL, Buffer.from('3')), CryptoError);
  });

  it('aborts before the counter could overflow (receive side) and at the real 2^64 boundary', () => {
    const { a, b } = pair({ counterLimit: 1n });
    b.open(a.seal(FRAME_CONTROL, Buffer.from('0')));
    const x = pair({ startCounter: (1n << 64n) - 1n });
    const last = x.a.seal(FRAME_CONTROL, Buffer.from('last usable'));
    assert.equal(x.b.open(last).payload.toString(), 'last usable');
    assert.throws(() => x.a.seal(FRAME_CONTROL, Buffer.from('wraps')), (e) => e instanceof CryptoError && e.code === 'counter-exhausted');
    fails(() => x.b.open(last));
  });

  it('honours a lowered control limit from the limits object', () => {
    const limits = withLimits({ frame: { controlBody: 64 } });
    const { a } = pair({ limits });
    assert.throws(() => a.seal(FRAME_CONTROL, Buffer.alloc(64)), CryptoError);
    a.seal(FRAME_CONTROL, Buffer.alloc(40));
  });

  it('rejects wrong key lengths', () => {
    assert.throws(() => new FrameCipher(Buffer.alloc(31), Buffer.alloc(32)), CryptoError);
    assert.throws(() => new FrameCipher(Buffer.alloc(32), Buffer.alloc(33)), CryptoError);
  });
});
