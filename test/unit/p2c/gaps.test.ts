// Former gap: the receiving side could not cancel an ACCEPTED, in-progress transfer. TransferServer.cancel()
// (committed in 89991be) closed it, and the engine now wires cancelTransfer() for receives to it.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'mocha';
import type { RawEntry } from '../../../src/core/paths';
import type { PullFn } from '../../../src/core/transfer';
import { TransferServer } from '../../../src/core/transfer';
import { cleanup, introduce, isResult, makePeer, makeTmp, makeTree, readTree, type ResultNotice } from './helpers';

afterEach(cleanup);

describe('p2c receiver-side cancel (TransferServer.cancel wired to cancelTransfer)', function () {
  this.timeout(30_000);

  it('TransferServer exposes cancel(requestId)', () => {
    assert.equal(typeof TransferServer.prototype.cancel, 'function');
  });

  function gated(size: number): { items: RawEntry[]; pull: PullFn; release(): void; started: Promise<void> } {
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
  }

  it('cancelling an accepted, receiving transfer: the sender sees "cancelled by the other side", the temp dir is gone, history says cancelled', async () => {
    const a = await makePeer('Alice', { policy: { confirm: 'yes' } });
    const b = await makePeer('Bob', { policy: { prompt: 'accept' } });
    await introduce(a, b);
    const g = gated(3 * 1024 * 1024);
    const s = await a.api.send(a.findPeer('Bob')!.id, { kind: 'pulled', items: g.items, pull: g.pull });
    assert.ok(s.ok);
    await g.started;
    const rx = await b.waitFor((x) => x.transfers.find((t) => t.state === 'receiving'), 'receiving');
    assert.deepEqual(await b.api.cancelTransfer(rx.id), { ok: true });
    const res = await a.waitResult(s.transferId);
    assert.equal(res.ok, false);
    assert.equal(res.status, 'cancelled-by-peer');
    assert.equal(res.message, 'Bob cancelled.');
    const rr = await b.waitNotice<ResultNotice>((n) => isResult(n) && n.direction === 'receive');
    assert.equal(rr.status, 'cancelled');
    assert.equal(rr.message, 'You cancelled the transfer from Alice.');
    g.release();
    await b.waitFor((x) => x.transfers.length === 0, 'receiver idle');
    assert.deepEqual(Object.keys(readTree(b.settings.saveLocation)), []);
    const left = fs.readdirSync(b.settings.saveLocation).filter((n) => n.startsWith('.openfile-'));
    assert.deepEqual(left, []);
    const h = b.snapshot().history[0]!;
    assert.equal(h.status, 'cancelled', 'our user did it: it is recorded');
    // a second cancel is "not found", never an error
    const again = await b.api.cancelTransfer(rx.id);
    assert.equal(again.ok, false);
  });

  it('cancelling a request that is still waiting for an answer is a decline (cooldown, recorded)', async () => {
    const a = await makePeer('Alice', { policy: { confirm: 'yes' } });
    const b = await makePeer('Bob', { policy: { prompt: 'ignore' } });
    await introduce(a, b);
    const d = makeTmp('ofsrc');
    makeTree(d, { 'f.txt': 'x' });
    const s = await a.api.send(a.findPeer('Bob')!.id, { kind: 'paths', paths: [path.join(d, 'f.txt')] });
    assert.ok(s.ok);
    const p = await b.waitFor((x) => x.prompts[0], 'prompt');
    assert.deepEqual(await b.api.cancelTransfer(p.id), { ok: true });
    const res = await a.waitResult(s.transferId);
    assert.equal(res.status, 'declined');
    await b.waitFor((x) => x.prompts.length === 0, 'prompt gone');
    await b.waitFor((x) => x.history.length === 1, 'history');
    assert.equal(b.snapshot().history[0]!.status, 'declined');
  });

  it('cancelling the "X is connecting" banner (the sender is still verifying) closes it', async () => {
    const a = await makePeer('Alice', { policy: { confirm: 'ignore' } });
    const b = await makePeer('Bob', { policy: { prompt: 'ignore' } });
    await introduce(a, b);
    const d = makeTmp('ofsrc');
    makeTree(d, { 'f.txt': 'x' });
    const s = await a.api.send(a.findPeer('Bob')!.id, { kind: 'paths', paths: [path.join(d, 'f.txt')] });
    assert.ok(s.ok);
    const banner = await b.waitFor((x) => x.connecting[0], 'connecting banner');
    assert.deepEqual(await b.api.cancelTransfer(banner.id), { ok: true });
    const res = await a.waitResult(s.transferId);
    assert.equal(res.status, 'cancelled-by-peer');
    await b.waitFor((x) => x.connecting.length === 0, 'banner gone');
  });
});
