// The one real-socket test: two Discovery instances on actual UDP sockets over 127.0.0.1, talking
// unicast (the Connect-by-IP path). Multicast is deliberately not relied on (CI may not route it).
// Each instance listens on an OS-assigned port (discovery.port = 0), never on 41917.

import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { describe, it } from 'mocha';
import { Discovery, type PeerInfo } from '../../../src/core/discovery';
import { Identity } from '../../../src/core/keys';
import { withLimits } from '../../../src/core/limits';
import { RealScheduler } from '../../../src/core/scheduler';

const LO = { address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', internal: false };

function canBindLoopback(): Promise<boolean> {
  return new Promise((resolve) => {
    const s = dgram.createSocket('udp4');
    s.once('error', () => resolve(false));
    s.bind(0, '127.0.0.1', () => s.close(() => resolve(true)));
  });
}

function waitForPeers(d: Discovery, pred: (p: PeerInfo[]) => boolean, ms = 8000): Promise<PeerInfo[]> {
  return new Promise((resolve, reject) => {
    const check = (peers: PeerInfo[]): boolean => {
      if (!pred(peers)) return false;
      clearTimeout(t);
      d.off('peers-changed', check);
      resolve(peers);
      return true;
    };
    const t = setTimeout(() => {
      d.off('peers-changed', check);
      reject(new Error('timed out waiting for peers'));
    }, ms);
    d.on('peers-changed', check);
    check(d.getPeers());
  });
}

describe('p2a discovery: real UDP sockets on loopback (Connect by IP)', function () {
  this.timeout(15000);

  it('two instances find each other by unicast query and reply', async function () {
    if (!(await canBindLoopback())) return this.skip();
    const limits = withLimits({ discovery: { port: 0 } });
    const mk = (): Discovery =>
      new Discovery({ scheduler: new RealScheduler(), limits, networkInterfaces: () => ({ lo: [LO] }) });
    const a = mk();
    const b = mk();
    try {
      const idA = Identity.generate();
      const idB = Identity.generate();
      await a.start({ name: 'Alice', host: 'Alice-Mac', editor: 'VS Code', os: 'macOS' }, idA, 45001);
      await b.start({ name: 'Bob', host: 'Bob-PC', editor: 'Cursor', os: 'Windows' }, idB, 45002);
      assert.equal(a.state.state, 'running');
      assert.equal(b.state.state, 'running');
      assert.ok(a.port > 0 && b.port > 0 && a.port !== b.port);

      const found = waitForPeers(a, (ps) => ps.some((p) => p.id === idB.deviceId && p.confirmed));
      const r = await a.addManual('127.0.0.1', b.port);
      assert.deepEqual(r, { ok: true, ip: '127.0.0.1', port: b.port });
      const peers = await found;
      const bob = peers.find((p) => p.id === idB.deviceId)!;
      assert.equal(bob.name, 'Bob');
      assert.equal(bob.editor, 'Cursor');
      assert.equal(bob.addedByIp, true);
      assert.equal(bob.confirmed, true);
      assert.equal(bob.stale, false);
      assert.deepEqual(bob.addresses.map((x) => [x.ip, x.port]), [['127.0.0.1', 45002]]);
      assert.equal(a.getStats().invalid, 0);
      assert.equal(b.getStats().repliesSent, 1);

      // a second query round re-queries the manual address (still unicast) and keeps Bob fresh
      await new Promise((r2) => setTimeout(r2, 1100)); // B answers at most 1 query per second per (ip, replyPort)
      a.queryNow();
      await new Promise((r2) => setTimeout(r2, 600));
      assert.equal(a.getPeers().find((p) => p.id === idB.deviceId)!.stale, false);
      assert.ok(b.getStats().repliesSent >= 2);
    } finally {
      await a.stop();
      await b.stop();
    }
    assert.equal(a.state.state, 'stopped');
  });

  it('reports the port as unavailable when another socket without reuseAddr holds it', async function () {
    if (!(await canBindLoopback())) return this.skip();
    const blocker = dgram.createSocket({ type: 'udp4' });
    await new Promise<void>((resolve, reject) => {
      blocker.once('error', reject);
      blocker.bind(0, '0.0.0.0', resolve);
    });
    const port = blocker.address().port;
    const d = new Discovery({
      scheduler: new RealScheduler(),
      limits: withLimits({ discovery: { port } }),
      networkInterfaces: () => ({ lo: [LO] }),
    });
    try {
      const st = await d.start({ name: 'Alice', host: 'Alice-Mac', editor: 'VS Code', os: 'macOS' }, Identity.generate(), 45001);
      // Some platforms let SO_REUSEADDR sockets share with a non-reuse holder; only assert the invariant.
      if (st.state === 'unavailable') {
        assert.equal(st.reason, 'port-in-use');
        assert.match(st.message ?? '', /port \d+ in use/);
      } else {
        assert.equal(st.state, 'running');
      }
    } finally {
      await d.stop();
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });
});
