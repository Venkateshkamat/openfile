import assert from 'node:assert/strict';
import { describe, it } from 'mocha';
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

const id = (n: number): string => n.toString(16).padStart(32, '0');
const dev = (n: number, name = `Dev${n}`, host = `host${n}`, editor = 'VS Code') => ({ id: id(n), name, host, editor });

function store(initial: PinnedDevice[] = [], now = { t: 1000 }) {
  const calls: PinnedDevice[][] = [];
  const errors: unknown[] = [];
  const s = new PinStore(
    initial,
    (pins) => void calls.push(pins),
    { now: () => now.t, onError: (e) => void errors.push(e) },
  );
  return { s, calls, errors, now };
}

describe('p2a identity: pin rules (spec section 5)', () => {
  it('sender side: pin when completed and (receiver already pinned or sender confirmed the code)', () => {
    for (const completed of [true, false]) {
      for (const receiverWasPinned of [true, false]) {
        for (const senderConfirmedCode of [true, false]) {
          assert.equal(
            shouldPinAfterSend({ completed, receiverWasPinned, senderConfirmedCode }),
            completed && (receiverWasPinned || senderConfirmedCode),
          );
        }
      }
    }
  });

  it('receiver side: pin when completed and (sender already pinned or accepted with "Accept · code matches")', () => {
    for (const completed of [true, false]) {
      for (const senderWasPinned of [true, false]) {
        for (const acceptedCodeMatches of [true, false]) {
          assert.equal(
            shouldPinAfterReceive({ completed, senderWasPinned, acceptedCodeMatches }),
            completed && (senderWasPinned || acceptedCodeMatches),
          );
        }
      }
    }
    // a plain Accept from an unpinned sender never pins
    assert.equal(shouldPinAfterReceive({ completed: true, senderWasPinned: false, acceptedCodeMatches: false }), false);
    // an incomplete transfer never pins
    assert.equal(shouldPinAfterSend({ completed: false, receiverWasPinned: true, senderConfirmedCode: true }), false);
  });
});

describe('p2a identity: PinStore', () => {
  it('pin() records firstSeen/lastSeen and persists the list', () => {
    const { s, calls, now } = store();
    const r = s.pin(dev(1));
    assert.equal(r.added, true);
    assert.deepEqual(r.removed, []);
    assert.deepEqual(r.pinned, { id: id(1), name: 'Dev1', host: 'host1', editor: 'VS Code', firstSeen: 1000, lastSeen: 1000 });
    assert.equal(s.has(id(1)), true);
    assert.equal(s.size, 1);
    return s.flush().then(() => {
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0], [r.pinned]);
      now.t = 5000;
      const again = s.pin({ ...dev(1), editor: 'Cursor' });
      assert.equal(again.added, false);
      assert.equal(again.pinned.firstSeen, 1000);
      assert.equal(again.pinned.lastSeen, 5000);
      assert.equal(again.pinned.editor, 'Cursor');
      assert.equal(s.size, 1);
    });
  });

  it('does not persist at construction, and keeps the initial pins', async () => {
    const { s, calls } = store([{ ...dev(1), firstSeen: 1, lastSeen: 2 }]);
    await s.flush();
    assert.equal(calls.length, 0);
    assert.equal(s.get(id(1))!.name, 'Dev1');
  });

  it('re-trust: pinning a new id with the same (name, host) removes the old pin', async () => {
    const { s, calls } = store();
    s.pin(dev(1, 'Sam', 'Sams-Mac'));
    s.pin(dev(2, 'Alex', 'Alex-PC'));
    const r = s.pin(dev(3, 'Sam', 'Sams-Mac'));
    assert.deepEqual(r.removed.map((p) => p.id), [id(1)]);
    assert.equal(s.has(id(1)), false);
    assert.equal(s.has(id(3)), true);
    assert.equal(s.has(id(2)), true, 'unrelated pins stay');
    await s.flush();
    assert.deepEqual(calls.at(-1)!.map((p) => p.id).sort(), [id(2), id(3)].sort());
  });

  it('same name on a different host, or the same host with a different name, is not a re-trust', () => {
    const { s } = store();
    s.pin(dev(1, 'Sam', 'Sams-Mac'));
    assert.deepEqual(s.pin(dev(2, 'Sam', 'Other-Host')).removed, []);
    assert.deepEqual(s.pin(dev(3, 'Samuel', 'Sams-Mac')).removed, []);
    assert.equal(s.size, 3);
  });

  it('re-pinning an existing id after it renamed onto another pin removes that pin', () => {
    const { s } = store();
    s.pin(dev(1, 'Sam', 'Sams-Mac'));
    s.pin(dev(2, 'Pat', 'Pats-Mac'));
    const r = s.pin(dev(2, 'Sam', 'Sams-Mac'));
    assert.deepEqual(r.removed.map((p) => p.id), [id(1)]);
    assert.equal(r.added, false);
  });

  it('forget removes the pin and persists; forgetting an unknown id is a no-op', async () => {
    const { s, calls } = store();
    s.pin(dev(1));
    await s.flush();
    assert.equal(s.forget(id(1)), true);
    assert.equal(s.forget(id(1)), false);
    await s.flush();
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1], []);
    assert.equal(s.has(id(1)), false);
  });

  it('persist errors go to onError and never throw; later changes still persist', async () => {
    const errors: unknown[] = [];
    let n = 0;
    const s = new PinStore(
      [],
      () => {
        if (n++ === 0) throw new Error('disk full');
      },
      { onError: (e) => void errors.push(e) },
    );
    s.pin(dev(1));
    await s.flush();
    assert.equal(errors.length, 1);
    s.pin(dev(2));
    await s.flush();
    assert.equal(n, 2);
    assert.equal(s.size, 2);
  });

  it('async persist callbacks are chained in order', async () => {
    const order: number[] = [];
    const s = new PinStore([], async (pins) => {
      await Promise.resolve();
      order.push(pins.length);
    });
    s.pin(dev(1));
    s.pin(dev(2));
    s.pin(dev(3));
    await s.flush();
    assert.deepEqual(order, [1, 2, 3]);
  });

  it('list() is most recently seen first and returns copies', () => {
    const { s, now } = store();
    s.pin(dev(1));
    now.t = 2000;
    s.pin(dev(2));
    const l = s.list();
    assert.deepEqual(l.map((p) => p.id), [id(2), id(1)]);
    l[0]!.name = 'mutated';
    assert.equal(s.get(id(2))!.name, 'Dev2');
  });

  it('pin() sanitizes text and rejects empty names/hosts', () => {
    const { s } = store();
    assert.equal(s.pin({ ...dev(1), name: '  Sam‮  ' }).pinned.name, 'Sam');
    assert.throws(() => s.pin({ ...dev(2), name: '​' }), RangeError);
    assert.throws(() => s.pin({ ...dev(2), host: '' }), RangeError);
  });

  it('caps the list at MAX_PINNED, dropping the least recently seen (never the new pin)', () => {
    const initial: PinnedDevice[] = [];
    for (let i = 1; i <= MAX_PINNED; i++) initial.push({ ...dev(i), firstSeen: i, lastSeen: i });
    const { s } = store(initial, { t: 10_000 });
    const r = s.pin(dev(MAX_PINNED + 1));
    assert.equal(s.size, MAX_PINNED);
    assert.deepEqual(r.evicted.map((p) => p.id), [id(1)]);
    assert.equal(s.has(id(MAX_PINNED + 1)), true);
  });
});

describe('p2a identity: badges (spec section 5)', () => {
  it('"New device": not pinned and not flagged', () => {
    const { s } = store();
    const b = s.badges(dev(1));
    assert.equal(b.status, 'new');
    assert.equal(b.badge, BADGE_NEW_DEVICE);
    assert.equal(b.badge, 'New device');
    assert.equal(s.isFlagged(dev(1)), false);
  });

  it('a pinned device has no badge and no note when nothing changed', () => {
    const { s } = store();
    s.pin(dev(1));
    const b = s.badges(dev(1));
    assert.equal(b.status, 'pinned');
    assert.equal(b.badge, undefined);
    assert.equal(b.note, undefined);
  });

  it('"⚠ New identity": (name, host) equals a pinned device but the id differs', () => {
    const { s } = store();
    s.pin(dev(1, 'Sam', 'Sams-Mac'));
    const imposter = dev(2, 'Sam', 'Sams-Mac');
    const b = s.badges(imposter);
    assert.equal(b.status, 'flagged');
    assert.equal(b.badge, BADGE_NEW_IDENTITY);
    assert.equal(b.badge, '⚠ New identity');
    assert.equal(b.flaggedAgainst!.id, id(1));
    assert.equal(s.isFlagged(imposter), true);
    // the legitimate device itself is not flagged
    assert.equal(s.badges(dev(1, 'Sam', 'Sams-Mac')).status, 'pinned');
    // different host: just a new device
    assert.equal(s.badges(dev(3, 'Sam', 'Elsewhere')).status, 'new');
  });

  it('the flag clears after a verified transfer re-trusts the new key (old pin removed)', () => {
    const { s } = store();
    s.pin(dev(1, 'Sam', 'Sams-Mac'));
    const fresh = dev(2, 'Sam', 'Sams-Mac');
    assert.equal(s.isFlagged(fresh), true);
    s.pin(fresh);
    assert.equal(s.badges(fresh).status, 'pinned');
    assert.equal(s.badges(dev(1, 'Sam', 'Sams-Mac')).status, 'flagged', 'the old key is now the odd one out');
  });

  it('soft note "was <old name>" when a pinned id shows up with a changed name', () => {
    const { s } = store();
    s.pin(dev(1, 'Sam', 'Sams-Mac'));
    const b = s.badges(dev(1, 'Samuel', 'Sams-Mac'));
    assert.equal(b.status, 'pinned');
    assert.equal(b.note, 'was Sam');
    assert.equal(b.wasName, 'Sam');
    assert.equal(b.wasHost, undefined);
  });

  it('a changed host on a pinned id is noted with wasHost', () => {
    const { s } = store();
    s.pin(dev(1, 'Sam', 'Sams-Mac'));
    const b = s.badges(dev(1, 'Sam', 'New-Mac'));
    assert.equal(b.status, 'pinned');
    assert.equal(b.wasHost, 'Sams-Mac');
    assert.equal(b.wasName, undefined);
    assert.ok(b.note);
    const both = s.badges(dev(1, 'Samuel', 'New-Mac'));
    assert.equal(both.note, 'was Sam');
    assert.equal(both.wasHost, 'Sams-Mac');
  });

  it('(name, host) comparison is Unicode-normalized', () => {
    const { s } = store();
    s.pin(dev(1, 'José', 'Mac'));
    assert.equal(s.badges(dev(2, 'José', 'Mac')).status, 'flagged');
  });

  it('forgotten devices become "New device" again', () => {
    const { s } = store();
    s.pin(dev(1));
    s.forget(id(1));
    assert.equal(s.badges(dev(1)).badge, BADGE_NEW_DEVICE);
  });
});

describe('p2a identity: duplicate-name fingerprints', () => {
  it('flags every peer that shares a name with another visible peer', () => {
    const need = fingerprintsNeeded([
      { id: id(1), name: 'Sam' },
      { id: id(2), name: 'Sam' },
      { id: id(3), name: 'Alex' },
    ]);
    assert.deepEqual([...need].sort(), [id(1), id(2)].sort());
  });

  it('is empty when names are unique, and counts one device once', () => {
    assert.equal(fingerprintsNeeded([{ id: id(1), name: 'A' }, { id: id(2), name: 'B' }]).size, 0);
    assert.equal(fingerprintsNeeded([{ id: id(1), name: 'A' }, { id: id(1), name: 'A' }]).size, 0);
    assert.equal(fingerprintsNeeded([]).size, 0);
  });

  it('compares names case-insensitively and Unicode-normalized', () => {
    assert.equal(fingerprintsNeeded([{ id: id(1), name: 'Sam' }, { id: id(2), name: 'sam' }]).size, 2);
    assert.equal(fingerprintsNeeded([{ id: id(1), name: 'José' }, { id: id(2), name: 'José' }]).size, 2);
  });

  it('displayLabel appends #xxxx only when needed', () => {
    assert.equal(displayLabel('Sam', 'a1f3' + '0'.repeat(28), true), 'Sam #a1f3');
    assert.equal(displayLabel('Sam', 'a1f3' + '0'.repeat(28), false), 'Sam');
  });
});
