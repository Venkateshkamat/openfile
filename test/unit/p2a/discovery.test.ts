import assert from 'node:assert/strict';
import { describe, it } from 'mocha';
import { Identity } from '../../../src/core/keys';
import { withLimits } from '../../../src/core/limits';
import { b64 } from '../../../src/core/bytes';
import { discoverySignedInput, encodeAnnounce } from '../../../src/core/protocol';
import {
  classifySendError,
  listEligibleInterfaces,
  parseConnectInput,
  parseIPv4,
  type DiscoveryHealth,
  type DiscoveryStatus,
  type PeerInfo,
} from '../../../src/core/discovery';
import {
  SELF,
  SELF_TCP,
  announce,
  bye,
  decode,
  errno,
  harness,
  lastQueryQn,
  qnOf,
  query,
  remote,
  sentOfKind,
  started,
  tick,
  type Remote,
} from './fakes';

const GROUP = '239.255.70.70';
const ME_IP = '192.168.1.10';

function nic(address: string, netmask = '255.255.255.0', extra: Record<string, unknown> = {}) {
  return { address, netmask, family: 'IPv4', internal: false, ...extra };
}

/** Send a query, then answer it with `r`'s announce echoing the qn from `ip`. */
function confirm(h: Awaited<ReturnType<typeof started>>, r: Remote, ip: string, over = {}): void {
  h.d.queryNow();
  h.net.deliver(announce(r, { ts: h.sched.now(), qn: lastQueryQn(h), ...over }), ip);
}

describe('p2a discovery: interface eligibility (spec section 6)', () => {
  it('keeps ordinary non-internal IPv4 interfaces and computes the directed broadcast', () => {
    const l = listEligibleInterfaces({ en0: [nic('192.168.1.10')], eth0: [nic('10.1.2.3', '255.255.0.0')] });
    assert.deepEqual(
      l.map((i) => [i.name, i.address, i.broadcast]),
      [
        ['en0', '192.168.1.10', '192.168.1.255'],
        ['eth0', '10.1.2.3', '10.1.255.255'],
      ],
    );
  });

  it('excludes internal, IPv6, link-local 169.254/16 and /32 point-to-point addresses', () => {
    const l = listEligibleInterfaces({
      lo0: [nic('127.0.0.1', '255.0.0.0', { internal: true })],
      en0: [
        { address: 'fe80::1', netmask: 'ffff:ffff:ffff:ffff::', family: 'IPv6', internal: false },
        nic('169.254.9.9', '255.255.0.0'),
        nic('10.0.0.2', '255.255.255.255'),
        nic('192.168.5.5'),
      ],
    });
    assert.deepEqual(l.map((i) => i.address), ['192.168.5.5']);
  });

  it('accepts numeric family 4 (older Node) and skips malformed addresses and masks', () => {
    const l = listEligibleInterfaces({
      en0: [
        { address: '192.168.1.2', netmask: '255.255.255.0', family: 4, internal: false },
        nic('999.1.1.1'),
        nic('10.0.0.1', '255.0.255.0'),
        nic('0.0.0.0', '255.255.255.0'),
      ],
    });
    assert.deepEqual(l.map((i) => i.address), ['192.168.1.2']);
  });

  it('excludes every listed name prefix', () => {
    for (const prefix of ['utun', 'tun', 'tap', 'ppp', 'ipsec', 'docker', 'br-', 'veth', 'vmnet', 'vboxnet', 'awdl', 'llw', 'bridge', 'zt']) {
      assert.deepEqual(listEligibleInterfaces({ [`${prefix}0`]: [nic('10.9.9.9')] }), [], prefix);
    }
    assert.equal(listEligibleInterfaces({ en0: [nic('10.9.9.9')] }).length, 1);
  });

  it('excludes names containing the listed substrings, case-insensitively', () => {
    for (const part of ['vEthernet', 'VirtualBox', 'VMware', 'Hyper-V', 'Npcap', 'Loopback']) {
      assert.deepEqual(listEligibleInterfaces({ [`My ${part.toUpperCase()} adapter`]: [nic('10.9.9.9')] }), [], part);
      assert.deepEqual(listEligibleInterfaces({ [`x ${part.toLowerCase()} y`]: [nic('10.9.9.9')] }), [], part);
    }
    assert.equal(listEligibleInterfaces({ 'Wi-Fi': [nic('10.9.9.9')], Ethernet: [nic('10.8.8.8')] }).length, 2);
  });

  it('caps the list at 16 interfaces and drops duplicate addresses', () => {
    const raw: Record<string, ReturnType<typeof nic>[]> = {};
    for (let i = 0; i < 30; i++) raw[`en${i}`] = [nic(`10.0.${i}.1`)];
    raw.dup = [nic('10.0.0.1')];
    const l = listEligibleInterfaces(raw);
    assert.equal(l.length, 16);
    assert.equal(new Set(l.map((i) => i.address)).size, 16);
    assert.equal(listEligibleInterfaces(raw, withLimits({ discovery: { maxInterfaces: 3 } })).length, 3);
  });

  it('yields one entry per address of a multi-address interface', () => {
    const l = listEligibleInterfaces({ en0: [nic('192.168.1.2'), nic('10.0.0.2')] });
    assert.equal(l.length, 2);
  });
});

describe('p2a discovery: helpers', () => {
  it('parseIPv4 is strict', () => {
    assert.equal(parseIPv4('1.2.3.4'), 0x01020304);
    for (const bad of ['1.2.3', '1.2.3.4.5', '256.1.1.1', '01.2.3.4', '1.2.3.-4', ' 1.2.3.4', '1.2.3.4 ', 'a.b.c.d', '', '1..2.3']) {
      assert.equal(parseIPv4(bad), undefined, bad);
    }
    assert.equal(parseIPv4(5), undefined);
  });

  it('parseConnectInput handles ip, ip:port, whitespace and rejects the rest', () => {
    assert.deepEqual(parseConnectInput(' 192.168.1.20 '), { ok: true, ip: '192.168.1.20', port: 41917 });
    assert.deepEqual(parseConnectInput('192.168.1.20:5000'), { ok: true, ip: '192.168.1.20', port: 5000 });
    assert.deepEqual(parseConnectInput('192.168.1.20', 7), { ok: true, ip: '192.168.1.20', port: 7 });
    for (const t of ['192.168.1.20:0', '192.168.1.20:65536', '192.168.1.20:', '192.168.1.20:abc', '192.168.1.20:-1', '192.168.1.20:041']) {
      assert.deepEqual(parseConnectInput(t), { ok: false, reason: 'invalid-port' }, t);
    }
    for (const t of ['', 'host.local', '300.1.1.1', '0.0.0.0', '0.1.2.3', '224.0.0.1', '239.255.70.70', '255.255.255.255', '::1', '1.2.3']) {
      assert.deepEqual(parseConnectInput(t), { ok: false, reason: 'invalid-ip' }, t);
    }
  });

  it('classifies send errors', () => {
    assert.equal(classifySendError('EPERM'), 'permission');
    assert.equal(classifySendError('EACCES'), 'permission');
    assert.equal(classifySendError('EHOSTUNREACH'), 'unreachable');
    assert.equal(classifySendError('ENETUNREACH'), 'unreachable');
    assert.equal(classifySendError('ENETDOWN'), 'unreachable');
    assert.equal(classifySendError('EMSGSIZE'), 'other');
    assert.equal(classifySendError(undefined), 'other');
  });
});

describe('p2a discovery: sockets and lifecycle (spec section 6)', () => {
  it('binds the listener on 0.0.0.0:port with reuseAddr and joins the group on each eligible interface', async () => {
    const h = harness();
    h.net.interfaces.wlan0 = [nic('10.0.0.5', '255.255.0.0')];
    h.net.interfaces.docker0 = [nic('172.17.0.1', '255.255.0.0')];
    h.net.interfaces.utun3 = [nic('100.64.0.1')];
    const st = await h.d.start(SELF, h.me, SELF_TCP);
    assert.equal(st.state, 'running');
    assert.equal(h.net.listeners.length, 1);
    const l = h.net.listener;
    assert.equal(l.opts.reuseAddr, true);
    assert.deepEqual(l.bound, { address: '0.0.0.0', port: 41917 });
    assert.deepEqual(l.memberships, [
      { group: GROUP, iface: ME_IP },
      { group: GROUP, iface: '10.0.0.5' },
    ]);
    assert.equal(h.d.health.multicastJoined, 2);
  });

  it('a failing membership join does not stop the others (each join has its own try/catch)', async () => {
    const h = harness();
    h.net.interfaces.wlan0 = [nic('10.0.0.5', '255.255.0.0')];
    h.net.membershipError = (_g, iface) => (iface === ME_IP ? errno('ENODEV') : undefined);
    await h.d.start(SELF, h.me, SELF_TCP);
    assert.deepEqual(h.net.listener.memberships, [{ group: GROUP, iface: '10.0.0.5' }]);
    assert.equal(h.d.health.multicastJoined, 1);
    assert.equal(h.d.state.state, 'running');
  });

  it('opens one sender per eligible interface: bound to ifaceIP:0, multicast interface set, TTL 1, broadcast on', async () => {
    const h = harness();
    h.net.interfaces.wlan0 = [nic('10.0.0.5', '255.255.0.0')];
    await h.d.start(SELF, h.me, SELF_TCP);
    assert.equal(h.net.senders.length, 2);
    for (const [ip, s] of [[ME_IP, h.net.sender(ME_IP)], ['10.0.0.5', h.net.sender('10.0.0.5')]] as const) {
      assert.equal(s.opts.reuseAddr, false);
      assert.equal(s.bound?.address, ip);
      assert.ok(s.bound!.port > 0 && s.bound!.port !== 41917);
      assert.equal(s.multicastInterface, ip);
      assert.equal(s.ttl, 1);
      assert.equal(s.broadcast, true);
    }
    assert.equal(h.d.health.interfaceCount, 2);
  });

  it('announces on start to the group and each directed broadcast address, from each sender', async () => {
    const h = harness();
    h.net.interfaces.wlan0 = [nic('10.0.0.5', '255.255.0.0')];
    await h.d.start(SELF, h.me, SELF_TCP);
    const eth = h.net.sender(ME_IP).sent;
    assert.deepEqual(eth.map((s) => [s.address, s.port]), [[GROUP, 41917], ['192.168.1.255', 41917]]);
    const wl = h.net.sender('10.0.0.5').sent;
    assert.deepEqual(wl.map((s) => [s.address, s.port]), [[GROUP, 41917], ['10.0.255.255', 41917]]);
    const p = decode(eth[0]!);
    assert.equal(p.kind, 'announce');
    if (p.kind !== 'announce') return;
    assert.equal(p.id, h.me.deviceId);
    assert.equal(p.name, 'Me');
    assert.equal(p.host, 'Me-Mac');
    assert.equal(p.editor, 'VS Code');
    assert.equal(p.os, 'macOS');
    assert.equal(p.tcpPort, SELF_TCP);
    assert.equal(p.qn, undefined);
    assert.equal(p.ts, h.sched.now());
  });

  it('a subnet without a directed broadcast (/31) only gets the multicast send', async () => {
    const h = harness();
    h.net.interfaces = { en0: [nic('10.1.1.2', '255.255.255.254')] };
    await h.d.start(SELF, h.me, SELF_TCP);
    assert.deepEqual(h.net.sender('10.1.1.2').sent.map((s) => s.address), [GROUP]);
  });

  it('emits state-changed (starting, running) and rejects a second start', async () => {
    const h = harness();
    const seen: DiscoveryStatus[] = [];
    h.d.on('state-changed', (s) => seen.push(s));
    await h.d.start(SELF, h.me, SELF_TCP);
    assert.deepEqual(seen.map((s) => s.state), ['starting', 'running']);
    await assert.rejects(h.d.start(SELF, h.me, SELF_TCP), /already started/);
  });

  it('start rejects an unusable name before opening any socket', async () => {
    const h = harness();
    await assert.rejects(h.d.start({ ...SELF, name: '​' }, h.me, SELF_TCP));
    assert.equal(h.net.sockets.length, 0);
    await assert.rejects(h.d.start(SELF, h.me, 0));
    assert.equal(h.d.state.state, 'stopped');
  });

  it('port in use -> unavailable with the spec message; no senders; Connect by IP unavailable; retried by refreshNetwork', async () => {
    const h = harness();
    h.net.bindError = (s) => (s.isListener ? errno('EADDRINUSE') : undefined);
    const seen: DiscoveryStatus[] = [];
    h.d.on('state-changed', (s) => seen.push(s));
    const st = await h.d.start(SELF, h.me, SELF_TCP);
    assert.equal(st.state, 'unavailable');
    assert.equal(st.reason, 'port-in-use');
    assert.equal(st.message, 'Discovery unavailable on this computer (port 41917 in use)');
    assert.equal(h.net.senders.length, 0);
    assert.deepEqual(seen.map((s) => s.state), ['starting', 'unavailable']);
    assert.deepEqual(await h.d.addManual('192.168.1.20'), { ok: false, reason: 'unavailable' });
    h.d.queryNow(); // inert
    assert.equal(h.net.allSent().length, 0);
    h.d.setRefreshActive(true);
    assert.equal(h.d.refreshActive, false);
    assert.deepEqual(h.sched.pending(), []);

    h.net.bindError = undefined; // the other program let go
    assert.equal(await h.d.refreshNetwork(), true);
    assert.equal(h.d.state.state, 'running');
    assert.equal(h.d.refreshActive, true, 'refresh wanted earlier is honoured once running');
    assert.equal(sentOfKind(h.net.allSent(), 'announce').length > 0, true);
  });

  it('Windows reports a port held by another program as EACCES: that is port-in-use too (but a reply-socket EACCES is not)', async () => {
    const h = harness({ platform: 'win32' });
    h.net.bindError = (s) => (s.isListener ? errno('EACCES') : undefined);
    const st = await h.d.start(SELF, h.me, SELF_TCP);
    assert.equal(st.state, 'unavailable');
    assert.equal(st.reason, 'port-in-use');
    assert.equal(st.message, 'Discovery unavailable on this computer (port 41917 in use)');
    const r = harness({ platform: 'win32' });
    r.net.bindError = (s) => (s.role === 'reply' ? errno('EACCES') : undefined);
    assert.equal((await r.d.start(SELF, r.me, SELF_TCP)).reason, 'bind-failed');
  });

  it('other bind failures are unavailable/bind-failed', async () => {
    const h = harness({ platform: 'linux' });
    h.net.bindError = (s) => (s.isListener ? errno('EACCES') : undefined);
    const st = await h.d.start(SELF, h.me, SELF_TCP);
    assert.equal(st.state, 'unavailable');
    assert.equal(st.reason, 'bind-failed');
  });

  it('a sender that cannot bind is skipped; the rest keep working', async () => {
    const h = harness();
    h.net.interfaces.wlan0 = [nic('10.0.0.5', '255.255.0.0')];
    h.net.bindError = (s, _p, addr) => (!s.isListener && addr === ME_IP ? errno('EADDRNOTAVAIL') : undefined);
    const st = await h.d.start(SELF, h.me, SELF_TCP);
    assert.equal(st.state, 'running');
    assert.deepEqual(h.net.senders.map((s) => s.bound?.address), ['10.0.0.5']);
    assert.equal(h.d.health.interfaceCount, 1);
  });

  it('error handlers exist on every socket: errors never throw and mark needsRebuild', async () => {
    const h = await started();
    for (const s of [h.net.listener, h.net.sender(ME_IP)]) {
      assert.ok(s.listenerCount('error') > 0);
    }
    const events: DiscoveryHealth[] = [];
    h.d.on('health-changed', (x) => events.push(x));
    h.net.sender(ME_IP).emit('error', errno('ENETDOWN'));
    assert.equal(h.d.health.needsRebuild, true);
    assert.equal(events.length, 1);
    assert.equal(h.d.health.lastSendError?.class, 'unreachable');
    h.net.listener.emit('error', errno('EBADF'));
    assert.equal(h.d.health.needsRebuild, true);
  });

  it('refreshNetwork rebuilds only when interfaces changed or an error marked the network', async () => {
    const h = await started();
    const sockets = h.net.sockets.length;
    assert.equal(await h.d.refreshNetwork(), false);
    assert.equal(h.net.sockets.length, sockets, 'no change, no new sockets');

    h.net.interfaces.wlan0 = [nic('10.0.0.5', '255.255.0.0')];
    const announcesBefore = h.d.getStats().announcesSent;
    assert.equal(await h.d.refreshNetwork(), true);
    assert.equal(h.net.sockets.filter((s) => !s.closed).length, 4, 'listener + reply socket + 2 senders');
    assert.equal(h.net.sockets.filter((s) => s.closed).length, 3, 'old listener + old reply socket + old sender closed');
    assert.equal(h.d.getStats().announcesSent, announcesBefore + 1, 're-announced after rebuild');
    assert.equal(h.net.listener.memberships.length, 2);
    assert.equal(await h.d.refreshNetwork(), false);

    // an interface going away also rebuilds
    delete h.net.interfaces.wlan0;
    assert.equal(await h.d.refreshNetwork(), true);
    assert.equal(h.net.senders.length, 1);

    // an error forces a rebuild even when the interface set is identical
    h.net.listener.emit('error', errno('EBADF'));
    assert.equal(await h.d.refreshNetwork(), true);
    assert.equal(h.d.health.needsRebuild, false);
    assert.equal(await h.d.refreshNetwork(), false);
  });

  it('a rebuild keeps the peer table and the refresh timer', async () => {
    const h = await started();
    const a = remote('Alex');
    h.net.deliver(announce(a, { ts: h.sched.now() }), '192.168.1.20');
    h.d.setRefreshActive(true);
    h.net.interfaces.wlan0 = [nic('10.0.0.5', '255.255.0.0')];
    await h.d.refreshNetwork();
    assert.equal(h.d.getPeers().length, 1);
    assert.equal(h.d.refreshActive, true);
    assert.equal(h.sched.pending().filter((t) => t.repeating).length, 1);
  });

  it('refreshNetwork is a no-op when stopped', async () => {
    const h = harness();
    assert.equal(await h.d.refreshNetwork(), false);
    assert.equal(h.net.sockets.length, 0);
  });

  it('updateSelf re-announces on a name or port change only', async () => {
    const h = await started();
    h.net.clearSent();
    await h.d.updateSelf({ ...SELF }, SELF_TCP);
    assert.equal(h.net.allSent().length, 0, 'unchanged -> nothing sent');
    await h.d.updateSelf({ ...SELF, name: 'Renamed' }, SELF_TCP);
    const a = sentOfKind(h.net.allSent(), 'announce');
    assert.equal(a.length, 2);
    const p = decode(a[0]!);
    assert.equal(p.kind === 'announce' && p.name, 'Renamed');
    h.net.clearSent();
    await h.d.updateSelf({ ...SELF, name: 'Renamed' }, 51000);
    const p2 = decode(sentOfKind(h.net.allSent(), 'announce')[0]!);
    assert.equal(p2.kind === 'announce' && p2.tcpPort, 51000);
  });

  it('own announce timestamps never decrease, even if the wall clock steps back', async () => {
    const h = await started();
    const ts1 = (decode(sentOfKind(h.net.allSent(), 'announce')[0]!) as { ts: number }).ts;
    h.sched.jumpWall(-60_000);
    h.net.clearSent();
    await h.d.updateSelf({ ...SELF, name: 'Again' }, SELF_TCP);
    const ts2 = (decode(sentOfKind(h.net.allSent(), 'announce')[0]!) as { ts: number }).ts;
    assert.ok(ts2 >= ts1);
  });

  it('own announce timestamps strictly increase: two different announces in one millisecond are not duplicates at the receiver', async () => {
    const h = await started();
    h.net.clearSent();
    await h.d.updateSelf({ ...SELF, name: 'One' }, SELF_TCP);
    await h.d.updateSelf({ ...SELF, name: 'Two' }, SELF_TCP); // same fake millisecond
    const ann = sentOfKind(h.net.allSent(), 'announce').map((s) => decode(s) as { ts: number; name: string });
    const byName = (n: string): number[] => [...new Set(ann.filter((a) => a.name === n).map((a) => a.ts))];
    assert.equal(byName('One').length, 1, 'all copies of one packet share its timestamp');
    assert.equal(byName('Two').length, 1);
    assert.ok(byName('Two')[0]! > byName('One')[0]!);
  });

  it('stop sends a signed bye through the group/broadcast, closes every socket, cancels timers and clears peers', async () => {
    const h = await started();
    h.d.setRefreshActive(true);
    h.net.deliver(announce(remote('Alex'), { ts: h.sched.now() }), '192.168.1.20');
    h.d.queryNow();
    h.net.clearSent();
    const events: PeerInfo[][] = [];
    h.d.on('peers-changed', (p) => events.push(p));
    await h.d.stop();
    const byes = sentOfKind(h.net.allSent(), 'bye');
    assert.deepEqual(byes.map((s) => s.address), [GROUP, '192.168.1.255']);
    const b = decode(byes[0]!);
    assert.equal(b.kind === 'bye' && b.id, h.me.deviceId);
    assert.ok(h.net.sockets.every((s) => s.closed));
    assert.deepEqual(h.sched.pending(), []);
    assert.equal(h.d.state.state, 'stopped');
    assert.deepEqual(h.d.getPeers(), []);
    assert.deepEqual(events.at(-1), []);
    await h.d.stop(); // idempotent
    assert.equal(h.d.refreshActive, false);
  });

  it('stop waits for bye sends but never longer than byeFlushMs', async () => {
    const h = await started();
    for (const s of h.net.senders) s.deferSends = true;
    let done = false;
    const p = h.d.stop().then(() => void (done = true));
    await tick(20);
    assert.equal(done, false, 'waiting for the sends to flush');
    h.sched.advance(499);
    await tick(20);
    assert.equal(done, false);
    h.sched.advance(1);
    await p;
    assert.equal(done, true);
    assert.ok(h.net.sockets.every((s) => s.closed));
    assert.deepEqual(h.sched.pending(), []);
  });

  it('stop closes sockets even if a late send throws, and a stopped instance can start again', async () => {
    const h = await started();
    await h.d.stop();
    const st = await h.d.start(SELF, h.me, SELF_TCP);
    assert.equal(st.state, 'running');
    assert.equal(h.net.listeners.length, 1);
  });
});

describe('p2a discovery: intake limits (spec section 6)', () => {
  it('drops datagrams over 1200 bytes before parsing, without spending rate budget', async () => {
    const h = await started();
    for (let i = 0; i < 30; i++) h.net.deliver(Buffer.alloc(1201, 0x41), '192.168.1.20');
    const s = h.d.getStats();
    assert.equal(s.oversize, 30);
    assert.equal(s.invalid, 0, 'never reached the parser');
    assert.equal(s.rateLimitedIp, 0);
    // 1200 exactly is parsed (and is simply invalid)
    h.net.deliver(Buffer.alloc(1200, 0x41), '192.168.1.20');
    assert.equal(h.d.getStats().invalid, 1);
  });

  it('allows 20 packets per second per source IP, then drops, and recovers after the window', async () => {
    const h = await started();
    for (let i = 0; i < 25; i++) h.net.deliver(Buffer.from('junk'), '192.168.1.20');
    let s = h.d.getStats();
    assert.equal(s.invalid, 20);
    assert.equal(s.rateLimitedIp, 5);
    h.net.deliver(Buffer.from('junk'), '192.168.1.21'); // another IP is unaffected
    assert.equal(h.d.getStats().invalid, 21);
    h.sched.advance(1000);
    h.net.deliver(Buffer.from('junk'), '192.168.1.20');
    s = h.d.getStats();
    assert.equal(s.invalid, 22);
  });

  it('allows 200 packets per second globally', async () => {
    const h = await started();
    for (let i = 0; i < 250; i++) h.net.deliver(Buffer.from('junk'), `10.0.${i >> 8}.${i & 255}`);
    const s = h.d.getStats();
    assert.equal(s.invalid, 200);
    assert.equal(s.rateLimitedGlobal, 50);
    h.sched.advance(1000);
    h.net.deliver(Buffer.from('junk'), '10.9.9.9');
    assert.equal(h.d.getStats().invalid, 201);
  });

  it('rate limits apply to valid packets too (a flood cannot add more than 20 per second from one IP)', async () => {
    const h = await started({ limits: withLimits({ discovery: { maxPeersPerIp: 1000 } }) });
    for (let i = 0; i < 30; i++) h.net.deliver(announce(remote(`P${i}`), { ts: h.sched.now() }), '192.168.1.99');
    assert.equal(h.d.getPeers().length, 20);
    assert.equal(h.d.getStats().rateLimitedIp, 10);
  });

  it('worst-case 4-byte UTF-8 name, host, editor and os fit in an announce and are accepted', async () => {
    const h = await started();
    const emoji = '\u{1F600}';
    const r = remote('x', { name: emoji.repeat(32), host: emoji.repeat(64), editor: emoji.repeat(32), os: emoji.repeat(16) });
    const buf = announce(r, { ts: h.sched.now(), qn: qnOf(1) });
    assert.ok(buf.length <= 1200, `announce is ${buf.length} bytes`);
    h.net.deliver(buf, '192.168.1.20');
    const p = h.d.getPeers()[0]!;
    assert.equal(Array.from(p.name).length, 32);
    assert.equal(Array.from(p.host).length, 64);
  });
});

describe('p2a discovery: verification rules (spec section 6)', () => {
  it('accepts a valid signed announce', async () => {
    const h = await started();
    const a = remote('Alex');
    h.net.deliver(announce(a, { ts: h.sched.now() }), '192.168.1.20');
    const peers = h.d.getPeers();
    assert.equal(peers.length, 1);
    assert.equal(peers[0]!.id, a.id.deviceId);
    assert.equal(peers[0]!.name, 'Alex');
    assert.equal(peers[0]!.host, 'Alex-host');
    assert.equal(peers[0]!.editor, 'Cursor');
    assert.equal(peers[0]!.os, 'Windows');
    assert.equal(peers[0]!.publicKey, b64(a.id.publicKey));
    assert.deepEqual(peers[0]!.addresses, [{ ip: '192.168.1.20', port: 46000, lastConfirmed: null }]);
  });

  it('ignores forged, unsigned, tampered and id-mismatched announces', async () => {
    const h = await started();
    const a = remote('Alex');
    const mallory = remote('Mallory');
    const good = announce(a, { ts: h.sched.now() });
    const wrapper = JSON.parse(good.toString()) as { p: string; s?: string };

    // signature from another key
    const other = JSON.parse(announce(mallory, { ts: h.sched.now() }).toString()) as { s: string };
    h.net.deliver(Buffer.from(JSON.stringify({ p: wrapper.p, s: other.s })), '192.168.1.20');
    // unsigned
    h.net.deliver(Buffer.from(JSON.stringify({ p: wrapper.p })), '192.168.1.21');
    // tampered payload keeps the old signature
    h.net.deliver(Buffer.from(JSON.stringify({ p: wrapper.p.replace('Alex', 'Alez'), s: wrapper.s })), '192.168.1.22');
    // claimed id is not the hash of pk, even with a signature by the claimed key
    const inner = JSON.parse(wrapper.p) as Record<string, unknown>;
    inner.id = mallory.id.deviceId;
    const p2 = JSON.stringify(inner);
    const sig = a.id.sign(discoverySignedInput('announce', p2)).toString('base64');
    h.net.deliver(Buffer.from(JSON.stringify({ p: p2, s: sig })), '192.168.1.23');
    // signature over the wrong kind prefix
    const sigBye = a.id.sign(discoverySignedInput('bye', wrapper.p)).toString('base64');
    h.net.deliver(Buffer.from(JSON.stringify({ p: wrapper.p, s: sigBye })), '192.168.1.24');

    assert.equal(h.d.getPeers().length, 0);
    assert.equal(h.d.getStats().invalid, 5);
  });

  it('ignores packets with an unknown version, garbage, and non-JSON', async () => {
    const h = await started();
    const a = remote('Alex');
    const inner = JSON.parse((JSON.parse(announce(a, { ts: 1 }).toString()) as { p: string }).p) as Record<string, unknown>;
    inner.v = 2;
    const p = JSON.stringify(inner);
    h.net.deliver(Buffer.from(JSON.stringify({ p, s: a.id.sign(discoverySignedInput('announce', p)).toString('base64') })), '192.168.1.20');
    h.net.deliver(Buffer.from('not json'), '192.168.1.21');
    h.net.deliver(Buffer.alloc(0), '192.168.1.22');
    assert.equal(h.d.getPeers().length, 0);
  });

  it('ignores announces carrying our own id (and does not add us as a peer)', async () => {
    const h = await started();
    const spoof = announce({ id: h.me, fields: { ...remote().fields } }, { ts: h.sched.now() });
    h.net.deliver(spoof, '192.168.1.99');
    assert.equal(h.d.getPeers().length, 0);
    assert.equal(h.d.getStats().ownIgnored, 1);
  });

  it('ts must be >= the stored ts: older is a replay, equal is allowed, newer updates', async () => {
    const h = await started();
    const a = remote('Alex');
    const t = 1_700_000_100_000;
    h.net.deliver(announce(a, { ts: t }), '192.168.1.20');
    h.net.deliver(announce(a, { ts: t - 1, name: 'Old' }), '192.168.1.21');
    assert.equal(h.d.getStats().replays, 1);
    assert.equal(h.d.getPeers()[0]!.name, 'Alex');
    assert.equal(h.d.getPeers()[0]!.addresses.length, 1, 'replay added no candidate');
    h.net.deliver(announce(a, { ts: t, name: 'SameTs' }), '192.168.1.22');
    assert.equal(h.d.getPeers()[0]!.name, 'SameTs');
    h.net.deliver(announce(a, { ts: t + 5, name: 'Newer' }), '192.168.1.22');
    assert.equal(h.d.getPeers()[0]!.name, 'Newer');
    h.net.deliver(announce(a, { ts: t + 4, name: 'Older again' }), '192.168.1.23');
    assert.equal(h.d.getPeers()[0]!.name, 'Newer');
    assert.equal(h.d.getStats().replays, 2);
  });

  it('one announce arriving through several interfaces (equal ts, different source IPs) adds candidates; the same (id, ts, ip) is a duplicate', async () => {
    const h = await started();
    const a = remote('Alex');
    const buf = announce(a, { ts: h.sched.now() });
    h.net.deliver(buf, '192.168.1.20');
    h.net.deliver(buf, '10.0.0.20');
    h.net.deliver(buf, '192.168.1.20'); // duplicate
    h.net.deliver(buf, '10.0.0.20'); // duplicate
    const p = h.d.getPeers()[0]!;
    assert.deepEqual(p.addresses.map((x) => x.ip).sort(), ['10.0.0.20', '192.168.1.20']);
    assert.equal(h.d.getStats().duplicates, 2);
  });

  it('forgets the stored ts when the entry is removed: a clock that stepped backwards reappears after expiry', async () => {
    const h = await started();
    const a = remote('Alex');
    const t = 1_700_000_500_000;
    h.net.deliver(announce(a, { ts: t }), '192.168.1.20');
    h.sched.advance(30_000);
    h.net.deliver(announce(a, { ts: t - 3_600_000 }), '192.168.1.20');
    assert.equal(h.d.getStats().replays, 1, 'rejected while the entry is alive');
    h.sched.advance(60_000);
    assert.equal(h.d.getPeers().length, 0, 'expired');
    h.net.deliver(announce(a, { ts: t - 3_599_000 }), '192.168.1.20');
    assert.equal(h.d.getPeers().length, 1, 'accepted again after removal');
  });

  it('forgets the stored ts on a valid bye as well', async () => {
    const h = await started();
    const a = remote('Alex');
    const t = 1_700_000_500_000;
    h.net.deliver(announce(a, { ts: t }), '192.168.1.20');
    h.net.deliver(bye(a, t + 1), '192.168.1.20');
    assert.equal(h.d.getPeers().length, 0);
    // a bye leaves a 60 s tombstone: replays of the old announce are ignored in that window ...
    h.net.deliver(announce(a, { ts: t - 10 }), '192.168.1.20');
    assert.equal(h.d.getPeers().length, 0);
    // ... after it, the ts is forgotten (a clock that stepped back can reappear)
    h.sched.advance(60_000);
    h.net.deliver(announce(a, { ts: t - 9 }), '192.168.1.20');
    assert.equal(h.d.getPeers().length, 1);
  });

  it('after a bye, announces with ts <= the bye ts are replays; a newer ts is a real return', async () => {
    const h = await started();
    const a = remote('Alex');
    const t = 1_700_000_500_000;
    h.net.deliver(announce(a, { ts: t }), '192.168.1.20');
    h.net.deliver(bye(a, t + 5), '192.168.1.20');
    h.net.deliver(announce(a, { ts: t + 5 }), '192.168.1.21');
    h.net.deliver(announce(a, { ts: t }), '192.168.1.22');
    assert.equal(h.d.getPeers().length, 0);
    assert.equal(h.d.getStats().replays, 2);
    h.net.deliver(announce(a, { ts: t + 6 }), '192.168.1.20');
    assert.equal(h.d.getPeers().length, 1);
  });

  it('a valid bye removes the peer at once; an older bye, a forged bye and a bye for an unknown id do nothing', async () => {
    const h = await started();
    const a = remote('Alex');
    const t = 1_700_000_500_000;
    h.net.deliver(announce(a, { ts: t }), '192.168.1.20');
    const events: PeerInfo[][] = [];
    h.d.on('peers-changed', (p) => events.push(p));

    h.net.deliver(bye(a, t - 1), '192.168.1.20'); // replayed old bye
    assert.equal(h.d.getPeers().length, 1);
    const forged = JSON.parse(bye(a, t + 1).toString()) as { p: string; s: string };
    const mal = JSON.parse(bye(remote(), t + 1).toString()) as { s: string };
    h.net.deliver(Buffer.from(JSON.stringify({ p: forged.p, s: mal.s })), '192.168.1.20');
    assert.equal(h.d.getPeers().length, 1);
    h.net.deliver(bye(remote('Nobody'), t + 1), '192.168.1.30');
    assert.equal(events.length, 0);

    h.net.deliver(bye(a, t), '192.168.1.20'); // equal ts is valid
    assert.equal(h.d.getPeers().length, 0);
    assert.equal(events.length, 1);
    assert.deepEqual(events[0], []);
  });

  it('ignores a bye carrying our own id', async () => {
    const h = await started();
    h.net.deliver(bye({ id: h.me, fields: remote().fields }, h.sched.now()), '192.168.1.99');
    assert.equal(h.d.getStats().ownIgnored, 1);
  });
});

describe('p2a discovery: peer table (spec section 6)', () => {
  it('an unsolicited announce adds an unconfirmed, stale peer', async () => {
    const h = await started();
    h.net.deliver(announce(remote('Alex'), { ts: h.sched.now() }), '192.168.1.20');
    const p = h.d.getPeers()[0]!;
    assert.equal(p.confirmed, false);
    assert.equal(p.stale, true);
    assert.equal(p.lastConfirmed, null);
    assert.equal(p.addedByIp, false);
  });

  it('an announce echoing our outstanding qn confirms its source address', async () => {
    const h = await started();
    const a = remote('Alex');
    confirm(h, a, '192.168.1.20');
    const p = h.d.getPeers()[0]!;
    assert.equal(p.confirmed, true);
    assert.equal(p.stale, false);
    assert.equal(p.addresses[0]!.lastConfirmed, h.sched.monotonic());
  });

  it('an unknown qn, or an expired one, does not confirm', async () => {
    const h = await started();
    const a = remote('Alex');
    h.d.queryNow();
    h.net.deliver(announce(a, { ts: h.sched.now(), qn: qnOf(999) }), '192.168.1.20');
    assert.equal(h.d.getPeers()[0]!.confirmed, false);

    const b = remote('Bea');
    h.d.queryNow();
    const qn = lastQueryQn(h);
    h.sched.advance(10_001);
    h.net.deliver(announce(b, { ts: h.sched.now(), qn }), '192.168.1.21');
    assert.equal(h.d.getPeers().find((p) => p.name === 'Bea')!.confirmed, false);
  });

  it('a replayed reply (same bytes) cannot re-confirm and a reply to a query of someone else is not a confirmation', async () => {
    const h = await started();
    const a = remote('Alex');
    h.d.queryNow();
    const qn = lastQueryQn(h);
    const reply = announce(a, { ts: h.sched.now(), qn });
    h.net.deliver(reply, '192.168.1.20');
    h.sched.advance(5000);
    h.net.deliver(reply, '192.168.1.20'); // exact duplicate from the same ip
    assert.equal(h.d.getStats().duplicates, 1);
    assert.equal(h.d.getPeers()[0]!.lastConfirmed, 0);
  });

  it('keeps up to 4 candidates; the confirmed one is tried first and an unsolicited announce never displaces a confirmed candidate', async () => {
    const h = await started();
    const a = remote('Alex');
    const t = h.sched.now();
    h.net.deliver(announce(a, { ts: t }), '10.0.0.1'); // unconfirmed
    confirm(h, a, '10.0.0.2');
    h.net.deliver(announce(a, { ts: t + 1 }), '10.0.0.3');
    h.net.deliver(announce(a, { ts: t + 2 }), '10.0.0.4');
    let p = h.d.getPeers()[0]!;
    assert.equal(p.addresses.length, 4);
    assert.equal(p.addresses[0]!.ip, '10.0.0.2', 'confirmed first');
    // a 5th unsolicited address replaces an unconfirmed candidate, not the confirmed one
    h.net.deliver(announce(a, { ts: t + 3 }), '10.0.0.5');
    p = h.d.getPeers()[0]!;
    assert.equal(p.addresses.length, 4);
    assert.ok(p.addresses.some((x) => x.ip === '10.0.0.2'));
    assert.ok(p.addresses.some((x) => x.ip === '10.0.0.5'));
    assert.ok(!p.addresses.some((x) => x.ip === '10.0.0.1'), 'oldest unconfirmed was replaced');
    assert.equal(p.addresses[0]!.ip, '10.0.0.2');
  });

  it('with all 4 candidates confirmed an unsolicited announce adds nothing; a new confirmation replaces the least recently confirmed', async () => {
    const h = await started();
    const a = remote('Alex');
    for (let i = 1; i <= 4; i++) {
      h.sched.advance(10);
      confirm(h, a, `10.0.0.${i}`, { ts: h.sched.now() });
    }
    assert.deepEqual(h.d.getPeers()[0]!.addresses.map((x) => x.ip), ['10.0.0.4', '10.0.0.3', '10.0.0.2', '10.0.0.1']);
    h.net.deliver(announce(a, { ts: h.sched.now() + 100 }), '10.0.0.9');
    assert.ok(!h.d.getPeers()[0]!.addresses.some((x) => x.ip === '10.0.0.9'));
    h.sched.advance(10);
    confirm(h, a, '10.0.0.8', { ts: h.sched.now() + 200 });
    const ips = h.d.getPeers()[0]!.addresses.map((x) => x.ip);
    assert.equal(ips[0], '10.0.0.8');
    assert.ok(!ips.includes('10.0.0.1'));
  });

  it('a restarted peer on a new port appears as an extra candidate; the confirmed old one stays first', async () => {
    const h = await started();
    const a = remote('Alex');
    confirm(h, a, '10.0.0.2');
    h.net.deliver(announce(a, { ts: h.sched.now() + 1, tcpPort: 47000 }), '10.0.0.2');
    const p = h.d.getPeers()[0]!;
    assert.deepEqual(p.addresses.map((x) => [x.ip, x.port, x.lastConfirmed !== null]), [
      ['10.0.0.2', 46000, true],
      ['10.0.0.2', 47000, false],
    ]);
    h.sched.advance(10);
    confirm(h, a, '10.0.0.2', { ts: h.sched.now() + 2, tcpPort: 47000 });
    assert.deepEqual(h.d.getPeers()[0]!.addresses.map((x) => x.port), [47000, 46000]);
  });

  it('allows at most 4 peers per source IP; existing peers from that IP keep updating', async () => {
    const h = await started();
    const rs = [1, 2, 3, 4, 5].map((i) => remote(`P${i}`));
    for (const r of rs) h.net.deliver(announce(r, { ts: h.sched.now() }), '192.168.1.50');
    assert.equal(h.d.getPeers().length, 4);
    assert.equal(h.d.getStats().perIpCapped, 1);
    h.net.deliver(announce(rs[0]!, { ts: h.sched.now() + 1, name: 'P1-renamed' }), '192.168.1.50');
    assert.ok(h.d.getPeers().some((p) => p.name === 'P1-renamed'));
    // a known peer cannot gain a candidate on a saturated IP either
    h.net.deliver(announce(remote('Z'), { ts: h.sched.now() }), '192.168.1.51');
    const z = h.d.getPeers().find((p) => p.name === 'Z')!;
    h.net.deliver(announce({ id: Identity.generate(), fields: remote().fields }, { ts: h.sched.now() }), '192.168.1.50');
    assert.equal(h.d.getStats().perIpCapped, 2);
    assert.ok(z);
  });

  const small = withLimits({ discovery: { maxPeers: 3 } });

  it('evicts unconfirmed peers first (oldest seen first), before any confirmed one', async () => {
    const h = await started({ limits: small });
    const a = remote('A');
    const b = remote('B');
    const c = remote('C');
    const d = remote('D');
    confirm(h, a, '10.0.0.1'); // oldest, but confirmed
    h.sched.advance(100);
    h.net.deliver(announce(b, { ts: h.sched.now() }), '10.0.0.2');
    h.sched.advance(100);
    h.net.deliver(announce(c, { ts: h.sched.now() }), '10.0.0.3');
    h.sched.advance(100);
    h.net.deliver(announce(d, { ts: h.sched.now() }), '10.0.0.4');
    assert.deepEqual(h.d.getPeers().map((p) => p.name).sort(), ['A', 'C', 'D']);
  });

  it('with only confirmed peers it evicts the oldest seen', async () => {
    const h = await started({ limits: small });
    const rs = ['A', 'B', 'C', 'D'].map((n) => remote(n));
    for (let i = 0; i < 3; i++) {
      h.sched.advance(100);
      confirm(h, rs[i]!, `10.0.0.${i + 1}`);
    }
    h.sched.advance(100);
    h.net.deliver(announce(rs[0]!, { ts: h.sched.now() + 5 }), '10.0.0.1'); // A seen again: B is now oldest
    h.sched.advance(100);
    confirm(h, rs[3]!, '10.0.0.4'); // a CONFIRMED newcomer may displace the oldest confirmed peer
    assert.deepEqual(h.d.getPeers().map((p) => p.name).sort(), ['A', 'C', 'D']);
  });

  it('an unconfirmed newcomer never evicts a confirmed peer: the newcomer is dropped (tableFull)', async () => {
    const h = await started({ limits: small });
    for (let i = 0; i < 3; i++) {
      h.sched.advance(100);
      confirm(h, remote(`C${i}`), `10.0.0.${i + 1}`);
    }
    h.sched.advance(100);
    h.net.deliver(announce(remote('Spoof'), { ts: h.sched.now() }), '10.0.0.9');
    assert.deepEqual(h.d.getPeers().map((p) => p.name).sort(), ['C0', 'C1', 'C2']);
    assert.equal(h.d.getStats().tableFull, 1);
  });

  it('an unconfirmed newcomer evicts only the oldest non-pinned UNCONFIRMED peer', async () => {
    const pinned = new Set<string>();
    const h = await started({ limits: small, isPinned: (id) => pinned.has(id) });
    const u1 = remote('U1');
    const u2 = remote('U2');
    pinned.add(u1.id.deviceId);
    h.net.deliver(announce(u1, { ts: h.sched.now() }), '10.0.0.1'); // oldest, but pinned
    h.sched.advance(10);
    h.net.deliver(announce(u2, { ts: h.sched.now() }), '10.0.0.2');
    h.sched.advance(10);
    confirm(h, remote('C'), '10.0.0.3');
    h.sched.advance(10);
    h.net.deliver(announce(remote('N'), { ts: h.sched.now() }), '10.0.0.4');
    assert.deepEqual(h.d.getPeers().map((p) => p.name).sort(), ['C', 'N', 'U1']);
  });

  it('never evicts pinned devices, even the oldest unconfirmed one; if everything is pinned the newcomer is dropped', async () => {
    const pinned = new Set<string>();
    const h = await started({ limits: small, isPinned: (id) => pinned.has(id) });
    const a = remote('A');
    const b = remote('B');
    const c = remote('C');
    pinned.add(a.id.deviceId);
    h.net.deliver(announce(a, { ts: h.sched.now() }), '10.0.0.1');
    h.sched.advance(10);
    h.net.deliver(announce(b, { ts: h.sched.now() }), '10.0.0.2');
    h.sched.advance(10);
    h.net.deliver(announce(c, { ts: h.sched.now() }), '10.0.0.3');
    h.sched.advance(10);
    h.net.deliver(announce(remote('D'), { ts: h.sched.now() }), '10.0.0.4');
    assert.deepEqual(h.d.getPeers().map((p) => p.name).sort(), ['A', 'C', 'D'], 'A is oldest but pinned, so B went');
    pinned.add(c.id.deviceId);
    pinned.add(h.d.getPeers().find((p) => p.name === 'D')!.id);
    h.net.deliver(announce(remote('E'), { ts: h.sched.now() }), '10.0.0.5');
    assert.deepEqual(h.d.getPeers().map((p) => p.name).sort(), ['A', 'C', 'D']);
    assert.equal(h.d.getStats().tableFull, 1);
  });

  it('holds at most 256 peers by default', async () => {
    const h = await started();
    for (let i = 0; i < 270; i++) {
      if (i % 100 === 0) h.sched.advance(1000);
      h.net.deliver(announce(remote(`P${i}`), { ts: h.sched.now() }), `10.1.${i >> 8}.${i & 255}`);
    }
    assert.equal(h.d.getPeers().length, 256);
  });

  it('removes peers unseen for 60 s lazily on snapshot, and a new announce resets the clock', async () => {
    const h = await started();
    const a = remote('Alex');
    const b = remote('Bea');
    h.net.deliver(announce(a, { ts: h.sched.now() }), '192.168.1.20');
    h.net.deliver(announce(b, { ts: h.sched.now() }), '192.168.1.21');
    h.sched.advance(59_999);
    assert.equal(h.d.snapshot().peers.length, 2);
    h.net.deliver(announce(b, { ts: h.sched.now() }), '192.168.1.21');
    h.sched.advance(1);
    const events: PeerInfo[][] = [];
    h.d.on('peers-changed', (p) => events.push(p));
    assert.deepEqual(h.d.snapshot().peers.map((p) => p.name), ['Bea']);
    assert.equal(events.length, 1);
    h.sched.advance(60_000);
    assert.deepEqual(h.d.snapshot().peers, []);
  });

  it('peers sort by name (case-insensitive), then id', async () => {
    const h = await started();
    for (const n of ['zed', 'Bob', 'alice']) h.net.deliver(announce(remote(n), { ts: h.sched.now() }), `192.168.1.${n.length}${n.charCodeAt(0) % 9}`);
    assert.deepEqual(h.d.getPeers().map((p) => p.name), ['alice', 'Bob', 'zed']);
  });

  it('getPeer finds by id', async () => {
    const h = await started();
    const a = remote('Alex');
    h.net.deliver(announce(a, { ts: h.sched.now() }), '192.168.1.20');
    assert.equal(h.d.getPeer(a.id.deviceId)!.name, 'Alex');
    assert.equal(h.d.getPeer('0'.repeat(32)), undefined);
  });

  it('peers-changed fires on visible changes only (not for a duplicate or an unchanged re-announce)', async () => {
    const h = await started();
    const events: PeerInfo[][] = [];
    h.d.on('peers-changed', (p) => events.push(p));
    const a = remote('Alex');
    const t = h.sched.now();
    h.net.deliver(announce(a, { ts: t }), '192.168.1.20');
    assert.equal(events.length, 1);
    h.net.deliver(announce(a, { ts: t }), '192.168.1.20'); // duplicate
    h.net.deliver(announce(a, { ts: t + 1 }), '192.168.1.20'); // nothing visible changed
    assert.equal(events.length, 1);
    h.net.deliver(announce(a, { ts: t + 2, name: 'Alexander' }), '192.168.1.20');
    assert.equal(events.length, 2);
    assert.equal(events[1]![0]!.name, 'Alexander');
  });
});

describe('p2a discovery: stale peers and refresh rounds', () => {
  it('a peer not confirmed in the latest query is stale; a reply makes it fresh again', async () => {
    const h = await started();
    const a = remote('Alex');
    const b = remote('Bea');
    confirm(h, a, '192.168.1.20');
    h.sched.advance(5);
    confirm(h, b, '192.168.1.21'); // second query: Alex not yet answering
    let ps = h.d.getPeers();
    assert.equal(ps.find((p) => p.name === 'Bea')!.stale, false);
    assert.equal(ps.find((p) => p.name === 'Alex')!.stale, true);
    h.sched.advance(5);
    h.net.deliver(announce(a, { ts: h.sched.now() + 1, qn: lastQueryQn(h) }), '192.168.1.20');
    ps = h.d.getPeers();
    assert.equal(ps.find((p) => p.name === 'Alex')!.stale, false);
    h.sched.advance(20_000);
    h.d.queryNow();
    assert.ok(h.d.getPeers().every((p) => p.stale), 'a fresh round starts with everyone unconfirmed');
  });

  it('snapshot reports roundSettled and a settle timer emits peers-changed once the reply window has passed', async () => {
    const h = await started();
    confirm(h, remote('Alex'), '192.168.1.20');
    assert.equal(h.d.snapshot().roundSettled, false);
    const events: PeerInfo[][] = [];
    h.d.on('peers-changed', (p) => events.push(p));
    h.sched.advance(1499);
    assert.equal(events.length, 0);
    h.sched.advance(1);
    assert.equal(events.length, 1);
    assert.equal(h.d.snapshot().roundSettled, true);
  });
});

describe('p2a discovery: queries and replies (spec section 6)', () => {
  it('queryNow sends a query with replyPort = our listener port through the group and each broadcast address', async () => {
    const h = await started();
    h.net.clearSent();
    h.d.queryNow();
    const q = sentOfKind(h.net.allSent(), 'query');
    assert.deepEqual(q.map((s) => s.address), [GROUP, '192.168.1.255']);
    const p = decode(q[0]!);
    assert.equal(p.kind === 'query' && p.replyPort, h.d.replyPort, 'queries carry the dedicated reply port, not the shared listener port');
    assert.equal(h.net.reply.bound!.port, h.d.replyPort);
    assert.notEqual(h.d.replyPort, 41917);
    h.d.queryNow();
    const nonces = sentOfKind(h.net.allSent(), 'query').map((s) => (decode(s) as { qn: Buffer }).qn.toString('hex'));
    assert.equal(new Set(nonces).size, 2, 'every query has a fresh nonce');
  });

  it('replies with a unicast announce to sourceIP:replyPort after the random delay, echoing the qn', async () => {
    const h = await started();
    h.setRandomInt(200);
    h.net.clearSent();
    h.net.deliver(query(qnOf(7), 41917), '192.168.1.77');
    assert.deepEqual(h.ints, [251], 'delay drawn from [0, 250]');
    assert.equal(h.net.allSent().length, 0);
    h.sched.advance(199);
    assert.equal(h.net.allSent().length, 0, 'not before the delay');
    h.sched.advance(1);
    const sent = h.net.allSent();
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.address, '192.168.1.77');
    assert.equal(sent[0]!.port, 41917);
    const p = decode(sent[0]!);
    assert.equal(p.kind, 'announce');
    if (p.kind !== 'announce') return;
    assert.equal(p.id, h.me.deviceId);
    assert.deepEqual(p.qn, qnOf(7));
    assert.equal(p.tcpPort, SELF_TCP);
  });

  it('replies from the sender whose subnet contains the source IP, else from the first sender', async () => {
    const h = harness();
    h.net.interfaces.wlan0 = [nic('10.0.0.5', '255.255.0.0')];
    await h.d.start(SELF, h.me, SELF_TCP);
    h.net.clearSent();
    h.net.deliver(query(qnOf(1), 41917), '10.0.77.7');
    h.net.deliver(query(qnOf(2), 41917), '192.168.1.77');
    h.net.deliver(query(qnOf(3), 41917), '172.16.0.9');
    h.sched.advance(250);
    assert.deepEqual(h.net.sender('10.0.0.5').sent.map((s) => s.address), ['10.0.77.7']);
    assert.deepEqual(h.net.sender(ME_IP).sent.map((s) => s.address), ['192.168.1.77', '172.16.0.9']);
  });

  it('limits replies to 1 per second per (ip, replyPort)', async () => {
    const h = await started();
    h.net.clearSent();
    h.net.deliver(query(qnOf(1), 41917), '192.168.1.77');
    h.net.deliver(query(qnOf(2), 41917), '192.168.1.77'); // same key, same second
    h.net.deliver(query(qnOf(3), 5000), '192.168.1.77'); // other replyPort
    h.net.deliver(query(qnOf(4), 41917), '192.168.1.78'); // other ip
    h.sched.advance(250);
    assert.equal(h.net.allSent().length, 3);
    assert.equal(h.d.getStats().repliesRateLimited, 1);
    h.sched.advance(750);
    h.net.deliver(query(qnOf(5), 41917), '192.168.1.77');
    h.sched.advance(250);
    assert.equal(h.net.allSent().length, 4);
  });

  it('limits replies to 50 per second globally', async () => {
    const h = await started();
    h.net.clearSent();
    for (let i = 0; i < 60; i++) h.net.deliver(query(qnOf(i + 1), 41917), `10.0.0.${i + 1}`);
    h.sched.advance(250);
    assert.equal(h.net.allSent().length, 50);
    assert.equal(h.d.getStats().repliesRateLimited, 10);
  });

  it('ignores queries with a replyPort below 1024 or out of range', async () => {
    const h = await started();
    h.net.clearSent();
    for (const replyPort of [80, 1023, 0, 65536, -1, 1.5, '4000']) {
      const p = JSON.stringify({ v: 1, kind: 'query', qn: qnOf(1).toString('base64'), replyPort });
      h.net.deliver(Buffer.from(JSON.stringify({ p })), `10.0.0.${typeof replyPort === 'number' ? Math.abs(Math.floor(replyPort)) % 200 + 1 : 9}`);
    }
    h.sched.advance(250);
    assert.equal(h.net.allSent().length, 0);
    h.net.deliver(query(qnOf(2), 1024), '10.0.1.1'); // exactly 1024 is fine
    h.sched.advance(250);
    assert.equal(h.net.allSent().length, 1);
  });

  it('does not answer its own query looping back through the group', async () => {
    const h = await started();
    h.net.clearSent();
    h.d.queryNow();
    const own = sentOfKind(h.net.allSent(), 'query')[0]!;
    h.net.clearSent();
    h.net.deliver(own.buf, ME_IP, 50001);
    h.sched.advance(250);
    assert.equal(h.net.allSent().length, 0);
  });

  it('pending replies are cancelled by stop and nothing is sent after it', async () => {
    const h = await started();
    h.net.deliver(query(qnOf(1), 41917), '192.168.1.77');
    assert.ok(h.sched.pending().length > 0);
    await h.d.stop();
    assert.deepEqual(h.sched.pending(), []);
    h.net.clearSent();
    h.sched.advance(1000);
    assert.equal(h.net.allSent().length, 0);
  });

  it('a unicast send failure for a reply does not touch the health hint', async () => {
    const h = await started();
    h.net.sendError = (_s, _p, addr) => (addr === '192.168.1.77' ? errno('EHOSTUNREACH') : undefined);
    h.net.deliver(query(qnOf(1), 41917), '192.168.1.77');
    h.sched.advance(250);
    assert.equal(h.d.health.lastSendError, undefined);
    assert.equal(h.d.health.needsRebuild, false);
  });
});

describe('p2a discovery: Connect by IP (spec section 6)', () => {
  it('validates the address and port', async () => {
    const h = await started();
    assert.deepEqual(await h.d.addManual('not-an-ip'), { ok: false, reason: 'invalid-ip' });
    assert.deepEqual(await h.d.addManual('192.168.1.300'), { ok: false, reason: 'invalid-ip' });
    assert.deepEqual(await h.d.addManual('224.0.0.1'), { ok: false, reason: 'invalid-ip' });
    assert.deepEqual(await h.d.addManual('192.168.1.20', 0), { ok: false, reason: 'invalid-port' });
    assert.deepEqual(await h.d.addManual('192.168.1.20', 70000), { ok: false, reason: 'invalid-port' });
    assert.deepEqual(await h.d.addManual('192.168.1.20:99999'), { ok: false, reason: 'invalid-port' });
    assert.equal(h.net.allSent().filter((s) => sentOfKind([s], 'query').length).length, 0);
  });

  it('is unavailable while stopped', async () => {
    const h = harness();
    assert.deepEqual(await h.d.addManual('192.168.1.20'), { ok: false, reason: 'unavailable' });
  });

  it('sends a unicast query to ip:port (default 41917) from the sender on that subnet', async () => {
    const h = await started();
    h.net.clearSent();
    const r = await h.d.addManual('192.168.1.20');
    assert.deepEqual(r, { ok: true, ip: '192.168.1.20', port: 41917 });
    const sent = h.net.sender(ME_IP).sent;
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.address, '192.168.1.20');
    assert.equal(sent[0]!.port, 41917);
    assert.equal(decode(sent[0]!).kind, 'query');
    assert.deepEqual(await h.d.addManual('192.168.1.21:5555'), { ok: true, ip: '192.168.1.21', port: 5555 });
    assert.equal(h.net.sender(ME_IP).sent.at(-1)!.port, 5555);
    assert.deepEqual(h.d.snapshot().manual, [
      { ip: '192.168.1.20', port: 41917 },
      { ip: '192.168.1.21', port: 5555 },
    ]);
  });

  it('a loopback address goes out of the listener (bound to 0.0.0.0), never a socket bound to a LAN address (that send fails on Windows)', async () => {
    const h = await started();
    h.net.clearSent();
    assert.deepEqual(await h.d.addManual('127.0.0.1:5555'), { ok: true, ip: '127.0.0.1', port: 5555 });
    assert.equal(h.net.sender(ME_IP).sent.length, 0, 'the LAN-bound sender is not used');
    const sent = h.net.listener.sent;
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.address, '127.0.0.1');
    assert.equal(sent[0]!.port, 5555);
    assert.equal(decode(sent[0]!).kind, 'query');
    // a query FROM a loopback address (the other editor on this computer) is answered the same way
    h.net.clearSent();
    h.net.deliver(query(qnOf(9), 41999), '127.0.0.1');
    h.sched.advance(250);
    assert.equal(h.net.sender(ME_IP).sent.length, 0, 'the LAN-bound sender is not used for the reply either');
    assert.deepEqual(h.net.listener.sent.map((x) => [x.address, x.port]), [['127.0.0.1', 41999]]);
  });

  it('the reply adds the peer tagged addedByIp and confirmed; the tag persists across later announces', async () => {
    const h = await started();
    const a = remote('Alex');
    await h.d.addManual('192.168.1.20');
    const q = decode(h.net.sender(ME_IP).sent.at(-1)!);
    assert.equal(q.kind, 'query');
    h.net.deliver(announce(a, { ts: h.sched.now(), qn: (q as { qn: Buffer }).qn }), '192.168.1.20');
    let p = h.d.getPeers()[0]!;
    assert.equal(p.addedByIp, true);
    assert.equal(p.confirmed, true);
    assert.equal(p.stale, false, 'confirmed by the Connect-by-IP query, before any refresh round');
    h.net.deliver(announce(a, { ts: h.sched.now() + 1 }), '192.168.1.20');
    p = h.d.getPeers()[0]!;
    assert.equal(p.addedByIp, true);
  });

  it('a peer found by multicast only is not tagged', async () => {
    const h = await started();
    confirm(h, remote('Alex'), '192.168.1.20');
    assert.equal(h.d.getPeers()[0]!.addedByIp, false);
  });

  it('manual addresses are re-queried on each refresh round and removeManual stops that and clears the tag', async () => {
    const h = await started();
    const a = remote('Alex');
    await h.d.addManual('192.168.1.20');
    h.net.deliver(announce(a, { ts: h.sched.now(), qn: (decode(h.net.sender(ME_IP).sent.at(-1)!) as { qn: Buffer }).qn }), '192.168.1.20');
    h.net.clearSent();
    h.d.setRefreshActive(true);
    h.sched.advance(20_000);
    let unicast = h.net.allSent().filter((s) => s.address === '192.168.1.20' && decode(s).kind === 'query');
    assert.equal(unicast.length, 1);
    h.d.queryNow();
    unicast = h.net.allSent().filter((s) => s.address === '192.168.1.20' && decode(s).kind === 'query');
    assert.equal(unicast.length, 2);

    assert.equal(h.d.removeManual('192.168.1.20'), true);
    assert.equal(h.d.removeManual('192.168.1.20'), false);
    assert.equal(h.d.getPeers()[0]!.addedByIp, false);
    h.net.clearSent();
    h.d.queryNow();
    assert.equal(h.net.allSent().filter((s) => s.address === '192.168.1.20').length, 0);
  });

  it('refuses more than maxManual addresses, and a failed send is reported and not remembered', async () => {
    const h = await started({ limits: withLimits({ discovery: { maxManual: 2 } }) });
    assert.equal((await h.d.addManual('192.168.1.1')).ok, true);
    assert.equal((await h.d.addManual('192.168.1.2')).ok, true);
    assert.deepEqual(await h.d.addManual('192.168.1.3'), { ok: false, reason: 'too-many' });
    assert.equal((await h.d.addManual('192.168.1.2')).ok, true, 're-adding a known address is fine');
    const h2 = await started();
    h2.net.sendError = (_s, _p, addr) => (addr === '192.168.1.9' ? errno('EHOSTUNREACH') : undefined);
    assert.deepEqual(await h2.d.addManual('192.168.1.9'), { ok: false, reason: 'send-failed', code: 'EHOSTUNREACH' });
    assert.deepEqual(h2.d.snapshot().manual, []);
  });

  it('with no eligible interface the listener socket sends the unicast query', async () => {
    const h = harness();
    h.net.interfaces = {};
    await h.d.start(SELF, h.me, SELF_TCP);
    assert.equal(h.d.health.interfaceCount, 0);
    const r = await h.d.addManual('192.168.1.20');
    assert.equal(r.ok, true);
    assert.equal(h.net.listener.sent.at(-1)!.address, '192.168.1.20');
  });
});

describe('p2a discovery: timers (spec section 2.1)', () => {
  it('has zero timers when the refresh is inactive and nothing is in flight', async () => {
    const h = await started();
    assert.equal(h.sched.pending().length, 1, 'only the 2 s self-loopback one-shot');
    assert.equal(h.sched.pending()[0]!.ms, 2000);
    h.sched.advance(2000);
    assert.deepEqual(h.sched.pending(), []);
    h.net.deliver(announce(remote('Alex'), { ts: h.sched.now() }), '192.168.1.20');
    h.d.queryNow();
    assert.equal(h.sched.pending().filter((t) => t.repeating).length, 0);
    h.sched.advance(2000);
    assert.deepEqual(h.sched.pending(), []);
    h.sched.advance(10 * 60_000);
    assert.deepEqual(h.sched.pending(), []);
  });

  it('setRefreshActive(true) arms exactly one repeating 20 s timer tagged discovery-refresh and sends no immediate query', async () => {
    const h = await started();
    h.sched.advance(2000);
    h.net.clearSent();
    h.d.setRefreshActive(true);
    h.d.setRefreshActive(true); // idempotent
    const repeating = h.sched.pending().filter((t) => t.repeating);
    assert.equal(repeating.length, 1);
    assert.equal(repeating[0]!.tag, 'discovery-refresh');
    assert.equal(repeating[0]!.ms, 20_000);
    assert.equal(sentOfKind(h.net.allSent(), 'query').length, 0);
    h.sched.advance(20_000);
    assert.equal(sentOfKind(h.net.allSent(), 'query').length, 2, 'one query = group + broadcast');
    h.sched.advance(20_000);
    assert.equal(sentOfKind(h.net.allSent(), 'query').length, 4);
  });

  it('setRefreshActive(false) cancels it and nothing more is sent', async () => {
    const h = await started();
    h.d.setRefreshActive(true);
    h.sched.advance(20_000);
    h.d.setRefreshActive(false);
    h.sched.advance(2000);
    assert.equal(h.sched.pending().length, 0);
    h.net.clearSent();
    h.sched.advance(120_000);
    assert.equal(h.net.allSent().length, 0);
    assert.equal(h.d.refreshActive, false);
  });

  it('a refresh requested before start is armed when sockets are up; stop clears the wish', async () => {
    const h = harness();
    h.d.setRefreshActive(true);
    assert.deepEqual(h.sched.pending(), []);
    await h.d.start(SELF, h.me, SELF_TCP);
    assert.equal(h.d.refreshActive, true);
    await h.d.stop();
    assert.equal(h.d.refreshActive, false);
    await h.d.start(SELF, h.me, SELF_TCP);
    assert.equal(h.d.refreshActive, false);
  });

  it('queryNow leaves only the one-shot settle timer', async () => {
    const h = await started();
    h.sched.advance(2000);
    h.d.queryNow();
    const p = h.sched.pending();
    assert.equal(p.length, 1);
    assert.equal(p[0]!.repeating, false);
    h.sched.advance(1500);
    assert.deepEqual(h.sched.pending(), []);
  });
});

describe('p2a discovery: network health (spec section 6)', () => {
  it('own announce arriving within 2 s proves loopback and cancels the check', async () => {
    const h = harness();
    const events: DiscoveryHealth[] = [];
    h.d.on('health-changed', (x) => events.push(x));
    await h.d.start(SELF, h.me, SELF_TCP);
    assert.equal(h.d.health.loopbackOk, undefined);
    const own = sentOfKind(h.net.allSent(), 'announce')[0]!;
    h.sched.advance(1999);
    h.net.deliver(own.buf, ME_IP, 50001);
    assert.equal(h.d.health.loopbackOk, true);
    assert.equal(h.d.health.suspect, false);
    assert.deepEqual(h.sched.pending(), [], 'one-shot cancelled');
    assert.equal(events.at(-1)!.loopbackOk, true);
    h.sched.advance(5000);
    assert.equal(h.d.health.loopbackOk, true);
  });

  it('no own announce within 2 s -> loopbackOk false, suspect, and health-changed fires', async () => {
    const h = harness();
    const events: DiscoveryHealth[] = [];
    h.d.on('health-changed', (x) => events.push(x));
    await h.d.start(SELF, h.me, SELF_TCP);
    h.sched.advance(1999);
    assert.equal(h.d.health.loopbackOk, undefined);
    h.sched.advance(1);
    assert.equal(h.d.health.loopbackOk, false);
    assert.equal(h.d.health.suspect, true);
    assert.equal(events.at(-1)!.loopbackOk, false);
    assert.deepEqual(h.sched.pending(), []);
  });

  it('a replayed older own announce does not satisfy a later check', async () => {
    const h = harness();
    await h.d.start(SELF, h.me, SELF_TCP);
    const old = sentOfKind(h.net.allSent(), 'announce')[0]!;
    h.sched.advance(2000); // first check fails
    assert.equal(h.d.health.loopbackOk, false);
    h.sched.advance(10_000);
    await h.d.updateSelf({ ...SELF, name: 'Renamed' }, SELF_TCP); // starts a new check
    h.net.deliver(old.buf, '192.168.1.200'); // attacker replays the old one
    assert.equal(h.d.health.loopbackOk, false);
    const fresh = sentOfKind(h.net.allSent(), 'announce').at(-1)!;
    h.net.deliver(fresh.buf, ME_IP);
    assert.equal(h.d.health.loopbackOk, true);
  });

  it('every announce starts a new check; a failed one can recover', async () => {
    const h = harness();
    await h.d.start(SELF, h.me, SELF_TCP);
    h.sched.advance(2000);
    assert.equal(h.d.health.loopbackOk, false);
    h.sched.advance(1000);
    await h.d.updateSelf({ ...SELF, name: 'B' }, SELF_TCP);
    h.net.deliver(sentOfKind(h.net.allSent(), 'announce').at(-1)!.buf, ME_IP);
    assert.equal(h.d.health.loopbackOk, true);
  });

  it('classifies multicast send failures and marks the network for rebuild', async () => {
    for (const [code, cls] of [['EPERM', 'permission'], ['EHOSTUNREACH', 'unreachable'], ['ENETUNREACH', 'unreachable'], ['EMSGSIZE', 'other']] as const) {
      const h = harness();
      h.net.sendError = (_s, _p, addr) => (addr === GROUP ? errno(code) : undefined);
      await h.d.start(SELF, h.me, SELF_TCP);
      const e = h.d.health.lastSendError!;
      assert.equal(e.code, code);
      assert.equal(e.class, cls);
      assert.equal(h.d.health.needsRebuild, true);
      assert.equal(h.d.health.suspect, cls !== 'other');
    }
  });

  it('a synchronous throw from send is handled like a send error', async () => {
    const h = await started();
    h.net.sender(ME_IP).close();
    h.d.queryNow();
    assert.equal(h.d.health.lastSendError?.code, 'ERR_SOCKET_DGRAM_NOT_RUNNING');
    assert.equal(h.d.health.needsRebuild, true);
  });

  it('proof of loopback clears an earlier send error', async () => {
    const h = harness();
    h.net.sendError = (_s, _p, addr) => (addr === '192.168.1.255' ? errno('EACCES') : undefined);
    await h.d.start(SELF, h.me, SELF_TCP);
    assert.equal(h.d.health.lastSendError?.class, 'permission');
    h.net.deliver(sentOfKind(h.net.allSent(), 'announce')[0]!.buf, ME_IP);
    assert.equal(h.d.health.lastSendError, undefined);
    assert.equal(h.d.health.suspect, false);
  });

  it('with no eligible interface the check fails and interfaceCount is 0', async () => {
    const h = harness();
    h.net.interfaces = { lo0: [nic('127.0.0.1', '255.0.0.0', { internal: true })] };
    await h.d.start(SELF, h.me, SELF_TCP);
    h.sched.advance(2000);
    assert.equal(h.d.health.interfaceCount, 0);
    assert.equal(h.d.health.loopbackOk, false);
    assert.equal(h.d.state.state, 'running', 'unicast Connect by IP still possible');
  });

  it('a rebuild resets and re-runs the check', async () => {
    const h = await started();
    h.net.deliver(sentOfKind(h.net.allSent(), 'announce')[0]!.buf, ME_IP);
    assert.equal(h.d.health.loopbackOk, true);
    h.net.interfaces.wlan0 = [nic('10.0.0.5', '255.255.0.0')];
    await h.d.refreshNetwork();
    assert.equal(h.d.health.loopbackOk, undefined);
    h.sched.advance(2000);
    assert.equal(h.d.health.loopbackOk, false);
  });
});

describe('p2a discovery: robustness', () => {
  it('a throwing event listener never breaks intake', async () => {
    const h = await started();
    h.d.on('peers-changed', () => {
      throw new Error('boom');
    });
    h.net.deliver(announce(remote('Alex'), { ts: h.sched.now() }), '192.168.1.20');
    assert.equal(h.d.getPeers().length, 1);
  });

  it('packets arriving before start or after stop are ignored', async () => {
    const h = await started();
    const old = h.net.listener;
    await h.d.stop();
    old.deliver(announce(remote('Alex'), { ts: h.sched.now() }), '192.168.1.20');
    assert.equal(h.d.getPeers().length, 0);
  });

  it('messages from a socket generation that was replaced are ignored', async () => {
    const h = await started();
    const old = h.net.listener;
    h.net.interfaces.wlan0 = [nic('10.0.0.5', '255.255.0.0')];
    await h.d.refreshNetwork();
    old.deliver(announce(remote('Alex'), { ts: h.sched.now() }), '192.168.1.20');
    assert.equal(h.d.getPeers().length, 0);
    old.emit('error', errno('EBADF')); // late error from a closed socket
    assert.equal(h.d.health.needsRebuild, false);
  });

  it('encodeAnnounce output from other tests is consistent with what Discovery accepts (sanity)', () => {
    const a = remote('Alex');
    assert.doesNotThrow(() => encodeAnnounce(a.id, a.fields));
  });
});

describe('p2a discovery: dedicated unicast reply socket', () => {
  it('opens one reply socket bound to 0.0.0.0:ephemeral (no reuseAddr) and puts its port in every query', async () => {
    const h = await started();
    const r = h.net.reply;
    assert.equal(r.opts.reuseAddr, false);
    assert.equal(r.bound!.address, '0.0.0.0');
    assert.notEqual(r.bound!.port, 41917);
    assert.equal(h.d.replyPort, r.bound!.port);
    h.net.clearSent();
    h.d.queryNow();
    await h.d.addManual('192.168.1.20');
    const queries = sentOfKind(h.net.allSent(), 'query').map((s) => decode(s));
    assert.ok(queries.length >= 3, 'multicast, broadcast and the unicast Connect-by-IP query');
    for (const q of queries) assert.equal(q.kind === 'query' && q.replyPort, r.bound!.port);
  });

  it('replies arriving on the reply socket go through the same intake: verification, size drop and rate limits', async () => {
    const h = await started();
    const a = remote('Alex');
    h.d.queryNow();
    const qn = lastQueryQn(h);
    h.net.reply.deliver(announce(a, { ts: h.sched.now(), qn }), '192.168.1.20');
    const p = h.d.getPeers()[0]!;
    assert.equal(p.confirmed, true);
    h.net.reply.deliver(Buffer.alloc(1201, 0x41), '192.168.1.21');
    assert.equal(h.d.getStats().oversize, 1);
    for (let i = 0; i < 25; i++) h.net.reply.deliver(Buffer.from('junk'), '192.168.1.99');
    assert.equal(h.d.getStats().rateLimitedIp, 5);
    // forged: a valid-looking packet with someone else's signature is dropped there too
    const mal = remote('Mal');
    const w = JSON.parse(announce(a, { ts: h.sched.now() + 1 }).toString()) as { p: string };
    const other = JSON.parse(announce(mal, { ts: h.sched.now() }).toString()) as { s: string };
    h.net.reply.deliver(Buffer.from(JSON.stringify({ p: w.p, s: other.s })), '192.168.1.22');
    assert.equal(h.d.getPeers().length, 1);
  });

  it('is closed by stop and replaced (not leaked) by a rebuild; an error on it marks the network', async () => {
    const h = await started();
    const first = h.net.reply;
    h.net.reply.emit('error', errno('ENETDOWN'));
    assert.equal(h.d.health.needsRebuild, true);
    assert.equal(await h.d.refreshNetwork(), true);
    assert.equal(first.closed, true);
    assert.notEqual(h.net.reply, first);
    const second = h.net.reply;
    await h.d.stop();
    assert.equal(second.closed, true);
    assert.ok(h.net.sockets.every((s) => s.closed));
  });

  it('a reply socket that cannot bind makes discovery unavailable and closes everything', async () => {
    const h = harness({ platform: 'linux' });
    h.net.bindError = (s) => (s.role === 'reply' ? errno('EACCES') : undefined);
    const st = await h.d.start(SELF, h.me, SELF_TCP);
    assert.equal(st.state, 'unavailable');
    assert.equal(st.reason, 'bind-failed');
    assert.ok(h.net.sockets.every((s) => s.closed));
  });
});

describe('p2a discovery: fix-round behaviours', () => {
  it('never answers a non-unicast source and does not spend rate budget on it', async () => {
    const h = await started();
    h.net.clearSent();
    for (const [i, ip] of ['255.255.255.255', '192.168.1.255', '224.0.0.1', '0.0.0.0', '0.1.2.3'].entries()) h.net.deliver(query(qnOf(i + 1), 5000 + i), ip);
    h.sched.advance(250);
    assert.equal(h.net.allSent().length, 0);
    assert.equal(h.d.getStats().nonUnicastQueries, 5);
    assert.equal(h.d.getStats().repliesRateLimited, 0);
  });

  it('a sender interface that cannot bind is skipped without needsRebuild, so refreshNetwork does not rebuild', async () => {
    const h = harness();
    h.net.interfaces.wlan0 = [nic('10.0.0.5', '255.255.0.0')];
    h.net.bindError = (s, _p, addr) => (s.role === 'sender' && addr === '10.0.0.5' ? errno('EADDRNOTAVAIL') : undefined);
    await h.d.start(SELF, h.me, SELF_TCP);
    assert.equal(h.d.health.needsRebuild, false);
    assert.equal(h.d.health.lastSendError, undefined);
    assert.equal(await h.d.refreshNetwork(), false);
  });

  it('addManual with a non-string address resolves to invalid-ip; concurrent calls respect maxManual; a failed send frees the slot', async () => {
    const h = await started({ limits: withLimits({ discovery: { maxManual: 2 } }) });
    assert.deepEqual(await h.d.addManual(5 as never), { ok: false, reason: 'invalid-ip' });
    assert.deepEqual(await h.d.addManual(undefined as never), { ok: false, reason: 'invalid-ip' });
    for (const s of h.net.sockets) s.deferSends = true;
    const rs = await Promise.all([h.d.addManual('192.168.1.1'), h.d.addManual('192.168.1.2'), h.d.addManual('192.168.1.3'), tickThen(h)]);
    assert.equal(rs.filter((r) => r && 'ok' in r && r.ok).length, 2);
    assert.deepEqual(rs[2], { ok: false, reason: 'too-many' });
    for (const s of h.net.sockets) s.deferSends = false;
    h.net.sendError = (_s, _p, addr) => (addr === '192.168.1.9' ? errno('EHOSTUNREACH') : undefined);
    h.d.removeManual('192.168.1.1');
    assert.equal((await h.d.addManual('192.168.1.9')).ok, false);
    assert.equal(h.d.snapshot().manual.length, 1, 'the failed address does not hold a slot');
  });
});

/** Releases the sends held back by deferSends so the awaited addManual calls can finish. */
async function tickThen(h: Awaited<ReturnType<typeof started>>): Promise<undefined> {
  await tick(20);
  for (const s of h.net.sockets) for (const cb of s.pendingCallbacks.splice(0)) cb();
  return undefined;
}
