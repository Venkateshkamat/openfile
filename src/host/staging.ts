// The disk selection ("choose files…", Explorer) is held HERE, in the host: the webview only ever sees names,
// sizes and counts (spec §8: the webview can never supply a filesystem path). Totals, skipped counts and the
// over-limit verdict come from engine.scanPaths(); for a small selection each path is also scanned on its own so
// the × per item can remove exactly that path.

import path from 'node:path';
import type { EngineApi, ScanResult } from '../core/engine/types';
import { DEFAULT_LIMITS, type Limits } from '../core/limits';
import type { StagedDiskView } from './protocol';

export type StageResult = { ok: true; view: StagedDiskView | null } | { ok: false; error: string };

// SPEC-QUESTION: §8.5 wants a × per staged item; for a selection from disk each item is one path, so the × needs one scan per path.
// Conservative reading: up to 20 paths get it; a larger selection shows the combined list and can only be cleared.
/** At most this many paths get their own scan (each scan walks the tree once more). */
export const PER_ITEM_SCAN_MAX = 20;

type Item = { name: string; kind: 'file' | 'dir'; size: number };

export class DiskStaging {
  private paths: string[] = [];
  private items: Array<Item | undefined> = [];
  private current: StagedDiskView | null = null;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly engine: Pick<EngineApi, 'scanPaths'>,
    private readonly limits: Limits = DEFAULT_LIMITS,
  ) {}

  get view(): StagedDiskView | null {
    return this.current;
  }

  /** The absolute paths to hand to engine.send(). Never given to the webview. */
  get stagedPaths(): readonly string[] {
    return this.paths;
  }

  get isEmpty(): boolean {
    return this.paths.length === 0;
  }

  /** Merge `added` into the selection (same path twice counts once). */
  add(added: readonly string[]): Promise<StageResult> {
    return this.serial(async () => {
      const merged = [...this.paths];
      for (const p of added) if (!merged.includes(p)) merged.push(p);
      if (merged.length > this.limits.engine.maxRpcPaths) return { ok: false as const, error: 'That is too many items to send at once.' };
      return this.rescan(merged);
    });
  }

  remove(index: number): Promise<StageResult> {
    return this.serial(async () => {
      if (!Number.isSafeInteger(index) || index < 0 || index >= this.paths.length || !this.current?.canRemove) {
        return { ok: true as const, view: this.current };
      }
      const rest = this.paths.filter((_, i) => i !== index);
      if (rest.length === 0) {
        this.reset();
        return { ok: true as const, view: null };
      }
      return this.rescan(rest, this.items.filter((_, i) => i !== index));
    });
  }

  clear(): StageResult {
    this.reset();
    return { ok: true, view: null };
  }

  private reset(): void {
    this.paths = [];
    this.items = [];
    this.current = null;
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async rescan(paths: string[], known?: Array<Item | undefined>): Promise<StageResult> {
    const all = await this.engine.scanPaths(paths);
    if (!all.ok) return { ok: false, error: all.error };
    const small = paths.length <= PER_ITEM_SCAN_MAX;
    const items: Array<Item | undefined> = [];
    if (small) {
      for (let i = 0; i < paths.length; i++) {
        const cached = known?.[i];
        if (cached) {
          items.push(cached);
          continue;
        }
        // Reuse the combined result when it is a single path.
        const one: ScanResult = paths.length === 1 ? all : await this.engine.scanPaths([paths[i]!]);
        if (!one.ok) {
          items.push(undefined);
        } else if (one.overLimit) {
          // The walk stopped at a limit: the numbers are lower bounds and the name list is empty.
          items.push({ name: path.basename(paths[i]!) || paths[i]!, kind: 'dir', size: one.totalBytes });
        } else {
          const top = one.topLevel[0];
          items.push(top ? { name: top.name, kind: top.kind, size: top.size } : undefined);
        }
      }
    }
    const perItem = small && items.every((x) => x !== undefined);
    this.paths = paths;
    this.items = items;
    this.current = {
      kind: 'disk',
      items: perItem ? (items as Item[]) : all.topLevel.map((t) => ({ name: t.name, kind: t.kind, size: t.size })),
      itemCount: perItem ? items.length : all.itemCount,
      entryCount: all.entryCount,
      totalBytes: all.totalBytes,
      skipped: { ...all.skipped },
      overLimit: all.overLimit,
      canRemove: perItem,
    };
    return { ok: true, view: this.current };
  }
}
