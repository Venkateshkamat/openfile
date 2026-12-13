import assert from 'node:assert/strict';
import fc from 'fast-check';
import { describe, it } from 'mocha';
import { FrameReader, FramingError, HEADER_BYTES, encodeFrame, frameBody } from '../../src/core/framing';

const body = (n: number, fill = 0xab) => Buffer.alloc(n, fill);

describe('framing', () => {
  it('encodeFrame prefixes a big-endian u32 length', () => {
    const f = encodeFrame(Buffer.from('abc'));
    assert.deepEqual([...f], [0, 0, 0, 3, 0x61, 0x62, 0x63]);
    assert.deepEqual(frameBody(f), Buffer.from('abc'));
  });

  it('encodeFrame refuses an empty body', () => {
    assert.throws(() => encodeFrame(Buffer.alloc(0)), FramingError);
  });

  it('reads frames fed one byte at a time', () => {
    const r = new FrameReader(100);
    const wire = Buffer.concat([encodeFrame(body(5, 1)), encodeFrame(body(7, 2))]);
    const got: Buffer[] = [];
    for (const byte of wire) got.push(...r.push(Buffer.from([byte])));
    assert.equal(got.length, 2);
    assert.deepEqual(frameBody(got[0]!), body(5, 1));
    assert.deepEqual(frameBody(got[1]!), body(7, 2));
    assert.equal(r.pendingBytes, 0);
  });

  it('returns several frames from one chunk and keeps a partial tail', () => {
    const r = new FrameReader(100);
    const wire = Buffer.concat([encodeFrame(body(3)), encodeFrame(body(4)), encodeFrame(body(10)).subarray(0, 6)]);
    assert.equal(r.push(wire).length, 2);
    assert.equal(r.pendingBytes, 6);
    assert.equal(r.push(encodeFrame(body(10)).subarray(6)).length, 1);
  });

  it('frames returned include the 4-byte header (exact wire bytes)', () => {
    const r = new FrameReader(100);
    const wire = encodeFrame(body(9));
    const [f] = r.push(wire);
    assert.deepEqual(f, wire);
  });

  it('rejects an oversized length as soon as the header arrives, before any body bytes', () => {
    const r = new FrameReader(96);
    const header = Buffer.alloc(4);
    header.writeUInt32BE(97);
    assert.throws(() => r.feed(header), (e) => e instanceof FramingError && e.code === 'too-large');
    // nothing was allocated or retained for a 97-byte (let alone 4 GiB) body
    assert.ok(r.pendingBytes <= 4);
  });

  it('rejects 0xFFFFFFFF without waiting for (or allocating) 4 GiB', () => {
    const r = new FrameReader(64 * 1024 + 17);
    assert.throws(() => r.feed(Buffer.from([0xff, 0xff, 0xff, 0xff])), FramingError);
    assert.throws(() => r.feed(Buffer.alloc(1)), FramingError, 'poisoned afterwards');
    assert.throws(() => r.next(), FramingError);
  });

  it('detects an oversized header split across chunks', () => {
    const r = new FrameReader(96);
    r.feed(Buffer.from([0x00, 0x00]));
    assert.throws(() => r.feed(Buffer.from([0x10, 0x00])), FramingError);
  });

  it('accepts exactly the limit and rejects limit + 1', () => {
    const ok = new FrameReader(96);
    assert.equal(ok.push(encodeFrame(body(96))).length, 1);
    const bad = new FrameReader(96);
    assert.throws(() => bad.push(encodeFrame(body(97))), FramingError);
  });

  it('rejects a zero-length frame', () => {
    const r = new FrameReader(96);
    assert.throws(() => r.feed(Buffer.alloc(4)), (e) => e instanceof FramingError && e.code === 'empty');
  });

  it('applies a new limit to the next frame when the protocol state changes', () => {
    const r = new FrameReader(96);
    const wire = Buffer.concat([encodeFrame(body(66)), encodeFrame(body(500))]);
    r.feed(wire);
    assert.equal(r.next()?.length, 70);
    // second frame (500) exceeds the handshake limit; the caller raises it for the auth state
    r.setMaxBody(2048);
    assert.equal(r.next()?.length, 504);
  });

  it('lowering the limit rejects an already-buffered larger header on the next read', () => {
    const r = new FrameReader(2048);
    r.feed(encodeFrame(body(500)).subarray(0, 100));
    r.setMaxBody(96);
    assert.throws(() => r.next(), FramingError);
  });

  it('a state switch between two frames in the SAME chunk is honoured', () => {
    const r = new FrameReader(96);
    r.feed(Buffer.concat([encodeFrame(body(34)), encodeFrame(body(300))]));
    assert.ok(r.next());
    // still at 96: the 300 byte frame must be refused unless the caller switches first
    assert.throws(() => r.next(), FramingError);
  });

  describe('properties', () => {
    it('any chunking of valid frames yields exactly those frames', () => {
      fc.assert(
        fc.property(
          fc.array(fc.uint8Array({ minLength: 1, maxLength: 300 }), { minLength: 1, maxLength: 12 }),
          fc.array(fc.integer({ min: 1, max: 64 }), { minLength: 1, maxLength: 50 }),
          (bodies, cuts) => {
            const wire = Buffer.concat(bodies.map((b) => encodeFrame(b)));
            const r = new FrameReader(300);
            const got: Buffer[] = [];
            let pos = 0;
            let i = 0;
            while (pos < wire.length) {
              const n = cuts[i++ % cuts.length]!;
              got.push(...r.push(wire.subarray(pos, pos + n)));
              pos += n;
            }
            assert.equal(got.length, bodies.length);
            got.forEach((g, k) => assert.deepEqual(frameBody(g), Buffer.from(bodies[k]!)));
            assert.equal(r.pendingBytes, 0);
          },
        ),
      );
    });

    it('arbitrary bytes only ever produce frames or FramingError; buffering stays bounded', () => {
      fc.assert(
        fc.property(fc.array(fc.uint8Array({ maxLength: 200 }), { maxLength: 20 }), (chunks) => {
          const r = new FrameReader(64);
          try {
            for (const c of chunks) {
              const frames = r.push(c);
              for (const f of frames) assert.ok(f.length >= HEADER_BYTES + 1 && f.length <= HEADER_BYTES + 64);
              // never holds more than one maximal frame plus the chunk just received
              assert.ok(r.pendingBytes < HEADER_BYTES + 64 + 200);
            }
          } catch (e) {
            assert.ok(e instanceof FramingError);
          }
        }),
        { numRuns: 500 },
      );
    });
  });
});
