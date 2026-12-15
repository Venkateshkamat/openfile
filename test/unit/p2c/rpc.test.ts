// Leader engine + client proxies through a REAL hub (startHub in temp storage dirs).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'mocha';
import type { EngineApi, EngineSnapshot, Notice, PromptView } from '../../../src/core/engine';
import { sectionsOf } from '../../../src/core/rpc';
import { HeadlessPeer } from '../../peer/peer';
import { Cluster, waitFor, type Win } from './cluster';
import { cleanup, makePeer, makeTmp, makeTree, readTree, sha, sleep } from './helpers';

let cluster: Cluster | undefined;
afterEach(async () => {
  await cluster?.dispose();
  cluster = undefined;
  await cleanup();
});

function sections(s: EngineSnapshot): string {
  return JSON.stringify(sectionsOf(s));
}

/** Name the profile through `api`, then make `peer` and the cluster see each other. */
async function befriend(win: Win, api: EngineApi, peer: HeadlessPeer): Promise<void> {
  const leader = cluster!.windows.find((w) => w.ctl.role === 'leader')!;
  const ls = leader.ctl.getSnapshot();
  assert.equal(ls.self.name, 'Cluster', 'name the cluster first');
  const r = await api.connectByIp(`127.0.0.1:${peer.ports.udp}`);
  assert.ok(r.ok, JSON.stringify(r));
  const r2 = await peer.api.connectByIp(`127.0.0.1:${ls.discovery.port}`);
  assert.ok(r2.ok);
  await peer.waitFor((s) => s.peers.find((p) => p.id === ls.self.id), 'cluster visible to the peer');
  await waitFor(() => api.getSnapshot().peers.find((p) => p.id === peer.id), 5000, 'peer visible in the window');
  void win;
}

function waitNotice<N extends Notice>(w: Win, pred: (n: Notice) => boolean, ms = 10_000): Promise<N> {
  return waitFor(() => {
    for (const e of w.events) if (e.type === 'notice' && pred(e.notice)) return e.notice as N;
    return undefined;
  }, ms, 'notice');
}

describe('p2c rpc: leader + clients through a real hub', function () {
  this.timeout(60_000);

  it('the first window leads, the others proxy it; names and snapshots stay consistent', async () => {
    cluster = new Cluster();
    const a = await cluster.open('lead');
    const b = await cluster.open('cl1');
    const c = await cluster.open('cl2');
    await Promise.all([cluster.ready(a), cluster.ready(b), cluster.ready(c)]);
    assert.equal(a.ctl.role, 'leader');
    assert.equal(b.ctl.role, 'client');
    assert.equal(c.ctl.role, 'client');
    assert.equal(a.ctl.rpc!.windowCount, 2);

    // unnamed: onboarding, nothing announced
    for (const w of [a, b, c]) {
      const s = w.ctl.getSnapshot();
      assert.equal(s.onboardingNeeded, true);
      assert.equal(s.online, false);
      assert.equal(s.offlineReason, 'unnamed');
    }
    assert.equal(a.ctl.getSnapshot().link.role, 'leader');
    assert.equal(b.ctl.getSnapshot().link.role, 'client');

    // a client names the profile; every window converges
    const r = await b.ctl.setName('Cluster');
    assert.ok(r.ok);
    await waitFor(() => [a, b, c].every((w) => w.ctl.getSnapshot().online), 8000, 'online everywhere');
    await waitFor(() => sections(b.ctl.getSnapshot()) === sections(a.ctl.getSnapshot()) && sections(c.ctl.getSnapshot()) === sections(a.ctl.getSnapshot()), 5000, 'consistent');
    assert.equal(a.ctl.getSnapshot().self.name, 'Cluster');
    assert.equal(c.ctl.getSnapshot().self.label, 'Cluster-host · Cursor');
    // revs only move forward on each window
    for (const w of [a, b, c]) {
      let last = -1;
      for (const e of w.events) if (e.type === 'state') {
        assert.ok(e.snapshot.rev >= last, 'rev must not go backwards');
        last = e.snapshot.rev;
      }
    }
  });

  it('a prompt routes to the most recently focused window and re-routes when that window closes', async () => {
    cluster = new Cluster();
    const a = await cluster.open('lead');
    const b = await cluster.open('cl1');
    const c = await cluster.open('cl2');
    await Promise.all([cluster.ready(a), cluster.ready(b), cluster.ready(c)]);
    await b.ctl.setName('Cluster');
    await waitFor(() => c.ctl.getSnapshot().online, 8000, 'online');
    const dana = await makePeer('Dana', { policy: { confirm: 'yes' } });
    await befriend(b, b.ctl, dana);

    // focus order: a, then b, then c (c is the most recent)
    a.ctl.onFocus();
    b.ctl.onFocus();
    c.ctl.onFocus();
    await sleep(100);

    const src = makeTmp('ofsrc');
    makeTree(src, { 'f.txt': 'hi' });
    const sent = await dana.api.send(dana.findPeer('Cluster')!.id, { kind: 'paths', paths: [path.join(src, 'f.txt')] });
    assert.ok(sent.ok);
    // Dana asks to confirm the code (new device): auto yes. Then the request arrives.
    const prompt = await waitFor(() => a.ctl.getSnapshot().prompts[0], 8000, 'prompt in the leader');
    assert.equal(prompt.targetWindowId, c.id);
    assert.equal(prompt.needsVerification, true);
    assert.equal(prompt.acceptLabel, 'Accept · code matches');
    assert.equal(prompt.badge, 'New device');
    // every window sees it; only c gets the 'incoming' notice
    await waitFor(() => b.ctl.getSnapshot().prompts.length === 1 && c.ctl.getSnapshot().prompts.length === 1, 5000, 'prompt everywhere');
    const inc = await waitNotice<Extract<Notice, { kind: 'incoming' }>>(c, (n) => n.kind === 'incoming');
    assert.equal(inc.windowId, c.id);

    // c closes: the prompt re-routes to the most recently focused remaining window (b)
    await c.close();
    const moved = await waitFor(() => {
      const p = a.ctl.getSnapshot().prompts[0];
      return p && p.targetWindowId === b.id ? p : undefined;
    }, 8000, 're-route to b');
    assert.equal(moved.id, prompt.id);
    await waitNotice(b, (n) => n.kind === 'incoming' && n.windowId === b.id);

    // b answers (accept): the engine, not the caller, makes it "verified"
    const ans = await b.ctl.answerPrompt(prompt.id, 'accept-verified');
    assert.ok(ans.ok);
    const res = await dana.waitResult(sent.transferId);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(fs.readFileSync(path.join(cluster.downloads, 'f.txt'), 'utf8'), 'hi');
    // the prompt is gone everywhere, and answering again is "no longer pending"
    await waitFor(() => a.ctl.getSnapshot().prompts.length === 0 && b.ctl.getSnapshot().prompts.length === 0, 5000, 'prompt cleared');
    const again = await a.ctl.answerPrompt(prompt.id, 'accept');
    assert.deepEqual(again.ok, false);
  });
});

// ---------------------------------------------------------------------------------------------
// Pulled sources through RPC
// ---------------------------------------------------------------------------------------------

import type { RawEntry } from '../../../src/core/paths';
import type { PullFn } from '../../../src/core/transfer';
import { IpcError } from '../../../src/hub/ipc';
import { startHub } from '../../../src/hub/election';
import { RemoteEngine } from '../../../src/core/rpc';
import { APP } from './cluster';
import { FAST } from '../hub/util';

function buildProvider(
  items: RawEntry[],
  contents: Map<number, Buffer>,
  hooks: { onPull?: (seq: number, maxBytes: number, signal: AbortSignal | undefined) => Promise<void> | void } = {},
): { pull: PullFn; stats: { maxOutstanding: number; pulls: number; maxBytes: number; aborted: number } } {
  const stats = { maxOutstanding: 0, pulls: 0, maxBytes: 0, aborted: 0 };
  let outstanding = 0;
  const pull: PullFn = async (seq, entryIndex, offset, maxBytes, signal) => {
    outstanding++;
    stats.maxOutstanding = Math.max(stats.maxOutstanding, outstanding);
    stats.pulls++;
    stats.maxBytes = Math.max(stats.maxBytes, maxBytes);
    signal?.addEventListener('abort', () => void stats.aborted++, { once: true });
    try {
      await hooks.onPull?.(seq, maxBytes, signal);
      let remaining = maxBytes;
      let ei = entryIndex;
      let off = offset;
      const segments = [];
      const bufs: Buffer[] = [];
      while (remaining > 0 && ei < items.length) {
        const it = items[ei]!;
        if (it.kind !== 'file' || off >= it.size) {
          ei++;
          off = 0;
          continue;
        }
        const n = Math.min(remaining, it.size - off);
        segments.push({ entryIndex: ei, offset: off, length: n });
        bufs.push(contents.get(ei)!.subarray(off, off + n));
        off += n;
        remaining -= n;
      }
      return { segments, payload: Buffer.concat(bufs) };
    } finally {
      outstanding--;
    }
  };
  return { pull, stats };
}

function pseudo(n: number, seed: number): Buffer {
  const b = Buffer.alloc(n);
  let x = seed;
  for (let i = 0; i < n; i++) {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    b[i] = x & 255;
  }
  return b;
}

/** Answer "Does X's screen show ...?" with yes for this window's sends (what a UI would do). */
function autoConfirm(w: Win): void {
  const done = new Set<string>();
  const go = (): void => {
    for (const t of w.ctl.getSnapshot().transfers) {
      if (t.state === 'confirm' && t.windowId === w.id && !done.has(t.id)) {
        done.add(t.id);
        void w.ctl.confirmCode(t.id, true);
      }
    }
  };
  w.ctl.onEvent((e) => e.type === 'state' && go());
}

describe('p2c rpc: dropped files pulled from a client window', function () {
  this.timeout(60_000);

  async function setup(overrides = {}): Promise<{ a: Win; b: Win; dana: HeadlessPeer }> {
    cluster = new Cluster(overrides);
    const a = await cluster.open('lead');
    const b = await cluster.open('cl1');
    await Promise.all([cluster.ready(a), cluster.ready(b)]);
    await b.ctl.setName('Cluster');
    await waitFor(() => a.ctl.getSnapshot().online, 8000, 'online');
    const dana = await makePeer('Dana', { policy: { prompt: 'accept' } });
    await befriend(b, b.ctl, dana);
    autoConfirm(b);
    return { a, b, dana };
  }

  it('a send from a client with a pulled source works: <= 4 outstanding, <= 1 MiB chunks, bytes arrive intact', async () => {
    const { b, dana } = await setup();
    const items: RawEntry[] = [
      { segments: ['drop'], kind: 'dir', size: 0 },
      { segments: ['drop', 'big.bin'], kind: 'file', size: 3 * 1024 * 1024 + 17 },
      { segments: ['drop', 'zero.txt'], kind: 'file', size: 0 },
      { segments: ['drop', 'small.txt'], kind: 'file', size: 100 },
      { segments: ['drop', 'sub'], kind: 'dir', size: 0 },
    ];
    const contents = new Map<number, Buffer>([
      [1, pseudo(3 * 1024 * 1024 + 17, 1)],
      [3, pseudo(100, 2)],
    ]);
    const { pull, stats } = buildProvider(items, contents, { onPull: () => sleep(3) });
    const r = await b.ctl.send(b.ctl.getSnapshot().peers.find((p) => p.name === 'Dana')!.id, { kind: 'pulled', items, pull });
    assert.ok(r.ok, JSON.stringify(r));
    const result = await waitNotice<Extract<Notice, { kind: 'transfer-result' }>>(b, (n) => n.kind === 'transfer-result' && n.transferId === r.transferId, 30_000);
    assert.equal(result.ok, true, JSON.stringify(result));
    const tree = readTree(dana.settings.saveLocation);
    assert.equal(tree['drop/big.bin'], sha(contents.get(1)!));
    assert.equal(tree['drop/small.txt'], sha(contents.get(3)!));
    assert.equal(tree['drop/zero.txt'], sha(''));
    assert.equal(tree['drop/sub'], 'DIR');
    assert.ok(stats.maxOutstanding <= 4, `outstanding ${stats.maxOutstanding}`);
    assert.ok(stats.maxOutstanding >= 2, 'pulls should pipeline');
    assert.ok(stats.maxBytes <= 1024 * 1024);
    assert.ok(stats.pulls >= 4);
    // the provider is dropped once the transfer ended
    await sleep(50);
    assert.equal(b.ctl.remote!['providers'].size, 0);
  });

  it('cancel stops the pulls: the provider sees its AbortSignal fire', async () => {
    const { b, dana } = await setup();
    const items: RawEntry[] = [{ segments: ['slow.bin'], kind: 'file', size: 4 * 1024 * 1024 }];
    const contents = new Map<number, Buffer>([[0, pseudo(4 * 1024 * 1024, 5)]]);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { pull, stats } = buildProvider(items, contents, { onPull: (seq) => (seq >= 1 ? gate : undefined) });
    const r = await b.ctl.send(b.ctl.getSnapshot().peers[0]!.id, { kind: 'pulled', items, pull });
    assert.ok(r.ok);
    await waitFor(() => b.ctl.getSnapshot().transfers.find((t) => t.id === r.transferId && t.state === 'sending'), 8000, 'sending');
    await waitFor(() => stats.pulls >= 2, 5000, 'pulls in flight');
    const c = await b.ctl.cancelTransfer(r.transferId);
    assert.ok(c.ok);
    const result = await waitNotice<Extract<Notice, { kind: 'transfer-result' }>>(b, (n) => n.kind === 'transfer-result' && n.transferId === r.transferId);
    assert.equal(result.status, 'cancelled');
    await waitFor(() => stats.aborted >= 1, 5000, 'provider aborted');
    release();
    // the receiver cleaned up
    await waitFor(() => dana.snapshot().transfers.length === 0, 5000, 'receiver idle');
    assert.deepEqual(Object.keys(readTree(dana.settings.saveLocation)), []);
  });

  it('a window that never answers a pull fails the transfer after the pull timeout', async () => {
    const { b } = await setup({ transfer: { pullTimeoutMs: 400 } });
    const items: RawEntry[] = [{ segments: ['stuck.bin'], kind: 'file', size: 2000 }];
    const never = new Promise<never>(() => undefined);
    const r = await b.ctl.send(b.ctl.getSnapshot().peers[0]!.id, { kind: 'pulled', items, pull: () => never });
    assert.ok(r.ok);
    const result = await waitNotice<Extract<Notice, { kind: 'transfer-result' }>>(b, (n) => n.kind === 'transfer-result' && n.transferId === r.transferId, 15_000);
    assert.equal(result.ok, false);
    assert.match(result.message, /changed or was deleted/);
  });
});

// ---------------------------------------------------------------------------------------------
// Leader failure
// ---------------------------------------------------------------------------------------------

describe('p2c rpc: the leader dies mid-transfer', function () {
  this.timeout(60_000);

  it('clients fail cleanly, a new leader is elected and reloads state.json (name, pins, history, key)', async () => {
    cluster = new Cluster();
    const a = await cluster.open('lead');
    const b = await cluster.open('cl1');
    const c = await cluster.open('cl2');
    await Promise.all([cluster.ready(a), cluster.ready(b), cluster.ready(c)]);
    await b.ctl.setName('Cluster');
    await waitFor(() => a.ctl.getSnapshot().online, 8000, 'online');
    const dana = await makePeer('Dana', { policy: { prompt: 'accept' } });
    await befriend(b, b.ctl, dana);
    autoConfirm(b);
    const idBefore = a.ctl.getSnapshot().self.id;

    // 1) one good transfer so state.json has a pin and a history row
    const src = makeTmp('ofsrc');
    makeTree(src, { 'a.txt': 'alpha' });
    const peerId = b.ctl.getSnapshot().peers[0]!.id;
    const first = await b.ctl.send(peerId, { kind: 'paths', paths: [path.join(src, 'a.txt')] });
    assert.ok(first.ok);
    const r1 = await waitNotice<Extract<Notice, { kind: 'transfer-result' }>>(b, (n) => n.kind === 'transfer-result' && n.transferId === first.transferId);
    assert.equal(r1.ok, true);
    await waitFor(() => a.ctl.getSnapshot().history.length === 1 && a.ctl.getSnapshot().peers[0]!.trust === 'pinned', 5000, 'pinned');

    // 2) a transfer that is stuck mid-flight (the window's provider never answers)
    const items: RawEntry[] = [{ segments: ['stuck.bin'], kind: 'file', size: 5000 }];
    let aborted = false;
    const pull: PullFn = (_s, _e, _o, _m, signal) =>
      new Promise((_res, rej) => {
        signal?.addEventListener('abort', () => {
          aborted = true;
          rej(new Error('aborted'));
        });
      });
    const second = await b.ctl.send(peerId, { kind: 'pulled', items, pull });
    assert.ok(second.ok);
    await waitFor(() => b.ctl.getSnapshot().transfers.find((t) => t.id === second.transferId && t.state === 'sending'), 8000, 'sending');

    // 3) the leader dies
    await a.kill();
    const lost = await waitNotice<Extract<Notice, { kind: 'transfer-result' }>>(b, (n) => n.kind === 'transfer-result' && n.transferId === second.transferId, 15_000);
    assert.equal(lost.ok, false);
    assert.equal(lost.status, 'connection-lost');
    assert.ok(aborted, 'the provider is told to stop');
    // calls made now fail cleanly (never hang): link-lost / unavailable
    const during = await Promise.race([b.ctl.setName('Nobody'), sleep(5000).then(() => 'hung' as const)]);
    assert.notEqual(during, 'hung', 'a call during the failover never hangs');

    // 4) a new leader appears; the other window follows it as a client
    await waitFor(() => [b, c].filter((w) => w.ctl.role === 'leader').length === 1 && [b, c].filter((w) => w.ctl.role === 'client').length === 1, 15_000, 'new leader + client');
    const [nl, cl] = b.ctl.role === 'leader' ? [b, c] : [c, b];
    await Promise.all([cluster.ready(nl), cluster.ready(cl)]);
    await waitFor(() => nl.ctl.getSnapshot().online && cl.ctl.getSnapshot().online, 10_000, 'online again');

    // state was reloaded: same identity (key), the history row, and the pin
    const s = nl.ctl.getSnapshot();
    assert.equal(s.self.id, idBefore);
    assert.equal(s.self.name === 'Cluster' || s.self.name === 'Nobody', true);
    assert.equal(s.history.length >= 1, true);
    assert.equal(s.history[s.history.length - 1]!.direction, 'sent');
    assert.equal(sections(cl.ctl.getSnapshot()), sections(nl.ctl.getSnapshot()));
    // Dana re-learns the new leader's port and a fresh send works with NO code (still pinned)
    await dana.api.connectByIp(`127.0.0.1:${s.discovery.port}`);
    const back = await dana.waitFor((x) => x.peers.find((p) => p.id === idBefore && p.trust === 'pinned'), 'cluster pinned on Dana');
    assert.ok(back);
  });
});

// ---------------------------------------------------------------------------------------------
// Hostile / malformed RPC
// ---------------------------------------------------------------------------------------------

describe('p2c rpc: a malicious client cannot do more than the API allows', function () {
  this.timeout(60_000);

  async function twoClients(): Promise<{ a: Win; b: Win; c: Win }> {
    cluster = new Cluster();
    const a = await cluster.open('lead');
    const b = await cluster.open('cl1');
    const c = await cluster.open('cl2');
    await Promise.all([cluster.ready(a), cluster.ready(b), cluster.ready(c)]);
    await b.ctl.setName('Cluster');
    await waitFor(() => a.ctl.getSnapshot().online, 8000, 'online');
    return { a, b, c };
  }

  const rejects = async (p: Promise<unknown>, re: RegExp): Promise<void> => {
    await assert.rejects(p, (e: unknown) => e instanceof IpcError && e.code === 'remote' && re.test(e.message));
  };

  it('unknown methods, bad shapes and extra fields are errors', async () => {
    const { b } = await twoClients();
    const link = b.hub.link!;
    await rejects(link.request('nope'), /unknown method/);
    await rejects(link.request('setName', { name: 5 }), /bad_request/);
    await rejects(link.request('setName', { name: 'x', extra: 1 }), /unknown field/);
    await rejects(link.request('setName', [] as unknown as object), /bad_request/);
    await rejects(link.request('answerPrompt', { promptId: 'x', answer: 'maybe' }), /bad_request/);
    await rejects(link.request('resolveHistoryPath', { historyId: '../../etc/passwd', action: 'reveal' }), /bad_request/);
    await rejects(link.request('resolveHistoryPath', { historyId: 'abc', action: 'reveal', index: -1 }), /bad_request/);
    await rejects(link.request('send', { peerId: 'nothex', source: { kind: 'paths', paths: ['/x'] } }), /bad_request/);
    await rejects(link.request('send', { peerId: 'a'.repeat(32), source: { kind: 'shell', cmd: 'x' } }), /bad_request/);
    // path CONTENT is the engine's call: the same sentence as in the leader window, as a normal result
    for (const paths of [[], [''], ['relative/x']]) {
      const r = (await link.request('send', { peerId: 'a'.repeat(32), source: { kind: 'paths', paths } })).data as { ok: boolean; code: string };
      assert.deepEqual([r.ok, r.code], [false, 'bad-request']);
    }
    await rejects(link.request('hello', { v: 1, windowId: b.id }), /already said hello/);
    await rejects(link.request('confirmCode', { transferId: 't', matches: true, windowId: 'someone-else-1' }), /unknown field/);
    // the leader is still fine
    assert.ok((await b.ctl.setName('Cluster')).ok);
  });

  it('say hello first; a window id already in use is refused (no impersonation)', async () => {
    const { b } = await twoClients();
    const hubD = await startHub({ appName: APP, globalStoragePath: cluster!.sandbox.storage, endpointEnv: cluster!.sandbox.env, limits: cluster!.limits });
    try {
      assert.equal(hubD.role, 'client');
      await rejects(hubD.link!.request('setName', { name: 'x' }), /say hello first/);
      // an event before hello is ignored, not an error
      await hubD.link!.notify('focus');
      const remote = new RemoteEngine({ link: hubD.link!, windowId: b.id, hubId: hubD.hubId });
      await assert.rejects(remote.connect(), (e: unknown) => e instanceof IpcError && /already in use/.test(e.message));
      await rejects(hubD.link!.request('hello', { v: 1, windowId: 'bad id!' }), /window id/);
      await rejects(hubD.link!.request('hello', { v: 2, windowId: 'fresh-window-1' }), /bad_request/);
    } finally {
      await hubD.dispose();
    }
  });

  it("another window cannot answer a window's code question (identity comes from the connection)", async () => {
    const { a, b, c } = await twoClients();
    const dana = await makePeer('Dana', { policy: { prompt: 'ignore' } });
    await befriend(b, b.ctl, dana);
    const peerId = b.ctl.getSnapshot().peers[0]!.id;
    const src = makeTmp('ofsrc');
    makeTree(src, { 'a.txt': 'x' });
    const r = await b.ctl.send(peerId, { kind: 'paths', paths: [path.join(src, 'a.txt')] });
    assert.ok(r.ok);
    const t = await waitFor(() => c.ctl.getSnapshot().transfers.find((x) => x.id === r.transferId && x.state === 'confirm'), 8000, 'confirm state');
    assert.equal(t.windowId, b.id);
    for (const w of [a, c]) {
      const x = await w.ctl.confirmCode(r.transferId, true);
      assert.deepEqual(x.ok ? 'ok' : x.code, 'forbidden');
    }
    // still waiting for the right window
    assert.equal(a.ctl.getSnapshot().transfers[0]!.state, 'confirm');
    // the originating window answers; a wrong code ends the transfer
    assert.ok((await b.ctl.confirmCode(r.transferId, false)).ok);
    const res = await waitNotice<Extract<Notice, { kind: 'transfer-result' }>>(b, (n) => n.kind === 'transfer-result' && n.transferId === r.transferId);
    assert.equal(res.status, 'code-mismatch');
    assert.equal(res.message, "Transfer cancelled: the code didn't match.");
  });

  it('Reveal/Open only ever resolve paths recorded in a history entry; Open only for a single file', async () => {
    const { a, b, c } = await twoClients();
    const dana = await makePeer('Dana', { policy: { confirm: 'yes' } });
    await befriend(b, b.ctl, dana);
    const sid = a.ctl.getSnapshot().self.id!;
    const src = makeTmp('ofsrc');
    makeTree(src, { 'one.txt': 'one', 'two.txt': 'two' });
    // Dana sends one file, then two files, to the cluster; the user accepts in window c
    const accept = (): void => {
      void waitFor(() => a.ctl.getSnapshot().prompts[0], 8000, 'prompt').then((p) => c.ctl.answerPrompt(p.id, 'accept-verified'));
    };
    accept();
    const s1 = await dana.api.send(sid, { kind: 'paths', paths: [path.join(src, 'one.txt')] });
    assert.ok(s1.ok);
    await dana.waitResult(s1.transferId);
    await waitFor(() => a.ctl.getSnapshot().history.length === 1, 5000, 'history 1');
    accept();
    const s2 = await dana.api.send(sid, { kind: 'paths', paths: [path.join(src, 'one.txt'), path.join(src, 'two.txt')] });
    assert.ok(s2.ok, JSON.stringify(s2));
    await dana.waitResult(s2.transferId);
    await waitFor(() => a.ctl.getSnapshot().history.length === 2, 5000, 'history 2');
    const [multi, single] = a.ctl.getSnapshot().history;
    assert.equal(single!.canOpen, true);
    assert.equal(multi!.canOpen, false);
    const ok1 = await c.ctl.resolveHistoryPath(single!.id, 'open');
    assert.ok(ok1.ok && ok1.isFile && ok1.path === path.join(cluster!.downloads, 'one.txt'));
    const rev = await c.ctl.resolveHistoryPath(multi!.id, 'reveal', 1);
    assert.ok(rev.ok);
    const open2 = await c.ctl.resolveHistoryPath(multi!.id, 'open');
    assert.ok(!open2.ok && open2.code === 'forbidden');
    const oob = await c.ctl.resolveHistoryPath(multi!.id, 'reveal', 9);
    assert.ok(!oob.ok && oob.code === 'not-found');
    const nope = await c.ctl.resolveHistoryPath('0123456789abcdef', 'reveal');
    assert.ok(!nope.ok && nope.code === 'not-found');
    // a SENT entry has no paths to reveal
    dana.auto.setPolicy({ prompt: 'accept' });
    const sentEntry = (await (async () => {
      const r = await b.ctl.send(b.ctl.getSnapshot().peers[0]!.id, { kind: 'paths', paths: [path.join(src, 'two.txt')] });
      assert.ok(r.ok);
      await waitNotice(b, (n) => n.kind === 'transfer-result' && n.transferId === r.transferId);
      return a.ctl.getSnapshot().history[0]!;
    })());
    assert.equal(sentEntry.direction, 'sent');
    const bad = await c.ctl.resolveHistoryPath(sentEntry.id, 'reveal');
    assert.ok(!bad.ok && bad.code === 'not-found');
  });
});
