// Redesign validation (p5): the "known devices get no code" rule, traced through two REAL engines (loopback) and rendered with
// the real render.ts on both sides. The invariant under test:
//   a request that needs verification is never acceptable without its code on screen, and a sender that is asked to confirm a
//   code can always find that code on the receiver's screen (the "is connecting" banner when the receiver has no code to show).
import assert from 'node:assert/strict';
import path from 'node:path';
import { afterEach, describe, it } from 'mocha';
import type { EngineSnapshot } from '../../../src/core/engine/types';
import { incomingNotification, incomingAction } from '../../../src/host/notify-logic';
import { initialUi, renderAll } from '../../../src/webview/render';
import type { HeadlessPeer } from '../../peer/peer';
import { cleanup, introduce, makePeer, makeTmp, makeTree } from '../p2c/helpers';

afterEach(cleanup);

const CODE = /\d{3} \d{3}/;
const render = (s: EngineSnapshot, windowId = 'window-0001') => renderAll(s, initialUi(), null, { now: Date.now(), windowId, platform: 'darwin' });

function oneFile(name = 'f.txt'): string[] {
  const d = makeTmp('p5src');
  makeTree(d, { [name]: 'hello' });
  return [path.join(d, name)];
}

/** Records every snapshot a peer emits so invariants can be checked on all of them, not only the ones a test looks at. */
function watch(p: HeadlessPeer): EngineSnapshot[] {
  const seen: EngineSnapshot[] = [];
  p.api.onEvent((e) => {
    if (e.type === 'state') seen.push(JSON.parse(JSON.stringify(e.snapshot)));
  });
  return seen;
}

/** The invariant on every receiver snapshot. */
function checkReceiver(seen: EngineSnapshot[]): void {
  for (const s of seen) {
    const html = render(s).sections.incoming;
    for (const p of s.prompts) {
      if (p.needsVerification) {
        assert.ok(html.includes(`<b>${p.sas}</b>`), `a request that needs verification is shown without its code (${p.id})`);
        assert.ok(html.includes('accept-verified'), 'needs verification: Accept · code matches');
        assert.ok(!html.includes('Known device'), 'needs verification but labelled known');
      } else {
        assert.ok(!html.includes(p.sas), 'a known device shows no code');
        assert.ok(html.includes('Known device · no code needed'));
        assert.ok(!html.includes('accept-verified'));
      }
    }
    for (const c of s.connecting) assert.ok(html.includes(`<b>${c.sas}</b>`), 'the connecting banner always shows its code');
  }
}

describe('p5 redesign: the code rule, end to end', function () {
  this.timeout(60_000);

  async function pinned(): Promise<{ a: HeadlessPeer; b: HeadlessPeer }> {
    const a = await makePeer('Alice', { policy: { confirm: 'yes' } });
    const b = await makePeer('Bob', { policy: { prompt: 'accept' } });
    await introduce(a, b);
    const r = await a.sendPaths('Bob', oneFile('first.txt'));
    assert.equal(r.result!.ok, true, JSON.stringify(r.result));
    await b.waitFor((s) => s.peers.find((p) => p.name === 'Alice' && p.trust === 'pinned'), 'Alice pinned on Bob');
    await a.waitFor((s) => s.peers.find((p) => p.name === 'Bob' && p.trust === 'pinned'), 'Bob pinned on Alice');
    return { a, b };
  }

  it('first contact: the code is on both screens, Accept · code matches', async () => {
    const a = await makePeer('Alice', { policy: { confirm: 'ignore' } });
    const b = await makePeer('Bob', { policy: { prompt: 'ignore' } });
    await introduce(a, b);
    const bSeen = watch(b);
    const aSeen = watch(a);
    const start = await a.api.send(b.id, { kind: 'paths', paths: oneFile() });
    assert.ok(start.ok);
    const t = await a.waitFor((s) => s.transfers.find((x) => x.state === 'confirm'), 'confirm');
    const banner = await b.waitFor((s) => s.connecting[0], 'connecting banner on Bob');
    assert.equal(banner.sas, t.sas, 'the sender and the connecting banner show the same code');
    assert.ok(render(b.snapshot()).sections.incoming.includes(`<b>${t.sas}</b>`));
    assert.ok(render(a.snapshot(), t.windowId).sections.nearby.includes(`<b class="mono code-big">${t.sas}</b>`), 'the sender shows the code to confirm');
    await a.api.confirmCode(t.id, true);
    const p = await b.waitFor((s) => s.prompts[0], 'prompt');
    assert.equal(p.needsVerification, true);
    assert.equal(p.sas, t.sas);
    const out = render(b.snapshot()).sections.incoming;
    assert.match(out, /Check their screen shows <b>\d{3} \d{3}<\/b>/);
    assert.match(out, /data-act="accept-verified"/);
    assert.equal(incomingNotification(p).message.includes(`Code ${p.sas}.`), true);
    // a plain accept of a request that needs verification is refused by the engine
    const plain = await b.api.answerPrompt(p.id, 'accept');
    assert.equal(plain.ok, false);
    await b.api.answerPrompt(p.id, 'decline');
    await new Promise((r) => setTimeout(r, 200));
    checkReceiver(bSeen);
    assert.ok(aSeen.length > 0);
  });

  it('both pinned: no confirm on the sender, no code on the receiver, plain Accept, toast has Accept', async () => {
    const { a, b } = await pinned();
    b.auto.setPolicy({ prompt: 'ignore' });
    const bSeen = watch(b);
    const aSeen = watch(a);
    const start = await a.api.send(b.id, { kind: 'paths', paths: oneFile('second.txt') });
    assert.ok(start.ok);
    const p = await b.waitFor((s) => s.prompts[0], 'prompt');
    assert.equal(p.needsVerification, false);
    assert.equal(p.trust, 'pinned');
    const html = render(b.snapshot()).sections.incoming;
    assert.ok(!CODE.test(html.replace(/\d{3} \d{3} items/, '')), `no code anywhere in the banner: ${html}`);
    assert.match(html, /Known device · no code needed/);
    assert.match(html, /data-act="accept" /);
    assert.ok(!incomingNotification(p).message.includes('Code'));
    assert.deepEqual(incomingNotification(p).buttons, ['Accept', 'Decline', 'Details']);
    assert.deepEqual(incomingAction('Accept', p), { kind: 'answer', answer: 'accept' });
    assert.equal(aSeen.some((s) => s.transfers.some((t) => t.state === 'confirm')), false);
    assert.equal(bSeen.some((s) => s.connecting.length > 0), false, 'no connecting banner when nobody verifies');
    await b.api.answerPrompt(p.id, 'accept');
    const r = await a.waitResult(start.transferId);
    assert.equal(r.ok, true);
    checkReceiver(bSeen);
  });

  it('receiver pinned, sender forgot the receiver: the sender confirms a code that IS on the receiver screen (connecting banner)', async () => {
    const { a, b } = await pinned();
    await a.api.forgetDevice(b.id);
    await a.waitFor((s) => s.peers.find((p) => p.id === b.id && p.trust !== 'pinned'), 'Bob forgotten on Alice');
    await new Promise((r) => setTimeout(r, 1200)); // the receiver rate-limits a device's banner to one per second (see the [BUG] test below)
    a.auto.setPolicy({ confirm: 'ignore' });
    b.auto.setPolicy({ prompt: 'ignore' });
    const bSeen = watch(b);
    const start = await a.api.send(b.id, { kind: 'paths', paths: oneFile('third.txt') });
    assert.ok(start.ok);
    const t = await a.waitFor((s) => s.transfers.find((x) => x.state === 'confirm'), 'Alice asked to confirm');
    const banner = await b.waitFor((s) => s.connecting[0], 'the receiver shows "is connecting"');
    assert.equal(banner.sas, t.sas, 'same code');
    const bHtml = render(b.snapshot()).sections.incoming;
    assert.ok(bHtml.includes(`<b>${t.sas}</b>`), 'the code is visible on the receiver while the sender confirms');
    assert.match(bHtml, /is connecting/);
    await a.api.confirmCode(t.id, true);
    const p = await b.waitFor((s) => s.prompts[0], 'prompt on Bob');
    assert.equal(p.needsVerification, false, 'Bob pinned Alice');
    const after = render(b.snapshot()).sections.incoming;
    assert.match(after, /Known device/);
    await b.waitFor((s) => s.connecting.length === 0, 'banner gone');
    await b.api.answerPrompt(p.id, 'accept');
    assert.equal((await a.waitResult(start.transferId)).ok, true);
    checkReceiver(bSeen);
  });

  it('[BUG][low] (pre-existing, not a regression) the sender is asked to confirm a code that is nowhere on the receiver when its banner is rate-limited', async () => {
    const { a, b } = await pinned();
    await a.api.forgetDevice(b.id);
    await a.waitFor((s) => s.peers.find((p) => p.id === b.id && p.trust !== 'pinned'), 'Bob forgotten on Alice');
    a.auto.setPolicy({ confirm: 'ignore' });
    b.auto.setPolicy({ prompt: 'ignore' });
    const start = await a.api.send(b.id, { kind: 'paths', paths: oneFile('gap.txt') }); // < 1 s after the previous banner of this device
    assert.ok(start.ok);
    const t = await a.waitFor((s) => s.transfers.find((x) => x.state === 'confirm'), 'Alice asked to confirm');
    const banner = await b.waitFor((s) => s.connecting[0], 'the receiver shows "is connecting"', 3000).catch(() => undefined);
    assert.ok(banner && banner.sas === t.sas, 'the sender is asked to confirm a code, so the receiver must show it');
    await a.api.confirmCode(t.id, false);
  });

  it('receiver forgot the sender, sender still pins the receiver: receiver shows the code, sender shows it too while waiting', async () => {
    const { a, b } = await pinned();
    await b.api.forgetDevice(a.id);
    await b.waitFor((s) => s.peers.find((p) => p.id === a.id && p.trust !== 'pinned'), 'Alice forgotten on Bob');
    b.auto.setPolicy({ prompt: 'ignore' });
    const bSeen = watch(b);
    const start = await a.api.send(b.id, { kind: 'paths', paths: oneFile('fourth.txt') });
    assert.ok(start.ok);
    const p = await b.waitFor((s) => s.prompts[0], 'prompt on Bob');
    assert.equal(p.needsVerification, true);
    const html = render(b.snapshot()).sections.incoming;
    assert.ok(html.includes(`<b>${p.sas}</b>`));
    assert.match(html, /accept-verified/);
    const tw = await a.waitFor((s) => s.transfers.find((x) => x.state === 'waiting'), 'Alice waiting');
    assert.equal(tw.sas, p.sas);
    assert.ok(render(a.snapshot(), tw.windowId).sections.nearby.includes(`<b class="mono">${p.sas}</b>`), 'the sender shows the code while it waits');
    assert.equal((await b.api.answerPrompt(p.id, 'accept')).ok, false, 'plain accept refused');
    await b.api.answerPrompt(p.id, 'accept-verified');
    assert.equal((await a.waitResult(start.transferId)).ok, true);
    checkReceiver(bSeen);
  });

  it('a flagged (new identity) sender: code, warning, no known-device note, no Accept on the toast', async () => {
    const { a, b } = await pinned();
    await a.stop();
    const a2 = await makePeer('Alice', { policy: { confirm: 'yes' } });
    b.auto.setPolicy({ prompt: 'ignore' });
    await a2.connectTo(b);
    await b.connectTo(a2);
    const bSeen = watch(b);
    const start = await a2.api.send(b.id, { kind: 'paths', paths: oneFile('fifth.txt') });
    assert.ok(start.ok);
    const p = await b.waitFor((s) => s.prompts[0], 'prompt');
    assert.equal(p.trust, 'flagged');
    assert.equal(p.needsVerification, true);
    const html = render(b.snapshot()).sections.incoming;
    assert.ok(html.includes(`<b>${p.sas}</b>`));
    assert.match(html, /NEW IDENTITY|New identity/i);
    assert.ok(!html.includes('Known device'));
    assert.deepEqual(incomingNotification(p).buttons, ['Details', 'Decline']);
    assert.ok(incomingNotification(p).message.includes(`Code ${p.sas}.`));
    assert.deepEqual(incomingAction('Accept', p), { kind: 'none' });
    await b.api.answerPrompt(p.id, 'decline');
    await new Promise((r) => setTimeout(r, 200));
    checkReceiver(bSeen);
  });

  it('[BUG][low] (pre-existing) forgetting a device while a send to it is in flight: the completing send silently pins it again', async () => {
    const { a, b } = await pinned();
    b.auto.setPolicy({ prompt: 'ignore' });
    const start = await a.api.send(b.id, { kind: 'paths', paths: oneFile('inflight.txt') });
    assert.ok(start.ok);
    await b.waitFor((s) => s.prompts[0], 'the request is waiting for the receiver');
    assert.equal((await a.api.forgetDevice(b.id)).ok, true);
    assert.notEqual(a.findPeer(b.id)!.trust, 'pinned', 'forgotten');
    b.auto.setPolicy({ prompt: 'accept' });
    assert.equal((await a.waitResult(start.transferId)).ok, true);
    await new Promise((r) => setTimeout(r, 300));
    assert.notEqual(a.findPeer(b.id)!.trust, 'pinned', 'a device the user forgot must stay forgotten (no code was ever compared)');
  });
});
