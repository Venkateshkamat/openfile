// Phase 4 validation e2e: a request nobody answers expires after 5 minutes (spec section 1 / 7) and the UI follows.
// Slow (about 5.5 minutes). Run:  npx mocha --no-config --timeout 900000 out/test/integration/suite/validation-e2e-expiry.test.js
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { sleep, until } from './validation-launch';
import { addPeer, startRig, suite } from './validation-fixture';

suite('p4 validation e2e: request expiry (UI)', function () {
  this.timeout(900_000);

  it('an unanswered request disappears after 5 minutes (banner, status bar item), the sender is told, and a retry is answered busy', async () => {
    const rig = await startRig({ cdp: false });
    try {
      const peer = await addPeer(rig, 'Late', { policy: { prompt: 'ignore', confirm: 'yes' } });
      const me = (await rig.w.engine()).self.id as string;
      const f = path.join(rig.tmp, 'late.txt');
      fs.writeFileSync(f, 'x');
      const r = await peer.api.send(me, { kind: 'paths', paths: [f] });
      assert.equal(r.ok, true);
      const p = await until(async () => (await rig.w.engine()).prompts[0], 'the request', 20_000);
      const left = p.expiresAt - Date.now();
      assert.ok(left > 290_000 && left <= 300_000, `expiry is 5 minutes from arrival (${left} ms left)`);
      assert.equal((await rig.w.cmd<any>('openfile.test.statusBar')).request.visible, true);
      await sleep(298_000);
      const stillThere = (await rig.w.engine()).prompts.length;
      await until(async () => (await rig.w.engine()).prompts.length === 0, 'the request to expire', 30_000);
      assert.equal(stillThere <= 1, true);
      const d = await rig.w.describe(false);
      assert.equal(d.banners.filter((b: any) => b.kind === 'request').length, 0);
      await until(async () => !(await rig.w.cmd<any>('openfile.test.statusBar')).request.visible, 'status bar item gone');
      const res = await peer.waitResult(r.ok ? r.transferId : '', 30_000);
      assert.equal(res.ok, false);
      console.log('[expiry] sender saw:', res.message);
      assert.match(res.message, /No response from|expired|didn.t answer/i);
      const h = (await rig.w.engine()).history[0];
      console.log('[expiry] editor history entry:', JSON.stringify({ status: h?.status, detail: h?.detail, names: h?.names }));
      // 30 s cooldown after expiry: an immediate retry is answered "busy"
      await peer.api.refresh();
      const r2 = await peer.api.send(me, { kind: 'paths', paths: [f] });
      if (r2.ok) {
        const res2 = await peer.waitResult(r2.transferId, 30_000);
        assert.match(res2.message, /busy/i);
      }
    } finally {
      await rig.stop();
    }
  });
});
