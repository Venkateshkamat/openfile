// Avatar helpers shared by the webview (initials + gradient) and tests. Pure.

/** Gradient classes g0..g5 in the stylesheet; index 5 is "me". */
export const GRADIENTS = 6;
export const ME_GRADIENT = 5;

/** Up to two letters: first letters of the first two words ("Sam Lee" -> "SL"), "?" when there is nothing. */
export function initials(name: string): string {
  const words = String(name).trim().split(/\s+/).filter(Boolean);
  const first = (w: string | undefined): string => (w ? (Array.from(w)[0] ?? '') : '');
  const out = (first(words[0]) + first(words[1])).toUpperCase();
  return out === '' ? '?' : out;
}

/** FNV-1a 32-bit. Stable across runs and platforms. */
export function hashString(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** Stable gradient for a peer, from its device id (or name when there is none). Never the "me" gradient. */
export function peerGradient(seed: string): number {
  return hashString(seed) % (GRADIENTS - 1);
}
