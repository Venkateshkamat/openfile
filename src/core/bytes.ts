// Small byte/encoding helpers shared by keys.ts and protocol.ts (kept separate to avoid an import cycle).

/**
 * Canonical standard base64 only (padded, no whitespace, no URL alphabet), decoding to exactly
 * `byteLen` bytes. Buffer.from(..., 'base64') is lenient, so we round-trip to reject any
 * non-canonical spelling (malleability).
 */
export function decodeBase64Strict(s: unknown, byteLen: number): Buffer | undefined {
  if (typeof s !== 'string') return undefined;
  const expectedChars = Math.ceil(byteLen / 3) * 4;
  if (s.length !== expectedChars || !/^[A-Za-z0-9+/]*={0,2}$/.test(s)) return undefined;
  const buf = Buffer.from(s, 'base64');
  if (buf.length !== byteLen || buf.toString('base64') !== s) return undefined;
  return buf;
}

export function b64(buf: Uint8Array): string {
  return Buffer.from(buf).toString('base64');
}
