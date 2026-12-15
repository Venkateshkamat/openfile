// Independent adversarial validation of Phase 2a identity.ts (pinning) and keystore.ts (spec sections 3.6, 5, 9).
// "[BUG][severity]" tests assert correct behaviour and currently FAIL. "[HAZARD]" tests pass and document risk.

import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'mocha';
import {
  BADGE_NEW_DEVICE,
  BADGE_NEW_IDENTITY,
  MAX_PINNED,
  PinStore,
  displayLabel,
  fingerprintsNeeded,
  shouldPinAfterReceive,
  shouldPinAfterSend,
  type PinnedDevice,
} from '../../../src/core/identity';
import { Identity } from '../../../src/core/keys';
import { FakeScheduler } from '../../../src/core/scheduler';
import { KeyStore, secretKeyName, type KeyFs, type KeyStoreRecord, type SecretsAdapter } from '../../../src/core/keystore';
import { StateStore, type KeyStoreKind } from '../../../src/core/store';

const id = (n: number, prefix = ''): string => (prefix + n.toString(16).padStart(32, '0')).slice(-32);

function pin(n: number, over: Partial<PinnedDevice> = {}): PinnedDevice {
  return { id: id(n), name: `N${n}`, host: `H${n}`, editor: 'VS Code', firstSeen: 1000 + n, lastSeen: 2000 + n, ...over };
}
const dev = (n: number, name = `N${n}`, host = `H${n}`) => ({ id: id(n), name, host, editor: 'Cursor' });

describe('p2a-validation identity: pin / re-trust (spec section 5)', () => {
  it('re-trust: pinning a new id with the same (name, host) removes the old pin; the old id then shows "New identity"', async () => {
    const saved: PinnedDevice[][] = [];
    const s = new PinStore([pin(1, { name: 'Sam', host: 'Sams-PC' })], (l) => void saved.push(l));
    assert.equal(s.badges(dev(2, 'Sam', 'Sams-PC')).badge, BADGE_NEW_IDENTITY);
    const r = s.pin(dev(2, 'Sam', 'Sams-PC'));
    await s.flush();
    assert.deepEqual(r.removed.map((p) => p.id), [id(1)]);
    assert.equal(s.has(id(1)), false);
    assert.equal(s.badges(dev(2, 'Sam', 'Sams-PC')).status, 'pinned');
    const old = s.badges(dev(1, 'Sam', 'Sams-PC'));
    assert.equal(old.status, 'flagged');
    assert.equal(old.flaggedAgainst?.id, id(2));
    assert.equal(saved.length, 1);
    assert.deepEqual(saved[0]!.map((p) => p.id), [id(2)]);
  });

  it('re-trust removes EVERY other pin with that (name, host), never an unrelated one', () => {
    const s = new PinStore(
      [pin(1, { name: 'Sam', host: 'H' }), pin(2, { name: 'Sam', host: 'H' }), pin(3, { name: 'Sam', host: 'Other' }), pin(4, { name: 'Alex', host: 'H' })],
      () => undefined,
    );
    const r = s.pin(dev(9, 'Sam', 'H'));
    assert.deepEqual(r.removed.map((p) => p.id).sort(), [id(1), id(2)].sort());
    assert.deepEqual(s.list().map((p) => p.id).sort(), [id(3), id(4), id(9)].sort());
  });

  it('refreshing an existing pin keeps firstSeen, bumps lastSeen, and reports added=false', () => {
    let t = 5000;
    const s = new PinStore([pin(1, { firstSeen: 10, lastSeen: 20 })], () => undefined, { now: () => t });
    t = 9000;
    const r = s.pin({ ...dev(1), name: 'N1', host: 'H1' });
    assert.equal(r.added, false);
    assert.equal(r.pinned.firstSeen, 10);
    assert.equal(r.pinned.lastSeen, 9000);
  });

  it('a pinned id that shows up with a different name/host stays "pinned" (soft note), even if that new (name,host) equals ANOTHER pin', () => {
    const s = new PinStore([pin(1, { name: 'Alex', host: 'H' }), pin(2, { name: 'Sam', host: 'H' })], () => undefined);
    const b = s.badges(dev(1, 'Sam', 'H'));
    assert.equal(b.status, 'pinned');
    assert.equal(b.badge, undefined);
    assert.equal(b.wasName, 'Alex');
    assert.equal(b.note, 'was Alex');
  });

  it('badge matrix', () => {
    const s = new PinStore([pin(1, { name: 'Sam', host: 'Sams-PC', editor: 'VS Code' })], () => undefined);
    const rows: Array<[string, ReturnType<typeof dev>, string, string | undefined, string | undefined]> = [
      ['unknown id, unknown name', dev(5, 'Zed', 'Z'), 'new', BADGE_NEW_DEVICE, undefined],
      ['unknown id, same name, other host', dev(5, 'Sam', 'Elsewhere'), 'new', BADGE_NEW_DEVICE, undefined],
      ['unknown id, other name, same host', dev(5, 'Zed', 'Sams-PC'), 'new', BADGE_NEW_DEVICE, undefined],
      ['unknown id, same (name, host)', dev(5, 'Sam', 'Sams-PC'), 'flagged', BADGE_NEW_IDENTITY, undefined],
      ['pinned id unchanged', dev(1, 'Sam', 'Sams-PC'), 'pinned', undefined, undefined],
      ['pinned id renamed', dev(1, 'Samuel', 'Sams-PC'), 'pinned', undefined, 'was Sam'],
      ['pinned id new host', dev(1, 'Sam', 'New-PC'), 'pinned', undefined, 'was on Sams-PC'],
      ['pinned id new name AND host', dev(1, 'Samuel', 'New-PC'), 'pinned', undefined, 'was Sam'],
      ['case differs => not equal (documented)', dev(5, 'sam', 'sams-pc'), 'new', BADGE_NEW_DEVICE, undefined],
      ['NFD vs NFC equal', dev(6, 'Sam', 'Sams-PC'), 'flagged', BADGE_NEW_IDENTITY, undefined],
    ];
    for (const [label, d, status, badge, note] of rows) {
      const b = s.badges(d);
      assert.equal(b.status, status, label);
      assert.equal(b.badge, badge, label);
      assert.equal(b.note, note, label);
    }
    const nfc = new PinStore([pin(1, { name: 'Zoé', host: 'H' })], () => undefined);
    assert.equal(nfc.badges(dev(7, 'Zoé', 'H')).status, 'flagged', 'composed vs decomposed are the same name');
    assert.equal(s.isFlagged(dev(5, 'Sam', 'Sams-PC')), true);
    assert.equal(s.isFlagged(dev(1, 'Sam', 'Sams-PC')), false);
  });

  it('pin() sanitizes hostile text before storing/keying; an empty-after-sanitize device is rejected with no state change and no persist', async () => {
    let calls = 0;
    const s = new PinStore([], () => void calls++);
    const r = s.pin({ id: id(1), name: '‮Sam​', host: 'Host\u0007', editor: 'VS⁦ Code' });
    assert.deepEqual([r.pinned.name, r.pinned.host, r.pinned.editor], ['Sam', 'Host', 'VS Code']);
    await s.flush();
    assert.equal(calls, 1);
    assert.throws(() => s.pin({ id: id(2), name: '‮​', host: 'H', editor: 'E' }), RangeError);
    assert.throws(() => s.pin({ id: id(2), name: 'N', host: '   ', editor: 'E' }), RangeError);
    await s.flush();
    assert.equal(s.size, 1);
    assert.equal(calls, 1);
  });

  it('forget removes only that pin; unknown id returns false and does not persist', async () => {
    const saved: PinnedDevice[][] = [];
    const s = new PinStore([pin(1), pin(2)], (l) => void saved.push(l));
    assert.equal(s.forget(id(9)), false);
    await s.flush();
    assert.equal(saved.length, 0);
    assert.equal(s.forget(id(1)), true);
    await s.flush();
    assert.deepEqual(saved.at(-1)!.map((p) => p.id), [id(2)]);
  });

  it('get()/list() return copies; mutating them or a persisted snapshot cannot change the store', async () => {
    let snap: PinnedDevice[] = [];
    const s = new PinStore([pin(1)], (l) => void (snap = l));
    s.get(id(1))!.name = 'HACK';
    s.list()[0]!.name = 'HACK';
    s.pin(dev(2));
    await s.flush();
    snap[0]!.name = 'HACK';
    assert.equal(s.get(id(1))!.name, 'N1');
    assert.ok(s.list().every((p) => p.name !== 'HACK'));
  });
});

describe('p2a-validation identity: when to pin', () => {
  it('sender: only on completion AND (receiver already pinned OR sender confirmed the code)', () => {
    for (const completed of [false, true])
      for (const receiverWasPinned of [false, true])
        for (const senderConfirmedCode of [false, true])
          assert.equal(shouldPinAfterSend({ completed, receiverWasPinned, senderConfirmedCode }), completed && (receiverWasPinned || senderConfirmedCode));
  });

  it('receiver: only on completion AND (sender already pinned OR accepted with "code matches")', () => {
    for (const completed of [false, true])
      for (const senderWasPinned of [false, true])
        for (const acceptedCodeMatches of [false, true])
          assert.equal(shouldPinAfterReceive({ completed, senderWasPinned, acceptedCodeMatches }), completed && (senderWasPinned || acceptedCodeMatches));
  });
});

describe('p2a-validation identity: duplicate-name fingerprints (spec section 5)', () => {
  it('flags every id sharing a name (case/NFC-insensitive); a single id listed twice is not a clash', () => {
    const need = fingerprintsNeeded([
      { id: id(1), name: 'Sam' },
      { id: id(2), name: 'sam' },
      { id: id(3), name: 'Zoé' },
      { id: id(4), name: 'Zoé' },
      { id: id(5), name: 'Solo' },
      { id: id(5), name: 'Solo' },
      { id: id(6), name: 'Other' },
    ]);
    assert.deepEqual([...need].sort(), [id(1), id(2), id(3), id(4)].sort());
  });

  it('displayLabel appends the #xxxx fingerprint only when needed', () => {
    assert.equal(displayLabel('Sam', 'a1f3' + '0'.repeat(28), true), 'Sam #a1f3');
    assert.equal(displayLabel('Sam', 'a1f3' + '0'.repeat(28), false), 'Sam');
  });

  it('[HAZARD] two same-name peers whose ids share the first 4 hex chars get IDENTICAL labels (fingerprint is only 16 bits; grindable in ~65k key generations)', () => {
    const a = 'abcd' + '1'.repeat(28);
    const b = 'abcd' + '2'.repeat(28);
    const need = fingerprintsNeeded([{ id: a, name: 'Sam' }, { id: b, name: 'Sam' }]);
    assert.equal(displayLabel('Sam', a, need.has(a)), displayLabel('Sam', b, need.has(b)));
  });
});

describe('p2a-validation identity: MAX_PINNED cap and persistence failures', () => {
  it('at the cap a new pin evicts the least recently seen one, never itself; refreshing an existing pin evicts nothing', () => {
    const initial = Array.from({ length: MAX_PINNED }, (_, i) => pin(i + 1, { lastSeen: 10_000 + i }));
    const s = new PinStore(initial, () => undefined, { now: () => 1 }); // new pin has the OLDEST lastSeen on purpose
    const r = s.pin(dev(5000));
    assert.equal(s.size, MAX_PINNED);
    assert.equal(s.has(id(5000)), true, 'the pin just made survives even with the oldest lastSeen');
    assert.deepEqual(r.evicted.map((p) => p.id), [id(1)]);
    const r2 = s.pin(dev(5000));
    assert.deepEqual(r2.evicted, []);
    assert.equal(s.size, MAX_PINNED);
  });

  it('an oversized initial list (e.g. from an old file) is trimmed on the next pin', () => {
    const initial = Array.from({ length: MAX_PINNED + 500 }, (_, i) => pin(i + 1, { lastSeen: i }));
    const s = new PinStore(initial, () => undefined);
    s.pin(dev(9999));
    assert.equal(s.size, MAX_PINNED);
    assert.equal(s.has(id(9999)), true);
  });

  it('a persist that throws synchronously or rejects never corrupts memory; onError sees it; later persists still run and see everything', async () => {
    const errors: unknown[] = [];
    const seen: string[][] = [];
    let mode: 'throw' | 'reject' | 'ok' = 'throw';
    const s = new PinStore(
      [],
      (l) => {
        if (mode === 'throw') throw new Error('disk full');
        if (mode === 'reject') return Promise.reject(new Error('EIO'));
        seen.push(l.map((p) => p.id));
        return undefined;
      },
      { onError: (e) => void errors.push(e) },
    );
    // persist calls run asynchronously (serialized promise chain), so make each mode current when its call runs
    s.pin(dev(1));
    await s.flush();
    mode = 'reject';
    s.pin(dev(2));
    await s.flush();
    mode = 'ok';
    s.pin(dev(3));
    await s.flush();
    assert.equal(errors.length, 2);
    assert.deepEqual(s.list().map((p) => p.id).sort(), [id(1), id(2), id(3)]);
    assert.deepEqual([...seen[0]!].sort(), [id(1), id(2), id(3)].sort(), 'a later persist carries everything, including pins whose own persist failed');
  });

  it('slow persists are serialized in order and the last write carries the final state', async () => {
    const order: number[] = [];
    let release: Array<() => void> = [];
    const s = new PinStore([], (l) => {
      order.push(l.length);
      return new Promise<void>((r) => release.push(r));
    });
    s.pin(dev(1));
    s.pin(dev(2));
    s.pin(dev(3));
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(order, [1], 'second persist waits for the first');
    for (let i = 0; i < 3; i++) {
      release.splice(0).forEach((r) => r());
      await new Promise((r) => setImmediate(r));
    }
    await s.flush();
    assert.deepEqual(order, [1, 2, 3]);
    release = [];
  });

  it('[BUG][low] pin() must reject a malformed device id up front: one bad id must not poison persistence of every later pin', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'of-val-'));
    try {
      const st = new StateStore({ dir });
      await st.load();
      const errors: unknown[] = [];
      const ps = new PinStore([], (l) => st.setPinned(l), { onError: (e) => void errors.push(e) });
      let threw = false;
      try {
        ps.pin({ id: 'not-a-device-id', name: 'Evil', host: 'H', editor: 'E' });
      } catch {
        threw = true;
      }
      ps.pin(dev(1, 'Good', 'G'));
      await ps.flush();
      assert.equal(threw, true, 'pin() accepted an id that setPinned will refuse');
      assert.equal(errors.length, 0, 'persistence failed for the valid pin as well');
      assert.deepEqual(st.pinned.map((p) => p.id), [id(1)]);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});

// -------------------------------------------------------------------------------------------------
// KeyStore
// -------------------------------------------------------------------------------------------------

class FakeSecrets implements SecretsAdapter {
  readonly map = new Map<string, string>();
  getCalls = 0;
  storeCalls = 0;
  getImpl: ((key: string) => Promise<string | undefined>) | undefined;
  storeImpl: ((key: string, value: string) => Promise<void>) | undefined;
  async get(key: string): Promise<string | undefined> {
    this.getCalls++;
    return this.getImpl ? this.getImpl(key) : this.map.get(key);
  }
  async store(key: string, value: string): Promise<void> {
    this.storeCalls++;
    if (this.storeImpl) return this.storeImpl(key, value);
    this.map.set(key, value);
  }
}

class Rec implements KeyStoreRecord {
  keyStore: KeyStoreKind | null;
  failSet = false;
  constructor(initial: KeyStoreKind | null = null) {
    this.keyStore = initial;
  }
  async setKeyStore(kind: KeyStoreKind): Promise<void> {
    if (this.failSet) throw new Error('state write failed');
    this.keyStore = kind;
  }
}

const HUB = 'abcdef012345';
const hang = <T>(): Promise<T> => new Promise<T>(() => undefined);

describe('p2a-validation keystore: transitions with fake secrets (spec section 3.6)', () => {
  let dir: string;
  let sched: FakeScheduler;
  beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'of-ks-'));
    sched = new FakeScheduler();
  });
  afterEach(async () => {
    await fsp.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const mk = (secrets: SecretsAdapter, record: KeyStoreRecord, over: { fs?: KeyFs } = {}): KeyStore =>
    new KeyStore({ hubId: HUB, secrets, record, storageDir: dir, scheduler: sched, ...over });
  const flushMicro = async (n = 30): Promise<void> => {
    for (let i = 0; i < n; i++) await Promise.resolve();
  };
  /** Run load()/retry() and fire the 5 s secret timeout as soon as the (real-fs-delayed) timer is armed. */
  const loadWithTimeout = async (ks: KeyStore, which: 'load' | 'retry' = 'load'): ReturnType<KeyStore['load']> => {
    const p = ks[which]();
    for (let i = 0; i < 200 && sched.pending().length === 0; i++) await new Promise((r) => setImmediate(r));
    sched.advance(5000);
    return p;
  };

  it('absent -> generates once, stores under openfile.key.<hubId>, records "secret"; a second instance reads the SAME identity', async () => {
    const sec = new FakeSecrets();
    const rec = new Rec();
    const a = await mk(sec, rec).load();
    assert.equal(a.state, 'ready');
    assert.equal(a.store, 'secret');
    assert.equal(rec.keyStore, 'secret');
    assert.deepEqual([...sec.map.keys()], [secretKeyName(HUB)]);
    const b = await mk(sec, rec).load();
    assert.equal(b.identity!.deviceId, a.identity!.deviceId);
    assert.equal(sec.storeCalls, 1);
    assert.deepEqual(sched.pending(), []);
  });

  it('get() hangs -> pending after exactly 5 s, nothing generated or stored, no timer left; a late resolution is ignored; retry succeeds', async () => {
    const sec = new FakeSecrets();
    const existing = Identity.generate();
    let resolveLate!: (v: string) => void;
    sec.getImpl = () => new Promise<string | undefined>((r) => (resolveLate = r));
    const ks = mk(sec, new Rec());
    const p = ks.load();
    await flushMicro();
    sched.advance(4999);
    assert.equal(ks.state, 'pending');
    let settled = false;
    void p.then(() => (settled = true));
    await flushMicro();
    assert.equal(settled, false, 'not before 5 s');
    sched.advance(1);
    const st = await p;
    assert.deepEqual([st.state, st.reason], ['pending', 'timeout']);
    assert.equal(sec.storeCalls, 0);
    assert.equal(ks.identity, undefined);
    assert.deepEqual(sched.pending(), []);
    resolveLate(existing.serialize());
    await flushMicro();
    assert.equal(ks.state, 'pending', 'the late answer of an abandoned attempt changes nothing');
    sec.getImpl = undefined;
    sec.map.set(secretKeyName(HUB), existing.serialize());
    const r = await ks.retry();
    assert.equal(r.state, 'ready');
    assert.equal(r.identity!.deviceId, existing.deviceId);
  });

  it('get() throws synchronously or rejects: definitive error path (file fallback when nothing is recorded)', async () => {
    for (const mode of ['sync', 'reject'] as const) {
      const d2 = await fsp.mkdtemp(path.join(os.tmpdir(), 'of-ks2-'));
      try {
        const sec = new FakeSecrets();
        sec.getImpl = mode === 'sync' ? () => { throw new Error('keyring locked'); } : () => Promise.reject(new Error('keyring locked'));
        const rec = new Rec();
        const ks = new KeyStore({ hubId: HUB, secrets: sec, record: rec, storageDir: d2, scheduler: sched });
        const st = await ks.load();
        assert.equal(st.state, 'ready', mode);
        assert.equal(st.store, 'file', mode);
        assert.equal(rec.keyStore, 'file');
        assert.equal(ks.takeFileWarning(), true);
        assert.equal(ks.takeFileWarning(), false, 'one-time');
      } finally {
        await fsp.rm(d2, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    }
  });

  it('the key FILE is mode 0600 even under a permissive umask, and no temp files remain', async () => {
    if (process.platform === 'win32') return;
    const old = process.umask(0o000);
    try {
      const sec = new FakeSecrets();
      sec.getImpl = () => Promise.reject(new Error('boom'));
      const ks = mk(sec, new Rec());
      const st = await ks.load();
      assert.equal(st.store, 'file');
      const stat = await fsp.stat(ks.filePath);
      assert.equal(stat.mode & 0o777, 0o600);
      assert.deepEqual((await fsp.readdir(dir)).filter((f) => f.includes('.tmp-')), []);
    } finally {
      process.umask(old);
    }
  });

  it('a pre-existing LOOSE key file (0644) is tightened to 0600 when read', async () => {
    if (process.platform === 'win32') return;
    const idn = Identity.generate();
    const f = path.join(dir, secretKeyName(HUB));
    await fsp.writeFile(f, idn.serialize(), { mode: 0o644 });
    await fsp.chmod(f, 0o644);
    const st = await mk(new FakeSecrets(), new Rec('file')).load();
    assert.equal(st.identity!.deviceId, idn.deviceId);
    assert.equal((await fsp.stat(f)).mode & 0o777, 0o600);
  });

  it('recorded "file": the file always wins; SecretStorage is never consulted and no new identity appears', async () => {
    const idn = Identity.generate();
    await fsp.writeFile(path.join(dir, secretKeyName(HUB)), idn.serialize(), { mode: 0o600 });
    const sec = new FakeSecrets();
    const st = await mk(sec, new Rec('file')).load();
    assert.equal(st.identity!.deviceId, idn.deviceId);
    assert.equal(sec.getCalls, 0);
    assert.equal(sec.storeCalls, 0);
  });

  it('recorded "file" but the file is CORRUPT -> failed(corrupt); nothing overwritten, SecretStorage untouched', async () => {
    const f = path.join(dir, secretKeyName(HUB));
    await fsp.writeFile(f, '{"v":1,"seed":"AAAA"}');
    const sec = new FakeSecrets();
    const rec = new Rec('file');
    const st = await mk(sec, rec).load();
    assert.deepEqual([st.state, st.reason], ['failed', 'corrupt']);
    assert.equal(await fsp.readFile(f, 'utf8'), '{"v":1,"seed":"AAAA"}');
    assert.equal(sec.getCalls + sec.storeCalls, 0);
  });

  it('recorded "secret" + a definitive get() error => failed(secret-error): no new identity, no key file, nothing stored; recovery returns the SAME identity', async () => {
    const sec = new FakeSecrets();
    const idn = Identity.generate();
    sec.map.set(secretKeyName(HUB), idn.serialize());
    sec.getImpl = () => Promise.reject(new Error('keychain denied'));
    const rec = new Rec('secret');
    const ks = mk(sec, rec);
    const st = await ks.load();
    assert.deepEqual([st.state, st.reason], ['failed', 'secret-error']);
    assert.equal(sec.storeCalls, 0);
    await assert.rejects(fsp.stat(ks.filePath));
    assert.equal(rec.keyStore, 'secret');
    sec.getImpl = undefined;
    const again = await ks.retry();
    assert.equal(again.identity!.deviceId, idn.deviceId);
  });

  it('garbage in SecretStorage is never overwritten and never replaced by a new identity', async () => {
    const good = Identity.generate();
    const garbage = [
      'not json',
      '',
      'null',
      '[]',
      '{}',
      '{"v":2,"seed":"' + good.exportSeed().toString('base64') + '"}',
      '{"v":1}',
      '{"v":1,"seed":123}',
      '{"v":1,"seed":"short"}',
      '{"v":1,"seed":"' + good.exportSeed().toString('base64').replace(/=+$/, '') + '"}',
      '{"v":1,"seed":"' + good.exportSeed().toString('base64') + '","extra":1}',
      '{"v":"1","seed":"' + good.exportSeed().toString('base64') + '"}',
      '﻿{"v":1}',
      'x'.repeat(100_000),
    ];
    for (const g of garbage) {
      const sec = new FakeSecrets();
      sec.map.set(secretKeyName(HUB), g);
      const rec = new Rec('secret');
      const ks = mk(sec, rec);
      const st = await ks.load();
      if (g.endsWith('"extra":1}')) {
        // unknown extra fields are tolerated (forward compatible); the SAME seed must come back
        assert.equal(st.identity?.deviceId, good.deviceId);
        continue;
      }
      assert.equal(st.state, 'failed', g.slice(0, 40));
      assert.equal(st.reason, 'corrupt');
      assert.equal(sec.storeCalls, 0, 'must not overwrite');
      assert.equal(sec.map.get(secretKeyName(HUB)), g);
      await assert.rejects(fsp.stat(ks.filePath));
    }
  });

  it('store() hangs after generate -> pending; the generated identity is not exposed; no key file is written', async () => {
    const sec = new FakeSecrets();
    sec.storeImpl = () => hang<void>();
    const ks = mk(sec, new Rec());
    const st = await loadWithTimeout(ks);
    assert.deepEqual([st.state, st.reason], ['pending', 'timeout']);
    assert.equal(ks.identity, undefined);
    await assert.rejects(fsp.stat(ks.filePath));
    assert.deepEqual(sched.pending(), []);
  });

  it('[BUG][low] a store() that times out and LATER lands must not make the stored identity differ from the one the retry adopted', async () => {
    // Real-world: macOS keychain prompt left open > 5 s, user clicks Allow afterwards.
    const sec = new FakeSecrets();
    let releaseA!: () => void;
    let firstStore = true;
    sec.storeImpl = (key, value) => {
      if (firstStore) {
        firstStore = false;
        return new Promise<void>((r) => (releaseA = () => { sec.map.set(key, value); r(); }));
      }
      sec.map.set(key, value);
      return Promise.resolve();
    };
    const rec = new Rec();
    const ks = mk(sec, rec);
    const first = await loadWithTimeout(ks);
    assert.equal(first.state, 'pending');
    const second = await ks.retry();
    assert.equal(second.state, 'ready');
    releaseA(); // the abandoned write lands AFTER the retry's write
    await flushMicro();
    const stored = Identity.deserialize(sec.map.get(secretKeyName(HUB))!);
    assert.equal(stored.deviceId, second.identity!.deviceId, 'next launch would load a different device id than this session used');
  });

  it('store() rejects after generate -> falls back to the file with the SAME identity (not a new one), warning raised', async () => {
    const sec = new FakeSecrets();
    sec.storeImpl = () => Promise.reject(new Error('cannot write'));
    const rec = new Rec();
    const ks = mk(sec, rec);
    const st = await ks.load();
    assert.equal(st.store, 'file');
    assert.equal(sec.map.size, 0);
    const onDisk = Identity.deserialize(await fsp.readFile(ks.filePath, 'utf8'));
    assert.equal(onDisk.deviceId, st.identity!.deviceId);
    assert.equal(ks.takeFileWarning(), true);
  });

  it('concurrent load()/retry() share ONE attempt; ready is sticky and never asks SecretStorage again', async () => {
    const sec = new FakeSecrets();
    const ks = mk(sec, new Rec());
    const all = await Promise.all([ks.load(), ks.retry(), ks.load(), ks.retry(), ks.load()]);
    assert.equal(sec.getCalls, 1);
    assert.equal(sec.storeCalls, 1);
    assert.equal(new Set(all.map((s) => s.identity!.deviceId)).size, 1);
    await ks.load();
    await ks.retry();
    assert.equal(sec.getCalls, 1);
  });

  it('retries while pending each hit SecretStorage once; concurrent retries during a retry coalesce; ids stay stable once ready', async () => {
    const sec = new FakeSecrets();
    sec.getImpl = () => hang<string | undefined>();
    const ks = mk(sec, new Rec());
    await loadWithTimeout(ks);
    assert.equal(sec.getCalls, 1);
    const p1 = ks.retry();
    const p2 = ks.retry();
    await flushMicro();
    sched.advance(5000);
    await Promise.all([p1, p2]);
    assert.equal(sec.getCalls, 2);
    sec.getImpl = undefined;
    const ok = await Promise.all([ks.retry(), ks.retry(), ks.retry()]);
    assert.equal(new Set(ok.map((s) => s.identity!.deviceId)).size, 1);
    assert.equal(sec.storeCalls, 1);
  });

  it('a failing key-file write (rename fails) => failed(io), no key file, no temp leftovers, nothing recorded as "file"', async () => {
    const sec = new FakeSecrets();
    sec.getImpl = () => Promise.reject(new Error('locked'));
    const rec = new Rec();
    const badFs: KeyFs = { ...(fsp as unknown as KeyFs), rename: () => Promise.reject(Object.assign(new Error('EXDEV'), { code: 'EXDEV' })) } as KeyFs;
    const bound = Object.fromEntries(
      (['mkdir', 'readFile', 'writeFile', 'unlink', 'chmod', 'stat'] as const).map((k) => [k, (fsp[k] as (...a: unknown[]) => unknown).bind(fsp)]),
    ) as unknown as KeyFs;
    const ks = mk(sec, rec, { fs: { ...bound, rename: badFs.rename } });
    const st = await ks.load();
    assert.deepEqual([st.state, st.reason], ['failed', 'io']);
    assert.equal(rec.keyStore, null);
    assert.deepEqual(await fsp.readdir(dir), []);
  });

  it('failing to RECORD the store never loses the key: a fresh start finds the stray key file instead of generating a new one', async () => {
    const sec = new FakeSecrets();
    sec.getImpl = () => Promise.reject(new Error('locked'));
    const rec = new Rec();
    rec.failSet = true;
    const first = await mk(sec, rec).load();
    assert.equal(first.state, 'ready');
    sec.getImpl = undefined; // keyring healthy again, reports "absent"
    const second = await mk(sec, new Rec()).load();
    assert.equal(second.identity!.deviceId, first.identity!.deviceId);
    assert.equal(second.store, 'file');
    assert.equal(sec.storeCalls, 0, 'never minted a second identity');
  });

  it('[HAZARD->FIXED] recorded "secret" but SecretStorage now answers "absent" (VS Code returns undefined when it cannot decrypt) => a NEW identity is minted AND flagged regenerated so the engine can warn', async () => {
    const sec = new FakeSecrets();
    const rec = new Rec();
    const a = await mk(sec, rec).load();
    assert.equal(a.regenerated, false, 'a first run is not a regeneration');
    sec.map.clear();
    const b = await mk(sec, rec).load();
    assert.equal(b.state, 'ready');
    assert.notEqual(b.identity!.deviceId, a.identity!.deviceId);
    assert.equal(b.regenerated, true, 'the engine/UI can tell the device id changed (pins on other devices become "New identity")');
    // the next launch just loads the new key: not a regeneration any more
    const c = await mk(sec, rec).load();
    assert.equal(c.identity!.deviceId, b.identity!.deviceId);
    assert.equal(c.regenerated, false);
    // regeneration that has to fall back to the file is flagged too
    const sec2 = new FakeSecrets();
    const rec2 = new Rec();
    await mk(sec2, rec2).load();
    sec2.map.clear();
    sec2.storeImpl = () => Promise.reject(new Error('locked'));
    const d = await mk(sec2, rec2).load();
    assert.equal(d.store, 'file');
    assert.equal(d.regenerated, true);
  });

  it('state-changed fires once per transition and a throwing listener cannot break loading', async () => {
    const sec = new FakeSecrets();
    const ks = mk(sec, new Rec());
    const seen: string[] = [];
    ks.on('state-changed', (s) => {
      seen.push(s.state);
      throw new Error('listener bug');
    });
    const st = await ks.load();
    assert.equal(st.state, 'ready');
    await ks.load();
    assert.deepEqual(seen, ['ready']);
  });
});
