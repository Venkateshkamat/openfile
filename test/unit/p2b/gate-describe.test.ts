// The receiver logs WHY a request was answered busy; the gate describes its pending counts for that line.
import assert from 'node:assert/strict';
import { describe, it } from 'mocha';
import { RequestGate } from '../../../src/core/transfer/gate';
import { FakeScheduler } from '../../../src/core/scheduler';

describe('RequestGate.describe (busy diagnostics)', () => {
  it('counts pending requests in total, per device and per address against their limits', () => {
    const g = new RequestGate(new FakeScheduler());
    assert.equal(g.describe('dev1', '10.0.0.2'), 'pending: 0/5 total, 0/1 from this device, 0/2 from this address');
    assert.equal(g.tryReserve('r1', 'dev1', '10.0.0.2'), true);
    assert.equal(g.tryReserve('r2', 'dev2', '10.0.0.2'), true);
    assert.equal(g.tryReserve('r3', 'dev1', '10.0.0.3'), false, 'one pending request per device');
    assert.equal(g.describe('dev1', '10.0.0.2'), 'pending: 2/5 total, 1/1 from this device, 2/2 from this address');
    g.release('r1');
    assert.equal(g.describe('dev1', '10.0.0.2'), 'pending: 1/5 total, 0/1 from this device, 1/2 from this address');
  });
});
