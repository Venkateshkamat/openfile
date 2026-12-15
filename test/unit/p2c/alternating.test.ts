// Alternating sends between two pinned peers never get a spurious `busy` (owner report: the third send of A->B, B->A, A->B).
import assert from 'node:assert/strict';
import path from 'node:path';
import { afterEach, describe, it } from 'mocha';
import { cleanup, introduce, makePeer, makeTmp, makeTree } from './helpers';

afterEach(cleanup);

describe('p2c: alternating sends between two pinned peers', function () {
  this.timeout(60_000);
  for (const gap of [0, 3000]) {
    it(`A->B, B->A, A->B all succeed (gap ${gap} ms)`, async () => {
      const a = await makePeer('Cur', { policy: { confirm: 'yes', prompt: 'accept' } });
      const b = await makePeer('Code', { policy: { confirm: 'yes', prompt: 'accept' } });
      await introduce(a, b);
      await introduce(b, a);
      const src = makeTmp('ofsrc');
      makeTree(src, { 'img.bin': Buffer.alloc(5_000_000, 3) });
      const f = [path.join(src, 'img.bin')];
      const r1 = await a.sendPaths('Code', f);
      await new Promise((r) => setTimeout(r, gap));
      const r2 = await b.sendPaths('Cur', f);
      await new Promise((r) => setTimeout(r, gap));
      const r3 = await a.sendPaths('Code', f);
      const r4 = await b.sendPaths('Cur', f);
      assert.equal(r1.result!.ok, true);
      assert.equal(r2.result!.ok, true);
      assert.equal(r3.result!.ok, true);
      assert.equal(r4.result!.ok, true);
    });
  }
});
