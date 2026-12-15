import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'mocha';
import { Identity } from '../../../src/core/keys';
import { KeyStore, secretKeyName, type KeyStatus, type KeyStoreRecord, type SecretsAdapter } from '../../../src/core/keystore';
import { FakeScheduler } from '../../../src/core/scheduler';
import type { KeyStoreKind } from '../../../src/core/store';
import { tick } from './fakes';

const HUB = 'abc123def456';
const KEY = `openfile.key.${HUB}`;

class Secrets implements SecretsAdapter {
  data = new Map<string, string>();
  getCalls = 0;
  storeCalls = 0;
  /** 'ok' answers; 'hang' never resolves; 'error' rejects. */
  getMode: 'ok' | 'hang' | 'error' = 'ok';
  storeMode: 'ok' | 'hang' | 'error' = 'ok';
  async get(key: string): Promise<string | undefined> {
    this.getCalls++;
    if (this.getMode === 'hang') return new Promise(() => undefined);
    if (this.getMode === 'error') throw new Error('keyring unavailable');
    return this.data.get(key);
  }
  async store(key: string, value: string): Promise<void> {
    this.storeCalls++;
    if (this.storeMode === 'hang') return new Promise(() => undefined);
    if (this.storeMode === 'error') throw new Error('keyring locked');
    this.data.set(key, value);
  }
}

class Record implements KeyStoreRecord {
  keyStore: KeyStoreKind | null = null;
  sets: KeyStoreKind[] = [];
  failSet = false;
  async setKeyStore(kind: KeyStoreKind): Promise<void> {
    if (this.failSet) throw new Error('state.json not writable');
    this.keyStore = kind;
    this.sets.push(kind);
  }
}

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openfile-keystore-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function mk(secrets = new Secrets(), record = new Record()) {
  const sched = new FakeScheduler();
  const ks = new KeyStore({ hubId: HUB, secrets, record, storageDir: dir, scheduler: sched });
  return { ks, secrets, record, sched };
}

/** Real file I/O is involved before some timers are armed: poll (setImmediate) until `cond` holds. */
async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 2000 && !cond(); i++) await new Promise((r) => setImmediate(r));
  assert.ok(cond(), 'condition never became true');
}

const keyFile = (): string => path.join(dir, KEY);

describe('p2a keystore (spec section 3.6)', () => {
  it('key name is openfile.key.<hubId>', () => {
    assert.equal(secretKeyName(HUB), KEY);
  });

  it('generates only when SecretStorage definitively reports no key, stores it and records "secret"', async () => {
    const { ks, secrets, record } = mk();
    const st = await ks.load();
    assert.equal(st.state, 'ready');
    assert.equal(st.store, 'secret');
    assert.ok(st.identity);
    assert.equal(secrets.getCalls, 1);
    assert.equal(secrets.storeCalls, 1);
    assert.deepEqual([...secrets.data.keys()], [KEY]);
    assert.equal(Identity.deserialize(secrets.data.get(KEY)!).deviceId, st.identity!.deviceId, 'stored value is the identity serialization');
    assert.deepEqual(record.sets, ['secret']);
    assert.equal(ks.state, 'ready');
    assert.equal(ks.identity, st.identity);
    assert.equal(fs.existsSync(keyFile()), false, 'no key file when SecretStorage works');
    assert.equal(ks.takeFileWarning(), false);
  });

  it('loads an existing key without generating or storing; the same identity comes back in a new KeyStore', async () => {
    const a = mk();
    const first = await a.ks.load();
    const b = mk(a.secrets, a.record);
    const second = await b.ks.load();
    assert.equal(second.identity!.deviceId, first.identity!.deviceId);
    assert.equal(a.secrets.storeCalls, 1, 'second start did not store again');
  });

  it('records "secret" when an unrecorded key is found in SecretStorage', async () => {
    const { ks, secrets, record } = mk();
    secrets.data.set(KEY, Identity.generate().serialize());
    const st = await ks.load();
    assert.equal(st.state, 'ready');
    assert.deepEqual(record.sets, ['secret']);
    assert.equal(secrets.storeCalls, 0);
  });

  it('timeout (5 s) -> pending, never generates; retry() succeeds once the store answers', async () => {
    const { ks, secrets, sched, record } = mk();
    secrets.getMode = 'hang';
    const p = ks.load();
    await tick();
    sched.advance(4999);
    await tick();
    assert.equal(ks.state, 'pending');
    let settled = false;
    void p.then(() => void (settled = true));
    await tick();
    assert.equal(settled, false, 'still waiting at 4999 ms');
    sched.advance(1);
    const st = await p;
    assert.equal(st.state, 'pending');
    assert.equal(st.reason, 'timeout');
    assert.equal(st.identity, undefined);
    assert.equal(secrets.storeCalls, 0, 'must not generate on timeout');
    assert.deepEqual(record.sets, []);
    assert.deepEqual(sched.pending(), [], 'timer cleaned up');

    secrets.getMode = 'ok';
    const retried = await ks.retry();
    assert.equal(retried.state, 'ready');
    assert.equal(secrets.storeCalls, 1);
  });

  it('a late answer after the timeout does not flip the state', async () => {
    const { ks, secrets, sched } = mk();
    let release!: (v: string | undefined) => void;
    secrets.get = (): Promise<string | undefined> => new Promise((r) => void (release = r));
    const p = ks.load();
    await tick();
    sched.advance(5000);
    assert.equal((await p).state, 'pending');
    release(Identity.generate().serialize());
    await tick();
    assert.equal(ks.state, 'pending');
  });

  it('store() timing out after generating -> pending, and the unconfirmed identity is dropped', async () => {
    const { ks, secrets, sched, record } = mk();
    secrets.storeMode = 'hang';
    const p = ks.load();
    await until(() => secrets.storeCalls === 1);
    sched.advance(5000);
    const st = await p;
    assert.equal(st.state, 'pending');
    assert.equal(st.identity, undefined);
    assert.equal(fs.existsSync(keyFile()), false, 'a timeout is not a definitive error: no file fallback');
    assert.deepEqual(record.sets, []);
  });

  it('definitive SecretStorage error on first run -> 0600 key file, keyStore:"file" recorded, one-time warning', async () => {
    const { ks, secrets, record } = mk();
    secrets.getMode = 'error';
    const st = await ks.load();
    assert.equal(st.state, 'ready');
    assert.equal(st.store, 'file');
    assert.deepEqual(record.sets, ['file']);
    assert.equal(fs.existsSync(keyFile()), true);
    if (process.platform !== 'win32') assert.equal(fs.statSync(keyFile()).mode & 0o777, 0o600);
    assert.equal(Identity.deserialize(fs.readFileSync(keyFile(), 'utf8')).deviceId, st.identity!.deviceId);
    assert.equal(secrets.storeCalls, 0);
    assert.equal(ks.takeFileWarning(), true);
    assert.equal(ks.takeFileWarning(), false, 'only once');
    assert.deepEqual(fs.readdirSync(dir), [KEY], 'no temp files left');
  });

  it('never regenerates while the recorded file holds a key, even if SecretStorage recovers and reports absent', async () => {
    const a = mk();
    a.secrets.getMode = 'error';
    const first = await a.ks.load();

    const secrets = new Secrets(); // healthy and empty: reports "absent"
    const b = mk(secrets, a.record);
    const second = await b.ks.load();
    assert.equal(second.identity!.deviceId, first.identity!.deviceId);
    assert.equal(second.store, 'file');
    assert.equal(secrets.getCalls, 0, 'the recorded file is consulted first');
    assert.equal(secrets.storeCalls, 0);
  });

  it('store() failing after generation falls back to the file and keeps the generated identity', async () => {
    const { ks, secrets, record } = mk();
    secrets.storeMode = 'error';
    const st = await ks.load();
    assert.equal(st.state, 'ready');
    assert.equal(st.store, 'file');
    assert.deepEqual(record.sets, ['file']);
    assert.equal(ks.takeFileWarning(), true);
    assert.equal(Identity.deserialize(fs.readFileSync(keyFile(), 'utf8')).deviceId, st.identity!.deviceId);
  });

  it('recorded "secret" + SecretStorage error -> failed, never a new identity, no file written', async () => {
    const record = new Record();
    record.keyStore = 'secret';
    const { ks, secrets } = mk(new Secrets(), record);
    secrets.getMode = 'error';
    const st = await ks.load();
    assert.equal(st.state, 'failed');
    assert.equal(st.reason, 'secret-error');
    assert.equal(fs.existsSync(keyFile()), false);
    assert.equal(secrets.storeCalls, 0);
    secrets.getMode = 'ok';
    secrets.data.set(KEY, Identity.generate().serialize());
    assert.equal((await ks.retry()).state, 'ready', 'recovers when the store works again');
  });

  it('recorded "secret" but definitively absent -> generates a new key (the store does not hold one)', async () => {
    const record = new Record();
    record.keyStore = 'secret';
    const { ks, secrets } = mk(new Secrets(), record);
    const st = await ks.load();
    assert.equal(st.state, 'ready');
    assert.equal(secrets.storeCalls, 1);
  });

  it('a stored value that is not a valid key -> failed/corrupt and is never overwritten', async () => {
    const { ks, secrets } = mk();
    secrets.data.set(KEY, '{"v":2,"seed":"from a newer version"}');
    const st = await ks.load();
    assert.equal(st.state, 'failed');
    assert.equal(st.reason, 'corrupt');
    assert.equal(secrets.storeCalls, 0);
    assert.equal(secrets.data.get(KEY), '{"v":2,"seed":"from a newer version"}');
  });

  it('a corrupt recorded key file -> failed/corrupt, file untouched, no regeneration', async () => {
    const record = new Record();
    record.keyStore = 'file';
    fs.writeFileSync(keyFile(), 'garbage');
    const { ks, secrets } = mk(new Secrets(), record);
    const st = await ks.load();
    assert.equal(st.state, 'failed');
    assert.equal(st.reason, 'corrupt');
    assert.equal(fs.readFileSync(keyFile(), 'utf8'), 'garbage');
    assert.equal(secrets.getCalls, 0);
    assert.equal(secrets.storeCalls, 0);
  });

  it('recorded "file" but the file is gone: asks SecretStorage, generating only if it is definitively empty', async () => {
    const record = new Record();
    record.keyStore = 'file';
    const { ks, secrets } = mk(new Secrets(), record);
    const st = await ks.load();
    assert.equal(st.state, 'ready');
    assert.equal(st.store, 'secret');
    assert.equal(secrets.storeCalls, 1);
    assert.equal(record.keyStore, 'secret');
  });

  it('a leftover key file that was never recorded is used instead of generating', async () => {
    const seed = Identity.generate();
    fs.writeFileSync(keyFile(), seed.serialize(), { mode: 0o600 });
    const { ks, secrets, record } = mk();
    const st = await ks.load();
    assert.equal(st.identity!.deviceId, seed.deviceId);
    assert.equal(st.store, 'file');
    assert.equal(secrets.storeCalls, 0);
    assert.deepEqual(record.sets, ['file']);
  });

  it('an unrecorded key file is also preferred over generating when SecretStorage has an error', async () => {
    const seed = Identity.generate();
    fs.writeFileSync(keyFile(), seed.serialize(), { mode: 0o600 });
    const { ks, secrets } = mk();
    secrets.getMode = 'error';
    assert.equal((await ks.load()).identity!.deviceId, seed.deviceId);
  });

  it('tightens a key file that is group/world readable (POSIX)', async function () {
    if (process.platform === 'win32') return this.skip();
    const seed = Identity.generate();
    fs.writeFileSync(keyFile(), seed.serialize(), { mode: 0o644 });
    fs.chmodSync(keyFile(), 0o644);
    const record = new Record();
    record.keyStore = 'file';
    await mk(new Secrets(), record).ks.load();
    assert.equal(fs.statSync(keyFile()).mode & 0o777, 0o600);
  });

  it('a key file that cannot be written -> failed/io', async () => {
    const { ks, secrets } = mk();
    secrets.getMode = 'error';
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.writeFileSync(dir, 'a file where the storage directory should be');
    const st = await ks.load();
    assert.equal(st.state, 'failed');
    assert.equal(st.reason, 'io');
    fs.rmSync(dir, { force: true });
    fs.mkdirSync(dir);
  });

  it('a failing state record does not lose the key', async () => {
    const record = new Record();
    record.failSet = true;
    const { ks } = mk(new Secrets(), record);
    const st = await ks.load();
    assert.equal(st.state, 'ready');
    assert.equal(record.keyStore, null);
  });

  it('concurrent load() calls share one attempt; load/retry after ready are no-ops', async () => {
    const { ks, secrets } = mk();
    const [a, b, c] = await Promise.all([ks.load(), ks.load(), ks.retry()]);
    assert.equal(secrets.getCalls, 1);
    assert.equal(a.identity, b.identity);
    assert.equal(b.identity, c.identity);
    await ks.retry();
    await ks.load();
    assert.equal(secrets.getCalls, 1);
  });

  it('emits state-changed on transitions', async () => {
    const { ks, secrets, sched } = mk();
    const seen: KeyStatus[] = [];
    ks.on('state-changed', (s) => seen.push(s));
    secrets.getMode = 'hang';
    const p = ks.load();
    await tick();
    sched.advance(5000);
    await p;
    secrets.getMode = 'ok';
    await ks.retry();
    assert.deepEqual(seen.map((s) => s.state), ['pending', 'ready']);
  });

  it('the identity is a working Ed25519 identity whose id is derived from the key', async () => {
    const { ks } = mk();
    const id = (await ks.load()).identity!;
    assert.match(id.deviceId, /^[0-9a-f]{32}$/);
    assert.equal(id.sign(Buffer.from('x')).length, 64);
    assert.equal(await fsp.stat(dir).then(() => true), true);
  });
});
