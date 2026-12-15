// Two real engines on 127.0.0.1: discover each other via Connect by IP, then send files and folders.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'mocha';
import { cleanup, introduce, isResult, makePeer, makeTmp, makeTree, readTree, sha, type ResultNotice } from './helpers';

afterEach(cleanup);

describe('p2c e2e: first contact and pinning', function () {
  this.timeout(30_000);

  it('files and folders, verified on both sides, then pinned: the second send needs no code', async () => {
    const a = await makePeer('Alice', { policy: { confirm: 'yes' } });
    const b = await makePeer('Bob', { policy: { prompt: 'accept' } });
    await introduce(a, b);
    const bView = a.findPeer('Bob')!;
    assert.equal(bView.trust, 'new');
    assert.equal(bView.badge, 'New device');
    assert.equal(bView.addedByIp, true);

    const src = makeTmp('ofsrc');
    makeTree(src, { 'one.txt': 'hello', 'dir/two.bin': Buffer.alloc(200_000, 7), 'dir/empty/': '', 'zero.txt': '' });
    const sentPaths = [path.join(src, 'one.txt'), path.join(src, 'dir'), path.join(src, 'zero.txt')];

    const prompts: string[] = [];
    b.api.onEvent((e) => {
      if (e.type === 'state') for (const p of e.snapshot.prompts) if (!prompts.includes(p.id)) prompts.push(p.id);
    });
    const { start, result } = await a.sendPaths('Bob', sentPaths);
    assert.ok(start.ok);
    assert.equal(result!.ok, true, JSON.stringify(result));
    assert.equal(result!.message, 'Sent to Bob.');

    const bResult = await b.waitNotice<ResultNotice>((n) => isResult(n) && n.direction === 'receive');
    assert.ok(bResult.ok);
    const tree = readTree(b.settings.saveLocation);
    assert.equal(tree['one.txt'], sha('hello'));
    assert.equal(tree['dir/two.bin'], sha(Buffer.alloc(200_000, 7)));
    assert.equal(tree['dir/empty'], 'DIR');
    assert.equal(tree['zero.txt'], sha(''));
    assert.equal(prompts.length, 1);

    // both sides pinned the other after the verified transfer
    assert.equal(a.findPeer('Bob')!.trust, 'pinned');
    await b.waitFor((s) => s.peers.find((p) => p.name === 'Alice' && p.trust === 'pinned'), 'Alice pinned on Bob');

    // history on both
    assert.equal(a.snapshot().history[0]!.direction, 'sent');
    assert.equal(a.snapshot().history[0]!.status, 'completed');
    const bh = b.snapshot().history[0]!;
    assert.equal(bh.direction, 'received');
    assert.equal(bh.canReveal, true);
    assert.equal(bh.canOpen, false);

    // second send: pinned on both sides -> no confirm, plain Accept
    const confirmsBefore = a.events.filter((e) => e.type === 'state' && e.snapshot.transfers.some((t) => t.state === 'confirm')).length;
    b.engine.debug();
    const seenPrompts: Array<{ needs: boolean; label: string }> = [];
    b.api.onEvent((e) => {
      if (e.type === 'state') for (const p of e.snapshot.prompts) seenPrompts.push({ needs: p.needsVerification, label: p.acceptLabel });
    });
    const second = await a.sendPaths('Bob', [path.join(src, 'one.txt')]);
    assert.equal(second.result!.ok, true);
    assert.equal(
      a.events.filter((e) => e.type === 'state' && e.snapshot.transfers.some((t) => t.state === 'confirm')).length,
      confirmsBefore,
    );
    assert.ok(seenPrompts.length > 0);
    assert.ok(seenPrompts.every((p) => !p.needs && p.label === 'Accept'));
    assert.equal(fs.readFileSync(path.join(b.settings.saveLocation, 'one (1).txt'), 'utf8'), 'hello');
  });
});

// ---------------------------------------------------------------------------------------------
// Outcomes
// ---------------------------------------------------------------------------------------------

import dgram from 'node:dgram';
import type { RawEntry } from '../../../src/core/paths';
import type { PullFn } from '../../../src/core/transfer';
import { sleep } from './helpers';
import type { HeadlessPeer } from '../../peer/peer';

function freeUdpPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = dgram.createSocket('udp4');
    s.once('error', reject);
    s.bind(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

function oneFile(name = 'f.txt', body = 'hello'): string[] {
  const d = makeTmp('ofsrc');
  makeTree(d, { [name]: body });
  return [path.join(d, name)];
}

async function pair(aOpts = {}, bOpts = {}): Promise<{ a: HeadlessPeer; b: HeadlessPeer }> {
  const a = await makePeer('Alice', { policy: { confirm: 'yes' }, ...aOpts });
  const b = await makePeer('Bob', { policy: { prompt: 'accept' }, ...bOpts });
  await introduce(a, b);
  return { a, b };
}

const noTemp = (dir: string): void => {
  const left = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.startsWith('.openfile-')) : [];
  assert.deepEqual(left, [], 'no temp directory left behind');
};

describe('p2c e2e: declined, busy, expired, cancelled', function () {
  this.timeout(30_000);

  it('decline: the sender is told, nothing is written, and the device is busy for 30 s', async () => {
    const { a, b } = await pair({}, { policy: { prompt: 'decline' } });
    const r1 = await a.sendPaths('Bob', oneFile());
    assert.equal(r1.result!.status, 'declined');
    assert.equal(r1.result!.message, 'Bob declined.');
    assert.equal(fs.existsSync(b.settings.saveLocation), false);
    const r2 = await a.sendPaths('Bob', oneFile());
    assert.equal(r2.result!.status, 'busy');
    assert.equal(r2.result!.message, 'Bob is busy right now. Try again in a moment.');
    assert.equal(b.snapshot().history[0]!.status, 'declined');
    assert.equal(a.snapshot().history[0]!.status, 'failed');
    assert.equal(a.snapshot().history[1]!.status, 'declined');
    // neither side pinned the other
    assert.equal(a.findPeer('Bob')!.trust, 'new');
  });

  it('an unanswered request expires: "No response", prompt withdrawn, nothing written', async () => {
    const { a, b } = await pair({}, { policy: { prompt: 'ignore' }, limits: { session: { requestExpiryMs: 300 } } });
    const t0 = Date.now();
    const r = await a.sendPaths('Bob', oneFile());
    assert.equal(r.result!.status, 'expired');
    assert.equal(r.result!.message, 'No response from Bob.');
    assert.ok(Date.now() - t0 < 5000);
    await b.waitNotice((n) => n.kind === 'incoming-withdrawn' && n.reason === 'expired');
    assert.equal(b.snapshot().prompts.length, 0);
    assert.equal(fs.existsSync(b.settings.saveLocation), false);
    // expiry also starts the cooldown
    const again = await a.sendPaths('Bob', oneFile());
    assert.equal(again.result!.status, 'busy');
  });

  it('only one send per device at a time (busy), and cancelling a pending request withdraws the prompt', async () => {
    const { a, b } = await pair({}, { policy: { prompt: 'ignore' } });
    const bob = a.findPeer('Bob')!;
    const s1 = await a.api.send(bob.id, { kind: 'paths', paths: oneFile() });
    assert.ok(s1.ok);
    const s2 = await a.api.send(bob.id, { kind: 'paths', paths: oneFile() });
    assert.deepEqual([s2.ok, (s2 as { code: string }).code], [false, 'busy']);
    await b.waitFor((s) => s.prompts[0], 'prompt at Bob');
    assert.equal(a.snapshot().peers.find((p) => p.id === bob.id)!.transferId, s1.transferId);
    assert.deepEqual(await a.api.cancelTransfer(s1.transferId), { ok: true });
    const res = await a.waitResult(s1.transferId);
    assert.equal(res.status, 'cancelled');
    await b.waitFor((s) => s.prompts.length === 0, 'prompt withdrawn at Bob');
    await b.waitNotice((n) => n.kind === 'incoming-withdrawn' && n.reason === 'cancelled');
    assert.equal(b.snapshot().history.length, 0, 'withdrawn by the sender before any answer: not recorded');
    assert.equal(fs.existsSync(b.settings.saveLocation), false);
  });

  const gatedSource = (size: number): { items: RawEntry[]; pull: PullFn; release(): void; started: Promise<void> } => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let markStarted!: () => void;
    const started = new Promise<void>((r) => (markStarted = r));
    const items: RawEntry[] = [{ segments: ['big.bin'], kind: 'file', size }];
    const pull: PullFn = async (seq, _e, offset, maxBytes) => {
      if (seq >= 1) {
        markStarted();
        await gate;
      }
      const n = Math.min(maxBytes, size - offset);
      return { segments: [{ entryIndex: 0, offset, length: n }], payload: Buffer.alloc(n, 1) };
    };
    return { items, pull, release, started };
  };

  it('cancel by the sender mid-transfer: the receiver cleans up, nothing is placed', async () => {
    const { a, b } = await pair();
    const g = gatedSource(3 * 1024 * 1024);
    const bob = a.findPeer('Bob')!;
    const s = await a.api.send(bob.id, { kind: 'pulled', items: g.items, pull: g.pull });
    assert.ok(s.ok);
    await g.started;
    await b.waitFor((x) => x.transfers.find((t) => t.state === 'receiving'), 'receiving');
    await a.api.cancelTransfer(s.transferId);
    assert.equal((await a.waitResult(s.transferId)).status, 'cancelled');
    const rr = await b.waitNotice<ResultNotice>((n) => isResult(n) && n.direction === 'receive');
    assert.equal(rr.status, 'cancelled');
    assert.equal(rr.ok, false);
    g.release();
    await b.waitFor((x) => x.transfers.length === 0, 'receiver idle');
    assert.deepEqual(Object.keys(readTree(b.settings.saveLocation)), []);
    noTemp(b.settings.saveLocation);
    assert.equal(b.snapshot().history[0]!.status, 'cancelled');
  });

  it('cancel by the receiver side (Discoverable off / shutdown) mid-transfer: the sender fails cleanly, no temp dir remains', async () => {
    const { a, b } = await pair();
    const g = gatedSource(3 * 1024 * 1024);
    const s = await a.api.send(a.findPeer('Bob')!.id, { kind: 'pulled', items: g.items, pull: g.pull });
    assert.ok(s.ok);
    await g.started;
    await b.waitFor((x) => x.transfers.find((t) => t.state === 'receiving'), 'receiving');
    // the receiver's user can't cancel an accepted receive directly (see gaps.test.ts); turning Discoverable off stops it
    assert.deepEqual(await b.api.setDiscoverable(false), { ok: true });
    const res = await a.waitResult(s.transferId);
    assert.equal(res.ok, false);
    assert.equal(res.status, 'connection-lost');
    g.release();
    noTemp(b.settings.saveLocation);
    assert.deepEqual(Object.keys(readTree(b.settings.saveLocation)), []);
  });

  it('not enough space on the receiver is reported to the sender', async () => {
    const { a } = await pair({}, { transfer: { statfs: async () => ({ bavail: 1, bsize: 1 }) } });
    const r = await a.sendPaths('Bob', oneFile());
    assert.equal(r.result!.status, 'nospace');
    assert.match(r.result!.message, /free space/);
  });

  it('a wrong code ends it on both sides: "the code didn\'t match", no prompt text leaked', async () => {
    const { a, b } = await pair({ policy: { confirm: 'no' } });
    const r = await a.sendPaths('Bob', oneFile());
    assert.equal(r.result!.status, 'code-mismatch');
    assert.equal(r.result!.message, "Transfer cancelled: the code didn't match.");
    assert.equal(b.snapshot().prompts.length, 0);
    assert.equal(b.notices.some((n) => n.kind === 'incoming'), false, 'no file names were ever offered');
    assert.equal(a.findPeer('Bob')!.trust, 'new');
  });
});

describe('p2c e2e: re-trust (spec §5)', function () {
  this.timeout(30_000);

  it('a new identity for the same name+host is flagged, needs the code, and the flag clears after a verified transfer', async () => {
    const { a, b } = await pair();
    assert.equal((await a.sendPaths('Bob', oneFile())).result!.ok, true);
    await b.waitFor((s) => s.peers.find((p) => p.name === 'Alice' && p.trust === 'pinned'), 'pinned');
    const oldBobId = b.id;
    await b.stop();

    // "Bob" again: same name and computer name, a brand new key
    const bob2 = await makePeer('Bob', { policy: { prompt: 'accept' } });
    assert.notEqual(bob2.id, oldBobId);
    await a.connectTo(bob2);
    await bob2.connectTo(a);
    const view = a.findPeer(bob2.id)!;
    assert.equal(view.trust, 'flagged');
    assert.equal(view.badge, '⚠ New identity');

    // sender side: the code is required again (flagged), and after the verified transfer the old pin is gone
    const confirms: string[] = [];
    a.api.onEvent((e) => {
      if (e.type === 'state') for (const t of e.snapshot.transfers) if (t.state === 'confirm' && !confirms.includes(t.id)) confirms.push(t.id);
    });
    const r = await a.sendPaths(bob2.id, oneFile('g.txt'));
    assert.equal(r.result!.ok, true, JSON.stringify(r.result));
    assert.equal(confirms.length, 1, 'the code was asked');
    assert.equal(a.findPeer(bob2.id)!.trust, 'pinned');
    assert.equal(a.findPeer(bob2.id)!.badge, undefined);
    assert.equal(a.engine.debug().pinned, 1, 'the old pin was removed');

    // receiver side: a THIRD identity named Bob sends to Alice: flagged warning, "Accept · code matches"
    const bob3 = await makePeer('Bob', { policy: { confirm: 'yes' } });
    await bob3.connectTo(a);
    await a.connectTo(bob3);
    assert.equal(a.findPeer(bob3.id)!.trust, 'flagged');
    const started = await bob3.api.send(a.id, { kind: 'paths', paths: oneFile('h.txt') });
    assert.ok(started.ok);
    const prompt = await a.waitFor((s) => s.prompts[0], 'prompt at Alice');
    assert.equal(prompt.trust, 'flagged');
    assert.equal(prompt.needsVerification, true);
    assert.equal(prompt.acceptLabel, 'Accept · code matches');
    assert.equal(prompt.badge, '⚠ New identity');
    assert.match(prompt.warning ?? '', /different key/);
    a.auto.setPolicy({ prompt: 'accept' });
    const rr = await bob3.waitResult(started.transferId);
    assert.equal(rr.ok, true, JSON.stringify(rr));
    await a.waitFor((s) => s.peers.find((p) => p.id === bob3.id && p.trust === 'pinned'), 'bob3 pinned, flag cleared');
    assert.equal(a.engine.debug().pinned, 1, 'bob2 pin was replaced by bob3');
    assert.equal(a.findPeer(bob2.id)!.trust, 'flagged', 'the previous identity is now the odd one out');
  });
});

describe('p2c e2e: a peer that moved (ECONNREFUSED, spec §3.7)', function () {
  this.timeout(30_000);

  it('re-queries once and retries on the peer\'s new port', async () => {
    const udp = await freeUdpPort();
    const a = await makePeer('Alice', { policy: { confirm: 'yes' } });
    const b = await makePeer('Bob', { policy: { prompt: 'accept' }, discoveryPort: udp });
    await introduce(a, b);
    // pin both sides first so no code is needed
    assert.equal((await a.sendPaths('Bob', oneFile())).result!.ok, true);
    const oldPort = b.ports.tcp;
    // Bob's engine restarts its server (a new leader would): new TCP port, same discovery port
    await b.api.setDiscoverable(false);
    await b.api.setDiscoverable(true);
    assert.notEqual(b.ports.tcp, oldPort);
    // (a real new leader is a fresh process; this engine keeps its reply limiter: 1 reply/s per requester)
    await sleep(1100);
    const r = await a.sendPaths('Bob', oneFile('second.txt', 'two'), 20_000);
    assert.equal(r.result!.ok, true, JSON.stringify(r.result));
    assert.equal(fs.readFileSync(path.join(b.settings.saveLocation, 'second.txt'), 'utf8'), 'two');
  });

  it('a peer that is really gone reports "isn\'t reachable" after exactly one re-query', async () => {
    const udp = await freeUdpPort();
    const a = await makePeer('Alice', { policy: { confirm: 'yes' } });
    const b = await makePeer('Bob', { policy: { prompt: 'accept' }, discoveryPort: udp });
    await introduce(a, b);
    await b.api.setDiscoverable(false); // nothing listens on either port now
    const r = await a.sendPaths('Bob', oneFile(), 20_000);
    assert.equal(r.result!.status, 'unreachable');
    assert.equal(r.result!.message, "Bob isn't reachable. Are you both on the same Wi-Fi?");
    assert.equal(a.snapshot().history.length, 0, 'never reached it: nothing to remember');
    assert.equal(a.snapshot().transfers.length, 0);
  });
});
