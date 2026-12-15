// Phase 2c fix round: explicit "code matches", scanPaths, warnings in the snapshot, coalesced refresh,
// skipped counts, windows that close under a send.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'mocha';
import type { RawEntry } from '../../../src/core/paths';
import type { PullFn } from '../../../src/core/transfer';
import { STATE_FILE } from '../../../src/core/store';
import { sentOfKind } from '../p2a/fakes';
import { Cluster, waitFor } from './cluster';
import { cleanup, introduce, makePeer, makeTmp, makeTree } from './helpers';
import { makeRig, rawSend, until, type Rig } from './rig';

const rigs: Rig[] = [];
let cluster: Cluster | undefined;
afterEach(async () => {
  for (const r of rigs.splice(0)) await r.engine.stop().catch(() => undefined);
  await cluster?.dispose();
  cluster = undefined;
  await cleanup();
});

async function rig(o: Parameters<typeof makeRig>[0] = {}): Promise<Rig> {
  const r = await makeRig({ state: { name: 'Sam' }, ...o });
  rigs.push(r);
  return r;
}

describe('p2c fixes: "code matches" is explicit', function () {
  this.timeout(20_000);

  it('a request that needs verification refuses a plain accept (and stays pending); accept-verified or decline work', async () => {
    const r = await rig();
    const d = makeTmp('ofsrc');
    makeTree(d, { 'a.txt': 'x' });
    const { handle } = await rawSend(r.engine, [path.join(d, 'a.txt')], { name: 'Rex' });
    const p = await until(() => r.api.getSnapshot().prompts[0], 'prompt');
    assert.equal(p.needsVerification, true);
    const plain = await r.api.answerPrompt(p.id, 'accept');
    assert.deepEqual([plain.ok, (plain as { code?: string }).code], [false, 'bad-request']);
    assert.match((plain as { error: string }).error, /code matches/);
    assert.equal(r.api.getSnapshot().prompts.length, 1, 'still waiting');
    assert.equal((await r.api.answerPrompt(p.id, 'nonsense' as never)).ok, false);
    assert.deepEqual(await r.api.answerPrompt(p.id, 'accept-verified'), { ok: true });
    assert.equal((await handle.result).status, 'delivered');
    await until(() => r.engine.debug().pinned === 1, 'pinned');
  });

  it('a pinned sender: plain accept works and accept-verified is treated the same', async () => {
    const r = await rig();
    const d = makeTmp('ofsrc');
    makeTree(d, { 'a.txt': 'x' });
    const first = await rawSend(r.engine, [path.join(d, 'a.txt')], { name: 'Rex' });
    const p1 = await until(() => r.api.getSnapshot().prompts[0], 'prompt');
    await r.api.answerPrompt(p1.id, 'accept-verified');
    await first.handle.result;
    for (const answer of ['accept', 'accept-verified'] as const) {
      const again = await rawSend(r.engine, [path.join(d, 'a.txt')], { identity: first.identity, name: 'Rex', pinned: true });
      const p = await until(() => r.api.getSnapshot().prompts[0], 'prompt');
      assert.equal(p.needsVerification, false);
      assert.equal(p.acceptLabel, 'Accept');
      assert.deepEqual(await r.api.answerPrompt(p.id, answer), { ok: true });
      assert.equal((await again.handle.result).status, 'delivered');
      await until(() => r.api.getSnapshot().prompts.length === 0, 'cleared');
    }
  });
});

describe('p2c fixes: scanPaths, skipped counts, warnings (leader and client windows)', function () {
  this.timeout(60_000);

  it('scanPaths reports counts, a bounded top-level list, skipped links and limits - read-only, same in both roles', async () => {
    cluster = new Cluster({ offer: { maxEntries: 20 } });
    const a = await cluster.open('lead');
    const b = await cluster.open('cl1');
    await Promise.all([cluster.ready(a), cluster.ready(b)]);
    await b.ctl.setName('Cluster');
    await waitFor(() => a.ctl.getSnapshot().online, 8000, 'online');
    const dir = makeTmp('ofscan');
    makeTree(dir, { 'proj/a.txt': 'aaa', 'proj/sub/b.txt': 'bb', 'solo.txt': 'z', 'empty/': '' });
    fs.symlinkSync(path.join(dir, 'solo.txt'), path.join(dir, 'proj', 'link1'));
    fs.symlinkSync(path.join(dir, 'solo.txt'), path.join(dir, 'proj', 'link2'));
    const paths = [path.join(dir, 'proj'), path.join(dir, 'solo.txt'), path.join(dir, 'empty')];
    for (const w of [a, b]) {
      const r = await w.ctl.scanPaths(paths);
      assert.ok(r.ok, JSON.stringify(r));
      if (!r.ok) continue;
      assert.equal(r.itemCount, 3);
      assert.equal(r.totalBytes, 6);
      assert.equal(r.entryCount, 4);
      assert.deepEqual(r.topLevel.map((t) => `${t.name}:${t.kind}:${t.size}`), ['proj:dir:5', 'solo.txt:file:1', 'empty:dir:0']);
      assert.deepEqual(r.skipped, { symlinks: 2, special: 0 });
      assert.equal(r.overLimit, null);
    }
    // validation: the same refusals as send()
    for (const bad of [[], [''], ['relative'], ['/a\0b'], ['/' + 'x'.repeat(5000)]]) {
      for (const w of [a, b]) {
        const r = await w.ctl.scanPaths(bad);
        assert.equal(r.ok, false);
        assert.equal((r as { code: string }).code, 'bad-request');
      }
    }
    const gone = await b.ctl.scanPaths([path.join(dir, 'nope')]);
    assert.equal(gone.ok, false);
    assert.equal((gone as { code: string }).code, 'source');
    // over the limit: the walk stops early and says so
    const many = path.join(dir, 'many');
    fs.mkdirSync(many);
    for (let i = 0; i < 30; i++) fs.writeFileSync(path.join(many, `f${i}`), '');
    const over = await b.ctl.scanPaths([many]);
    assert.ok(over.ok && over.overLimit === 'count', JSON.stringify(over));
    // nothing was staged or held: no transfer, no state
    assert.equal(a.ctl.getSnapshot().transfers.length, 0);
  });

  it('an over-2-GB selection reports overLimit "size" (sparse file, nothing is read)', async () => {
    const r = await rig();
    const dir = makeTmp('ofbig');
    const f = path.join(dir, 'huge.bin');
    fs.closeSync(fs.openSync(f, 'w'));
    fs.truncateSync(f, 2_500_000_000);
    const s = await r.api.scanPaths([f]);
    assert.ok(s.ok && s.overLimit === 'size', JSON.stringify(s));
  });

  it('skipped symlinks and renamed names reach the transfer view and the result notice', async () => {
    const a = await makePeer('Alice', { policy: { confirm: 'yes' } });
    const b = await makePeer('Bob', { policy: { prompt: 'accept' } });
    await introduce(a, b);
    const dir = makeTmp('ofsk');
    makeTree(dir, { 'proj/ok.txt': 'fine' });
    fs.symlinkSync(path.join(dir, 'proj', 'ok.txt'), path.join(dir, 'proj', 'l1'));
    fs.symlinkSync(path.join(dir, 'proj', 'ok.txt'), path.join(dir, 'proj', 'l2'));
    const views: unknown[] = [];
    a.api.onEvent((e) => e.type === 'state' && e.snapshot.transfers[0] && views.push(e.snapshot.transfers[0].skipped));
    const r = await a.sendPaths('Bob', [path.join(dir, 'proj')]);
    assert.equal(r.result!.ok, true);
    assert.deepEqual(r.result!.skipped, { symlinks: 2, special: 0 });
    assert.equal(r.result!.renamed, 0);
    assert.ok(views.some((v) => (v as { symlinks: number }).symlinks === 2));
  });

  it('warnings live in the snapshot: a late window sees them, dismissWarning removes them, save-location is re-derived', async () => {
    const dir = makeTmp('ofrig');
    fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'state', STATE_FILE), '{ corrupt');
    const r = await rig({ dir, state: undefined, settings: { saveLocation: 'relative/dir' } });
    await until(() => r.api.getSnapshot().warnings.some((w) => w.code === 'save-location'), 'save-location derived at start');
    const late = r.engine.window('late-window-001');
    const codes = late.getSnapshot().warnings.map((w) => w.code).sort();
    assert.deepEqual(codes, ['save-location', 'state-recovered']);
    for (const w of late.getSnapshot().warnings) {
      assert.ok(w.message.length > 10 && w.at > 0);
    }
    assert.deepEqual(await late.dismissWarning('state-recovered'), { ok: true });
    assert.equal((await late.dismissWarning('state-recovered')).ok, false);
    assert.deepEqual(r.api.getSnapshot().warnings.map((w) => w.code), ['save-location']);
    // fix the setting: the derived warning goes away by itself
    r.settings.saveLocation = path.join(dir, 'ok');
    r.engine.settingsChanged();
    await until(() => r.api.getSnapshot().warnings.length === 0, 'cleared');
    // a regenerated key is a standing warning too
    const r2 = await rig({ state: { name: 'Sam', keyStore: 'secret' } });
    assert.deepEqual(r2.api.getSnapshot().warnings.map((w) => w.code), ['key-regenerated']);
    assert.ok(r2.notices.some((n) => n.kind === 'warning' && n.code === 'key-regenerated'), 'still announced once as a notice');
  });

  it('warnings reach client windows through the snapshot', async () => {
    cluster = new Cluster();
    const a = await cluster.open('lead');
    await cluster.ready(a);
    const b = await cluster.open('cl1');
    await cluster.ready(b);
    await a.ctl.setName('Cluster');
    await waitFor(() => b.ctl.getSnapshot().online, 8000, 'online');
    // the first run on an empty secrets dir minted a key, no warning; make one appear by a bad save location
    cluster.settings.saveLocation = 'relative/dir';
    a.ctl.engine!.settingsChanged();
    const w = await waitFor(() => b.ctl.getSnapshot().warnings[0], 8000, 'warning at the client');
    assert.equal(w.code, 'save-location');
    assert.deepEqual(await b.ctl.dismissWarning('save-location'), { ok: true });
    await waitFor(() => b.ctl.getSnapshot().warnings.length === 0 && a.ctl.getSnapshot().warnings.length === 0, 5000, 'dismissed everywhere');
  });
});

describe('p2c fixes: refresh coalescing and windows that close under a send', function () {
  this.timeout(30_000);

  it('refresh() and focus floods: the first runs at once, the rest share ONE trailing run a second later', async () => {
    const r = await rig();
    await r.settle();
    r.sched.advance(5000);
    r.net.clearSent();
    for (let i = 0; i < 50; i++) await r.api.refresh();
    const queries = (): number => sentOfKind(r.net.allSent(), 'query').length;
    const first = queries();
    assert.ok(first > 0 && first <= 4, `${first} query datagrams in the leading run`);
    assert.equal(r.sched.pending().filter((t) => t.ms === 1000).length, 1, 'exactly one trailing one-shot');
    r.sched.advance(1000);
    await r.settle();
    const second = queries();
    assert.ok(second > first && second <= 2 * first, 'one trailing run');
    r.sched.advance(5000);
    await r.settle();
    assert.deepEqual(r.sched.pending(), []);
  });

  it('a window that closes while its send is still connecting cancels it; a pulled send is cancelled when its window goes', async () => {
    const a = await makePeer('Alice', { policy: { confirm: 'yes' } });
    const b = await makePeer('Bob', { policy: { prompt: 'accept' } });
    await introduce(a, b);
    const w = a.engine.window('closing-window-1');
    let aborted = false;
    const items: RawEntry[] = [{ segments: ['x.bin'], kind: 'file', size: 4 * 1024 * 1024 }];
    const pull: PullFn = (_s, _e, off, max, signal) =>
      new Promise((resolve, reject) => {
        if (off === 0) return resolve({ segments: [{ entryIndex: 0, offset: 0, length: max }], payload: Buffer.alloc(max, 1) });
        signal?.addEventListener('abort', () => {
          aborted = true;
          reject(new Error('aborted'));
        });
      });
    const s = await w.send(a.findPeer('Bob')!.id, { kind: 'pulled', items, pull });
    assert.ok(s.ok);
    await a.waitFor((x) => x.transfers.find((t) => t.id === s.transferId && t.state === 'confirm'), 'confirm');
    assert.ok((await w.confirmCode(s.transferId, true)).ok);
    await a.waitFor((x) => x.transfers.find((t) => t.id === s.transferId && t.state === 'sending'), 'sending');
    w.dispose();
    const res = await a.waitResult(s.transferId);
    assert.equal(res.ok, false);
    assert.equal(res.status, 'cancelled');
    await waitFor(() => aborted, 3000, 'the window\'s provider was told to stop');
  });
});

describe('p2c fixes: a focus before the state has loaded does not retry the key', function () {
  this.timeout(20_000);

  it('focus and panel-open during start-up: no throw, no "key retry failed" warning, and the key comes online once loaded', async () => {
    const r = await makeRig({ state: { name: 'Sam' }, start: false });
    rigs.push(r);
    const started = r.engine.start(); // the state file is still loading from here on
    assert.doesNotThrow(() => {
      r.api.onFocus();
      r.api.setPanelVisible(true, true);
      r.api.onFocus();
    });
    await started;
    await r.settle();
    assert.deepEqual(
      r.logs.filter((l) => /key retry failed|must complete before use/.test(l)),
      [],
      'nothing was logged',
    );
    const s = r.api.getSnapshot();
    assert.equal(s.key.state, 'ready');
    assert.equal(s.online, true);
  });
});
