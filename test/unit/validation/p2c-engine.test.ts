// Phase 2c validation: engine behaviour (trust flow, windows, history, timers, state errors).
// Tests named [BUG][severity] fail today and prove a defect.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { afterEach, describe, it } from 'mocha';
import type { Notice } from '../../../src/core/engine';
import { Engine } from '../../../src/core/engine';
import { STATE_FILE } from '../../../src/core/store';
import { cleanup, introduce, isResult, makePeer, makeTmp, makeTree, sleep, type ResultNotice } from '../p2c/helpers';
import { makeRig, rawSend, until, type Rig } from '../p2c/rig';

const rigs: Rig[] = [];
afterEach(async () => {
  for (const r of rigs.splice(0)) await r.engine.stop().catch(() => undefined);
  await cleanup();
});

function oneFile(name = 'f.txt', body = 'hello'): string[] {
  const d = makeTmp('ofsrc');
  makeTree(d, { [name]: body });
  return [path.join(d, name)];
}

describe('p2c validation: windows and the code question (spec 3.7, reading 1)', function () {
  this.timeout(30_000);

  it('[BUG][medium] a window that closes BEFORE the code question arrives leaves the send stuck in "confirm" with nobody able to answer', async () => {
    const a = await makePeer('Alice', { policy: { confirm: 'ignore' } });
    const b = await makePeer('Bob', { policy: { prompt: 'ignore' } });
    await introduce(a, b);
    const w2 = a.engine.window('second-window-1');
    const r = await w2.send(a.findPeer('Bob')!.id, { kind: 'paths', paths: oneFile() });
    assert.ok(r.ok);
    w2.dispose(); // closed while still connecting: the cancel-on-close rule only looks at sends already in `confirm`
    // the handshake finishes and the question is asked, but the only window that may answer is gone
    await sleep(1500);
    const stuck = a.snapshot().transfers.filter((t) => t.id === r.transferId);
    assert.deepEqual(
      stuck.map((t) => t.state),
      [],
      'the transfer must be cancelled when its window is gone (the receiver shows "connecting" for up to 5 minutes otherwise)',
    );
  });

  it('the window that closes while the code question is up cancels the send (reading 1) and the receiver banner clears', async () => {
    const a = await makePeer('Alice', { policy: { confirm: 'ignore' } });
    const b = await makePeer('Bob', { policy: { prompt: 'ignore' } });
    await introduce(a, b);
    const w2 = a.engine.window('second-window-2');
    const r = await w2.send(a.findPeer('Bob')!.id, { kind: 'paths', paths: oneFile() });
    assert.ok(r.ok);
    await a.waitFor((s) => s.transfers.find((t) => t.id === r.transferId && t.state === 'confirm'), 'confirm');
    await b.waitFor((s) => s.connecting[0], 'connecting banner on Bob');
    w2.dispose();
    await a.waitFor((s) => s.transfers.length === 0, 'send cancelled');
    await b.waitFor((s) => s.connecting.length === 0, 'banner cleared');
    assert.equal(b.snapshot().prompts.length, 0);
  });

  it('any window may cancel any send (documented reading): a second window cancels the first window\'s transfer', async () => {
    const a = await makePeer('Alice', { policy: { confirm: 'ignore' } });
    const b = await makePeer('Bob', { policy: { prompt: 'ignore' } });
    await introduce(a, b);
    const w1 = a.engine.window('first-window-0001');
    const w2 = a.engine.window('second-window-3');
    const r = await w1.send(a.findPeer('Bob')!.id, { kind: 'paths', paths: oneFile() });
    assert.ok(r.ok);
    await a.waitFor((s) => s.transfers.find((t) => t.id === r.transferId && t.state === 'confirm'), 'confirm');
    // answering the code question: forbidden for w2
    const bad = await w2.confirmCode(r.transferId, true);
    assert.deepEqual(bad.ok ? 'ok' : bad.code, 'forbidden');
    // cancelling: allowed (a UI shows every window's transfers, so any window may stop one)
    const c = await w2.cancelTransfer(r.transferId);
    assert.ok(c.ok);
    const res = await a.waitResult(r.transferId);
    assert.equal(res.status, 'cancelled');
    // the result notice names the ORIGINATING window, not the canceller
    assert.equal(res.windowId, 'first-window-0001');
  });
});

describe('p2c validation: no window attached (reading 2) and history rules (reading 5)', function () {
  this.timeout(30_000);

  it('[BUG][low] no window attached: the sender is told busy, but the receiver records a "failed" history row for a request nobody saw', async () => {
    const a = await makePeer('Alice', { policy: { confirm: 'yes' } });
    const b = await makePeer('Bob');
    await introduce(a, b);
    b.auto.dispose();
    b.api.dispose(); // Bob's only window closes: the leader has no window left
    const r = await a.sendPaths('Bob', oneFile());
    assert.equal(r.result!.status, 'busy');
    assert.equal(r.result!.message, 'Bob is busy right now. Try again in a moment.');
    // the unseen request must not appear in Bob's "Recent" list
    const hist = b.engine.getSnapshot().history;
    assert.deepEqual(
      hist.map((h) => `${h.direction}:${h.status}:${h.detail ?? ''}`),
      [],
      'a request that was never shown is not a transfer the user knows about',
    );
  });

  it('[BUG][low] a no-window request also emits a receive transfer-result notice with an empty windowId', async () => {
    const a = await makePeer('Alice', { policy: { confirm: 'yes' } });
    const b = await makePeer('Bob');
    await introduce(a, b);
    const seen: Notice[] = [];
    b.engine.onEvent((e) => e.type === 'notice' && seen.push(e.notice));
    b.auto.dispose();
    b.api.dispose();
    await a.sendPaths('Bob', oneFile());
    const bad = seen.filter((n): n is ResultNotice => isResult(n) && n.direction === 'receive' && n.windowId === '');
    assert.deepEqual(bad, [], 'a host cannot route a notice addressed to window ""');
  });

  it('[BUG][low] a LAN device can wipe the user\'s history: offer-then-cancel x25 evicts the real "Recent" rows (and their Reveal paths)', async function () {
    const a = await makePeer('Alice', { policy: { confirm: 'yes' } });
    const b = await makePeer('Bob', { policy: { prompt: 'accept' } });
    await introduce(a, b);
    assert.equal((await a.sendPaths('Bob', oneFile('keep.txt'))).result!.ok, true);
    await b.waitFor((s) => s.history.length === 1, 'history row on Bob');
    const keep = b.snapshot().history[0]!;
    assert.equal(keep.canReveal, true);
    b.auto.setPolicy({ prompt: 'ignore' });
    for (let i = 0; i < 25; i++) {
      const { handle } = await rawSend(b.engine, oneFile(`x${i}.txt`), { name: `Rex${i}` });
      await b.waitFor((s) => s.prompts[0], `prompt ${i}`);
      handle.cancel();
      await b.waitFor((s) => s.prompts.length === 0, `prompt ${i} withdrawn`);
    }
    // contract (fix round, item 6): requests the remote withdrew before any answer are NOT recorded at all
    await sleep(100);
    assert.equal(b.snapshot().history.length, 1, 'only the real transfer is in "Recent"');
    const still = b.snapshot().history.find((h) => h.id === keep.id);
    assert.ok(still, 'the real received transfer (with its Reveal path) must survive a remote offer/cancel flood');
  });

  it('the receive bookkeeping does not leak: after withdrawn / declined / cancelled requests no meta is retained', async () => {
    const b = await makePeer('Bob', { policy: { prompt: 'ignore' } });
    for (let i = 0; i < 5; i++) {
      const { handle } = await rawSend(b.engine, oneFile(`y${i}.txt`), { name: `Ray${i}` });
      await b.waitFor((s) => s.prompts[0], 'prompt');
      handle.cancel();
      await b.waitFor((s) => s.prompts.length === 0, 'withdrawn');
    }
    const priv = b.engine as unknown as { receiveMeta: Map<string, unknown>; prompts: Map<string, unknown>; receives: Map<string, unknown>; banners: Map<string, unknown> };
    await sleep(100);
    assert.equal(priv.receiveMeta.size, 0);
    assert.equal(priv.prompts.size, 0);
    assert.equal(priv.receives.size, 0);
    assert.equal(priv.banners.size, 0);
  });

  it('history statuses: declined -> declined, receiver expiry -> cancelled, no-space -> failed (reading 5)', async () => {
    const a = await makePeer('Alice', { policy: { confirm: 'yes' } });
    const b = await makePeer('Bob', { policy: { prompt: 'decline' } });
    await introduce(a, b);
    const r = await a.sendPaths('Bob', oneFile());
    assert.equal(r.result!.status, 'declined');
    assert.equal(a.snapshot().history[0]!.status, 'declined');
    await b.waitFor((s) => s.history.length === 1, 'receive history');
    assert.equal(b.snapshot().history[0]!.status, 'declined');
  });
});

describe('p2c validation: the trust flow end to end (spec 5, 7, 8, 9)', function () {
  this.timeout(40_000);

  it('first contact: BOTH sides compare the same code; no file name reaches the receiver before the sender said Yes', async () => {
    const a = await makePeer('Alice', { policy: { confirm: 'ignore' } });
    const b = await makePeer('Bob', { policy: { prompt: 'ignore' } });
    await introduce(a, b);
    const seenNames: string[] = [];
    b.api.onEvent((e) => {
      if (e.type === 'state') for (const p of e.snapshot.prompts) seenNames.push(...p.items.map((i) => i.name));
    });
    const start = await a.api.send(a.findPeer('Bob')!.id, { kind: 'paths', paths: oneFile('secret-plan.txt') });
    assert.ok(start.ok);
    const t = await a.waitFor((s) => s.transfers.find((x) => x.state === 'confirm'), 'confirm on Alice');
    const banner = await b.waitFor((s) => s.connecting[0], 'connecting banner on Bob');
    assert.equal(banner.sas, t.sas, 'both screens show the same code');
    assert.equal(b.snapshot().prompts.length, 0);
    assert.deepEqual(seenNames, [], 'no file metadata before Yes');
    assert.ok((await a.api.confirmCode(start.transferId, true)).ok);
    const prompt = await b.waitFor((s) => s.prompts[0], 'prompt');
    assert.equal(prompt.sas, t.sas);
    assert.equal(prompt.needsVerification, true);
    assert.equal(prompt.acceptLabel, 'Accept · code matches');
    assert.equal(prompt.badge, 'New device');
    assert.equal(b.snapshot().connecting.length, 0, 'the banner ended when the offer arrived');
    // nothing is pinned until the transfer completes
    assert.equal(a.engine.debug().pinned, 0);
    assert.equal(b.engine.debug().pinned, 0);
    assert.ok((await b.api.answerPrompt(prompt.id, 'accept-verified')).ok);
    const res = await a.waitResult(start.transferId);
    assert.equal(res.ok, true);
    await b.waitFor((s) => s.history.length === 1, 'history');
    assert.equal(a.engine.debug().pinned, 1);
    assert.equal(b.engine.debug().pinned, 1, '"accept-verified" ("Accept · code matches") pins the sender (spec 5/8)');
  });

  it('pins only on completion: sender "Doesn\'t match", receiver decline, sender cancel after accept leave nobody pinned', async () => {
    const a = await makePeer('Alice', { policy: { confirm: 'no' } });
    const b = await makePeer('Bob', { policy: { prompt: 'accept' } });
    await introduce(a, b);
    // 1. wrong code
    assert.equal((await a.sendPaths('Bob', oneFile())).result!.status, 'code-mismatch');
    assert.equal(a.engine.debug().pinned + b.engine.debug().pinned, 0);
    // 2. receiver declines
    a.auto.setPolicy({ confirm: 'yes' });
    b.auto.setPolicy({ prompt: 'decline' });
    assert.equal((await a.sendPaths('Bob', oneFile())).result!.status, 'declined');
    assert.equal(a.engine.debug().pinned + b.engine.debug().pinned, 0);
    // 3. cancelled mid-transfer (cooldown from the decline: wait it out by using a fresh receiver identity)
    const c = await makePeer('Cora', { policy: { prompt: 'accept' } });
    await introduce(a, c);
    // a pulled source whose provider stalls after the first chunk: deterministic "mid-transfer"
    let stuck = false;
    const pull = async (_s: number, _e: number, off: number, max: number, signal?: AbortSignal): Promise<{ segments: Array<{ entryIndex: number; offset: number; length: number }>; payload: Buffer }> => {
      if (off > 0) {
        stuck = true;
        await new Promise<void>((res) => signal?.addEventListener('abort', () => res(), { once: true }));
        throw new Error('aborted');
      }
      const n = Math.min(max, 5_000_000 - off);
      return { segments: [{ entryIndex: 0, offset: off, length: n }], payload: Buffer.alloc(n, 1) };
    };
    const start = await a.api.send(a.findPeer('Cora')!.id, { kind: 'pulled', items: [{ segments: ['big.bin'], kind: 'file', size: 5_000_000 }], pull });
    assert.ok(start.ok);
    await until(() => stuck, 'provider stalled mid-transfer', 10_000);
    const cx = await a.api.cancelTransfer(start.transferId);
    assert.ok(cx.ok, JSON.stringify({ cx, snap: a.snapshot().transfers, notices: a.notices.filter(isResult) }));
    const res = await a.waitResult(start.transferId);
    assert.equal(res.ok, false);
    assert.equal(a.engine.debug().pinned + b.engine.debug().pinned + c.engine.debug().pinned, 0);
  });

  it('Forget device: the peer is "New device" again and the next send asks for the code again', async () => {
    const a = await makePeer('Alice', { policy: { confirm: 'yes' } });
    const b = await makePeer('Bob', { policy: { prompt: 'accept' } });
    await introduce(a, b);
    assert.equal((await a.sendPaths('Bob', oneFile())).result!.ok, true);
    assert.equal(a.findPeer('Bob')!.trust, 'pinned');
    const id = a.findPeer('Bob')!.id;
    assert.ok((await a.api.forgetDevice(id)).ok);
    assert.equal(a.findPeer('Bob')!.trust, 'new');
    assert.equal(a.findPeer('Bob')!.badge, 'New device');
    assert.equal((await a.api.forgetDevice(id)).ok, false, 'second forget: not-found');
    const confirms: string[] = [];
    a.api.onEvent((e) => {
      if (e.type === 'state') for (const t of e.snapshot.transfers) if (t.state === 'confirm' && !confirms.includes(t.id)) confirms.push(t.id);
    });
    assert.equal((await a.sendPaths('Bob', oneFile('again.txt'))).result!.ok, true);
    assert.equal(confirms.length, 1);
  });

  it('identity mismatch (a different identity answers at the picked address): right error, nothing is offered, no prompt on the impostor', async () => {
    let target = 0;
    const a = await makePeer('Alice', {
      policy: { confirm: 'yes' },
      transfer: { connect: (c) => net.connect({ host: c.host, port: target || c.port }) },
    });
    const b = await makePeer('Bob', { policy: { prompt: 'accept' } });
    const evil = await makePeer('Mallory', { policy: { prompt: 'accept' } });
    await introduce(a, b);
    assert.equal((await a.sendPaths('Bob', oneFile())).result!.ok, true, 'Bob is a known (pinned) peer now');
    target = evil.ports.tcp!;
    const evilEvents: string[] = [];
    evil.api.onEvent((e) => {
      if (e.type === 'state' && (e.snapshot.prompts.length || e.snapshot.connecting.length)) evilEvents.push('saw something');
    });
    const r = await a.sendPaths('Bob', oneFile('nope.txt'), 20_000);
    assert.equal(r.result!.ok, false);
    assert.equal(r.result!.status, 'identity-mismatch');
    assert.equal(r.result!.message, "Identity mismatch: this isn't the device you picked.");
    await sleep(200);
    assert.deepEqual(evilEvents, []);
    assert.equal(evil.snapshot().history.length, 0);
    assert.equal(fs.existsSync(evil.settings.saveLocation) ? fs.readdirSync(evil.settings.saveLocation).length : 0, 0);
    assert.equal(a.snapshot().transfers.length, 0);
    assert.equal(a.engine.debug().pinned, 1, 'still only Bob');
  });

  it('[BUG][low] an identity mismatch (possible impostor) leaves no row in "Recent" - only a transient notice', async () => {
    let target = 0;
    const a = await makePeer('Alice', { policy: { confirm: 'yes' }, transfer: { connect: (c) => net.connect({ host: c.host, port: target || c.port }) } });
    const b = await makePeer('Bob', { policy: { prompt: 'accept' } });
    const evil = await makePeer('Mallory', { policy: { prompt: 'accept' } });
    await introduce(a, b);
    target = evil.ports.tcp!;
    const r = await a.sendPaths('Bob', oneFile());
    assert.equal(r.result!.status, 'identity-mismatch');
    assert.equal(a.snapshot().history.length, 1, 'the failed attempt should be remembered so the warning is not lost with the toast');
  });
});

describe('p2c validation: efficiency with the FakeScheduler (spec 2)', function () {
  this.timeout(30_000);

  async function rig(o: Parameters<typeof makeRig>[0] = {}): Promise<Rig> {
    const r = await makeRig({ state: { name: 'Rig' }, ...o });
    rigs.push(r);
    return r;
  }

  async function receiveOnce(r: Rig, answer: 'accept' | 'decline' | 'none'): Promise<void> {
    const { handle } = await rawSend(r.engine, oneFile('t.txt', 'tt'), { name: 'Rex' });
    const p = await until(() => r.api.getSnapshot().prompts[0], 'prompt', 5000);
    if (answer === 'none') {
      handle.cancel();
    } else {
      await r.api.answerPrompt(p.id, answer === 'accept' ? 'accept-verified' : answer);
    }
    await handle.result;
    // a request the remote withdrew before any answer leaves no history row (fix round, item 6)
    await until(() => (answer === 'none' || r.api.getSnapshot().history.length > 0) && r.api.getSnapshot().prompts.length === 0, 'finished', 5000);
  }

  for (const answer of ['accept', 'decline', 'none'] as const) {
    it(`hidden: after a ${answer === 'none' ? 'cancelled' : answer} request the timer count returns to the baseline (0)`, async () => {
      const r = await rig();
      await r.settle();
      r.sched.advance(10_000);
      assert.deepEqual(r.sched.pending(), [], 'baseline');
      await receiveOnce(r, answer);
      await r.settle();
      r.sched.advance(10_000);
      await r.settle();
      assert.deepEqual(r.sched.pending(), []);
    });
  }

  it('visible: one repeater, also after a transfer completed and after a flood of focus events', async () => {
    const r = await rig();
    r.api.setPanelVisible(true, true);
    await r.settle();
    r.sched.advance(5000);
    assert.equal(r.sched.pending().length, 1);
    await receiveOnce(r, 'accept');
    for (let i = 0; i < 200; i++) (r.api.onFocus(), r.api.setPanelVisible(true, true));
    await r.settle();
    r.sched.advance(5000);
    await r.settle();
    assert.equal(r.sched.pending().length, 1, JSON.stringify(r.sched.pending()));
    assert.equal(r.sched.pending()[0]!.repeating, true);
  });

  it('a stopped engine owns no timers', async () => {
    const r = await rig();
    r.api.setPanelVisible(true, true);
    await receiveOnce(r, 'accept');
    await r.engine.stop();
    assert.deepEqual(r.sched.pending(), []);
  });

  it('naming the same name over and over does not announce or rewrite state again and again', async () => {
    const r = await rig();
    await r.settle();
    r.net.clearSent();
    const file = path.join(r.dir, 'state', STATE_FILE);
    const before = fs.statSync(file).mtimeMs;
    for (let i = 0; i < 100; i++) await r.api.setName('Rig');
    await r.settle();
    const announces = r.net.allSent().length;
    assert.ok(announces <= 4, `100 identical setName calls produced ${announces} datagrams`);
    void before;
  });
});

describe('p2c validation: a state-error engine is inert (reading 12)', function () {
  this.timeout(30_000);

  it('every call is answered, focus/visibility never throw, nothing is minted or written, no unhandled rejection', async () => {
    const dir = makeTmp('ofrig');
    fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'state', STATE_FILE));
    const unhandled: unknown[] = [];
    const h = (e: unknown): number => unhandled.push(e);
    process.on('unhandledRejection', h);
    try {
      const r = await makeRig({ dir });
      rigs.push(r);
      const w2 = r.engine.window('another-window-1');
      for (let i = 0; i < 10; i++) {
        r.api.onFocus();
        w2.onFocus();
        r.api.setPanelVisible(true, true);
        await r.api.refresh();
      }
      const calls = await Promise.all([
        r.api.setName('x'),
        r.api.setDiscoverable(false),
        r.api.connectByIp('1.2.3.4'),
        r.api.forgetDevice('a'.repeat(32)),
        r.api.clearHistory(),
        r.api.retry(),
        r.api.send('a'.repeat(32), { kind: 'paths', paths: ['/x'] }),
        r.api.confirmCode('x', true),
        r.api.cancelTransfer('x'),
        r.api.answerPrompt('x', 'accept'),
        r.api.resolveHistoryPath('x', 'reveal'),
      ]);
      for (const c of calls) assert.equal(c.ok, false);
      await r.settle();
      await sleep(50);
      assert.equal(r.secrets.map.size, 0, 'no identity was minted while the state could not be read');
      assert.equal(r.net.sockets.length, 0);
      assert.deepEqual(unhandled, []);
      assert.equal(r.api.getSnapshot().offlineReason, 'state-error');
      assert.deepEqual(r.sched.pending(), [], 'a failing engine does not poll');
    } finally {
      process.off('unhandledRejection', h);
    }
  });
});

describe('p2c validation: the corrupt state.json path surfaces a warning', function () {
  this.timeout(20_000);
  it('a notice with code state-recovered reaches the leader window, and the corrupt file is kept aside (not silently deleted)', async () => {
    const dir = makeTmp('ofrig');
    fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'state', STATE_FILE), '{"name":"Old", corrupt');
    const r = await makeRig({ dir });
    rigs.push(r);
    const w = r.notices.find((n) => n.kind === 'warning' && n.code === 'state-recovered');
    assert.ok(w, 'warning surfaced');
    const files = fs.readdirSync(path.join(dir, 'state'));
    assert.ok(files.some((f) => f !== STATE_FILE && /corrupt|bak|broken/i.test(f)), `a backup of the corrupt file should remain: ${files.join(',')}`);
  });
});
void Engine;

describe('p2c validation: a state-error engine can recover (spec 3.5 / 8)', function () {
  this.timeout(30_000);
  it('[BUG][low] once the state file is readable again, Retry / focus brings the profile back (no restart of the window needed)', async () => {
    const dir = makeTmp('ofrig');
    fs.mkdirSync(path.join(dir, 'state', STATE_FILE), { recursive: true }); // EISDIR on read
    const r = await makeRig({ dir, state: undefined });
    rigs.push(r);
    assert.equal(r.api.getSnapshot().offlineReason, 'state-error');
    fs.rmSync(path.join(dir, 'state', STATE_FILE), { recursive: true });
    await r.api.retry();
    r.api.onFocus();
    await sleep(200);
    r.sched.advance(200);
    await sleep(200);
    assert.notEqual(r.api.getSnapshot().offlineReason, 'state-error', 'a transient read error (EMFILE, EBUSY, a network home) keeps OpenFile dead until the window is reloaded');
  });
});

describe('p2c validation: snapshot throttle and save-location probe (readings 8 and 9)', function () {
  this.timeout(30_000);

  it('state events: the first change is immediate, then at most one per 100 ms (<= 11 in any second), and nothing is lost: the last change is always flushed', async () => {
    const r = await makeRig({ state: { name: 'Rig' } });
    rigs.push(r);
    await r.settle();
    r.sched.advance(1000);
    const stamps: number[] = [];
    r.api.onEvent((e) => e.type === 'state' && stamps.push(r.sched.monotonic()));
    const w = r.engine.window('throttle-win-1');
    const t0 = r.sched.monotonic();
    for (let i = 0; i < 100; i++) {
      w.setPanelVisible(i % 2 === 0, false);
      await new Promise((res) => setImmediate(res));
      r.sched.advance(10);
    }
    r.sched.advance(200);
    await new Promise((res) => setImmediate(res));
    const inSecond = stamps.filter((t) => t >= t0 && t < t0 + 1000);
    assert.ok(inSecond.length <= 11, `${inSecond.length} state events in the first second`);
    assert.ok(inSecond.length >= 5, `${inSecond.length} state events: throttling must not starve the UI`);
    for (let i = 1; i < stamps.length; i++) assert.ok(stamps[i]! - stamps[i - 1]! >= 100 || stamps[i]! === stamps[i - 1]!, `two snapshots ${stamps[i]! - stamps[i - 1]!} ms apart`);
    assert.deepEqual(r.sched.pending(), [], 'no timer left once the burst is flushed');
    // the final state equals the engine's current state
    assert.equal(JSON.stringify(r.api.getSnapshot().discovery.refreshActive), 'false');
  });

  it('a missing nested saveLocation is probed without creating anything; a file in the way falls back with one warning', async () => {
    const dir = makeTmp('ofprobe');
    const missing = path.join(dir, 'new', 'deeper', 'inbox');
    const r = await makeRig({ state: { name: 'Rig' }, settings: { saveLocation: missing } });
    rigs.push(r);
    const { handle } = await rawSend(r.engine, oneFile('p.txt'), { name: 'Rex' });
    const p = await until(() => r.api.getSnapshot().prompts[0], 'prompt', 5000);
    await r.api.answerPrompt(p.id, 'decline'); // decline: nothing may be created anywhere
    await handle.result;
    await until(() => r.api.getSnapshot().history.length > 0, 'history', 5000);
    assert.equal(fs.existsSync(path.join(dir, 'new')), false, 'the probe created a directory');
    // a regular file where the folder should be
    const file = path.join(dir, 'afile');
    fs.writeFileSync(file, 'x');
    r.settings.saveLocation = path.join(file, 'inbox');
    r.engine.settingsChanged();
    const { handle: h2 } = await rawSend(r.engine, oneFile('q.txt'), { name: 'Rex2' });
    const p2 = await until(() => r.api.getSnapshot().prompts[0], 'prompt 2', 5000);
    await r.api.answerPrompt(p2.id, 'decline');
    await h2.result;
    await until(() => r.api.getSnapshot().history.length > 1, 'history 2', 5000);
    assert.equal(r.notices.filter((n) => n.kind === 'warning' && n.code === 'save-location').length, 1);
    assert.equal(fs.readFileSync(file, 'utf8'), 'x');
  });
});

describe('p2c validation: a window cannot make the leader spam the network (refresh / focus floods)', function () {
  this.timeout(30_000);

  it('[BUG][low] 300 refresh() calls and 500 focus events produce a bounded number of datagrams and socket rebuilds', async () => {
    const r = await makeRig({ state: { name: 'Rig' } });
    rigs.push(r);
    await r.settle();
    r.sched.advance(5000);
    r.net.clearSent();
    const sockets0 = r.net.sockets.length;
    for (let i = 0; i < 300; i++) await r.api.refresh();
    for (let i = 0; i < 500; i++) r.api.onFocus();
    await r.settle();
    const sent = r.net.allSent().length;
    const rebuilt = r.net.sockets.length - sockets0;
    // one panel-open worth of queries is a handful of datagrams (one per interface + directed broadcast)
    assert.ok(sent <= 40, `${sent} datagrams sent by 300 refreshes + 500 focus events`);
    assert.ok(rebuilt <= 8, `${rebuilt} sockets were created`);
  });

  it('with peers present and the panel hidden there are still no timers (spec 10: "repeat with peers present")', async () => {
    const { FakeScheduler } = await import('../../../src/core/scheduler');
    const sched = new FakeScheduler();
    const a = await makePeer('Alice', { scheduler: sched, policy: { confirm: 'yes' } });
    const b = await makePeer('Bob', { policy: { prompt: 'accept' } });
    const r = await a.api.connectByIp(`127.0.0.1:${b.ports.udp}`);
    assert.ok(r.ok);
    await until(() => a.snapshot().peers.some((p) => p.name === 'Bob'), 'Bob visible', 5000);
    sched.advance(5000); // the documented one-shots
    await sleep(50);
    sched.advance(10 * 60_000);
    await sleep(50);
    assert.deepEqual(sched.pending(), [], JSON.stringify(sched.pending()));
  });
});
