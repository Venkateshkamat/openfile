// Engine on fakes: efficiency (no timers while idle), prompt routing, expiry, the connecting banner, destination.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'mocha';
import { Identity } from '../../../src/core/keys';
import { sentOfKind } from '../p2a/fakes';
import { cleanup, fakeExec, makeTmp, makeTree, sleep } from './helpers';
import { advanceSettling, makeRig, rawSend, until, type Rig } from './rig';

const rigs: Rig[] = [];
async function rig(o: Parameters<typeof makeRig>[0] = {}): Promise<Rig> {
  const r = await makeRig({ state: { name: 'Sam' }, ...o });
  rigs.push(r);
  return r;
}
afterEach(async () => {
  for (const r of rigs.splice(0)) await r.engine.stop().catch(() => undefined);
  await cleanup();
});

describe('p2c engine: efficiency (spec §2: no polling, one repeating timer only while visible and focused)', () => {
  it('hidden and idle: no timers once the documented one-shots have passed', async () => {
    const r = await rig();
    await r.settle();
    r.sched.advance(10_000);
    await r.settle();
    assert.deepEqual(r.sched.pending(), []);
    r.sched.advance(10 * 60_000);
    assert.deepEqual(r.sched.pending(), []);
  });

  it('visible and focused: exactly one repeating timer (the discovery refresh), nothing else', async () => {
    const r = await rig();
    r.api.setPanelVisible(true, true);
    await r.settle();
    r.sched.advance(5000); // past the query settle and the self-loopback one-shots
    await r.settle();
    const p = r.sched.pending();
    assert.equal(p.length, 1, JSON.stringify(p));
    assert.equal(p[0]!.repeating, true);
    assert.equal(p[0]!.tag, 'discovery-refresh');
    assert.equal(p[0]!.ms, 20_000);
    // a second window, repeated focus events and visibility toggles never add another
    const w2 = r.engine.window('window-0002');
    w2.setPanelVisible(true, true);
    for (let i = 0; i < 5; i++) (r.api.onFocus(), w2.onFocus());
    await r.settle();
    r.sched.advance(5000);
    await r.settle();
    assert.equal(r.sched.pending().filter((t) => t.repeating).length, 1);
    assert.equal(r.sched.pending().length, 1);
    // each tick of the refresh sends one query and nothing else
    const q0 = r.net.allSent().length;
    r.sched.advance(20_000);
    assert.ok(r.net.allSent().length > q0);
    // hidden / blurred / closed: the timer goes
    r.api.setPanelVisible(false, false);
    w2.setPanelVisible(true, false);
    await r.settle();
    r.sched.advance(5000);
    await r.settle();
    assert.deepEqual(r.sched.pending(), []);
    w2.setPanelVisible(true, true);
    assert.equal(r.sched.pending().filter((t) => t.repeating).length, 1);
    w2.dispose();
    assert.equal(r.sched.pending().filter((t) => t.repeating).length, 0);
  });

  it('the panel becoming visible queries once (and nothing is sent while hidden)', async () => {
    const r = await rig();
    r.net.clearSent();
    r.sched.advance(60_000);
    assert.equal(r.net.allSent().length, 0);
    r.api.setPanelVisible(true, true);
    await r.settle();
    assert.ok(sentOfKind(r.net.allSent(), 'query').length > 0);
  });

  it('state events are throttled: a burst coalesces into few snapshots, with no timer left behind', async () => {
    const r = await rig();
    await r.settle();
    const before = r.events.filter((e) => e.type === 'state').length;
    for (let i = 0; i < 50; i++) r.engine.window(`burst-${String(i).padStart(4, '0')}`);
    await r.settle();
    r.sched.advance(5000);
    await r.settle();
    const states = r.events.filter((e) => e.type === 'state').length - before;
    assert.ok(states >= 1 && states <= 3, `got ${states}`);
    assert.deepEqual(r.sched.pending(), []);
  });
});

describe('p2c engine: incoming requests', () => {
  async function incoming(r: Rig, name = 'Rex', opts: { confirm?: boolean; identity?: Identity } = {}) {
    const src = makeTmp('ofsrc');
    makeTree(src, { 'a.txt': 'data', 'b.txt': 'more' });
    const s = await rawSend(r.engine, [path.join(src, 'a.txt'), path.join(src, 'b.txt')], { name, scheduler: r.sched, ...opts });
    return { ...s, src };
  }

  it('routes to the most recently focused window; re-routes when it closes; withdraws (busy) when none remain', async () => {
    const r = await rig();
    const seen: Array<{ kind: string; reason?: string }> = [];
    r.engine.onEvent((e) => e.type === 'notice' && seen.push(e.notice as never));
    const w2 = r.engine.window('window-0002');
    const w3 = r.engine.window('window-0003');
    r.api.onFocus();
    w3.onFocus();
    w2.onFocus(); // most recent
    const { handle } = await incoming(r);
    const p = await until(() => r.api.getSnapshot().prompts[0], 'prompt');
    assert.equal(p.targetWindowId, 'window-0002');
    assert.equal(p.itemCount, 2);
    assert.deepEqual(p.items.map((i) => i.name), ['a.txt', 'b.txt']);
    assert.equal(p.needsVerification, true);
    assert.equal(p.acceptLabel, 'Accept · code matches');
    assert.equal(p.badge, 'New device');
    assert.equal(p.expiresAt - p.receivedAt, 5 * 60_000);
    assert.match(p.sas, /^\d{3} \d{3}$/);

    w2.dispose();
    assert.equal(r.api.getSnapshot().prompts[0]!.targetWindowId, 'window-0003');
    assert.ok(r.notices.some((n) => n.kind === 'incoming' && n.windowId === 'window-0003'));
    w3.dispose();
    assert.equal(r.api.getSnapshot().prompts[0]!.targetWindowId, 'window-0001');
    r.api.dispose();
    // no window left: the request is withdrawn and the sender is told it is busy (no cooldown, nothing written)
    const res = await handle.result;
    assert.equal(res.status, 'busy');
    assert.equal(r.engine.getSnapshot().prompts.length, 0);
    assert.ok(seen.some((n) => n.kind === 'incoming-withdrawn' && n.reason === 'no-window'));
    assert.equal(fs.existsSync(r.downloads), false);
  });

  it('no window attached at all: the request is answered busy at once', async () => {
    const r = await rig();
    r.api.dispose();
    const { handle } = await incoming(r);
    assert.equal((await handle.result).status, 'busy');
  });

  it('a caller can never claim "code matches": the engine maps accept from the prompt itself', async () => {
    const r = await rig();
    const { handle, identity } = await incoming(r);
    const p = await until(() => r.api.getSnapshot().prompts[0], 'prompt');
    assert.equal(p.needsVerification, true);
    assert.deepEqual(await r.api.answerPrompt(p.id, 'accept-verified'), { ok: true });
    assert.equal((await handle.result).status, 'delivered');
    await until(() => r.api.getSnapshot().peers.length === 0 && r.engine.debug().pinned === 1, 'pinned (accepted with the code)');
    assert.ok(identity);
    assert.deepEqual(await r.api.answerPrompt(p.id, 'accept'), { ok: false, code: 'not-found', error: 'That request is no longer pending.' });
  });

  it('declining writes nothing and puts the device on a 30 s cooldown (busy, not declined)', async () => {
    const r = await rig();
    const id = Identity.generate();
    const a = await incoming(r, 'Rex', { identity: id });
    const p = await until(() => r.api.getSnapshot().prompts[0], 'prompt');
    await r.api.answerPrompt(p.id, 'decline');
    assert.equal((await a.handle.result).status, 'declined');
    assert.equal(fs.existsSync(r.downloads), false);
    const b = await incoming(r, 'Rex', { identity: id });
    assert.equal((await b.handle.result).status, 'busy');
    const h = r.api.getSnapshot().history;
    assert.equal(h[0]!.status, 'declined');
    assert.equal(h[0]!.direction, 'received');
    assert.deepEqual(h[0]!.names, ['a.txt', 'b.txt']);
    // 30 s later it is allowed again
    r.sched.advance(31_000);
    const c = await incoming(r, 'Rex', { identity: id });
    await until(() => r.api.getSnapshot().prompts[0], 'prompt after the cooldown');
    c.handle.cancel();
    await c.handle.result;
  });

  it('a request that nobody answers expires after 5 minutes: withdrawn everywhere, no history row, nothing written', async () => {
    const r = await rig();
    const { handle } = await incoming(r);
    await until(() => r.api.getSnapshot().prompts[0], 'prompt');
    await advanceSettling(r.sched, 5 * 60_000 - 1000);
    assert.equal(r.api.getSnapshot().prompts.length, 1);
    await advanceSettling(r.sched, 2000, 1000);
    const res = await handle.result;
    assert.equal(res.status, 'expired');
    await until(() => r.api.getSnapshot().prompts.length === 0, 'withdrawn');
    assert.ok(r.notices.some((n) => n.kind === 'incoming-withdrawn' && n.reason === 'expired'));
    await sleep(50);
    assert.equal(r.api.getSnapshot().history.length, 0, 'unanswered and expired: not recorded (only what the user did is)');
    assert.equal(fs.existsSync(r.downloads), false);
  });

  it('a sender that cancels while the prompt is up withdraws it', async () => {
    const r = await rig();
    const { handle } = await incoming(r);
    await until(() => r.api.getSnapshot().prompts[0], 'prompt');
    handle.cancel();
    await handle.result;
    await until(() => r.api.getSnapshot().prompts.length === 0, 'withdrawn');
    assert.ok(r.notices.some((n) => n.kind === 'incoming-withdrawn' && n.reason === 'cancelled'));
  });

  it('"X is connecting" is one banner per device, bounded (the oldest is dropped), and a verifying session always gets its banner', async () => {
    const r = await rig({ limits: { engine: { maxConnectingBanners: 2 }, session: { pendingPerIp: 10, pendingGlobal: 10 } } });
    const src = makeTmp('ofsrc');
    makeTree(src, { 'a.txt': 'x' });
    // senders that stall on the code question keep the banner up
    const hold = new Promise<boolean>(() => undefined);
    const mk = async (name: string, id = Identity.generate()) => {
      const { sendTransfer, scanDiskPaths } = await import('../../../src/core/transfer');
      const { RealScheduler } = await import('../../../src/core/scheduler');
      return sendTransfer({
        identity: id,
        self: { name, host: `${name}-h`, editor: 'VS Code' },
        expectedDeviceId: r.engine.identity!.deviceId,
        candidates: [{ host: '127.0.0.1', port: r.engine.tcpPort! }],
        source: await scanDiskPaths([path.join(src, 'a.txt')]),
        scheduler: new RealScheduler(false),
        isPinned: () => false,
        isFlagged: () => false,
        confirmCode: () => hold,
      });
    };
    const idA = Identity.generate();
    const a1 = await mk('Ann', idA);
    await until(() => r.api.getSnapshot().connecting.length === 1, 'banner for Ann');
    const banner = r.api.getSnapshot().connecting[0]!;
    assert.equal(banner.peerLabel, 'Ann');
    assert.equal(banner.device, 'Ann-h · VS Code');
    assert.match(banner.sas, /^\d{3} \d{3}$/);
    assert.equal(banner.badge, 'New device');
    // a second connection of the same device is busy at the gate: still one banner
    const a2 = await mk('Ann', idA);
    assert.equal((await a2.result).status, 'busy');
    assert.equal(r.api.getSnapshot().connecting.length, 1);
    const b1 = await mk('Bea');
    await until(() => r.api.getSnapshot().connecting.length === 2, 'banner for Bea');
    // a third device does not go unseen: the OLDEST banner (Ann's) is dropped, never the newest verifying one
    const c1 = await mk('Cy');
    await until(() => r.api.getSnapshot().connecting.some((c) => c.peerLabel === 'Cy'), 'banner for Cy');
    assert.equal(r.api.getSnapshot().connecting.length, 2, 'bounded by maxConnectingBanners');
    assert.deepEqual(r.api.getSnapshot().connecting.map((c) => c.peerLabel).sort(), ['Bea', 'Cy']);
    // the sender gives up, and the same device connecting again at once shows its code again (no gap)
    a1.cancel();
    await a1.result;
    const a3 = await mk('Ann', idA);
    await until(() => r.api.getSnapshot().connecting.some((c) => c.peerLabel === 'Ann'), 'Ann shown again at once');
    assert.equal(r.api.getSnapshot().connecting.length, 2);
    const ann = r.api.getSnapshot().connecting.find((c) => c.peerLabel === 'Ann')!;
    assert.match(ann.sas, /^\d{3} \d{3}$/);
    const a4 = a3;
    for (const h of [a4, b1, c1]) h.cancel();
    await until(() => r.api.getSnapshot().connecting.length === 0, 'all gone');
  });
});

describe('p2c engine: where files go (spec §7)', () => {
  async function receive(r: Rig, content = 'data'): Promise<string[]> {
    const src = makeTmp('ofsrc');
    makeTree(src, { 'a.txt': content });
    const { handle } = await rawSend(r.engine, [path.join(src, 'a.txt')], { scheduler: r.sched });
    const p = await until(() => r.api.getSnapshot().prompts[0], 'prompt');
    await r.api.answerPrompt(p.id, 'accept-verified');
    const res = await handle.result;
    assert.equal(res.status, 'delivered');
    const n = await until(() => r.notices.filter((x) => x.kind === 'transfer-result' && x.direction === 'receive').slice(-1)[0], 'result');
    assert.ok(n.kind === 'transfer-result' && n.ok);
    return (n.kind === 'transfer-result' ? n.names : undefined) ?? [];
  }

  it('saveLocation is resolved per receive: changing it applies at once', async () => {
    const other = makeTmp('ofalt');
    const r = await rig();
    await receive(r);
    assert.ok(fs.existsSync(path.join(r.downloads, 'a.txt')));
    r.settings.saveLocation = other;
    await receive(r, 'second');
    assert.equal(fs.readFileSync(path.join(other, 'a.txt'), 'utf8'), 'second');
    assert.equal(fs.readFileSync(path.join(r.downloads, 'a.txt'), 'utf8'), 'data');
  });

  it('a relative or unwritable saveLocation falls back to Downloads with a one-time warning', async () => {
    const r = await rig({ settings: { saveLocation: 'relative/dir' } });
    const dl = path.join(r.home, 'Downloads');
    await receive(r);
    assert.ok(fs.existsSync(path.join(dl, 'a.txt')), 'went to Downloads');
    await receive(r, 'again');
    assert.ok(fs.existsSync(path.join(dl, 'a (1).txt')), 'no clobbering');
    const warns = r.notices.filter((n) => n.kind === 'warning' && n.code === 'save-location');
    assert.equal(warns.length, 1, 'once');
    // an absolute path under a regular FILE cannot be created or written
    const blocker = path.join(makeTmp('ofblk'), 'file');
    fs.writeFileSync(blocker, 'x');
    r.settings.saveLocation = path.join(blocker, 'sub');
    await receive(r, 'third');
    assert.ok(fs.existsSync(path.join(dl, 'a (2).txt')));
    assert.equal(r.notices.filter((n) => n.kind === 'warning' && n.code === 'save-location').length, 2);
    assert.ok(!fs.existsSync(path.join(blocker, 'sub')));
  });

  it('macOS: the received tree is quarantined once before it appears (fake exec records the xattr call)', async function () {
    // The engine is told it runs on macOS, but on Windows the temp paths are C:\ paths, which the macOS marking rightly
    // refuses as non-absolute. Real macOS paths only exist on macOS (and Linux, where this runs too).
    if (process.platform === 'win32') this.skip();
    const calls: Array<{ file: string; args: readonly string[] }> = [];
    const r = await makeRig({ state: { name: 'Sam' }, platform: 'darwin' });
    rigs.push(r);
    // re-create with a recording exec on darwin semantics
    await r.engine.stop();
    const dir = makeTmp('ofrig');
    const { Engine } = await import('../../../src/core/engine');
    const { FakeScheduler } = await import('../../../src/core/scheduler');
    const { FakeNetwork } = await import('../p2a/fakes');
    const { MemSecrets } = await import('./rig');
    const net = new FakeNetwork();
    const dl = path.join(dir, 'recv');
    const e = new Engine({
      hubId: 'machub',
      storageDir: path.join(dir, 'state'),
      scheduler: new FakeScheduler(),
      secrets: new MemSecrets(),
      settings: { get: () => ({ discoverable: true, saveLocation: dl }) },
      editor: 'Cursor',
      platform: { platform: 'darwin', homedir: () => dir, env: {}, exec: fakeExec(calls, 'Mac') },
      discovery: { createSocket: net.factory, networkInterfaces: net.nics },
      transfer: { host: '127.0.0.1' },
    });
    const api = e.window('window-0001');
    await e.start();
    await api.setName('Sam');
    const src = makeTmp('ofsrc');
    makeTree(src, { 'a.txt': 'x' });
    const { handle } = await rawSend(e, [path.join(src, 'a.txt')]);
    const p = await until(() => api.getSnapshot().prompts[0], 'prompt');
    await api.answerPrompt(p.id, 'accept-verified');
    assert.equal((await handle.result).status, 'delivered');
    const x = calls.filter((c) => c.file === 'xattr');
    assert.equal(x.length, 1);
    assert.deepEqual(x[0]!.args.slice(0, 4), ['-w', '-r', 'com.apple.quarantine', x[0]!.args[3]]);
    assert.match(String(x[0]!.args[3]), /^0083;[0-9a-f]+;OpenFile;$/);
    assert.ok(path.basename(String(x[0]!.args[4])).startsWith('.openfile-'), 'marks the temp dir, before placement');
    await e.stop();
  });
});

describe('p2c engine: sending guards', () => {
  it('only absolute, bounded disk paths are accepted from a window; unknown peers are refused', async () => {
    const r = await rig();
    const bad = await r.api.send('a'.repeat(32), { kind: 'paths', paths: ['/x'] });
    assert.equal((bad as { code: string }).code, 'unknown-peer');
    for (const paths of [[], ['relative/x'], ['/x\0y'], [''], 'nope' as unknown as string[]]) {
      const x = await r.api.send('a'.repeat(32), { kind: 'paths', paths });
      assert.equal(x.ok, false);
    }
    assert.equal((await r.api.send('zz', { kind: 'paths', paths: ['/x'] })).ok, false);
    assert.equal((await r.api.send('a'.repeat(32), { kind: 'bogus' } as never)).ok, false);
  });
});
