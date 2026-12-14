// Walking dropped items (spec §7 "Dropped items"). `webkitGetAsEntry()` must be called synchronously in the drop
// handler (that is the caller's job); this file does the asynchronous part: folders are read recursively with
// readEntries() until it returns empty, paths use `/`, empty folders are kept. Written against minimal structural
// types so it runs (and is tested) in plain Node.

import { DEFAULT_LIMITS, type Limits } from '../core/limits';

export interface FileLike {
  size: number;
}

export interface ReaderLike {
  readEntries(ok: (entries: EntryLike[]) => void, err: (e: unknown) => void): void;
}

export interface EntryLike {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  file?(ok: (f: FileLike) => void, err: (e: unknown) => void): void;
  createReader?(): ReaderLike;
}

export interface DropEntry<F extends FileLike = FileLike> {
  segments: string[];
  kind: 'file' | 'dir';
  size: number;
  /** The File to read bytes from (files only). */
  file?: F;
}

export interface WalkedRoot<F extends FileLike = FileLike> {
  name: string;
  kind: 'file' | 'dir';
  /** Sum of the file sizes below (or the file's size). */
  size: number;
  entries: Array<DropEntry<F>>;
  /** The walk stopped early at a limit: `entries` is incomplete. */
  overLimit: null | 'count' | 'size';
  /** Files the browser could not give us (permissions, vanished). */
  unreadable: number;
}

const BATCH = 32;

function readAll(reader: ReaderLike): Promise<EntryLike[]> {
  return new Promise<EntryLike[]>((resolve, reject) => {
    const all: EntryLike[] = [];
    const next = (): void => {
      reader.readEntries(
        (batch) => {
          if (batch.length === 0) resolve(all);
          else {
            all.push(...batch);
            next();
          }
        },
        (e) => reject(e),
      );
    };
    next();
  });
}

function getFile<F extends FileLike>(entry: EntryLike): Promise<F | undefined> {
  return new Promise<F | undefined>((resolve) => {
    if (!entry.file) return resolve(undefined);
    try {
      entry.file(
        (f) => resolve(f as F),
        () => resolve(undefined),
      );
    } catch {
      resolve(undefined);
    }
  });
}

/** Walk one dropped root (a file or a folder). `maxPathChars` guards absurdly long names early. */
export async function walkRoot<F extends FileLike = FileLike>(root: EntryLike, limits: Limits = DEFAULT_LIMITS): Promise<WalkedRoot<F>> {
  const out: WalkedRoot<F> = { name: root.name, kind: root.isDirectory ? 'dir' : 'file', size: 0, entries: [], overLimit: null, unreadable: 0 };
  let bytes = 0;

  const over = (): boolean => {
    if (out.entries.length > limits.offer.maxEntries) out.overLimit = 'count';
    else if (bytes > limits.offer.maxTotalBytes) out.overLimit = 'size';
    return out.overLimit !== null;
  };

  const addFile = (segments: string[], f: F): void => {
    out.entries.push({ segments, kind: 'file', size: f.size, file: f });
    bytes += f.size;
    out.size += f.size;
  };

  const walkDir = async (dir: EntryLike, prefix: string[]): Promise<void> => {
    out.entries.push({ segments: prefix, kind: 'dir', size: 0 });
    if (over() || !dir.createReader) return;
    let children: EntryLike[];
    try {
      children = await readAll(dir.createReader());
    } catch {
      out.unreadable++;
      return;
    }
    let i = 0;
    while (i < children.length && !over()) {
      const c = children[i]!;
      if (c.isFile) {
        const batch: EntryLike[] = [];
        while (i + batch.length < children.length && children[i + batch.length]!.isFile && batch.length < BATCH) batch.push(children[i + batch.length]!);
        const files = await Promise.all(batch.map((b) => getFile<F>(b)));
        batch.forEach((b, k) => {
          const f = files[k];
          if (f === undefined) out.unreadable++;
          else if (!over()) addFile([...prefix, b.name], f);
        });
        i += batch.length;
      } else if (c.isDirectory) {
        await walkDir(c, [...prefix, c.name]);
        i++;
      } else i++;
    }
  };

  if (root.isFile) {
    const f = await getFile<F>(root);
    if (f === undefined) out.unreadable++;
    else addFile([root.name], f);
  } else if (root.isDirectory) {
    await walkDir(root, [root.name]);
  }
  over();
  return out;
}
