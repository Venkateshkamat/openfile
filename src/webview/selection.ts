// The staged selection of DROPPED items, held in the webview together with the File objects (spec §7: the bytes
// stay here until the engine pulls them). Pure and DOM-free: it only needs `size` from a File. Limits are
// checked here as well, for instant feedback (the engine enforces them again).

import { DEFAULT_LIMITS, type Limits } from '../core/limits';
import type { DroppedItem } from '../host/protocol';
import type { DropEntry, FileLike, WalkedRoot } from './dnd';

export interface TopItem {
  /** Index into the selection (what remove() takes). */
  index: number;
  name: string;
  kind: 'file' | 'dir';
  size: number;
  /** Files and folders inside, for "12 files". */
  entryCount: number;
}

export class DroppedSelection<F extends FileLike = FileLike> {
  private roots: Array<WalkedRoot<F>> = [];

  constructor(private readonly limits: Limits = DEFAULT_LIMITS) {}

  get isEmpty(): boolean {
    return this.roots.length === 0;
  }

  /** Add walked roots. Returns how many files could not be read. */
  add(walked: ReadonlyArray<WalkedRoot<F>>): number {
    let unreadable = 0;
    for (const w of walked) {
      unreadable += w.unreadable;
      if (w.entries.length === 0 && w.overLimit === null) continue; // nothing usable (e.g. an unreadable file)
      this.roots.push(w);
    }
    return unreadable;
  }

  remove(index: number): void {
    if (Number.isSafeInteger(index) && index >= 0 && index < this.roots.length) this.roots.splice(index, 1);
  }

  clear(): void {
    this.roots = [];
  }

  get totalBytes(): number {
    let n = 0;
    for (const r of this.roots) n += r.size;
    return n;
  }

  get entryCount(): number {
    let n = 0;
    for (const r of this.roots) n += r.entries.length;
    return n;
  }

  get overLimit(): null | 'count' | 'size' {
    if (this.roots.some((r) => r.overLimit === 'count') || this.entryCount > this.limits.offer.maxEntries) return 'count';
    if (this.roots.some((r) => r.overLimit === 'size') || this.totalBytes > this.limits.offer.maxTotalBytes) return 'size';
    return null;
  }

  top(): TopItem[] {
    return this.roots.map((r, index) => ({ index, name: r.name, kind: r.kind, size: r.size, entryCount: r.entries.length }));
  }

  /** The flat entry list in offer order. */
  entries(): Array<DropEntry<F>> {
    const out: Array<DropEntry<F>> = [];
    for (const r of this.roots) for (const e of r.entries) out.push(e);
    return out;
  }

  /** What the `send` message carries (no File objects, no absolute paths: only names the user dropped). */
  toItems(): DroppedItem[] {
    return this.entries().map((e) => ({ segments: [...e.segments], kind: e.kind, size: e.size }));
  }
}
