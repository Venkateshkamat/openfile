import assert from 'node:assert/strict';
import { describe, it } from 'mocha';
import type { Notice } from '../../../src/core/engine/types';
import {
  BTN_ACCEPT,
  BTN_DECLINE,
  BTN_DETAILS,
  BTN_OPEN,
  incomingAction,
  incomingNotification,
  isForWindow,
  firstRunNotification,
  resultNotification,
  revealLabel,
  shouldNotifyIncoming,
  warningNotification,
} from '../../../src/host/notify-logic';
import { WINDOW, prompt } from './fixtures';

type Result = Extract<Notice, { kind: 'transfer-result' }>;
const result = (o: Partial<Result> = {}): Result => ({ kind: 'transfer-result', direction: 'receive', transferId: 't', ok: true, status: 'completed', message: 'Received from Jordan.', peerId: 'p', peerLabel: 'Jordan', windowId: WINDOW, historyId: 'h1', names: ['a.txt'], itemCount: 1, totalBytes: 10, canOpen: true, ...o });

describe('p4 notifications: incoming request', () => {
  it('the text follows the spec sentence', () => {
    const n = incomingNotification(prompt({ needsVerification: true, trust: 'new', acceptLabel: 'Accept · code matches' }));
    assert.equal(n.message, 'Jordan (Mac mini · Cursor) wants to send you 2 items (312.6 MB). Code 482 913.');
    assert.equal(n.severity, 'info');
  });

  it('a remembered (pinned) sender shows no code: there is nothing to compare', () => {
    assert.equal(incomingNotification(prompt()).message, 'Jordan (Mac mini · Cursor) wants to send you 2 items (312.6 MB).');
  });

  it('a pinned sender gets [Accept] [Decline] [Details]', () => {
    assert.deepEqual(incomingNotification(prompt({ needsVerification: false })).buttons, [BTN_ACCEPT, BTN_DECLINE, BTN_DETAILS]);
  });

  it('an unverified sender gets only [Details] [Decline]: accepting needs the code comparison in the panel', () => {
    for (const trust of ['new', 'flagged'] as const) {
      const n = incomingNotification(prompt({ needsVerification: true, trust, acceptLabel: 'Accept · code matches' }));
      assert.deepEqual(n.buttons, [BTN_DETAILS, BTN_DECLINE]);
      assert.ok(!n.buttons.includes(BTN_ACCEPT));
    }
  });

  it('singular wording and the flagged warning', () => {
    const n = incomingNotification(prompt({ itemCount: 1, totalBytes: 12_000, trust: 'flagged', needsVerification: true, warning: '⚠ different key' }));
    assert.match(n.message, /wants to send you 1 item \(12 KB\)\./);
    assert.match(n.message, /⚠ different key$/);
    assert.equal(n.severity, 'warning');
  });

  it('shown only in the routed window, and only when the panel is not visible', () => {
    const base = { noticeWindowId: WINDOW, ownWindowId: WINDOW, panelVisible: false, pending: true };
    assert.equal(shouldNotifyIncoming(base), true);
    assert.equal(shouldNotifyIncoming({ ...base, panelVisible: true }), false);
    assert.equal(shouldNotifyIncoming({ ...base, ownWindowId: 'b'.repeat(32) }), false, 'a notice for another window');
    assert.equal(shouldNotifyIncoming({ ...base, pending: false }), false, 'already resolved');
  });

  it('button actions: Accept answers plain accept (never accept-verified), Decline declines, Details opens the panel', () => {
    const pinned = prompt({ needsVerification: false });
    assert.deepEqual(incomingAction(BTN_ACCEPT, pinned), { kind: 'answer', answer: 'accept' });
    assert.deepEqual(incomingAction(BTN_DECLINE, pinned), { kind: 'answer', answer: 'decline' });
    assert.deepEqual(incomingAction(BTN_DETAILS, pinned), { kind: 'details' });
    assert.deepEqual(incomingAction(undefined, pinned), { kind: 'none' });
    assert.deepEqual(incomingAction('Whatever', pinned), { kind: 'none' });
    // Even a stale "Accept" press can never accept an unverified sender.
    assert.deepEqual(incomingAction(BTN_ACCEPT, prompt({ needsVerification: true })), { kind: 'none' });
  });

  it('isForWindow filters broadcast notices', () => {
    assert.equal(isForWindow({ windowId: WINDOW }, WINDOW), true);
    assert.equal(isForWindow({ windowId: 'x' }, WINDOW), false);
  });
});

describe('p4 notifications: results, first run, warnings', () => {
  const ctx = { platform: 'darwin' as const, panelVisible: false };

  it('a completed receive offers Reveal, plus Open for a single file', () => {
    const n = resultNotification(result(), ctx)!;
    assert.deepEqual(n.buttons, ['Reveal in Finder', BTN_OPEN]);
    assert.equal(n.severity, 'info');
    assert.deepEqual(resultNotification(result({ canOpen: false, names: ['a', 'b'] }), ctx)!.buttons, ['Reveal in Finder']);
  });

  it('Reveal is labelled per platform', () => {
    assert.equal(revealLabel('darwin'), 'Reveal in Finder');
    assert.equal(revealLabel('win32'), 'Show in Explorer');
    assert.equal(revealLabel('linux'), 'Show in Files');
  });

  it('receives always notify, even with the panel visible', () => {
    assert.ok(resultNotification(result(), { ...ctx, panelVisible: true }));
  });

  it('partially failed receives list what was not saved and warn', () => {
    const n = resultNotification(result({ failed: [{ name: 'a.txt', reason: 'no permission' }, { name: 'b', reason: 'x' }, { name: 'c', reason: 'x' }, { name: 'd', reason: 'x' }] }), ctx)!;
    assert.equal(n.severity, 'warning');
    assert.match(n.message, /Not saved: a\.txt \(no permission\), b \(x\), c \(x\) and 1 more\./);
  });

  it('things the user did themselves stay quiet; other failures warn', () => {
    assert.equal(resultNotification(result({ ok: false, status: 'declined', message: 'You declined Jordan.' }), ctx), undefined);
    assert.equal(resultNotification(result({ ok: false, status: 'cancelled', message: 'You cancelled the transfer from Jordan.' }), ctx), undefined);
    const f = resultNotification(result({ ok: false, status: 'cancelled', message: 'Jordan cancelled.' }), ctx)!;
    assert.equal(f.severity, 'warning');
    assert.deepEqual(f.buttons, []);
    assert.ok(resultNotification(result({ ok: false, status: 'failed', message: 'The transfer from Jordan failed.' }), ctx));
  });

  it('sends: a native message only when the panel is not showing the inline result; self-cancel is silent', () => {
    const sent = result({ direction: 'send', message: 'Sent to Sam.' });
    assert.equal(resultNotification(sent, { ...ctx, panelVisible: true }), undefined);
    assert.equal(resultNotification(sent, ctx)!.message, 'Sent to Sam.');
    const declined = result({ direction: 'send', ok: false, status: 'declined', message: 'Sam declined.' });
    assert.equal(resultNotification(declined, ctx)!.severity, 'warning');
    assert.equal(resultNotification(result({ direction: 'send', ok: false, status: 'cancelled', message: 'Cancelled.' }), ctx), undefined);
  });

  it('first-run nudge and warnings', () => {
    assert.deepEqual(firstRunNotification(), { severity: 'info', message: 'Set your name to start sharing', buttons: ['Set Name'] });
    assert.deepEqual(warningNotification({ code: 'save-location', message: 'm' }).buttons, ['Open Settings']);
    assert.deepEqual(warningNotification({ code: 'key-file', message: 'm' }).buttons, []);
  });
});
