// Phase 2c validation: lifecycle (start/stop/start, rapid Discoverable toggling), the "no polling" source
// scan, key-pending over RPC, and the UI contract (what Phase 4 needs from the snapshot).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'mocha';
import { Engine } from '../../../src/core/engine';
import { STATE_FILE } from '../../../src/core/store';
import { cleanup, makePeer, makeTmp, sleep } from '../p2c/helpers';
import { makeRig, MemSecrets, until, type Rig } from '../p2c/rig';

const rigs: Rig[] = [];
afterEach(async () => {
  for (const r of rigs.splice(0)) await r.engine.stop().catch(() => undefined);
  await cleanup();
});

function handleSummary(): Record<string, number> {
  const out: Record<string, number> = {};
  const hs = (process as unknown as { _getActiveHandles(): Array<{ constructor: { name: string } }> })._getActiveHandles();
  for (const h of hs) out[h.constructor.name] = (out[h.constructor.name] ?? 0) + 1;
  return out;
}

const countOf = (s: Record<string, number>, ...names: string[]): number => names.reduce((n, k) => n + (s[k] ?? 0), 0);

describe('p2c validation: lifecycle and leaks', function () {
  this.timeout(60_000);

  it('start / stop x5 on the same profile leaves no sockets, servers or timers behind and keeps the same device id', async () => {
    await sleep(100);
    const base = handleSummary();
    const dir = makeTmp('oflife');
    let id: string | undefined;
    for (let i = 0; i < 5; i++) {
      const p = await makePeer(`Cycle`, { storageDir: dir, hubId: 'lifecycle-hub' });
      id ??= p.id;
      assert.equal(p.id, id, 'same key every cycle');
      assert.equal(p.snapshot().history.length, 0);
      await p.stop();
    }
    await sleep(100);
    const after = handleSummary();
    assert.equal(countOf(after, 'Socket', 'Server', 'UDP', 'Timeout', 'Timer'), countOf(base, 'Socket', 'Server', 'UDP', 'Timeout', 'Timer'), JSON.stringify({ base, after }));
  });

  it('stop() racing start() (called without awaiting) neither throws nor leaves anything open', async () => {
    await sleep(100);
    const base = handleSummary();
    const unhandled: unknown[] = [];
    const h = (e: unknown): number => unhandled.push(e);
    process.on('unhandledRejection', h);
    try {
      for (let i = 0; i < 5; i++) {
        const r = await makeRig({ state: { name: 'Race' }, start: false });
        rigs.push(r);
        const started = r.engine.start();
        const stopped = r.engine.stop();
        await Promise.allSettled([started, stopped]);
        await r.engine.stop();
        assert.equal(r.engine.debug().online, false);
        assert.deepEqual(r.sched.pending(), []);
        assert.ok(r.net.sockets.every((s) => s.closed), 'every discovery socket closed');
      }
    } finally {
      process.off('unhandledRejection', h);
    }
    await sleep(100);
    assert.deepEqual(unhandled, []);
    const after = handleSummary();
    assert.equal(countOf(after, 'Server'), countOf(base, 'Server'));
  });

  it('Discoverable toggled 10x with interleaved async calls ends consistent (on), with exactly one server and one discovery', async () => {
    const p = await makePeer('Toggler');
    await sleep(50);
    const base = handleSummary();
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) => p.api.setDiscoverable(i % 2 === 1)));
    assert.ok(results.every((r) => r.ok), JSON.stringify(results));
    await until(() => p.snapshot().online === p.snapshot().discoverable, 'consistent', 5000);
    const s = p.snapshot();
    assert.equal(s.discoverable, true, 'the last call was setDiscoverable(true)');
    assert.equal(s.online, true);
    assert.ok(p.ports.tcp);
    await sleep(100);
    const after = handleSummary();
    assert.equal(countOf(after, 'Server'), countOf(base, 'Server'), JSON.stringify({ base, after }));
    assert.equal(countOf(after, 'UDP'), countOf(base, 'UDP'), JSON.stringify({ base, after }));
    // ending on "off" releases everything
    const rs = await Promise.all(Array.from({ length: 10 }, (_, i) => p.api.setDiscoverable(i % 2 === 0 ? true : false)));
    assert.ok(rs.every((r) => r.ok));
    await until(() => !p.snapshot().online, 'offline', 5000);
    assert.equal(p.snapshot().offlineReason, 'discoverable-off');
    assert.equal(p.ports.tcp, undefined);
    await sleep(100);
    assert.ok(countOf(handleSummary(), 'Server') <= countOf(base, 'Server') - 1);
    assert.deepEqual(p.snapshot().peers, []);
  });

  it('toggling also holds while a request is waiting for an answer: the sender is told, the prompt is withdrawn, nothing leaks', async () => {
    const { introduce } = await import('../p2c/helpers');
    const a = await makePeer('Alice', { policy: { confirm: 'yes' } });
    const b = await makePeer('Bob', { policy: { prompt: 'ignore' } });
    await introduce(a, b);
    const f = path.join(makeTmp('ofsrc'), 'f.txt');
    fs.writeFileSync(f, 'x');
    const start = await a.api.send(a.findPeer('Bob')!.id, { kind: 'paths', paths: [f] });
    assert.ok(start.ok);
    await b.waitFor((s) => s.prompts[0], 'prompt');
    for (let i = 0; i < 6; i++) await b.api.setDiscoverable(i % 2 === 1);
    await b.api.setDiscoverable(true);
    const res = await a.waitResult(start.transferId, 15_000);
    assert.equal(res.ok, false);
    assert.equal(b.snapshot().prompts.length, 0);
    assert.equal(b.engine.debug().prompts, 0);
    assert.equal(b.engine.debug().receives, 0);
  });
});

describe('p2c validation: no polling anywhere (spec 2.1)', () => {
  it('src/core/engine, src/core/rpc and test/peer contain no setInterval/setTimeout/setImmediate (timers go through the Scheduler)', () => {
    const roots = ['src/core/engine', 'src/core/rpc', 'test/peer'].map((d) => path.resolve(__dirname, '../../../../', d));
    const files: string[] = [];
    for (const r of roots) {
      for (const f of fs.readdirSync(r)) if (f.endsWith('.ts')) files.push(path.join(r, f));
    }
    const bad: string[] = [];
    for (const f of files) {
      const text = fs.readFileSync(f, 'utf8');
      text.split('\n').forEach((line, i) => {
        const code = line.replace(/\/\/.*$/, '');
        if (/\b(setInterval|setTimeout|setImmediate)\s*\(/.test(code)) bad.push(`${path.relative(process.cwd(), f)}:${i + 1}`);
      });
    }
    assert.deepEqual(bad, []);
  });
});

describe('p2c validation: key pending on start (spec 3.6) over RPC', function () {
  this.timeout(30_000);

  it('no announce while pending, the snapshot says key-pending, and a FOCUS event from a client window retries and brings it online', async () => {
    const secrets = new MemSecrets();
    secrets.mode = 'hang';
    const r = await makeRig({ state: { name: 'Sam' }, secrets, start: false });
    rigs.push(r);
    const p = r.engine.start();
    await sleep(30);
    r.sched.advance(5000);
    await p;
    const s = r.api.getSnapshot();
    assert.equal(s.key.state, 'pending');
    assert.equal(s.offlineReason, 'key-pending');
    assert.equal(s.online, false);
    assert.equal(r.net.sockets.length, 0, 'nothing on the network');
    assert.equal(r.net.allSent().length, 0);
    // a second window (what an RPC session wraps) focuses: it retries
    const w2 = r.engine.window('client-window-1');
    secrets.mode = 'ok';
    w2.onFocus();
    await until(() => r.engine.debug().online, 'online after the client focus', 5000);
    assert.equal(r.api.getSnapshot().key.state, 'ready');
    assert.ok(r.net.allSent().length > 0, 'announced only now');
  });
});

describe('p2c validation: the UI contract (spec 8) is present in the snapshot', function () {
  this.timeout(30_000);

  it('port 41917 in use: the snapshot carries the spec sentence and Connect by IP is refused with a reason', async () => {
    const r = await makeRig({ state: { name: 'Sam' }, start: false });
    rigs.push(r);
    r.net.bindError = (s, port) => (s.isListener && port === 41917 ? Object.assign(new Error('in use'), { code: 'EADDRINUSE' }) : undefined);
    await r.engine.start();
    const s = r.api.getSnapshot();
    assert.equal(s.discovery.state, 'unavailable');
    assert.equal(s.discovery.reason, 'port-in-use');
    assert.equal(s.discovery.message, 'Discovery unavailable on this computer (port 41917 in use)');
    const c = await r.api.connectByIp('192.168.1.5');
    assert.equal(c.ok, false);
  });

  it('the snapshot of a running, named engine answers every question the main card needs', async () => {
    const r = await makeRig({ state: { name: 'Sam' } });
    rigs.push(r);
    const s = r.api.getSnapshot();
    assert.equal(s.onboardingNeeded, false);
    assert.equal(s.self.name, 'Sam');
    assert.match(s.self.label, /Rig-Mac · VS Code/);
    assert.match(s.self.fingerprint ?? '', /^#[0-9a-f]{4}$/);
    assert.equal(s.discoverable, true);
    assert.equal(s.online, true);
    assert.equal(s.settings.saveLocation, r.settings.saveLocation);
    assert.ok(Array.isArray(s.discovery.ownIps));
    assert.equal(s.discovery.suspect === false || s.discovery.suspect === true, true);
    assert.equal(s.link.role, 'standalone');
    // unnamed
    const r2 = await makeRig({});
    rigs.push(r2);
    const u = r2.api.getSnapshot();
    assert.equal(u.onboardingNeeded, true);
    assert.equal(u.offlineReason, 'unnamed');
    assert.equal(u.online, false);
    assert.deepEqual(u.peers, []);
  });

  it('[BUG][low] a late-attaching window can learn about the warnings (key regenerated, save location fallback, state recovered) from the snapshot, not only from a one-shot notice', async () => {
    const dir = makeTmp('ofrig');
    fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'state', STATE_FILE), '{ corrupt');
    const r = await makeRig({ dir, settings: { saveLocation: 'relative/dir' } });
    rigs.push(r);
    const json = JSON.stringify(r.api.getSnapshot());
    assert.match(json, /recover|corrupt|reset|warning/i, 'a window that attaches after start() never sees the state-recovered warning');
  });

  it('a request prompt carries everything the banner and the notification need', async () => {
    const { rawSend } = await import('../p2c/rig');
    const r = await makeRig({ state: { name: 'Sam' } });
    rigs.push(r);
    const d = makeTmp('ofsrc');
    for (let i = 0; i < 8; i++) fs.writeFileSync(path.join(d, `file${i}.txt`), 'x'.repeat(100 + i));
    const { handle } = await rawSend(
      r.engine,
      Array.from({ length: 8 }, (_, i) => path.join(d, `file${i}.txt`)),
      { name: 'Jordan' },
    );
    const p = await until(() => r.api.getSnapshot().prompts[0], 'prompt', 5000);
    assert.equal(p.peerName, 'Jordan');
    assert.equal(p.device, 'Jordan-host · VS Code');
    assert.match(p.sas, /^\d{3} \d{3}$/);
    assert.equal(p.itemCount, 8);
    assert.equal(p.items.length, 5);
    assert.equal(p.moreCount, 3);
    assert.equal(p.totalBytes, 100 * 8 + 28);
    assert.match(p.fingerprint, /^#[0-9a-f]{4}$/);
    assert.ok(p.expiresAt - p.receivedAt === 300_000);
    assert.equal(p.targetWindowId, 'window-0001');
    assert.equal(p.acceptLabel, 'Accept · code matches');
    handle.cancel();
  });
});
