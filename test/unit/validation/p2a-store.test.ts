// Independent adversarial validation of Phase 2a store.ts (spec section 3.5, 9).
// Real temp directories + injected fs wrappers (rename/write failures, partial writes, concurrency probes).

import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'mocha';
import { StateStore, StoreError, STATE_FILE, type HistoryEntry, type StoreFs } from '../../../src/core/store';
import { MAX_PINNED, type PinnedDevice } from '../../../src/core/identity';
import { withLimits } from '../../../src/core/limits';
import { FakeScheduler } from '../../../src/core/scheduler';

const hex = (n: number): string => n.toString(16).padStart(32, '0');
const pinned = (n: number, over: Partial<PinnedDevice> = {}): PinnedDevice => ({
  id: hex(n),
  name: `Name${n}`,
  host: `Host${n}`,
  editor: 'VS Code',
  firstSeen: 1000 + n,
  lastSeen: 2000 + n,
  ...over,
});
const hist = (n: number, over: Partial<HistoryEntry> = {}): HistoryEntry => ({
  id: `h${n}`,
  direction: 'received',
  at: 1_700_000_000_000 + n,
  peerId: hex(n),
  peerName: `P${n}`,
  peerHost: `PH${n}`,
  items: 1,
  bytes: 100 + n,
  names: [`file${n}.txt`],
  status: 'completed',
  paths: [`/Users/me/Downloads/file${n}.txt`],
  ...over,
});

type FsHooks = Partial<{
  [K in keyof StoreFs]: (orig: StoreFs[K], ...args: Parameters<StoreFs[K]>) => ReturnType<StoreFs[K]>;
}>;

function wrapFs(hooks: FsHooks): StoreFs {
  const real = fsp as unknown as Record<string, (...a: unknown[]) => unknown>;
  const names = ['mkdir', 'readFile', 'writeFile', 'rename', 'unlink', 'copyFile'] as const;
  const out: Record<string, unknown> = {};
  for (const n of names) {
    const orig = (...a: unknown[]): unknown => real[n]!.apply(fsp, a);
    const hook = (hooks as Record<string, ((o: unknown, ...a: unknown[]) => unknown) | undefined>)[n];
    out[n] = hook ? (...a: unknown[]) => hook(orig, ...a) : orig;
  }
  return out as unknown as StoreFs;
}

/**
 * Wait (in real time, up to 10 s) until the code under test has armed a timer on the fake scheduler. The writes before the
 * rename are real file-system calls, so how many event-loop turns they take depends on the machine (a fixed number of
 * setImmediate turns is enough on a quick local disk and not on a CI runner).
 */
async function untilPending(sched: FakeScheduler): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (sched.pending().length === 0) {
    assert.ok(Date.now() < deadline, 'the rename retry was never scheduled');
    await new Promise((r) => setTimeout(r, 1));
  }
}

describe('p2a-validation store (spec section 3.5)', () => {
  let dir: string;
  let file: string;
  beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'of-store-'));
    file = path.join(dir, STATE_FILE);
  });
  afterEach(async () => {
    await fsp.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const open = async (opts: Partial<ConstructorParameters<typeof StateStore>[0]> = {}): Promise<StateStore> => {
    const s = new StateStore({ dir, ...opts });
    await s.load();
    return s;
  };
  const tmpFiles = async (): Promise<string[]> => (await fsp.readdir(dir)).filter((f) => f.includes('.tmp-'));

  describe('atomic writes', () => {
    it('a failing rename leaves the OLD state.json byte-identical, removes the temp file, rejects, and the next write carries both changes', async () => {
      let failRename = false;
      const s = await open({ fs: wrapFs({ rename: (o, ...a) => (failRename ? Promise.reject(new Error('EBUSY')) : o(...a)) }) });
      await s.setName('Before');
      const before = await fsp.readFile(file);
      failRename = true;
      await assert.rejects(s.setName('After'), (e: unknown) => e instanceof StoreError && e.code === 'io');
      assert.deepEqual(await fsp.readFile(file), before);
      assert.deepEqual(await tmpFiles(), []);
      assert.equal(s.name, 'After', 'in-memory change kept');
      failRename = false;
      await s.setFirstRunShown();
      const disk = JSON.parse(await fsp.readFile(file, 'utf8'));
      assert.equal(disk.name, 'After');
      assert.equal(disk.firstRunShown, true);
    });

    it('a crash after a PARTIAL temp write (write throws midway, unlink of the temp also fails) never damages state.json', async () => {
      let crash = false;
      const s = await open({
        fs: wrapFs({
          writeFile: async (o, ...a) => {
            if (!crash) return o(...a);
            const [p, data] = a as [string, string];
            await fsp.writeFile(p, String(data).slice(0, 20), { mode: 0o600 });
            throw Object.assign(new Error('power cut'), { code: 'EIO' });
          },
          unlink: (o, ...a) => (crash ? Promise.reject(new Error('process killed')) : o(...a)),
        }),
      });
      await s.setName('Intact');
      const before = await fsp.readFile(file);
      crash = true;
      await assert.rejects(s.setName('Never lands'));
      assert.deepEqual(await fsp.readFile(file), before);
      const leftovers = await tmpFiles();
      assert.equal(leftovers.length, 1, 'the killed process left a partial temp file');
      const fresh = new StateStore({ dir });
      const r = await fresh.load();
      assert.equal(r.status, 'ok');
      assert.equal(fresh.name, 'Intact');
    });

    it('[HAZARD->FIXED] temp files orphaned by a killed process are deleted on load once older than 1 min (fresh ones, possibly a live writer, are kept)', async () => {
      const orphan = path.join(dir, `${STATE_FILE}.tmp-99999-deadbeef-0`);
      const fresh = path.join(dir, `${STATE_FILE}.tmp-99998-cafebabe-0`);
      const unrelated = path.join(dir, 'other.tmp-1');
      for (const f of [orphan, fresh, unrelated]) await fsp.writeFile(f, JSON.stringify({ v: 1, name: 'old copy' }), { mode: 0o600 });
      const old = new Date(Date.now() - 5 * 60_000);
      await fsp.utimes(orphan, old, old);
      await fsp.utimes(unrelated, old, old);
      const s = await open();
      await s.setName('x');
      assert.deepEqual((await tmpFiles()).sort(), [path.basename(fresh), 'other.tmp-1'].sort().filter((f) => f.includes('.tmp-')));
      assert.equal((await fsp.readdir(dir)).includes(path.basename(orphan)), false);
      assert.equal((await fsp.readdir(dir)).includes('other.tmp-1'), true, 'only state.json.tmp-* files are touched');
    });

    it('a state.json over 4 MiB is treated as corrupt: backed up, fresh state', async () => {
      await fsp.writeFile(file, JSON.stringify({ v: 1, name: 'Big', pad: 'x'.repeat(4 * 1024 * 1024 + 10) }));
      const s = new StateStore({ dir });
      const r = await s.load();
      assert.equal(r.status, 'recovered');
      assert.ok(r.backupPath);
      assert.equal(s.name, null);
      assert.equal((await fsp.stat(r.backupPath!)).size > 4 * 1024 * 1024, true);
    });

    it('Windows: rename is retried on EPERM/EBUSY/EACCES 3 times with 100/300/900 ms delays through the scheduler', async () => {
      for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
        const sched = new FakeScheduler();
        let fails = 3;
        let calls = 0;
        const s = await open({
          platform: 'win32',
          scheduler: sched,
          fs: wrapFs({
            rename: (o, ...a) => {
              calls++;
              return fails-- > 0 ? Promise.reject(Object.assign(new Error(code), { code })) : o(...a);
            },
          }),
        });
        let done = false;
        const p = s.setName('Retried').then(() => void (done = true));
        for (const d of [100, 300, 900]) {
          await untilPending(sched);
          assert.deepEqual(sched.pending().map((t) => t.ms), [d]);
          assert.equal(done, false);
          sched.advance(d);
        }
        await p;
        assert.equal(calls, 4);
        assert.equal(JSON.parse(await fsp.readFile(file, 'utf8')).name, 'Retried');
        assert.deepEqual(await tmpFiles(), []);
      }
    });

    it('Windows: a 4th failure (or a non-transient code) fails; other platforms never retry', async () => {
      const sched = new FakeScheduler();
      let calls = 0;
      const s = await open({
        platform: 'win32',
        scheduler: sched,
        fs: wrapFs({ rename: () => (calls++, Promise.reject(Object.assign(new Error('EPERM'), { code: 'EPERM' }))) }),
      });
      const p = s.setName('x');
      p.catch(() => undefined);
      for (const d of [100, 300, 900]) {
        await untilPending(sched);
        sched.advance(d);
      }
      await assert.rejects(p, StoreError);
      assert.equal(calls, 4);
      let n = 0;
      const mac = await open({ platform: 'darwin', fs: wrapFs({ rename: () => (n++, Promise.reject(Object.assign(new Error('EPERM'), { code: 'EPERM' }))) }) });
      await assert.rejects(mac.setName('y'), StoreError);
      assert.equal(n, 1);
      let m = 0;
      const win = await open({ platform: 'win32', scheduler: new FakeScheduler(), fs: wrapFs({ rename: () => (m++, Promise.reject(Object.assign(new Error('EIO'), { code: 'EIO' }))) }) });
      await assert.rejects(win.setName('z'), StoreError);
      assert.equal(m, 1);
    });

    it('state.json is mode 0600 even under a permissive umask', async () => {
      if (process.platform === 'win32') return;
      const old = process.umask(0o000);
      try {
        const s = await open();
        await s.setName('Private');
        assert.equal((await fsp.stat(file)).mode & 0o777, 0o600);
      } finally {
        process.umask(old);
      }
    });

    it('re-creates the storage directory if it vanished between writes', async () => {
      const s = await open();
      await s.setName('A');
      await fsp.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      await s.setName('B');
      assert.equal(JSON.parse(await fsp.readFile(file, 'utf8')).name, 'B');
    });

    it('[HAZARD->FIXED] after a FAILED write the state stays dirty: flush() retries once, rejects while the latest state is not on disk, and resolves once it is', async () => {
      let fail = true;
      const s = await open({ fs: wrapFs({ rename: (o, ...a) => (fail ? Promise.reject(new Error('EBUSY')) : o(...a)) }) });
      await s.setName('Good').catch(() => undefined);
      await assert.rejects(s.flush(), StoreError, 'flush() reports that the latest state is not durable');
      await assert.rejects(fsp.stat(file));
      fail = false;
      await s.flush();
      assert.equal(JSON.parse(await fsp.readFile(file, 'utf8')).name, 'Good', 'the retry wrote the pending change');
      assert.equal(s.name, 'Good');
      await s.flush(); // clean again: resolves without writing
      assert.deepEqual(await tmpFiles(), []);
    });
  });

  describe('serialization and last-write-wins', () => {
    it('never has two writes/renames in flight, every on-disk snapshot is valid JSON, and a burst coalesces', async () => {
      let inflight = 0;
      let maxInflight = 0;
      let renames = 0;
      const snapshots: string[] = [];
      const s = await open({
        fs: wrapFs({
          writeFile: async (o, ...a) => {
            inflight++;
            maxInflight = Math.max(maxInflight, inflight);
            await new Promise((r) => setImmediate(r));
            const res = await o(...a);
            inflight--;
            return res;
          },
          rename: async (o, ...a) => {
            inflight++;
            maxInflight = Math.max(maxInflight, inflight);
            renames++;
            await new Promise((r) => setImmediate(r));
            const res = await o(...a);
            snapshots.push(await fsp.readFile(file, 'utf8'));
            inflight--;
            return res;
          },
        }),
      });
      const ps: Array<Promise<void>> = [];
      for (let i = 0; i < 60; i++) {
        ps.push(s.setName(`Name${i}`));
        if (i % 7 === 0) ps.push(s.addHistory(hist(i)));
        if (i % 11 === 0) ps.push(s.setPinned([pinned(i)]));
        if (i % 13 === 0) ps.push(s.setKeyStore(i % 2 ? 'file' : 'secret'));
      }
      await Promise.all(ps);
      assert.equal(maxInflight, 1);
      assert.ok(renames < ps.length, `coalesced: ${renames} renames for ${ps.length} mutations`);
      for (const snap of snapshots) assert.doesNotThrow(() => JSON.parse(snap));
      const disk = JSON.parse(await fsp.readFile(file, 'utf8'));
      assert.equal(disk.name, 'Name59');
      assert.deepEqual(disk.pinned.map((p: PinnedDevice) => p.id), [hex(55)]);
      assert.equal(disk.keyStore, 'secret'); // last multiple of 13 below 60 is 52, and 52 % 2 === 0
    });

    it('every field of the final in-memory state is exactly what is on disk (last write wins per field)', async () => {
      const s = await open();
      const ps = [
        s.setName('One'),
        s.setName('Two'),
        s.setFirstRunShown(true),
        s.setKeyStore('secret'),
        s.setKeyStore('file'),
        s.setPinned([pinned(1), pinned(2)]),
        s.setPinned([pinned(3)]),
        s.addHistory(hist(1)),
        s.addHistory(hist(2)),
        s.clearHistory(),
        s.addHistory(hist(3)),
        s.setName('Three'),
      ];
      await Promise.all(ps);
      const mem = s.get();
      const disk = JSON.parse(await fsp.readFile(file, 'utf8'));
      assert.deepEqual(disk, JSON.parse(JSON.stringify(mem)));
      assert.equal(mem.name, 'Three');
      assert.equal(mem.keyStore, 'file');
      assert.deepEqual(mem.pinned.map((p) => p.id), [hex(3)]);
      assert.deepEqual(mem.history.map((h) => h.id), ['h3']);
      const reopened = await open();
      assert.deepEqual(reopened.get(), mem);
    });

    it('a mutation made while a failing write is in flight is not lost: it rejects with that batch but the next mutation persists everything', async () => {
      let failures = 1;
      const s = await open({
        fs: wrapFs({
          rename: async (o, ...a) => {
            await new Promise((r) => setImmediate(r));
            if (failures-- > 0) throw new Error('EBUSY');
            return o(...a);
          },
        }),
      });
      const a = s.setName('A');
      const b = s.setFirstRunShown(true);
      const results = await Promise.allSettled([a, b]);
      assert.deepEqual(results.map((r) => r.status), ['rejected', 'rejected']);
      await s.setKeyStore('file');
      const disk = JSON.parse(await fsp.readFile(file, 'utf8'));
      assert.deepEqual([disk.name, disk.firstRunShown, disk.keyStore], ['A', true, 'file']);
    });
  });

  describe('lost-write race', () => {
    it('[BUG][medium] a mutation made in the microtask gap between the drain loop ending and `saving` being cleared is acknowledged but never written', async () => {
      // StateStore.save() returns the *existing* `saving` promise while it is set, but drain() has already
      // decided there is nothing left to write. The hop count that lands in the gap depends on the engine's
      // microtask scheduling, so we sweep it.
      const lost: number[] = [];
      for (let hops = 0; hops < 16; hops++) {
        const d = await fsp.mkdtemp(path.join(os.tmpdir(), 'of-race-'));
        try {
          let st!: StateStore;
          let second: Promise<void> | undefined;
          st = new StateStore({
            dir: d,
            fs: wrapFs({
              rename: async (o, ...a) => {
                const r = await o(...a);
                if (!second) {
                  let p: Promise<void> = Promise.resolve();
                  for (let i = 0; i < hops; i++) p = p.then(() => undefined);
                  second = p.then(() => st.setName('Second'));
                }
                return r;
              },
            }),
          });
          await st.load();
          await st.setName('First');
          await second;
          await new Promise((r) => setTimeout(r, 20));
          const disk = JSON.parse(await fsp.readFile(path.join(d, STATE_FILE), 'utf8')).name as string;
          if (disk !== st.name) lost.push(hops);
        } finally {
          await fsp.rm(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        }
      }
      assert.deepEqual(lost, [], `acknowledged mutations missing from disk for microtask hop counts ${lost.join(',')}`);
    });
  });

  describe('schema validation', () => {
    const writeRaw = async (v: unknown): Promise<void> => fsp.writeFile(file, typeof v === 'string' ? v : JSON.stringify(v));

    it('prototype pollution: __proto__/constructor/prototype keys at every level never reach Object.prototype or the loaded state', async () => {
      const raw =
        '{"v":1,"__proto__":{"polluted":"root"},"constructor":{"prototype":{"polluted":"ctor"}},"name":"Ok","firstRunShown":true,"keyStore":"file",' +
        `"pinned":[{"id":"${hex(1)}","name":"A","host":"H","editor":"E","firstSeen":1,"lastSeen":2,"__proto__":{"polluted":"pin"}}],` +
        `"history":[{"id":"h1","direction":"sent","at":1,"peerId":"${hex(2)}","peerName":"P","peerHost":"H","items":1,"bytes":1,"names":["a"],"status":"completed","__proto__":{"polluted":"hist"},"constructor":{"x":1}}]}`;
      await writeRaw(raw);
      const s = await open();
      assert.equal(({} as Record<string, unknown>).polluted, undefined);
      assert.equal(Object.prototype.hasOwnProperty.call(Object.prototype, 'polluted'), false);
      const st = s.get();
      assert.equal(st.name, 'Ok');
      for (const obj of [st, st.pinned[0], st.history[0]]) {
        assert.deepEqual(Object.keys(obj!).filter((k) => ['__proto__', 'constructor', 'prototype', 'polluted'].includes(k)), []);
      }
      await s.setName('Rewritten');
      const text = await fsp.readFile(file, 'utf8');
      assert.equal(/__proto__|polluted|constructor/.test(text), false, 'hostile keys are not carried into the rewritten file');
    });

    it('wrong types everywhere: loads what is valid, drops the rest with warnings, never throws', async () => {
      await writeRaw({
        v: 1,
        name: 12345,
        firstRunShown: 'yes',
        keyStore: 'cloud',
        pinned: [
          null,
          5,
          'x',
          [],
          { id: 'ABCDEF'.repeat(5) + 'AB', name: 'A', host: 'H', editor: 'E', firstSeen: 1, lastSeen: 2 },
          { id: 'short', name: 'A', host: 'H', editor: 'E', firstSeen: 1, lastSeen: 2 },
          { id: hex(2), name: ['A'], host: 'H', editor: 'E', firstSeen: 1, lastSeen: 2 },
          { id: hex(3), name: 'A', host: 'H', editor: 'E', firstSeen: -1, lastSeen: 2 },
          { id: hex(4), name: 'A', host: 'H', editor: 'E', firstSeen: 1.5, lastSeen: 2 },
          { id: hex(5), name: 'A', host: 'H', editor: 'E', firstSeen: '1', lastSeen: 2 },
          { id: hex(6), name: 'A', host: 'H', editor: 'E', firstSeen: 1, lastSeen: 2 ** 60 },
          { id: hex(7), name: '‮​', host: 'H', editor: 'E', firstSeen: 1, lastSeen: 2 },
          { id: hex(8), name: 'Good', host: 'H', editor: 'E', firstSeen: 1, lastSeen: 2 },
          { id: hex(8), name: 'Dup', host: 'H', editor: 'E', firstSeen: 1, lastSeen: 2 },
        ],
        history: [
          { id: 'ok', direction: 'sent', at: 1, peerId: '', peerName: 'P', items: 1, bytes: 1, names: [], status: 'completed' },
          { id: 'bad id!', direction: 'sent', at: 1, peerId: '', peerName: 'P', items: 1, bytes: 1, names: [], status: 'completed' },
          { id: 'x1', direction: 'sideways', at: 1, peerId: '', peerName: 'P', items: 1, bytes: 1, names: [], status: 'completed' },
          { id: 'x2', direction: 'sent', at: 1, peerId: 'nothex', peerName: 'P', items: 1, bytes: 1, names: [], status: 'completed' },
          { id: 'x3', direction: 'sent', at: 1, peerId: '', peerName: 'P', items: 1, bytes: 1, names: 'a', status: 'completed' },
          { id: 'x4', direction: 'sent', at: 1, peerId: '', peerName: 'P', items: 1, bytes: 1, names: [], status: 'unknown' },
          { id: 'x5', direction: 'sent', at: '1', peerId: '', peerName: 'P', items: 1, bytes: 1, names: [], status: 'completed' },
          { id: 'x6', direction: 'sent', at: 1, peerId: '', peerName: 'P', items: -1, bytes: 1, names: [], status: 'completed' },
          { id: 'x7', direction: 'sent', at: 1, peerId: '', peerName: 'P', items: 1, bytes: 1, names: [], status: 'completed', paths: 'nope' },
        ],
      });
      const s = new StateStore({ dir });
      const r = await s.load();
      assert.equal(r.status, 'repaired');
      assert.ok(r.warnings.length >= 3);
      const st = s.get();
      assert.equal(st.name, null);
      assert.equal(st.firstRunShown, false);
      assert.equal(st.keyStore, null);
      assert.deepEqual(st.pinned.map((p) => p.name), ['Good']);
      assert.deepEqual(st.history.map((h) => h.id), ['ok']);
      assert.ok(r.backupPath && (await fsp.stat(r.backupPath)).isFile());
    });

    it('root-level garbage is recovered (backed up, fresh state): array, string, number, null, wrong version, empty file, truncated JSON, NUL bytes', async () => {
      const bad = ['[]', '"x"', '5', 'null', '{"v":2}', '{"v":"1"}', '{}', '', '{"v":1,"name":', '\u0000\u0000\u0000', '{"v":1}garbage'];
      for (const [i, text] of bad.entries()) {
        await fsp.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        await fsp.mkdir(dir, { recursive: true });
        await fsp.writeFile(file, text);
        const s = new StateStore({ dir, now: () => 1000 + i });
        const r = await s.load();
        assert.equal(r.status, 'recovered', JSON.stringify(text));
        assert.ok(r.backupPath, JSON.stringify(text));
        assert.equal(await fsp.readFile(r.backupPath!, 'utf8'), text, 'the original bytes are preserved in the backup');
        assert.deepEqual(s.get().pinned, []);
      }
    });

    it('oversize strings and arrays are truncated, not stored whole', async () => {
      const big = 'x'.repeat(100_000);
      await writeRaw({
        v: 1,
        name: big,
        pinned: [{ id: hex(1), name: big, host: big, editor: big, firstSeen: 1, lastSeen: 2 }],
        history: [
          {
            id: 'h1',
            direction: 'received',
            at: 1,
            peerId: hex(1),
            peerName: big,
            peerHost: big,
            items: 1,
            bytes: 1,
            // sizes reduced (2000 names / 20000 paths) so the file stays under the 4 MiB load limit introduced in the fix round
            names: Array.from({ length: 300 }, () => big.slice(0, 5000)),
            status: 'failed',
            detail: big,
            paths: Array.from({ length: 600 }, (_, i) => (i % 3 === 0 ? '/a\u0000b' : i % 3 === 1 ? '/' + 'y'.repeat(5000) : `/ok/${i}`)),
          },
        ],
      });
      const s = await open();
      const st = s.get();
      assert.equal(st.name!.length, 32);
      const p = st.pinned[0]!;
      assert.deepEqual([p.name.length, p.host.length, p.editor.length], [32, 64, 32]);
      const h = st.history[0]!;
      assert.equal(h.peerName.length, 32);
      assert.equal(h.peerHost.length, 64);
      assert.ok(h.names.length <= 5 && h.names.every((n) => n.length <= 1024));
      assert.ok(h.detail!.length <= 1024);
      assert.ok(h.paths!.length <= 20);
      assert.ok(h.paths!.every((x) => x.length <= 4096 && !x.includes('\0')));
      assert.ok(JSON.stringify(st).length < 20_000);
    });

    it('setName sanitizes (bidi, zero-width, controls, 32 cap) and rejects a name that is empty afterwards without touching state', async () => {
      const s = await open();
      await s.setName('  ‮Sam​\u0007  ' + 'x'.repeat(100));
      assert.equal(s.name!.length, 32);
      assert.ok(!/[‮​\u0007]/.test(s.name!));
      const before = s.name;
      await assert.rejects(s.setName('‮​  '), (e: unknown) => e instanceof StoreError && e.code === 'invalid');
      assert.equal(s.name, before);
      await s.setName(null);
      assert.equal(s.name, null);
    });

    it('setPinned rejects invalid or duplicate entries atomically (state unchanged) and trims to MAX_PINNED newest', async () => {
      const s = await open();
      await s.setPinned([pinned(1)]);
      await assert.rejects(s.setPinned([pinned(2), { ...pinned(3), id: 'bad' }]), StoreError);
      await assert.rejects(s.setPinned([pinned(2), pinned(2)]), StoreError);
      assert.deepEqual(s.pinned.map((p) => p.id), [hex(1)]);
      const many = Array.from({ length: MAX_PINNED + 50 }, (_, i) => pinned(i + 1, { lastSeen: i }));
      await s.setPinned(many);
      assert.equal(s.pinned.length, MAX_PINNED);
      assert.ok(s.pinned.every((p) => p.lastSeen >= 50));
    });

    it('get() and the getters return deep copies', async () => {
      const s = await open();
      await s.setPinned([pinned(1)]);
      await s.addHistory(hist(1));
      const g = s.get();
      g.pinned[0]!.name = 'HACK';
      g.history[0]!.names.push('HACK');
      s.pinned[0]!.name = 'HACK';
      s.history[0]!.paths!.push('/HACK');
      assert.equal(s.pinned[0]!.name, 'Name1');
      assert.deepEqual(s.history[0]!.names, ['file1.txt']);
      assert.deepEqual(s.getHistoryEntry('h1')!.paths, ['/Users/me/Downloads/file1.txt']);
    });
  });

  describe('history', () => {
    it('keeps the newest 20, newest first; re-adding an id replaces it and moves it to the front', async () => {
      const s = await open();
      for (let i = 0; i < 30; i++) await s.addHistory(hist(i));
      assert.equal(s.history.length, 20);
      assert.equal(s.history[0]!.id, 'h29');
      assert.equal(s.history[19]!.id, 'h10');
      await s.addHistory(hist(15, { status: 'failed' }));
      assert.equal(s.history[0]!.id, 'h15');
      assert.equal(s.history[0]!.status, 'failed');
      assert.equal(s.history.filter((h) => h.id === 'h15').length, 1);
      assert.equal(s.history.length, 20);
    });

    it('an over-long history in the file is cut to the cap silently; custom cap via limits', async () => {
      await fsp.writeFile(file, JSON.stringify({ v: 1, history: Array.from({ length: 50 }, (_, i) => hist(i)) }));
      const s = new StateStore({ dir, limits: withLimits({ ui: { historyEntries: 7 } }) });
      const r = await s.load();
      assert.equal(r.status, 'ok');
      assert.deepEqual(s.history.map((h) => h.id), ['h0', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
    });

    it('rejects invalid entries without changing state or writing', async () => {
      const s = await open();
      await s.addHistory(hist(1));
      const bytes = await fsp.readFile(file);
      for (const bad of [hist(2, { id: '../../etc' }), hist(2, { id: '' }), hist(2, { status: 'weird' as never }), hist(2, { peerId: 'xyz' }), hist(2, { items: -1 }), hist(2, { paths: 'x' as never })]) {
        await assert.rejects(s.addHistory(bad), StoreError);
      }
      assert.deepEqual(s.history.map((h) => h.id), ['h1']);
      assert.deepEqual(await fsp.readFile(file), bytes);
    });

    it('hostile text in a history entry is sanitized (names/peer/detail) and paths with NUL are dropped', async () => {
      const s = await open();
      await s.addHistory(hist(1, { peerName: '‮Evil​', names: ['a‮.exe', 'b\u0000c'], detail: 'x\u0007y', paths: ['/ok', '/bad\u0000path', ''] }));
      const h = s.history[0]!;
      assert.equal(h.peerName, 'Evil');
      assert.deepEqual(h.names, ['a.exe', 'bc']);
      assert.equal(h.detail, 'xy');
      assert.deepEqual(h.paths, ['/ok']);
    });
  });

  describe('load and corrupt-file backups', () => {
    it('never overwrites an earlier backup with the same timestamp (copy-exclusive, numbered suffix)', async () => {
      await fsp.writeFile(`${file}.corrupt-5000`, 'KEEP ME');
      await fsp.writeFile(`${file}.corrupt-5000-1`, 'KEEP ME TOO');
      await fsp.writeFile(file, 'broken{');
      const s = new StateStore({ dir, now: () => 5000 });
      const r = await s.load();
      assert.equal(r.status, 'recovered');
      assert.equal(path.basename(r.backupPath!), 'state.json.corrupt-5000-2');
      assert.equal(await fsp.readFile(`${file}.corrupt-5000`, 'utf8'), 'KEEP ME');
      assert.equal(await fsp.readFile(`${file}.corrupt-5000-1`, 'utf8'), 'KEEP ME TOO');
      assert.equal(await fsp.readFile(r.backupPath!, 'utf8'), 'broken{');
    });

    it('a repaired file keeps its original bytes in the backup even after the next save rewrites state.json', async () => {
      const original = JSON.stringify({ v: 1, name: 'Keep', pinned: [{ id: 'bad' }, pinned(1)] });
      await fsp.writeFile(file, original);
      const s = new StateStore({ dir, now: () => 7 });
      const r = await s.load();
      assert.equal(r.status, 'repaired');
      await s.setName('Changed');
      assert.equal(await fsp.readFile(r.backupPath!, 'utf8'), original);
      assert.equal(JSON.parse(await fsp.readFile(file, 'utf8')).name, 'Changed');
    });

    it('an unreadable state.json (here: a directory) is an io error, not a silent reset, and later writes are refused', async () => {
      await fsp.mkdir(file);
      const s = new StateStore({ dir });
      await assert.rejects(s.load(), (e: unknown) => e instanceof StoreError && e.code === 'io');
      assert.throws(() => s.get());
      await assert.rejects(async () => s.setName('x'));
      assert.equal((await fsp.stat(file)).isDirectory(), true);
    });

    it('missing file => created; round-trip survives restart; unknown future root fields are not fatal', async () => {
      const s = new StateStore({ dir });
      assert.equal((await s.load()).status, 'created');
      await s.setName('Round');
      await s.addHistory(hist(1));
      const t = new StateStore({ dir });
      assert.equal((await t.load()).status, 'ok');
      assert.equal(t.name, 'Round');
      assert.equal(t.history.length, 1);
      await fsp.writeFile(file, JSON.stringify({ v: 1, name: 'N', futureThing: { a: 1 } }));
      const u = new StateStore({ dir });
      assert.equal((await u.load()).status, 'ok');
    });

    it('using the store before load() fails loudly instead of writing', async () => {
      const s = new StateStore({ dir });
      assert.throws(() => s.setName('x'));
      assert.throws(() => s.name);
      await assert.rejects(fsp.stat(file));
    });

    it('works in a directory whose name has spaces and unicode', async () => {
      const odd = path.join(dir, 'sp ace', 'ünï cøde ✓');
      const s = new StateStore({ dir: odd });
      await s.load();
      await s.setName('x');
      assert.equal(JSON.parse(await fsp.readFile(path.join(odd, STATE_FILE), 'utf8')).name, 'x');
    });
  });
});
