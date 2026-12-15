// Key primitives (Ed25519 identity, X25519 ephemeral, device id). Re-exported from crypto.ts, which
// is the public entry point. Kept separate so protocol.ts can verify signatures without importing
// the handshake (which imports protocol.ts).

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  randomBytes,
  sign as nodeSign,
  verify as nodeVerify,
  type KeyObject,
} from 'node:crypto';
import { decodeBase64Strict } from './bytes';

export class CryptoError extends Error {
  /** Local diagnostics only. Never put this on the wire: spec says failures close without details. */
  readonly code: string;
  constructor(code: string, message = 'cryptographic failure') {
    super(message);
    this.name = 'CryptoError';
    this.code = code;
  }
}

// DER prefixes: wrapping a raw 32-byte key in the fixed ASN.1 header lets Node import raw keys.
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
const X25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');

export const ED25519_KEY_LEN = 32;
export const ED25519_SIG_LEN = 64;
export const X25519_KEY_LEN = 32;
export const DEVICE_ID_BYTES = 16;

function need32(b: Uint8Array, what: string): Buffer {
  if (!(b instanceof Uint8Array) || b.length !== 32) throw new CryptoError('key-length', `${what} must be 32 bytes`);
  return Buffer.from(b);
}

// ---- Ed25519 identity ----------------------------------------------------------------------

/** Device id (spec §5): first 16 bytes of SHA-256(raw Ed25519 public key), lowercase hex (32 chars). */
export function deviceIdFromPublicKey(publicKey: Uint8Array): string {
  return createHash('sha256').update(publicKey).digest().subarray(0, DEVICE_ID_BYTES).toString('hex');
}

/** Short fingerprint (spec §5): '#' + first 4 hex characters of the device id. */
export function shortFingerprint(deviceId: string): string {
  return '#' + deviceId.slice(0, 4);
}

export function isDeviceId(s: unknown): s is string {
  return typeof s === 'string' && /^[0-9a-f]{32}$/.test(s);
}

/**
 * Verify an Ed25519 signature. Total: any malformed key/signature yields false, never throws,
 * because keys and signatures arrive from untrusted peers.
 */
export function verifySignature(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean {
  try {
    if (publicKey.length !== ED25519_KEY_LEN || signature.length !== ED25519_SIG_LEN) return false;
    const key = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, publicKey]),
      format: 'der',
      type: 'spki',
    });
    return nodeVerify(null, message, key, signature);
  } catch {
    return false;
  }
}

/** An Ed25519 identity. The private seed never leaves except through serialize()/exportSeed(). */
export class Identity {
  private constructor(
    private readonly priv: KeyObject,
    /** Raw 32-byte public key. */
    readonly publicKey: Buffer,
  ) {}

  static generate(): Identity {
    return Identity.fromSeed(randomBytes(32));
  }

  /** Import from the raw 32-byte Ed25519 seed (RFC 8032 "secret key"). */
  static fromSeed(seed: Uint8Array): Identity {
    const priv = createPrivateKey({
      key: Buffer.concat([ED25519_PKCS8_PREFIX, need32(seed, 'seed')]),
      format: 'der',
      type: 'pkcs8',
    });
    const spki = createPublicKey(priv).export({ format: 'der', type: 'spki' });
    return new Identity(priv, Buffer.from(spki.subarray(spki.length - 32)));
  }

  /** Raw 32-byte seed. SENSITIVE: only for SecretStorage / key file. */
  exportSeed(): Buffer {
    const pkcs8 = this.priv.export({ format: 'der', type: 'pkcs8' });
    return Buffer.from(pkcs8.subarray(pkcs8.length - 32));
  }

  /** Versioned string for SecretStorage: `{"v":1,"seed":"<base64>"}`. */
  serialize(): string {
    return JSON.stringify({ v: 1, seed: this.exportSeed().toString('base64') });
  }

  static deserialize(text: string): Identity {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new CryptoError('bad-key-store', 'stored key is not valid');
    }
    const o = parsed as { v?: unknown; seed?: unknown } | null;
    if (!o || o.v !== 1 || typeof o.seed !== 'string') throw new CryptoError('bad-key-store', 'stored key is not valid');
    const seed = decodeBase64Strict(o.seed, 32);
    if (!seed) throw new CryptoError('bad-key-store', 'stored key is not valid');
    return Identity.fromSeed(seed);
  }

  get deviceId(): string {
    return deviceIdFromPublicKey(this.publicKey);
  }

  get fingerprint(): string {
    return shortFingerprint(this.deviceId);
  }

  sign(message: Uint8Array): Buffer {
    return nodeSign(null, message, this.priv);
  }
}

// ---- X25519 ephemeral ----------------------------------------------------------------------

export interface X25519KeyPair {
  /** Raw 32-byte public key (goes on the wire). */
  readonly publicKey: Buffer;
  readonly privateKey: KeyObject;
}

export function generateX25519(): X25519KeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('x25519');
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  return { publicKey: Buffer.from(spki.subarray(spki.length - 32)), privateKey };
}

/** Import a raw 32-byte X25519 private scalar (RFC 7748). For known-answer tests and fixed-key vectors. */
export function x25519FromPrivate(raw: Uint8Array): X25519KeyPair {
  const privateKey = createPrivateKey({
    key: Buffer.concat([X25519_PKCS8_PREFIX, need32(raw, 'x25519 private key')]),
    format: 'der',
    type: 'pkcs8',
  });
  const spki = createPublicKey(privateKey).export({ format: 'der', type: 'spki' });
  return { publicKey: Buffer.from(spki.subarray(spki.length - 32)), privateKey };
}

/**
 * X25519(ownPrivate, peerPublicRaw). Rejects an all-zero shared secret, which is what a
 * small-order peer key produces (RFC 7748 §6.1), since it would let an attacker force a known key.
 */
export function x25519SharedSecret(own: X25519KeyPair, peerPublicRaw: Uint8Array): Buffer {
  const peer = need32(peerPublicRaw, 'peer public key');
  let ss: Buffer;
  try {
    const peerKey = createPublicKey({ key: Buffer.concat([X25519_SPKI_PREFIX, peer]), format: 'der', type: 'spki' });
    ss = diffieHellman({ privateKey: own.privateKey, publicKey: peerKey });
  } catch {
    throw new CryptoError('bad-peer-key');
  }
  // Constant-time-ish all-zero check: OR every byte.
  let acc = 0;
  for (const b of ss) acc |= b;
  if (acc === 0) throw new CryptoError('zero-shared-secret');
  return ss;
}
