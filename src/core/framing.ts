// Length-prefixed framing: [u32 BE length][body] (spec §7). Sans-IO.
//
// SECURITY: the length is checked against the CURRENT state's limit as soon as the 4 header bytes
// are available and BEFORE a buffer for the body is allocated, so a hostile peer cannot make us
// allocate 4 GiB by sending 0xFFFFFFFF. The limit can be changed between frames as the protocol
// advances (handshake -> auth -> control/data).

export class FramingError extends Error {
  readonly code: 'too-large' | 'empty' | 'unwritable';
  constructor(code: 'too-large' | 'empty' | 'unwritable', message: string) {
    super(message);
    this.name = 'FramingError';
    this.code = code;
  }
}

export const HEADER_BYTES = 4;

/** Encode one frame: 4-byte big-endian length followed by the body. */
export function encodeFrame(body: Uint8Array): Buffer {
  if (body.length === 0 || body.length > 0xffffffff) throw new FramingError('unwritable', 'bad frame body length');
  const out = Buffer.allocUnsafe(HEADER_BYTES + body.length);
  out.writeUInt32BE(body.length, 0);
  out.set(body, HEADER_BYTES);
  return out;
}

/** The body of a full frame as produced by FrameReader or encodeFrame (a view, not a copy). */
export function frameBody(frame: Uint8Array): Buffer {
  return Buffer.from(frame.buffer, frame.byteOffset + HEADER_BYTES, frame.length - HEADER_BYTES);
}

const MIN_CAPACITY = 4096;
/** Release the buffer when it is empty and larger than this, so an idle connection holds ~nothing. */
const RELEASE_ABOVE = 256 * 1024;

/**
 * Incremental reader. feed() chunks as they arrive from the socket, then call next() until it
 * returns undefined. Each returned Buffer is a FULL frame (4-byte header + body) so callers that
 * need the exact wire bytes (the handshake transcript, the AEAD AAD) have them.
 *
 * Throws FramingError on an oversized or zero-length frame; the connection must then be killed.
 * After a throw the reader is poisoned and keeps throwing.
 *
 * Memory and speed: received bytes are copied once into one growable buffer (amortised O(1) per
 * byte, however the peer chunks them: a one-byte-at-a-time peer cannot make assembly quadratic or
 * make us hold an object per byte), and each frame is copied out once. Pending memory is bounded by
 * about 4x the largest frame the current limit allows. The caller's chunk is NOT retained, so it may
 * be reused after feed() returns.
 *
 * Limits: the limit applies per frame at the moment feed()/next() examines the header. When the
 * protocol state (and so the limit) can change between frames, drive the reader with a `next()` loop
 * and call setMaxBody() after each frame. push() applies ONE limit to every frame in the chunk, so
 * use it only where the limit cannot change mid-chunk.
 */
export class FrameReader {
  private buf: Buffer = Buffer.alloc(0);
  private start = 0; // first unread byte
  private end = 0; // one past the last received byte
  private poisoned: FramingError | undefined;

  constructor(private maxBody: number) {}

  /** Change the limit that applies to subsequent frames (call when the protocol state changes). */
  setMaxBody(maxBody: number): void {
    this.maxBody = maxBody;
  }

  get limit(): number {
    return this.maxBody;
  }

  /** Bytes received but not yet returned as frames. */
  get pendingBytes(): number {
    return this.end - this.start;
  }

  /** Append received bytes. Eagerly rejects an oversized header (before the body arrives). */
  feed(chunk: Uint8Array): void {
    if (this.poisoned) throw this.poisoned;
    if (chunk.length === 0) return;
    this.reserve(chunk.length);
    this.buf.set(chunk, this.end);
    this.end += chunk.length;
    this.peekLength(); // throws if the pending header is already over the limit
  }

  /** Make room for n more bytes: reuse consumed space if that is amortised-free, else grow geometrically. */
  private reserve(n: number): void {
    if (this.end + n <= this.buf.length) return;
    const pending = this.end - this.start;
    if (this.start >= pending && pending + n <= this.buf.length) {
      this.buf.copyWithin(0, this.start, this.end); // wasted space >= pending bytes: cost is paid for
    } else {
      const next = Buffer.allocUnsafe(Math.max(MIN_CAPACITY, (pending + n) * 2));
      this.buf.copy(next, 0, this.start, this.end);
      this.buf = next;
    }
    this.end = pending;
    this.start = 0;
  }

  /** Next complete frame, or undefined if more bytes are needed. */
  next(): Buffer | undefined {
    if (this.poisoned) throw this.poisoned;
    const len = this.peekLength();
    const total = len === undefined ? 0 : HEADER_BYTES + len;
    if (len === undefined || this.end - this.start < total) return undefined;
    // `total` is bounded by maxBody + 4: it was range-checked in peekLength before this allocation.
    const out = Buffer.allocUnsafe(total);
    this.buf.copy(out, 0, this.start, this.start + total);
    this.start += total;
    if (this.start === this.end) {
      this.start = this.end = 0;
      if (this.buf.length > RELEASE_ABOVE) this.buf = Buffer.alloc(0);
    }
    return out;
  }

  /**
   * Convenience: feed, then collect complete frames under the CURRENT limit, at most `maxFrames`
   * of them. Only safe where the limit does not change between frames; during the handshake use
   * feed() plus a next() loop instead.
   */
  push(chunk: Uint8Array, maxFrames = Infinity): Buffer[] {
    this.feed(chunk);
    const out: Buffer[] = [];
    while (out.length < maxFrames) {
      const f = this.next();
      if (!f) break;
      out.push(f);
    }
    return out;
  }

  /** Parse and range-check the next frame length without consuming anything. */
  private peekLength(): number | undefined {
    if (this.end - this.start < HEADER_BYTES) return undefined;
    const len = this.buf.readUInt32BE(this.start);
    if (len === 0) throw (this.poisoned = new FramingError('empty', 'empty frame'));
    if (len > this.maxBody) throw (this.poisoned = new FramingError('too-large', 'frame exceeds limit'));
    return len;
  }
}
