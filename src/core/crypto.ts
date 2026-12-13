// Public crypto entry point: keys (re-exported from keys.ts), the commit-reveal handshake state
// machines, and the AES-256-GCM frame codec (spec §7). Sans-IO: callers move bytes, these classes
// consume and produce complete frames (including the 4-byte length prefix).
//
// Every failure throws CryptoError. On the wire a failure just closes the connection without detail
// (spec §7 AEAD); `code` is for local logs and for the one user-visible case, 'identity-mismatch'.

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import { encodeFrame, frameBody, HEADER_BYTES } from './framing';
import { DEFAULT_LIMITS, type Limits } from './limits';
import {
  CryptoError,
  Identity,
  X25519_KEY_LEN,
  deviceIdFromPublicKey,
  generateX25519,
  verifySignature,
  x25519SharedSecret,
  type X25519KeyPair,
} from './keys';
import { encodeAuthPayload, parseAuthPayload, type DeviceInfo } from './protocol';

export * from './keys';

// ---------------------------------------------------------------------------------------------
// Primitives (exported so known-answer tests can pin them against RFC / NIST vectors)
// ---------------------------------------------------------------------------------------------

export function hkdfSha256(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array | string, length: number): Buffer {
  const infoBuf = typeof info === 'string' ? Buffer.from(info, 'utf8') : info;
  return Buffer.from(hkdfSync('sha256', ikm, salt, infoBuf, length));
}

/** AES-256-GCM seal with a 16-byte tag. Returns ciphertext ‖ tag. */
export function aesGcmSeal(key: Uint8Array, nonce: Uint8Array, aad: Uint8Array, plaintext: Uint8Array): Buffer {
  const c = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 });
  c.setAAD(aad);
  const ct = Buffer.concat([c.update(plaintext), c.final()]);
  return Buffer.concat([ct, c.getAuthTag()]);
}

/** AES-256-GCM open. Input is ciphertext ‖ tag. Throws CryptoError('frame') on any failure. */
export function aesGcmOpen(key: Uint8Array, nonce: Uint8Array, aad: Uint8Array, sealed: Uint8Array): Buffer {
  if (sealed.length < 16) throw new CryptoError('frame');
  try {
    const d = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 });
    d.setAAD(aad);
    d.setAuthTag(sealed.subarray(sealed.length - 16));
    return Buffer.concat([d.update(sealed.subarray(0, sealed.length - 16)), d.final()]);
  } catch {
    throw new CryptoError('frame');
  }
}

/** Nonce layout (spec §7): 4 zero bytes ‖ u64 big-endian counter. */
export function frameNonce(counter: bigint): Buffer {
  const n = Buffer.alloc(12);
  n.writeBigUInt64BE(counter, 4);
  return n;
}

/** "482913" or 482913 -> "482 913". */
export function formatSas(sas: string | number): string {
  const digits = typeof sas === 'number' ? String(sas).padStart(6, '0') : sas;
  if (!/^[0-9]{6}$/.test(digits)) throw new CryptoError('sas-format');
  return `${digits.slice(0, 3)} ${digits.slice(3)}`;
}

// ---------------------------------------------------------------------------------------------
// AEAD frame codec
// ---------------------------------------------------------------------------------------------

export const FRAME_CONTROL = 1;
export const FRAME_DATA = 2;
export const FRAME_KEEPALIVE = 3;
export type FrameType = typeof FRAME_CONTROL | typeof FRAME_DATA | typeof FRAME_KEEPALIVE;

export interface OpenedFrame {
  type: FrameType;
  payload: Buffer;
}

const TWO_64 = 1n << 64n;

function isKey32(k: unknown): boolean {
  return k instanceof Uint8Array && k.length === 32; // Buffer is a Uint8Array; strings/arrays are not keys
}

export interface FrameCipherOptions {
  /** TEST ONLY: start counters here (to exercise the overflow guard without 2^64 frames). */
  startCounter?: bigint;
  /** Exclusive upper bound on counter values. Default 2^64. */
  counterLimit?: bigint;
  limits?: Limits;
}

/**
 * Per-direction AES-256-GCM. Nonce = 4 zero bytes ‖ u64 BE counter (per direction, from 0).
 * AAD = the 4-byte length header. Plaintext = u8 type ‖ payload.
 * Any failure poisons the cipher: a connection that saw one bad frame must be closed.
 */
export class FrameCipher {
  private sendCounter: bigint;
  private recvCounter: bigint;
  private readonly limit: bigint;
  private readonly limits: Limits;
  private dead = false;

  constructor(
    private readonly sendKey: Uint8Array,
    private readonly recvKey: Uint8Array,
    opts: FrameCipherOptions = {},
  ) {
    if (!isKey32(sendKey) || !isKey32(recvKey)) throw new CryptoError('key-length');
    this.sendCounter = opts.startCounter ?? 0n;
    this.recvCounter = opts.startCounter ?? 0n;
    this.limit = opts.counterLimit ?? TWO_64;
    this.limits = opts.limits ?? DEFAULT_LIMITS;
  }

  get sent(): bigint {
    return this.sendCounter;
  }

  get received(): bigint {
    return this.recvCounter;
  }

  /** Encrypt one message and return the complete frame (length header included). */
  seal(type: FrameType, payload: Uint8Array = new Uint8Array(0)): Buffer {
    if (this.dead) throw new CryptoError('frame');
    // Abort BEFORE a counter value could repeat (nonce reuse breaks GCM completely).
    if (this.sendCounter >= this.limit) throw new CryptoError('counter-exhausted');
    this.checkPlainSize(type, payload.length);
    const plain = Buffer.allocUnsafe(1 + payload.length);
    plain[0] = type;
    plain.set(payload, 1);
    const header = Buffer.allocUnsafe(HEADER_BYTES);
    header.writeUInt32BE(plain.length + this.limits.frame.gcmTag, 0);
    const sealed = aesGcmSeal(this.sendKey, frameNonce(this.sendCounter), header, plain);
    this.sendCounter++;
    return Buffer.concat([header, sealed]);
  }

  /** Decrypt one complete frame (header included). Throws CryptoError('frame') on any problem. */
  open(frame: Uint8Array): OpenedFrame {
    if (this.dead) throw new CryptoError('frame');
    try {
      return this.openInner(frame);
    } catch {
      this.dead = true;
      throw new CryptoError('frame');
    }
  }

  private openInner(frame: Uint8Array): OpenedFrame {
    if (this.recvCounter >= this.limit) throw new CryptoError('counter-exhausted');
    const minBody = 1 + this.limits.frame.gcmTag;
    if (frame.length < HEADER_BYTES + minBody) throw new CryptoError('frame');
    const header = Buffer.from(frame.buffer, frame.byteOffset, HEADER_BYTES);
    // The header is authenticated as AAD, but we also insist it describes exactly this buffer.
    if (header.readUInt32BE(0) !== frame.length - HEADER_BYTES) throw new CryptoError('frame');
    if (frame.length - HEADER_BYTES > this.limits.frame.controlBody) throw new CryptoError('frame');
    const plain = aesGcmOpen(this.recvKey, frameNonce(this.recvCounter), header, frameBody(frame));
    const type = plain[0];
    const payload = plain.subarray(1);
    if (type !== FRAME_CONTROL && type !== FRAME_DATA && type !== FRAME_KEEPALIVE) throw new CryptoError('frame');
    this.checkPlainSize(type, payload.length);
    this.recvCounter++; // advance only after authentication succeeded
    return { type, payload };
  }

  private checkPlainSize(type: number, payloadLen: number): void {
    const f = this.limits.frame;
    if (type === FRAME_KEEPALIVE && payloadLen !== 0) throw new CryptoError('frame');
    if (type === FRAME_DATA && payloadLen > f.dataPayload) throw new CryptoError('frame');
    if (type === FRAME_CONTROL && payloadLen + 1 + f.gcmTag > f.controlBody) throw new CryptoError('frame');
    if (type !== FRAME_CONTROL && type !== FRAME_DATA && type !== FRAME_KEEPALIVE) throw new CryptoError('frame');
  }
}

// ---------------------------------------------------------------------------------------------
// Handshake (spec §7): commit / hello / reveal, then encrypted auth both ways
// ---------------------------------------------------------------------------------------------

const MSG_COMMIT = 0x01;
const MSG_HELLO = 0x02;
const MSG_REVEAL = 0x03;
const WIRE_VERSION = 0x01;

const NONCE_LEN = 32;
const COMMIT_BODY = 2 + 32; // 34
const HELLO_BODY = 2 + X25519_KEY_LEN + NONCE_LEN; // 66
const REVEAL_BODY = HELLO_BODY; // 66

const LABEL_COMMIT = 'openfile/v1 commit';
const LABEL_TRANSCRIPT = 'openfile/v1 transcript';
const LABEL_C2S = 'openfile/v1 c2s';
const LABEL_S2C = 'openfile/v1 s2c';
const LABEL_SAS = 'openfile/v1 sas';
const LABEL_CLIENT_AUTH = 'openfile/v1 client auth';
const LABEL_SERVER_AUTH = 'openfile/v1 server auth';

/** SHA-256("openfile/v1 commit" ‖ ephPub ‖ nonce). */
export function commitDigest(ephPub: Uint8Array, nonce: Uint8Array): Buffer {
  return createHash('sha256').update(LABEL_COMMIT).update(ephPub).update(nonce).digest();
}

/** H = SHA-256("openfile/v1 transcript" ‖ frame1 ‖ frame2 ‖ frame3), frames are exact wire bytes. */
export function transcriptHash(frame1: Uint8Array, frame2: Uint8Array, frame3: Uint8Array): Buffer {
  return createHash('sha256').update(LABEL_TRANSCRIPT).update(frame1).update(frame2).update(frame3).digest();
}

export interface SessionSecrets {
  keyC2S: Buffer;
  keyS2C: Buffer;
  /** Six decimal digits, e.g. "482913". Use formatSas() to show "482 913". */
  sas: string;
}

/**
 * Keys and SAS from the shared secret and H. The SAS depends only on (ss, H): both are fixed
 * before either identity key is revealed, so a relay cannot grind identity keys to steer the code.
 */
export function deriveSession(ss: Uint8Array, h: Uint8Array): SessionSecrets {
  const keyC2S = hkdfSha256(ss, h, LABEL_C2S, 32);
  const keyS2C = hkdfSha256(ss, h, LABEL_S2C, 32);
  const sasN = hkdfSha256(ss, h, LABEL_SAS, 4).readUInt32BE(0) % 1_000_000;
  return { keyC2S, keyS2C, sas: String(sasN).padStart(6, '0') };
}

export function clientAuthSigInput(h: Uint8Array, pkC: Uint8Array): Buffer {
  return Buffer.concat([Buffer.from(LABEL_CLIENT_AUTH, 'utf8'), h, pkC]);
}

export function serverAuthSigInput(h: Uint8Array, pkC: Uint8Array, pkS: Uint8Array): Buffer {
  return Buffer.concat([Buffer.from(LABEL_SERVER_AUTH, 'utf8'), h, pkC, pkS]);
}

function equalConstTime(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Parse a handshake frame: exact length, type and version; returns the bytes after the 2-byte prefix. */
function parseHandshakeFrame(frame: Uint8Array, type: number, bodyLen: number): Buffer {
  if (frame.length !== HEADER_BYTES + bodyLen) throw new CryptoError('handshake-frame');
  const f = Buffer.from(frame.buffer, frame.byteOffset, frame.length);
  if (f.readUInt32BE(0) !== bodyLen) throw new CryptoError('handshake-frame');
  if (f[HEADER_BYTES] !== type || f[HEADER_BYTES + 1] !== WIRE_VERSION) throw new CryptoError('handshake-frame');
  return f.subarray(HEADER_BYTES + 2);
}

function handshakeFrame(type: number, ...parts: Uint8Array[]): Buffer {
  return encodeFrame(Buffer.concat([Buffer.from([type, WIRE_VERSION]), ...parts]));
}

export interface PeerIdentity extends DeviceInfo {
  publicKey: Buffer;
  deviceId: string;
}

export interface HandshakeResult {
  /** Six digits, e.g. "482913". */
  sas: string;
  transcriptHash: Buffer;
  peer: PeerIdentity;
  cipher: FrameCipher;
}

export interface HandshakeStep {
  /** Complete frames to write to the socket, in order. */
  send: Buffer[];
  /** Set when the handshake finished successfully. */
  done?: HandshakeResult;
}

interface CommonOptions {
  identity: Identity;
  /** What we tell the peer about ourselves (name, computer, editor). */
  self: DeviceInfo;
  /** TEST/INTEROP: fixed ephemeral key. Production code leaves it unset. */
  ephemeral?: X25519KeyPair;
  /** TEST/INTEROP: fixed 32-byte nonce. Production code leaves it unset. */
  nonce?: Uint8Array;
  limits?: Limits;
}

export interface ClientHandshakeOptions extends CommonOptions {
  /** The device id we meant to reach (from discovery or the pin). The handshake fails on any other. */
  expectedDeviceId: string;
}

function newNonce(fixed?: Uint8Array): Buffer {
  if (fixed) {
    if (fixed.length !== NONCE_LEN) throw new CryptoError('nonce-length');
    return Buffer.from(fixed);
  }
  return randomBytes(NONCE_LEN);
}

type ClientState = 'init' | 'await-hello' | 'await-server-auth' | 'done' | 'failed';

/** Initiator (the sender / "C"). Drive with start(), then receive() for each frame from the server. */
export class ClientHandshake {
  private state: ClientState = 'init';
  private readonly eph: X25519KeyPair;
  private readonly nonce: Buffer;
  private readonly limits: Limits;
  private frame1: Buffer | undefined;
  private frame2: Buffer | undefined;
  private frame3: Buffer | undefined;
  private h: Buffer | undefined;
  private secrets: SessionSecrets | undefined;
  private cipher: FrameCipher | undefined;

  constructor(private readonly opts: ClientHandshakeOptions) {
    this.eph = opts.ephemeral ?? generateX25519();
    this.nonce = newNonce(opts.nonce);
    this.limits = opts.limits ?? DEFAULT_LIMITS;
  }

  /** Max frame body the reader should allow for the NEXT frame. */
  get maxFrameBody(): number {
    return this.state === 'await-server-auth' ? this.limits.frame.authBody : this.limits.frame.handshakeBody;
  }

  /** The verification code, available once the hello has been processed. */
  get sas(): string | undefined {
    return this.secrets?.sas;
  }

  get finished(): boolean {
    return this.state === 'done';
  }

  /** Step 1: returns the commit frame to send. */
  start(): Buffer {
    if (this.state !== 'init') throw new CryptoError('state');
    this.frame1 = handshakeFrame(MSG_COMMIT, commitDigest(this.eph.publicKey, this.nonce));
    this.state = 'await-hello';
    return this.frame1;
  }

  /** Feed the next complete frame from the server. Any throw means: close the connection. */
  receive(frame: Uint8Array): HandshakeStep {
    try {
      switch (this.state) {
        case 'await-hello':
          return this.onHello(frame);
        case 'await-server-auth':
          return this.onServerAuth(frame);
        default:
          throw new CryptoError('state');
      }
    } catch (e) {
      // A stray frame after completion is refused but must not un-finish a good handshake.
      if (this.state !== 'done') this.state = 'failed';
      throw e instanceof CryptoError ? e : new CryptoError('handshake');
    }
  }

  private onHello(frame: Uint8Array): HandshakeStep {
    const body = parseHandshakeFrame(frame, MSG_HELLO, HELLO_BODY);
    const ephS = body.subarray(0, X25519_KEY_LEN);
    // body[32..64] is nonceS: it only enters the transcript hash.
    this.frame2 = Buffer.from(frame);
    // Step 3: reveal our ephemeral key and nonce so the server can check the earlier commit.
    this.frame3 = handshakeFrame(MSG_REVEAL, this.eph.publicKey, this.nonce);
    this.h = transcriptHash(this.frame1!, this.frame2, this.frame3);
    const ss = x25519SharedSecret(this.eph, ephS); // rejects all-zero
    this.secrets = deriveSession(ss, this.h);
    this.cipher = new FrameCipher(this.secrets.keyC2S, this.secrets.keyS2C, { limits: this.limits });

    // Step 4: our encrypted auth. sig_c = Ed25519("openfile/v1 client auth" ‖ H ‖ pk_c).
    const pk = this.opts.identity.publicKey;
    const sig = this.opts.identity.sign(clientAuthSigInput(this.h, pk));
    const auth = this.cipher.seal(1, encodeAuthPayload({ publicKey: pk, signature: sig, ...this.opts.self }, this.limits));
    this.state = 'await-server-auth';
    return { send: [this.frame3, auth] };
  }

  private onServerAuth(frame: Uint8Array): HandshakeStep {
    // Defence in depth: the FrameReader enforces this too, but the handshake knows its own state.
    if (frame.length - HEADER_BYTES > this.limits.frame.authBody) throw new CryptoError('frame');
    const opened = this.cipher!.open(frame);
    if (opened.type !== FRAME_CONTROL) throw new CryptoError('auth');
    const parsed = parseAuthPayload(opened.payload, this.limits);
    if (!parsed.ok) throw new CryptoError('auth');
    const a = parsed.value;
    const deviceId = deviceIdFromPublicKey(a.publicKey);
    // The server must be the device the user picked. Reported to the user as "Identity mismatch".
    if (!equalConstTime(Buffer.from(deviceId), Buffer.from(this.opts.expectedDeviceId))) {
      throw new CryptoError('identity-mismatch', 'Identity mismatch');
    }
    const input = serverAuthSigInput(this.h!, this.opts.identity.publicKey, a.publicKey);
    if (!verifySignature(a.publicKey, input, a.signature)) throw new CryptoError('auth');
    this.state = 'done';
    const { name, host, editor } = a;
    return {
      send: [],
      done: {
        sas: this.secrets!.sas,
        transcriptHash: this.h!,
        peer: { publicKey: a.publicKey, deviceId, name, host, editor },
        cipher: this.cipher!,
      },
    };
  }
}

export type ServerHandshakeOptions = CommonOptions;

type ServerState = 'await-commit' | 'await-reveal' | 'await-client-auth' | 'done' | 'failed';

/** Responder (the receiver / "S"). Drive with receive() for each frame from the client. */
export class ServerHandshake {
  private state: ServerState = 'await-commit';
  private readonly eph: X25519KeyPair;
  private readonly nonce: Buffer;
  private readonly limits: Limits;
  private frame1: Buffer | undefined;
  private frame2: Buffer | undefined;
  private commit: Buffer | undefined;
  private h: Buffer | undefined;
  private secrets: SessionSecrets | undefined;
  private cipher: FrameCipher | undefined;

  constructor(private readonly opts: ServerHandshakeOptions) {
    this.eph = opts.ephemeral ?? generateX25519();
    this.nonce = newNonce(opts.nonce);
    this.limits = opts.limits ?? DEFAULT_LIMITS;
  }

  get maxFrameBody(): number {
    return this.state === 'await-client-auth' ? this.limits.frame.authBody : this.limits.frame.handshakeBody;
  }

  /** The verification code, available once the reveal has been verified (before auth completes). */
  get sas(): string | undefined {
    return this.secrets?.sas;
  }

  get finished(): boolean {
    return this.state === 'done';
  }

  receive(frame: Uint8Array): HandshakeStep {
    try {
      switch (this.state) {
        case 'await-commit':
          return this.onCommit(frame);
        case 'await-reveal':
          return this.onReveal(frame);
        case 'await-client-auth':
          return this.onClientAuth(frame);
        default:
          throw new CryptoError('state');
      }
    } catch (e) {
      // A stray frame after completion is refused but must not un-finish a good handshake.
      if (this.state !== 'done') this.state = 'failed';
      throw e instanceof CryptoError ? e : new CryptoError('handshake');
    }
  }

  private onCommit(frame: Uint8Array): HandshakeStep {
    this.commit = Buffer.from(parseHandshakeFrame(frame, MSG_COMMIT, COMMIT_BODY));
    this.frame1 = Buffer.from(frame);
    this.frame2 = handshakeFrame(MSG_HELLO, this.eph.publicKey, this.nonce);
    this.state = 'await-reveal';
    return { send: [this.frame2] };
  }

  private onReveal(frame: Uint8Array): HandshakeStep {
    const body = parseHandshakeFrame(frame, MSG_REVEAL, REVEAL_BODY);
    const ephC = body.subarray(0, X25519_KEY_LEN);
    const nonceC = body.subarray(X25519_KEY_LEN, X25519_KEY_LEN + NONCE_LEN);
    // The client committed to (ephC, nonceC) before seeing ours; a mismatch means it tried to change
    // them after the fact (e.g. a relay grinding for a favourable code).
    if (!equalConstTime(commitDigest(ephC, nonceC), this.commit!)) throw new CryptoError('commit');
    this.h = transcriptHash(this.frame1!, this.frame2!, frame);
    const ss = x25519SharedSecret(this.eph, ephC); // rejects all-zero
    this.secrets = deriveSession(ss, this.h);
    this.cipher = new FrameCipher(this.secrets.keyS2C, this.secrets.keyC2S, { limits: this.limits });
    this.state = 'await-client-auth';
    return { send: [] };
  }

  private onClientAuth(frame: Uint8Array): HandshakeStep {
    if (frame.length - HEADER_BYTES > this.limits.frame.authBody) throw new CryptoError('frame');
    const opened = this.cipher!.open(frame);
    if (opened.type !== FRAME_CONTROL) throw new CryptoError('auth');
    const parsed = parseAuthPayload(opened.payload, this.limits);
    if (!parsed.ok) throw new CryptoError('auth');
    const a = parsed.value;
    if (!verifySignature(a.publicKey, clientAuthSigInput(this.h!, a.publicKey), a.signature)) {
      throw new CryptoError('auth');
    }
    // sig_s binds H and BOTH identity keys, so the client knows we saw its key, not a relay's.
    const pkS = this.opts.identity.publicKey;
    const sigS = this.opts.identity.sign(serverAuthSigInput(this.h!, a.publicKey, pkS));
    const reply = this.cipher!.seal(1, encodeAuthPayload({ publicKey: pkS, signature: sigS, ...this.opts.self }, this.limits));
    this.state = 'done';
    const { name, host, editor } = a;
    return {
      send: [reply],
      done: {
        sas: this.secrets!.sas,
        transcriptHash: this.h!,
        peer: { publicKey: a.publicKey, deviceId: deviceIdFromPublicKey(a.publicKey), name, host, editor },
        cipher: this.cipher!,
      },
    };
  }
}
