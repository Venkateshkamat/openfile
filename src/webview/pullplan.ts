// Answering an engine `pull` (spec §7): which byte ranges of which dropped files make up the next `maxBytes`
// bytes of the offer-ordered stream, starting at (entryIndex, offset). A reply may run on into the following
// entries; zero-byte files that sit between data are listed as zero-length segments (in order), exactly what
// the engine's verifier accepts. Pure, so it is tested against the real pulled source.

import type { PullSegmentMsg } from '../host/protocol';

export interface PlanEntry {
  kind: 'file' | 'dir';
  size: number;
}

export type Plan = { ok: true; segments: PullSegmentMsg[] } | { ok: false; error: string };

export function planPull(entries: readonly PlanEntry[], entryIndex: number, offset: number, maxBytes: number): Plan {
  if (!Number.isSafeInteger(entryIndex) || !Number.isSafeInteger(offset) || !Number.isSafeInteger(maxBytes) || maxBytes <= 0 || offset < 0) {
    return { ok: false, error: 'Bad pull request.' };
  }
  const first = entries[entryIndex];
  if (!first || first.kind !== 'file' || offset >= first.size) return { ok: false, error: 'That range does not exist.' };

  const out: PullSegmentMsg[] = [];
  let remaining = maxBytes;
  let i = entryIndex;
  let off = offset;
  for (;;) {
    const e = entries[i]!;
    const take = Math.min(remaining, e.size - off);
    out.push({ entryIndex: i, offset: off, length: take });
    remaining -= take;
    if (remaining === 0) break;
    // The entry is exhausted and more bytes are wanted: walk on to the next entry that carries data.
    const zeros: PullSegmentMsg[] = [];
    let j = i + 1;
    while (j < entries.length) {
      const n = entries[j]!;
      if (n.kind === 'file' && n.size > 0) break;
      if (n.kind === 'file') zeros.push({ entryIndex: j, offset: 0, length: 0 });
      j++;
    }
    if (j >= entries.length) return { ok: false, error: 'The selection ended before the requested range.' };
    out.push(...zeros);
    i = j;
    off = 0;
  }
  return { ok: true, segments: out };
}
