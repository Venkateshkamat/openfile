import assert from 'node:assert/strict';
import { describe, it } from 'mocha';
import { REQUEST_TEXT, progressItem, requestItemVisible } from '../../../src/host/status-logic';
import { WINDOW, prompt, snap, transfer } from './fixtures';

describe('p4 status bar logic', () => {
  it('the request item shows while any request is pending, in every window', () => {
    assert.equal(REQUEST_TEXT, '$(bell) OpenFile request');
    assert.equal(requestItemVisible(snap()), false);
    assert.equal(requestItemVisible(snap({ prompts: [prompt()] })), true);
  });

  it('the progress item exists only during this window\'s transfers', () => {
    assert.equal(progressItem(snap(), new Map(), WINDOW).visible, false);
    assert.equal(progressItem(snap({ transfers: [transfer({ windowId: 'other'.padEnd(32, 'x') })] }), new Map(), WINDOW).visible, false);
    assert.equal(progressItem(snap({ transfers: [transfer({ state: 'waiting' })] }), new Map(), WINDOW).visible, false, 'not while waiting for accept');
    assert.equal(progressItem(snap({ transfers: [transfer({ state: 'confirm' })] }), new Map(), WINDOW).visible, false);
  });

  it('upload icon for sends, download icon for receives, NN% from live progress', () => {
    const up = progressItem(snap({ transfers: [transfer({ bytes: 0, totalBytes: 100 })] }), new Map([['t1', { bytes: 62, totalBytes: 100 }]]), WINDOW);
    assert.equal(up.text, '$(cloud-upload) 62%');
    assert.equal(up.percent, 62);
    const down = progressItem(snap({ transfers: [transfer({ direction: 'receive', state: 'receiving', totalBytes: 100, bytes: 5 })] }), new Map(), WINDOW);
    assert.equal(down.text, '$(cloud-download) 5%');
    assert.match(down.tooltip, /Receiving from Priya: 5 B of 100 B/);
  });

  it('several transfers are summed', () => {
    const s = snap({ transfers: [transfer({ id: 'a', totalBytes: 100, bytes: 100 }), transfer({ id: 'b', totalBytes: 100, bytes: 0 })] });
    const r = progressItem(s, new Map(), WINDOW);
    assert.equal(r.text, '$(cloud-upload) 50%');
    assert.match(r.tooltip, /2 people/);
  });

  it('text only changes when the integer percent changes (so the item is rarely touched)', () => {
    const s = snap({ transfers: [transfer({ totalBytes: 1_000_000 })] });
    const t = (bytes: number): string => progressItem(s, new Map([['t1', { bytes, totalBytes: 1_000_000 }]]), WINDOW).text;
    assert.equal(t(10_000), t(10_999));
    assert.notEqual(t(10_000), t(20_000));
  });
});
