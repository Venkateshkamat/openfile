import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { afterEach, describe, it } from 'mocha';
import { createPulledSource, scanDiskPaths, type ByteSource, type PullResponse } from '../../../src/core/transfer';
import type { RawEntry } from '../../../src/core/paths';
import {
  cleanupTmp,
  makeTmp,
  makeTree,
  readTree,
  rnd,
  sha,
  startHarness,
  startSend,
  stopAll,
  tempDirsIn,
  waitFor,
  waitResults,
} from './helpers';

afterEach(async () => {
  await stopAll();
  await cleanupTmp();
});

describe('p2b end-to-end: disk sources over real TCP', () => {
  it('sends a single file byte-for-byte', async () => {
    const h = await startHarness();
    const src = makeTmp('src');
    const data = rnd(150_000);
    makeTree(src, { 'hello.bin': data });
    const run = startSend(h, await scanDiskPaths([path.join(src, 'hello.bin')]));
    const r = await run.result;
    assert.equal(r.status, 'delivered');
    if (r.status !== 'delivered') return;
    assert.deepEqual(r.delivered, ['hello.bin']);
    assert.deepEqual(r.failed, []);
    assert.equal(r.sentBytes, 150_000);
    assert.equal(r.peer.deviceId, h.identity.deviceId);
    assert.deepEqual(readTree(h.dest), { 'hello.bin': sha(data) });
    await waitResults(h);
    assert.equal(h.results[0]!.status, 'completed');
    assert.equal(h.results[0]!.receivedBytes, 150_000);
    assert.deepEqual(tempDirsIn(h.dest), []);
  });

  it('sends many files, nested folders, empty files and empty dirs', async () => {
    const h = await startHarness();
    const src = makeTmp('src');
    const spec: Record<string, Buffer | string> = {
      'proj/': '',
      'proj/a.txt': 'alpha',
      'proj/empty.txt': '',
      'proj/emptydir/': '',
      'proj/sub/deep/er/file.bin': rnd(70_000),
      'proj/sub/other.bin': rnd(1),
      'proj/sub/z.bin': rnd(65_536),
      'solo.txt': 'solo',
    };
    for (let i = 0; i < 120; i++) spec[`proj/many/f${i}.dat`] = rnd(i * 37);
    makeTree(src, spec);
    const source = await scanDiskPaths([path.join(src, 'proj'), path.join(src, 'solo.txt')]);
    const r = await startSend(h, source).result;
    assert.equal(r.status, 'delivered');
    if (r.status !== 'delivered') return;
    assert.deepEqual(r.delivered.sort(), ['proj', 'solo.txt']);
    const got = readTree(h.dest);
    const want = readTree(src);
    assert.deepEqual(got, want);
    assert.equal(got['proj/emptydir'], 'DIR');
    assert.equal(got['proj/empty.txt'], sha(''));
    assert.equal(fs.readdirSync(path.join(h.dest, 'proj/emptydir')).length, 0);
  });

  it('a transfer whose total size is 0 bytes (only empty files and dirs) completes', async () => {
    const h = await startHarness();
    const src = makeTmp('src');
    makeTree(src, { 'd/': '', 'd/e/': '', 'z.txt': '' });
    const r = await startSend(h, await scanDiskPaths([path.join(src, 'd'), path.join(src, 'z.txt')])).result;
    assert.equal(r.status, 'delivered');
    assert.deepEqual(readTree(h.dest), { d: 'DIR', 'd/e': 'DIR', 'z.txt': sha('') });
  });

  it('preserves binary data exactly across frame boundaries (hash compare)', async () => {
    const h = await startHarness();
    const src = makeTmp('src');
    const sizes = [1, 65535, 65536, 65537, 131072, 200_001];
    const spec: Record<string, Buffer> = {};
    sizes.forEach((n, i) => (spec[`f${i}.bin`] = rnd(n)));
    makeTree(src, spec);
    const r = await startSend(h, await scanDiskPaths(Object.keys(spec).map((k) => path.join(src, k)))).result;
    assert.equal(r.status, 'delivered');
    assert.deepEqual(readTree(h.dest), readTree(src));
  });

  it('streams a 50 MB file with bounded memory: the source never runs ahead of the network and disk', async function () {
    this.timeout(60_000);
    const h = await startHarness();
    const src = makeTmp('src');
    const big = path.join(src, 'big.bin');
    const fd = fs.openSync(big, 'w');
    const block = rnd(1024 * 1024);
    for (let i = 0; i < 50; i++) fs.writeSync(fd, block);
    fs.closeSync(fd);
    const expectHash = sha(fs.readFileSync(big));

    // Count what the source has produced and compare with what has reached the receiver's disk. If
    // anything buffered the file, "in flight" would approach 50 MB; with backpressure at every hop it is
    // bounded by socket buffers. Also sample the sender's socket write queue (net.Socket.writableLength).
    const inner = await scanDiskPaths([big]);
    let produced = 0;
    let largestChunk = 0;
    const counting: ByteSource = {
      entries: inner.entries,
      totalBytes: inner.totalBytes,
      skipped: inner.skipped,
      renamed: inner.renamed,
      async *chunks(signal) {
        for await (const c of inner.chunks(signal)) {
          produced += c.data.length;
          largestChunk = Math.max(largestChunk, c.data.length);
          yield c;
        }
      },
      dispose: () => inner.dispose(),
    };
    let maxInFlight = 0;
    let maxQueued = 0;
    let sock: net.Socket | undefined;
    const sample = setInterval(() => {
      let written = -1;
      try {
        const tmp = fs.readdirSync(h.dest).find((n) => n.startsWith('.openfile-'));
        if (tmp) written = fs.statSync(path.join(h.dest, tmp, 'big.bin')).size;
      } catch {
        /* between create and rename */
      }
      // Only sample while the file is being received (not before it exists or after placement).
      if (written >= 0 && written < 50 * 1024 * 1024) maxInFlight = Math.max(maxInFlight, produced - written);
      if (sock) maxQueued = Math.max(maxQueued, sock.writableLength);
    }, 3);
    let run;
    try {
      run = startSend(h, counting, { connect: (c) => (sock = net.connect({ host: c.host, port: c.port })) });
      await run.result;
    } finally {
      clearInterval(sample);
    }
    const r = await run.result;
    assert.equal(r.status, 'delivered');
    assert.equal(sha(fs.readFileSync(path.join(h.dest, 'big.bin'))), expectHash);
    assert.ok(largestChunk <= 64 * 1024, `chunks are <= 64 KiB (largest ${largestChunk})`);
    assert.ok(maxInFlight < 20 * 1024 * 1024, `bytes in flight peaked at ${(maxInFlight / 1048576).toFixed(1)} MB`);
    assert.ok(maxQueued < 1024 * 1024, `sender socket queue peaked at ${maxQueued} bytes`);
    // progress: throttled, final value is the full size
    assert.ok(run.progress.length >= 1);
    assert.equal(run.progress[run.progress.length - 1]!.sentBytes, 50 * 1024 * 1024);
    assert.ok(h.progress.length >= 1);
    assert.equal(h.progress[h.progress.length - 1]!.receivedBytes, 50 * 1024 * 1024);
  });

  it('sanitizes and dedupes names before sending', async () => {
    const h = await startHarness();
    const src = makeTmp('src');
    makeTree(src, { 'a/x.txt': '1', 'b/x.txt': '2', 'we:ird?.txt': '3', 'CON.txt': '4' });
    const source = await scanDiskPaths([path.join(src, 'a/x.txt'), path.join(src, 'b/x.txt'), path.join(src, 'we:ird?.txt'), path.join(src, 'CON.txt')]);
    assert.deepEqual(source.entries.map((e) => e.path), ['x.txt', 'x (1).txt', 'we_ird_.txt', '_CON.txt']);
    const r = await startSend(h, source).result;
    assert.equal(r.status, 'delivered');
    assert.deepEqual(Object.keys(readTree(h.dest)).sort(), ['_CON.txt', 'we_ird_.txt', 'x (1).txt', 'x.txt']);
  });

  it('reports the receiver identity and the sas on both sides', async () => {
    const h = await startHarness();
    const src = makeTmp('src');
    makeTree(src, { 'a.txt': 'a' });
    const run = startSend(h, await scanDiskPaths([path.join(src, 'a.txt')]));
    const r = await run.result;
    assert.equal(r.status, 'delivered');
    await waitRequests(h);
    assert.equal(run.confirms.length, 1);
    assert.equal(h.requests[0]!.sas, run.confirms[0]);
    assert.match(run.confirms[0]!, /^\d{3} \d{3}$/);
    assert.equal(h.requests[0]!.peer.name, 'Alice');
    assert.equal(h.requests[0]!.peer.editor, 'VS Code');
    assert.equal(h.requests[0]!.needsVerification, true);
  });
});

async function waitRequests(h: { requests: unknown[] }): Promise<void> {
  await waitFor(() => h.requests.length >= 1, 'a request');
}

describe('p2b end-to-end: pulled (dropped) source over real TCP', () => {
  function fakeWebview(files: Record<string, Buffer>, order: string[]): {
    items: RawEntry[];
    pull: (seq: number, entryIndex: number, offset: number, maxBytes: number) => Promise<PullResponse>;
    log: Array<{ seq: number; entryIndex: number; offset: number; maxBytes: number }>;
    maxOutstanding: () => number;
  } {
    const items: RawEntry[] = order.map((p) => {
      if (p.endsWith('/')) return { segments: p.slice(0, -1).split('/'), kind: 'dir' as const, size: 0 };
      return { segments: p.split('/'), kind: 'file' as const, size: files[p]!.length };
    });
    const log: Array<{ seq: number; entryIndex: number; offset: number; maxBytes: number }> = [];
    let outstanding = 0;
    let maxOut = 0;
    const pull = async (seq: number, entryIndex: number, offset: number, maxBytes: number): Promise<PullResponse> => {
      log.push({ seq, entryIndex, offset, maxBytes });
      outstanding++;
      maxOut = Math.max(maxOut, outstanding);
      await new Promise((r) => setTimeout(r, 2 + (seq % 3)));
      outstanding--;
      // continue into following entries, with zero-length segments for empty files
      const segments: Array<{ entryIndex: number; offset: number; length: number }> = [];
      const parts: Buffer[] = [];
      let left = maxBytes;
      let ei = entryIndex;
      let off = offset;
      while (left > 0 && ei < items.length) {
        const it = items[ei]!;
        if (it.kind === 'dir') {
          ei++;
          off = 0;
          continue;
        }
        const buf = files[order[ei]!]!;
        if (buf.length === 0) {
          segments.push({ entryIndex: ei, offset: 0, length: 0 });
          ei++;
          off = 0;
          continue;
        }
        const n = Math.min(left, buf.length - off);
        segments.push({ entryIndex: ei, offset: off, length: n });
        parts.push(buf.subarray(off, off + n));
        left -= n;
        off += n;
        if (off >= buf.length) {
          ei++;
          off = 0;
        }
      }
      return { segments, payload: Buffer.concat(parts) };
    };
    return { items, pull, log, maxOutstanding: () => maxOut };
  }

  it('transfers dropped files: multi-segment responses, zero-length entries, <= 4 outstanding', async () => {
    const h = await startHarness();
    const files: Record<string, Buffer> = {
      'drop/a.bin': rnd(300_000),
      'drop/empty1': Buffer.alloc(0),
      'drop/b.bin': rnd(10),
      'drop/sub/c.bin': rnd(2_500_000),
      'drop/sub/empty2': Buffer.alloc(0),
      'drop/sub/d.bin': rnd(1_048_577),
      'loose.txt': Buffer.from('loose'),
    };
    const order = ['drop/', 'drop/a.bin', 'drop/empty1', 'drop/b.bin', 'drop/sub/', 'drop/sub/c.bin', 'drop/sub/empty2', 'drop/sub/d.bin', 'loose.txt', 'edir/'];
    const wv = fakeWebview(files, order);
    const source = createPulledSource({ items: wv.items, pull: wv.pull });
    const r = await startSend(h, source).result;
    assert.equal(r.status, 'delivered');
    const got = readTree(h.dest);
    for (const [p, b] of Object.entries(files)) assert.equal(got[p], sha(b), p);
    assert.equal(got['edir'], 'DIR');
    assert.ok(wv.maxOutstanding() <= 4, `max outstanding ${wv.maxOutstanding()}`);
    assert.ok(wv.maxOutstanding() >= 2, 'pulls are pipelined');
    for (const p of wv.log) assert.ok(p.maxBytes <= 1024 * 1024);
    // pulls are planned over the global byte stream
    assert.equal(wv.log[0]!.offset, 0);
  });

  it('a failed pull aborts the transfer with "<name> changed or was deleted" and writes nothing', async () => {
    const h = await startHarness();
    const files: Record<string, Buffer> = { 'a.bin': rnd(100), 'b.bin': rnd(3_000_000) };
    const wv = fakeWebview(files, ['a.bin', 'b.bin']);
    let calls = 0;
    const pull: typeof wv.pull = async (...args) => {
      if (++calls === 2) throw new Error('file vanished');
      return wv.pull(...args);
    };
    const r = await startSend(h, createPulledSource({ items: wv.items, pull })).result;
    assert.equal(r.status, 'source-error');
    if (r.status !== 'source-error') return;
    assert.match(r.message, /changed or was deleted/);
    await waitResults(h);
    assert.notEqual(h.results[0]!.status, 'completed');
    assert.deepEqual(readTree(h.dest), {});
    assert.deepEqual(tempDirsIn(h.dest), [], 'the result is reported only after the temp dir is removed');
  });

  it('a short read aborts the transfer', async () => {
    const h = await startHarness();
    const files: Record<string, Buffer> = { 'a.bin': rnd(5000) };
    const wv = fakeWebview(files, ['a.bin']);
    const pull: typeof wv.pull = async (...args) => {
      const r = await wv.pull(...args);
      return { segments: [{ ...r.segments[0]!, length: r.segments[0]!.length - 1 }], payload: r.payload.subarray(0, r.payload.length - 1) };
    };
    const r = await startSend(h, createPulledSource({ items: wv.items, pull })).result;
    assert.equal(r.status, 'source-error');
  });
});
