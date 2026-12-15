import assert from 'node:assert/strict';
import { describe, it } from 'mocha';
import { FakeScheduler } from '../../../src/core/scheduler';
import { SnapshotForwarder, snapshotKey } from '../../../src/host/forwarder';
import type { HostMessage } from '../../../src/host/protocol';
import { peer, snap, transfer } from './fixtures';

function rig() {
  const sched = new FakeScheduler();
  const out: HostMessage[] = [];
  const f = new SnapshotForwarder({ scheduler: sched, post: (m) => void out.push(m) });
  const states = () => out.filter((m) => m.type === 'state');
  const progress = () => out.filter((m): m is Extract<HostMessage, { type: 'progress' }> => m.type === 'progress');
  return { sched, out, f, states, progress };
}

describe('p4 snapshot forwarder', () => {
  it('sends nothing while hidden, then the newest snapshot the moment the panel is shown', () => {
    const { f, out, states } = rig();
    f.onEvent({ type: 'state', snapshot: snap({ rev: 1 }) });
    f.onEvent({ type: 'state', snapshot: snap({ rev: 2, peers: [peer('a1f3', 'Priya')] }) });
    assert.equal(out.length, 0);
    f.setVisible(true);
    assert.equal(states().length, 1);
    assert.equal((states()[0] as { snapshot: { rev: number } }).snapshot.rev, 2);
  });

  it('a snapshot is sent only when its content changed (rev alone does not count)', () => {
    const { f, sched, states } = rig();
    f.setVisible(true);
    f.onEvent({ type: 'state', snapshot: snap({ rev: 1 }) });
    sched.advance(500);
    f.onEvent({ type: 'state', snapshot: snap({ rev: 2 }) });
    f.onEvent({ type: 'state', snapshot: snap({ rev: 3 }) });
    sched.advance(500);
    assert.equal(states().length, 1);
    f.onEvent({ type: 'state', snapshot: snap({ rev: 4, discoverable: false }) });
    assert.equal(states().length, 2);
    assert.notEqual(snapshotKey(snap({ rev: 1 })), snapshotKey(snap({ rev: 1, discoverable: false })));
    assert.equal(snapshotKey(snap({ rev: 1 })), snapshotKey(snap({ rev: 99 })));
  });

  it('snapshots are throttled to 10/s with ONE trailing one-shot timer carrying the newest content', () => {
    const { f, sched, states } = rig();
    f.setVisible(true);
    f.onEvent({ type: 'state', snapshot: snap({ peers: [peer('a1f3', 'P0')] }) });
    assert.equal(states().length, 1, 'the leading edge goes out at once');
    for (let i = 1; i <= 20; i++) f.onEvent({ type: 'state', snapshot: snap({ peers: [peer('a1f3', `P${i}`)] }) });
    assert.equal(states().length, 1);
    assert.equal(sched.pending().length, 1, 'exactly one trailing timer');
    assert.equal(sched.pending()[0]!.repeating, false);
    sched.advance(110);
    assert.equal(states().length, 2);
    assert.equal((states()[1] as { snapshot: { peers: Array<{ name: string }> } }).snapshot.peers[0]!.name, 'P20');
    assert.equal(sched.pending().length, 0, 'no timer left while idle');
  });

  it('never more than 10 state messages in any second', () => {
    const { f, sched, states } = rig();
    f.setVisible(true);
    for (let t = 0; t < 3000; t += 7) {
      f.onEvent({ type: 'state', snapshot: snap({ peers: [peer('a1f3', `P${t}`)] }) });
      sched.advance(7);
    }
    assert.ok(states().length <= 31, `${states().length} in 3 s`);
    assert.ok(states().length >= 25);
  });

  it('progress is coalesced to at most 10 messages per second, in one message per tick', () => {
    const { f, sched, progress } = rig();
    f.setVisible(true);
    f.onEvent({ type: 'state', snapshot: snap({ transfers: [transfer({ id: 'a' }), transfer({ id: 'b' })] }) });
    for (let i = 0; i < 50; i++) {
      f.onEvent({ type: 'progress', transferId: 'a', bytes: i, totalBytes: 100 });
      f.onEvent({ type: 'progress', transferId: 'b', bytes: i * 2, totalBytes: 200 });
      sched.advance(10);
    }
    sched.advance(200);
    assert.ok(progress().length <= 6, `${progress().length} in 0.7 s`);
    const last = progress().at(-1)!;
    assert.deepEqual(last.items.map((i) => [i.transferId, i.bytes]).sort(), [['a', 49], ['b', 98]]);
  });

  it('hidden: progress is held, not sent, and nothing is scheduled', () => {
    const { f, sched, out } = rig();
    f.onEvent({ type: 'state', snapshot: snap({ transfers: [transfer({ id: 'a' })] }) });
    f.onEvent({ type: 'progress', transferId: 'a', bytes: 5, totalBytes: 100 });
    assert.equal(out.length, 0);
    assert.equal(sched.pending().length, 0, 'no timers while hidden');
    f.setVisible(true);
    assert.deepEqual(out.map((m) => m.type), ['state', 'progress']);
  });

  it('hiding cancels the trailing timer', () => {
    const { f, sched } = rig();
    f.setVisible(true);
    f.onEvent({ type: 'state', snapshot: snap({ peers: [peer('a1f3', 'A')] }) });
    f.onEvent({ type: 'state', snapshot: snap({ peers: [peer('a1f3', 'B')] }) });
    assert.equal(sched.pending().length, 1);
    f.setVisible(false);
    assert.equal(sched.pending().length, 0);
  });

  it('progress for a transfer is forgotten once a snapshot no longer lists it', () => {
    const { f, sched, progress, out } = rig();
    f.setVisible(true);
    f.onEvent({ type: 'state', snapshot: snap({ transfers: [transfer({ id: 'a' })] }) });
    f.onEvent({ type: 'progress', transferId: 'a', bytes: 5, totalBytes: 100 });
    sched.advance(110);
    f.onEvent({ type: 'state', snapshot: snap({ transfers: [] }) });
    sched.advance(500);
    const before = out.length;
    f.setVisible(false);
    f.setVisible(true); // a re-show re-sends what it still tracks: nothing for 'a'
    assert.equal(progress().filter((m) => m.items.some((i) => i.transferId === 'a')).length, 1, 'only the original message');
    assert.equal(out.length, before, 'nothing new was posted');
  });

  it('reset() makes the next snapshot go out even if unchanged (a new webview document)', () => {
    const { f, states } = rig();
    f.setVisible(true);
    f.onEvent({ type: 'state', snapshot: snap() });
    assert.equal(states().length, 1);
    f.flush();
    assert.equal(states().length, 1, 'unchanged: not repeated');
    f.reset();
    f.flush();
    assert.equal(states().length, 2);
  });

  it('flush sends the latest snapshot even when hidden (the test hook)', () => {
    const { f, states } = rig();
    f.onEvent({ type: 'state', snapshot: snap() });
    f.flush();
    assert.equal(states().length, 1);
  });

  it('dispose stops everything', () => {
    const { f, sched, out } = rig();
    f.setVisible(true);
    f.onEvent({ type: 'state', snapshot: snap() });
    f.dispose();
    f.onEvent({ type: 'state', snapshot: snap({ discoverable: false }) });
    f.setVisible(false);
    sched.advance(1000);
    assert.equal(out.length, 1);
    assert.equal(sched.pending().length, 0);
  });
});
