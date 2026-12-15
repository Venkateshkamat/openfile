// Independent adversarial validation of Phase 2a discovery (spec sections 2, 6, 9).
// Tests named "[BUG][severity] ..." assert the CORRECT behaviour and currently FAIL (they are defects).
// Tests named "[HAZARD] ..." document behaviour that is spec-conformant but risky; they pass today.
//
// Shared fakes (FakeSocket / FakeNetwork / packet builders) are reused read-only from test/unit/p2a/fakes.

import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { describe, it } from 'mocha';
import { b64 } from '../../../src/core/bytes';
import { Discovery, type PeerInfo } from '../../../src/core/discovery';
import { Identity } from '../../../src/core/keys';
import { withLimits } from '../../../src/core/limits';
import { discoverySignedInput, encodeAnnounce, encodeBye, encodeQuery } from '../../../src/core/protocol';
import { RealScheduler } from '../../../src/core/scheduler';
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
} from '../p2a/fakes';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const keysMod = require('../../../src/core/keys') as { verifySignature: (...a: unknown[]) => boolean };

/** Count Ed25519 verifications performed while `fn` runs (patches the live module export). */
function countVerifies<T>(fn: () => T): { result: T; verifies: number } {
  const orig = keysMod.verifySignature;
  let n = 0;
  keysMod.verifySignature = (...a: unknown[]) => {
    n++;
    return orig(...a);
  };
  try {
    return { result: fn(), verifies: n };
  } finally {
    keysMod.verifySignature = orig;
  }
}

type H = Awaited<ReturnType<typeof started>>;

function nic(address: string, netmask = '255.255.255.0') {
  return { address, netmask, family: 'IPv4', internal: false };
}

/** Send one query round and answer it with `r` echoing the qn from `ip`. */
function confirm(h: H, r: Remote, ip: string, over = {}): void {
  h.d.queryNow();
  h.net.deliver(announce(r, { ts: h.sched.now(), qn: lastQueryQn(h), ...over }), ip);
}

function names(h: H): string[] {
  return h.d.getPeers().map((p) => p.name).sort();
}

describe('p2a-validation discovery: intake limits cost nothing (spec section 6 "applied before parsing or verifying")', () => {
  it('a flood of valid signed announces from ONE ip costs at most 20 signature verifications', async () => {
    const h = await started();
    const pkts = Array.from({ length: 200 }, (_, i) => announce(remote(`F${i}`), { ts: h.sched.now() }));
    const { verifies } = countVerifies(() => {
      for (const p of pkts) h.net.deliver(p, '192.168.1.99');
    });
    assert.ok(verifies <= 20, `verifies=${verifies}`);
    assert.equal(h.d.getStats().rateLimitedIp, 180);
  });

  it('a flood from many ips costs at most 200 verifications per second globally', async () => {
    const h = await started();
    const pkts = Array.from({ length: 400 }, (_, i) => announce(remote(`G${i}`), { ts: h.sched.now() }));
    const { verifies } = countVerifies(() => {
      pkts.forEach((p, i) => h.net.deliver(p, `10.${i >> 8}.${i & 255}.1`));
    });
    assert.ok(verifies <= 200, `verifies=${verifies}`);
    assert.equal(h.d.getStats().rateLimitedGlobal, 200);
  });

  it('oversize datagrams cost no verification, no parse and no rate budget', async () => {
    const h = await started();
    const big = Buffer.alloc(1201, 0x7b);
    const valid = announce(remote('Valid'), { ts: h.sched.now() });
    const { verifies } = countVerifies(() => {
      for (let i = 0; i < 2000; i++) h.net.deliver(big, '192.168.1.99');
      h.net.deliver(valid, '192.168.1.99');
    });
    assert.equal(h.d.getStats().oversize, 2000);
    assert.equal(h.d.getStats().invalid, 0, 'never reached the parser');
    assert.equal(verifies, 1, 'only the valid packet was verified');
    assert.deepEqual(names(h), ['Valid'], 'oversize traffic did not consume the per-ip budget');
  });

  it('exactly 1200 bytes is parsed (not dropped as oversize)', async () => {
    const h = await started();
    h.net.deliver(Buffer.alloc(1200, 0x20), '192.168.1.99');
    assert.equal(h.d.getStats().oversize, 0);
    assert.equal(h.d.getStats().invalid, 1);
  });

  it('garbage and structurally invalid packets cost zero signature verifications', async () => {
    const h = await started();
    const r = remote('X');
    const ok = JSON.parse(announce(r, { ts: h.sched.now() }).toString()) as { p: string; s: string };
    const inner = JSON.parse(ok.p) as Record<string, unknown>;
    const idMismatch = { ...inner, id: '0'.repeat(32) };
    const bad: Buffer[] = [
      Buffer.from('not json'),
      Buffer.from('[]'),
      Buffer.from('{"p":5,"s":"x"}'),
      Buffer.from(JSON.stringify({ p: JSON.stringify(idMismatch), s: ok.s })),
      Buffer.from(JSON.stringify({ p: ok.p, s: 'AAAA' })),
      Buffer.from(JSON.stringify({ p: ok.p })),
    ];
    const { verifies } = countVerifies(() => {
      bad.forEach((b, i) => h.net.deliver(b, `10.0.0.${i + 1}`));
    });
    assert.equal(verifies, 0);
    assert.equal(h.d.getPeers().length, 0);
  });

  it('rate-limited packets are not even parsed: 100 garbage packets from one ip => at most 20 reach the parser', async () => {
    const h = await started();
    for (let i = 0; i < 100; i++) h.net.deliver(Buffer.from('garbage' + i), '192.168.1.99');
    assert.equal(h.d.getStats().invalid, 20);
    assert.equal(h.d.getStats().rateLimitedIp, 80);
  });
});

describe('p2a-validation discovery: malformed, nested and type-confused packets', () => {
  it('survives a corpus of hostile datagrams: no peers, no replies, no internal errors', async () => {
    const logs: string[] = [];
    const h = await started({ log: (m) => logs.push(m) });
    const r = remote('Evil');
    const good = JSON.parse(announce(r, { ts: h.sched.now() }).toString()) as { p: string; s: string };
    const inner = JSON.parse(good.p) as Record<string, unknown>;
    const wrap = (p: unknown, s: unknown = good.s): Buffer => Buffer.from(JSON.stringify({ p, s }));
    const mut = (patch: Record<string, unknown>): Buffer => wrap(JSON.stringify({ ...inner, ...patch }));
    const corpus: Buffer[] = [
      Buffer.from('['.repeat(1100)),
      Buffer.from('{"p":"' + '['.repeat(1000) + '","s":"x"}'),
      Buffer.from('{"p":"' + '{\\"a\\":'.repeat(150) + '1' + '}'.repeat(150) + '","s":"x"}'),
      Buffer.from(`{"p":${JSON.stringify(good.p)},"s":${JSON.stringify(good.s)},"__proto__":{"admin":true}}`),
      Buffer.from(`{"__proto__":{"p":"x"},"p":${JSON.stringify(good.p)},"s":${JSON.stringify(good.s)}}`),
      Buffer.from('﻿' + JSON.stringify({ p: good.p, s: good.s })),
      Buffer.from([0xff, 0xfe, 0x7b, 0x7d]),
      Buffer.from('{"p":"\\ud800","s":"x"}'),
      wrap(5),
      wrap(null),
      wrap(['a']),
      wrap({ v: 1 }),
      wrap(good.p, 5),
      wrap(good.p, null),
      wrap(good.p, ['x']),
      wrap(good.p, { a: 1 }),
      wrap('{"v":1,"kind":"announce"'),
      wrap('null'),
      wrap('[]'),
      wrap('5'),
      mut({ v: '1' }),
      mut({ v: 2 }),
      mut({ kind: ['announce'] }),
      mut({ kind: 'ANNOUNCE' }),
      mut({ id: ['x'] }),
      mut({ id: { toString: 'x' } }),
      mut({ pk: 5 }),
      mut({ pk: ['AAAA'] }),
      mut({ ts: '1700000000000' }),
      mut({ ts: -1 }),
      mut({ ts: 1.5 }),
      mut({ ts: 1e300 }),
      mut({ ts: null }),
      mut({ tcpPort: '45000' }),
      mut({ tcpPort: 0 }),
      mut({ tcpPort: 65536 }),
      mut({ tcpPort: 1.5 }),
      mut({ name: { a: 1 } }),
      mut({ name: ['Evil'] }),
      mut({ name: '‮​' }),
      mut({ qn: 5 }),
      mut({ qn: 'AAAA' }),
      mut({ extra: 1 }),
      Buffer.from(JSON.stringify({ p: good.p, s: good.s }).replace('{"p"', '{"__proto__":{"x":1},"p"')),
      Buffer.from(JSON.stringify({ p: JSON.stringify({ v: 1, kind: 'query', qn: ['x'], replyPort: 5000 }) })),
      Buffer.from(JSON.stringify({ p: JSON.stringify({ v: 1, kind: 'query', qn: b64(qnOf(1)), replyPort: '5000' }) })),
      Buffer.from(JSON.stringify({ p: JSON.stringify({ v: 1, kind: 'query', qn: b64(qnOf(1)), replyPort: 5000.5 }) })),
      Buffer.from(JSON.stringify({ p: JSON.stringify({ v: 1, kind: 'query', qn: b64(qnOf(1)), replyPort: 5000, x: 1 }) })),
      Buffer.alloc(0),
      Buffer.from('{}'),
      Buffer.from('"just a string"'),
      Buffer.from('0'),
    ];
    corpus.forEach((b, i) => {
      h.sched.advance(100); // keep every packet inside the rate budget
      h.net.deliver(b, `10.0.${i >> 8}.${(i & 255) + 1}`);
    });
    assert.deepEqual(logs.filter((l) => /intake error/.test(l)), [], 'no packet may make intake throw');
    assert.equal(h.d.getPeers().length, 0);
    assert.equal(h.d.getStats().repliesScheduled, 0);
    assert.equal(h.d.getStats().queriesReceived, 0);
  });

  it('a JSON object with a duplicate "p" key cannot smuggle a different payload past the signature', async () => {
    const h = await started();
    const a = remote('Real');
    const b = remote('Fake');
    const pa = JSON.parse(announce(a, { ts: h.sched.now() }).toString()) as { p: string; s: string };
    const pb = JSON.parse(announce(b, { ts: h.sched.now() }).toString()) as { p: string; s: string };
    // last "p" wins in JSON.parse; signature belongs to a's payload
    const raw = `{"p":${JSON.stringify(pa.p)},"s":${JSON.stringify(pa.s)},"p":${JSON.stringify(pb.p)}}`;
    h.net.deliver(Buffer.from(raw), '10.0.0.1');
    assert.equal(h.d.getPeers().length, 0);
  });
});

describe('p2a-validation discovery: forged and wrong-key signatures', () => {
  const split = (b: Buffer): { p: string; s: string } => JSON.parse(b.toString()) as { p: string; s: string };

  it('rejects: other key signs victim payload, victim id with attacker pk, tampered fields, cross-kind signature, truncated sig', async () => {
    const h = await started();
    const victim = remote('Victim');
    const attacker = Identity.generate();
    const v = split(announce(victim, { ts: h.sched.now() }));
    const inner = JSON.parse(v.p) as Record<string, unknown>;
    const sign = (id: Identity, kind: string, p: string): string => b64(id.sign(discoverySignedInput(kind as 'announce', p)));
    const cases: Array<[string, Buffer]> = [
      ['attacker signature over victim payload', Buffer.from(JSON.stringify({ p: v.p, s: sign(attacker, 'announce', v.p) }))],
      ['victim id + attacker pk (signed by attacker)', (() => {
        const p = JSON.stringify({ ...inner, pk: b64(attacker.publicKey) });
        return Buffer.from(JSON.stringify({ p, s: sign(attacker, 'announce', p) }));
      })()],
      ['attacker id + attacker pk but victim name replaced after signing', (() => {
        const real = split(encodeAnnounce(attacker, { name: 'Mal', host: 'h', editor: 'e', os: 'o', tcpPort: 5000, ts: h.sched.now() }));
        const p = real.p.replace('"Mal"', '"Boss"');
        return Buffer.from(JSON.stringify({ p, s: real.s }));
      })()],
      ['signature made for kind "bye" reused on an announce payload', Buffer.from(JSON.stringify({ p: v.p, s: sign(victim.id, 'bye', v.p) }))],
      ['signature over p without the domain prefix', Buffer.from(JSON.stringify({ p: v.p, s: b64(victim.id.sign(Buffer.from(v.p))) }))],
      ['all-zero signature', Buffer.from(JSON.stringify({ p: v.p, s: b64(Buffer.alloc(64)) }))],
      ['signature one bit flipped', (() => {
        const sig = Buffer.from(v.s, 'base64');
        sig[10]! ^= 1;
        return Buffer.from(JSON.stringify({ p: v.p, s: sig.toString('base64') }));
      })()],
      ['truncated signature', Buffer.from(JSON.stringify({ p: v.p, s: v.s.slice(0, 40) }))],
    ];
    for (const [label, buf] of cases) {
      h.sched.advance(100);
      h.net.deliver(buf, '10.0.0.7');
      assert.equal(h.d.getPeers().length, 0, label);
    }
    // sanity: the untouched packet is accepted
    h.sched.advance(100);
    h.net.deliver(Buffer.from(JSON.stringify(v)), '10.0.0.7');
    assert.deepEqual(names(h), ['Victim']);
  });

  it('forged byes (wrong key, bad signature) never remove a peer', async () => {
    const h = await started();
    const r = remote('Keeper');
    h.net.deliver(announce(r, { ts: h.sched.now() }), '10.0.0.1');
    const attacker = Identity.generate();
    const good = split(bye(r, h.sched.now() + 5));
    const forged = [
      Buffer.from(JSON.stringify({ p: good.p, s: b64(attacker.sign(discoverySignedInput('bye', good.p))) })),
      Buffer.from(JSON.stringify({ p: good.p, s: b64(Buffer.alloc(64, 1)) })),
      Buffer.from(JSON.stringify({ p: good.p, s: split(announce(r, { ts: 1 })).s })),
    ];
    for (const f of forged) {
      h.sched.advance(100);
      h.net.deliver(f, '10.0.0.2');
    }
    assert.deepEqual(names(h), ['Keeper']);
  });

  it('a forged announce with OUR id and key hash cannot satisfy the loopback check', async () => {
    const h = await started();
    const attacker = Identity.generate();
    // claim our id but with the attacker key: id-mismatch; or our pk with a bad signature
    const mine = split(
      encodeAnnounce(h.me, { ...SELF, tcpPort: SELF_TCP, ts: h.sched.now() + 1, host: 'x' }),
    );
    const forgedSig = Buffer.from(JSON.stringify({ p: mine.p, s: b64(attacker.sign(discoverySignedInput('announce', mine.p))) }));
    h.net.deliver(forgedSig, '10.0.0.3');
    h.sched.advance(2000);
    assert.equal(h.d.health.loopbackOk, false);
  });
});

describe('p2a-validation discovery: replays, nonces and confirmation (spec section 6 Addresses)', () => {
  it('only a nonce we issued and that is still fresh (<= 10 s) confirms; expiry is exact', async () => {
    const h = await started();
    const a = remote('A');
    h.d.queryNow();
    const qn = lastQueryQn(h);
    h.sched.advance(10_000);
    h.net.deliver(announce(a, { ts: h.sched.now(), qn }), '10.0.0.1');
    assert.equal(h.d.getPeer(a.id.deviceId)!.confirmed, true, 'exactly 10 s is still fresh');

    h.d.queryNow();
    const qn2 = lastQueryQn(h);
    h.sched.advance(10_001);
    const b = remote('B');
    h.net.deliver(announce(b, { ts: h.sched.now(), qn: qn2 }), '10.0.0.2');
    assert.equal(h.d.getPeer(b.id.deviceId)!.confirmed, false, '10.001 s is expired');

    const c = remote('C');
    h.net.deliver(announce(c, { ts: h.sched.now(), qn: qnOf(999) }), '10.0.0.3');
    assert.equal(h.d.getPeer(c.id.deviceId)!.confirmed, false, 'a nonce we never issued');
  });

  it('nonces do not survive stop/start (an old qn cannot confirm in the new session)', async () => {
    const h = await started();
    h.d.queryNow();
    const qn = lastQueryQn(h);
    await h.d.stop();
    await h.d.start(SELF, h.me, SELF_TCP);
    const a = remote('A');
    h.net.deliver(announce(a, { ts: h.sched.now(), qn }), '10.0.0.1');
    assert.equal(h.d.getPeer(a.id.deviceId)!.confirmed, false);
  });

  it('an unsolicited announce (any ts, any ip, bogus qn) never confirms and never moves a confirmed first address', async () => {
    const h = await started();
    const r = remote('Target');
    confirm(h, r, '10.0.0.1');
    const first = (): string => h.d.getPeer(r.id.deviceId)!.addresses[0]!.ip;
    assert.equal(first(), '10.0.0.1');
    const forgedNonce = [qnOf(1), qnOf(2), undefined];
    let ts = h.sched.now();
    for (const ip of ['10.0.0.2', '10.0.0.3', '10.0.0.4', '10.0.0.1']) {
      for (const qn of forgedNonce) {
        h.sched.advance(60);
        ts += 1000;
        h.net.deliver(announce(r, { ts, qn, tcpPort: 40000 + ts % 1000 }), ip);
        assert.equal(first(), '10.0.0.1');
      }
    }
    const p = h.d.getPeer(r.id.deviceId)!;
    assert.equal(p.addresses[0]!.lastConfirmed !== null, true);
    assert.ok(p.addresses.length <= 4);
    assert.equal(p.addresses.filter((a) => a.lastConfirmed !== null).length, 1, 'exactly the one we confirmed');
  });

  it('an unsolicited announce for a peer we have never confirmed adds an unconfirmed candidate only', async () => {
    const h = await started();
    const r = remote('Lone');
    h.net.deliver(announce(r, { ts: h.sched.now() }), '10.0.0.9');
    const p = h.d.getPeer(r.id.deviceId)!;
    assert.equal(p.confirmed, false);
    assert.equal(p.stale, true);
    assert.equal(p.addresses[0]!.lastConfirmed, null);
  });

  it('[HAZARD] a captured confirming reply replayed from ANOTHER ip inside the 10 s window confirms that ip', async () => {
    // qn is not bound to the replier's source address, so an attacker that makes the target answer
    // the attacker (a query copying our qn, replyPort = attacker) can relay the signed reply from its own IP.
    // Spec-conformant (spec: "an announce carrying one of our outstanding qn confirms its source address") but
    // worth knowing: confirmation is only as strong as the 10 s TTL.
    const h = await started();
    const r = remote('Target');
    h.d.queryNow();
    const qn = lastQueryQn(h);
    const pkt = announce(r, { ts: h.sched.now(), qn });
    h.net.deliver(pkt, '10.0.0.1');
    h.sched.advance(100);
    h.net.deliver(pkt, '10.6.6.6');
    const p = h.d.getPeer(r.id.deviceId)!;
    assert.ok(p.addresses.some((a) => a.ip === '10.6.6.6' && a.lastConfirmed !== null));
  });

  it('an identical datagram from the same ip is a duplicate (dedupe key id,ts,ip,qn)', async () => {
    const h = await started();
    const r = remote('Dup');
    const pkt = announce(r, { ts: h.sched.now() });
    h.net.deliver(pkt, '10.0.0.1');
    h.net.deliver(pkt, '10.0.0.1');
    assert.equal(h.d.getStats().duplicates, 1);
    // same ts and ip but a different qn is NOT a duplicate (two replies in the same millisecond)
    h.d.queryNow();
    h.net.deliver(announce(r, { ts: h.sched.now(), qn: lastQueryQn(h) }), '10.0.0.1');
    assert.equal(h.d.getStats().duplicates, 1);
    assert.equal(h.d.getPeer(r.id.deviceId)!.confirmed, true);
  });

  it('own announces/byes replayed from other ips are ignored: no peer, no loopback proof for an older ts', async () => {
    const h = await started();
    h.net.clearSent();
    h.d.queryNow();
    const own = h.net.allSent().find((s) => s.port === 41917 && decode(s).kind === 'query');
    assert.ok(own);
    h.sched.advance(2000); // loopback check times out
    assert.equal(h.d.health.loopbackOk, false);
    h.net.clearSent();
    await h.d.updateSelf({ ...SELF, name: 'Me2' }, SELF_TCP);
    const ann = h.net.allSent().find((s) => decode(s).kind === 'announce')!;
    h.sched.advance(2000);
    // replay the (fresh, valid) own announce from a foreign ip after the check window: no timer, so no proof
    h.net.deliver(ann.buf, '10.6.6.6');
    assert.equal(h.d.getPeers().length, 0);
    assert.equal(h.d.getStats().ownIgnored >= 1, true);
    const byeOwn = encodeBye(h.me, h.sched.now() + 1);
    h.net.deliver(byeOwn, '10.6.6.7');
    assert.equal(h.d.getPeers().length, 0);
  });
});

describe('p2a-validation discovery: per-ip cap, 256-peer cap, eviction (orchestrator decision)', () => {
  const small = withLimits({ discovery: { maxPeers: 3 } });

  it('at most 4 peers per source ip', async () => {
    const h = await started();
    for (let i = 0; i < 8; i++) h.net.deliver(announce(remote(`P${i}`), { ts: h.sched.now() }), '10.0.0.50');
    assert.equal(h.d.getPeers().length, 4);
    assert.equal(h.d.getStats().perIpCapped, 4);
  });

  it('[HAZARD->FIXED] four junk peers on an ip no longer block a legitimate PINNED+confirmed peer on that same ip: it evicts the oldest unconfirmed non-pinned junk peer', async () => {
    // Source ips are spoofable on a LAN, so an attacker can pre-fill the slots of an ip a real peer will use later.
    // Changed behaviour: a confirming reply (matching our fresh qn) or a pinned id is not blocked by the per-ip cap.
    const pinned = new Set<string>();
    const h = await started({ isPinned: (id) => pinned.has(id) });
    for (let i = 0; i < 4; i++) {
      h.sched.advance(10);
      h.net.deliver(announce(remote(`Junk${i}`), { ts: h.sched.now() }), '10.0.0.77');
    }
    const real = remote('Real');
    pinned.add(real.id.deviceId);
    confirm(h, real, '10.0.0.77');
    assert.ok(h.d.getPeer(real.id.deviceId), 'the real, pinned, confirmed peer is kept');
    assert.deepEqual(names(h), ['Junk1', 'Junk2', 'Junk3', 'Real'], 'the OLDEST junk peer was evicted');
    // each of the two conditions suffices on its own
    const h2 = await started({ isPinned: (id) => pinned.has(id) });
    for (let i = 0; i < 4; i++) h2.net.deliver(announce(remote(`J${i}`), { ts: h2.sched.now() }), '10.0.0.78');
    const onlyConfirmed = remote('Confirmed');
    confirm(h2, onlyConfirmed, '10.0.0.78');
    assert.ok(h2.d.getPeer(onlyConfirmed.id.deviceId));
    const onlyPinned = remote('Pinned');
    pinned.add(onlyPinned.id.deviceId);
    h2.net.deliver(announce(onlyPinned, { ts: h2.sched.now() }), '10.0.0.78');
    assert.ok(h2.d.getPeer(onlyPinned.id.deviceId));
    // an ordinary newcomer is still capped, and so is a confirmed one when there is nothing evictable on that ip
    h2.net.deliver(announce(remote('Plain'), { ts: h2.sched.now() }), '10.0.0.78');
    assert.equal(h2.d.getPeers().find((p) => p.name === 'Plain'), undefined);
  });

  it('holds 256 peers and never more, under a flood of fresh identities', async () => {
    const h = await started();
    for (let i = 0; i < 600; i++) {
      if (i % 100 === 0) h.sched.advance(1000);
      h.net.deliver(announce(remote(`P${i}`), { ts: h.sched.now() }), `10.${i >> 8}.${i & 255}.1`);
    }
    assert.equal(h.d.getPeers().length, 256);
  });

  it('[BUG][medium] an UNCONFIRMED newcomer must never evict a CONFIRMED peer (table full of confirmed peers => newcomer dropped)', async () => {
    const h = await started({ limits: small });
    for (const [i, n] of ['A', 'B', 'C'].entries()) {
      h.sched.advance(100);
      confirm(h, remote(n), `10.0.0.${i + 1}`);
    }
    h.sched.advance(100);
    h.net.deliver(announce(remote('Spoof'), { ts: h.sched.now() }), '10.0.0.9');
    assert.deepEqual(names(h), ['A', 'B', 'C'], 'confirmed peers must survive an unconfirmed newcomer');
    assert.equal(h.d.getStats().tableFull, 1);
  });

  it('[BUG][medium] a flood of unconfirmed spoofed newcomers cannot wipe a full table of confirmed peers (256 slots)', async () => {
    const h = await started();
    // confirm 256 peers in 3 batches (global intake budget is 200/s)
    h.d.queryNow();
    const qn = lastQueryQn(h);
    const real: Remote[] = [];
    for (let i = 0; i < 256; i++) real.push(remote(`R${i}`));
    real.forEach((r, i) => {
      if (i % 100 === 0) h.sched.advance(1000);
      h.net.deliver(announce(r, { ts: h.sched.now(), qn }), `10.1.${i >> 8}.${i & 255}`);
    });
    assert.equal(h.d.getPeers().filter((p) => p.confirmed).length, 256);
    for (let i = 0; i < 600; i++) {
      if (i % 100 === 0) h.sched.advance(1000);
      h.net.deliver(announce(remote(`S${i}`), { ts: h.sched.now() }), `10.2.${i >> 8}.${i & 255}`);
    }
    const confirmedLeft = h.d.getPeers().filter((p) => p.confirmed).length;
    assert.equal(confirmedLeft, 256, `only ${confirmedLeft}/256 confirmed peers survived the spoof flood`);
  });

  it('an unconfirmed newcomer evicts only the oldest UNCONFIRMED peer', async () => {
    const h = await started({ limits: small });
    confirm(h, remote('C1'), '10.0.0.1');
    h.sched.advance(100);
    h.net.deliver(announce(remote('U-old'), { ts: h.sched.now() }), '10.0.0.2');
    h.sched.advance(100);
    h.net.deliver(announce(remote('U-new'), { ts: h.sched.now() }), '10.0.0.3');
    h.sched.advance(100);
    h.net.deliver(announce(remote('U-newest'), { ts: h.sched.now() }), '10.0.0.4');
    assert.deepEqual(names(h), ['C1', 'U-new', 'U-newest']);
  });

  it('[BUG][medium] an unconfirmed newcomer never evicts pinned peers or confirmed peers, even when only those remain', async () => {
    const pinned = new Set<string>();
    const h = await started({ limits: small, isPinned: (id) => pinned.has(id) });
    const p1 = remote('Pinned');
    pinned.add(p1.id.deviceId);
    h.net.deliver(announce(p1, { ts: h.sched.now() }), '10.0.0.1'); // pinned, unconfirmed
    h.sched.advance(10);
    confirm(h, remote('Conf1'), '10.0.0.2');
    h.sched.advance(10);
    confirm(h, remote('Conf2'), '10.0.0.3');
    h.sched.advance(10);
    h.net.deliver(announce(remote('Newcomer'), { ts: h.sched.now() }), '10.0.0.4');
    assert.deepEqual(names(h), ['Conf1', 'Conf2', 'Pinned']);
  });

  it('a CONFIRMED newcomer evicts unconfirmed peers first, even if a confirmed one is older', async () => {
    const h = await started({ limits: small });
    confirm(h, remote('OldConf'), '10.0.0.1');
    h.sched.advance(100);
    h.net.deliver(announce(remote('U1'), { ts: h.sched.now() }), '10.0.0.2');
    h.sched.advance(100);
    h.net.deliver(announce(remote('U2'), { ts: h.sched.now() }), '10.0.0.3');
    h.sched.advance(100);
    confirm(h, remote('NewConf'), '10.0.0.4');
    assert.deepEqual(names(h), ['NewConf', 'OldConf', 'U2']);
  });

  it('a CONFIRMED newcomer evicts the oldest confirmed NON-PINNED peer when no unconfirmed one exists; all pinned => dropped', async () => {
    const pinned = new Set<string>();
    const h = await started({ limits: small, isPinned: (id) => pinned.has(id) });
    const a = remote('A');
    const b = remote('B');
    const c = remote('C');
    pinned.add(a.id.deviceId);
    confirm(h, a, '10.0.0.1'); // oldest, pinned
    h.sched.advance(100);
    confirm(h, b, '10.0.0.2');
    h.sched.advance(100);
    confirm(h, c, '10.0.0.3');
    h.sched.advance(100);
    confirm(h, remote('D'), '10.0.0.4');
    assert.deepEqual(names(h), ['A', 'C', 'D'], 'oldest NON-pinned confirmed (B) went');
    pinned.add(c.id.deviceId);
    pinned.add(h.d.getPeers().find((p) => p.name === 'D')!.id);
    h.sched.advance(100);
    confirm(h, remote('E'), '10.0.0.5');
    assert.deepEqual(names(h), ['A', 'C', 'D']);
  });
});

describe('p2a-validation discovery: replies, rate limits and amplification', () => {
  it('replyPort below 1024 is ignored (1023), 1024 is answered; 1 reply per (ip,port) per second', async () => {
    const h = await started();
    h.net.clearSent();
    // encodeQuery refuses < 1024, so hand-build the 1023 packet
    const p = JSON.stringify({ v: 1, kind: 'query', qn: b64(qnOf(1)), replyPort: 1023 });
    h.net.deliver(Buffer.from(JSON.stringify({ p })), '10.0.0.1');
    h.net.deliver(query(qnOf(2), 1024), '10.0.0.1');
    h.net.deliver(query(qnOf(3), 1024), '10.0.0.1');
    h.sched.advance(250);
    const sent = h.net.allSent();
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.port, 1024);
    h.sched.advance(1000);
    h.net.deliver(query(qnOf(4), 1024), '10.0.0.1');
    h.sched.advance(250);
    assert.equal(h.net.allSent().length, 2);
  });

  it('never more than 50 replies per second globally and every reply goes to the datagram source ip', async () => {
    const h = await started();
    h.net.clearSent();
    for (let i = 0; i < 150; i++) h.net.deliver(query(qnOf(i + 1), 5000 + i), `10.${i >> 8}.${i & 255}.1`);
    h.sched.advance(250);
    const sent = h.net.allSent();
    assert.equal(sent.length, 50);
    for (const s of sent) assert.match(s.address, /^10\.0\./);
  });

  it('reply amplification: bytes sent / bytes received stays within the one-reply-per-query worst case and a hard global byte rate', async () => {
    const worst: typeof SELF = { name: '😀'.repeat(32), host: '😀'.repeat(64), editor: '😀'.repeat(32), os: '😀'.repeat(16) };
    const h = harness();
    await h.d.start(worst, h.me, SELF_TCP);
    h.net.clearSent();
    let received = 0;
    let seconds = 0;
    // 10 s flood: every second 300 queries from 300 spoofed ips (well above all limits)
    for (let s = 0; s < 10; s++) {
      for (let i = 0; i < 300; i++) {
        const q = query(qnOf(s * 1000 + i + 1), 5000 + (i % 7));
        received += q.length;
        h.net.deliver(q, `10.${s}.${i >> 8}.${(i & 255) + 1}`);
      }
      h.sched.advance(1000);
      seconds++;
    }
    const sent = h.net.allSent();
    const sentBytes = sent.reduce((n, x) => n + x.buf.length, 0);
    const factor = sentBytes / received;
    console.log(
      `      [amplification] queries ${received} B in, replies ${sent.length} (${sentBytes} B) out, factor ${factor.toFixed(2)}x, max reply ${Math.max(...sent.map((x) => x.buf.length))} B`,
    );
    assert.ok(sent.length <= 50 * seconds + 50, `replies=${sent.length}`);
    assert.ok(Math.max(...sent.map((x) => x.buf.length)) <= 1200);
    assert.ok(factor <= 12, `amplification ${factor}`);
  });

  it('one spoofed source ip cannot get more than 20 replies/s (intake budget) even with 20 distinct reply ports', async () => {
    const h = await started();
    h.net.clearSent();
    for (let i = 0; i < 100; i++) h.net.deliver(query(qnOf(i + 1), 2000 + i), '10.0.0.5');
    h.sched.advance(250);
    assert.ok(h.net.allSent().length <= 20);
  });

  it('[BUG][low] never replies to a non-unicast "source": broadcast, subnet-directed broadcast, multicast, 0.0.0.0 (spoofed query => amplification onto the whole LAN)', async () => {
    const h = await started();
    h.net.clearSent();
    const bogus = ['255.255.255.255', '192.168.1.255', '224.0.0.251', '239.255.70.70', '0.0.0.0'];
    bogus.forEach((ip, i) => h.net.deliver(query(qnOf(i + 1), 5000 + i), ip));
    h.sched.advance(250);
    const to = h.net.allSent().map((s) => s.address);
    assert.deepEqual(to, [], `replied to ${to.join(', ')}`);
  });

  it('a query we issued ourselves looping back is not answered', async () => {
    const h = await started();
    h.d.queryNow();
    const qn = lastQueryQn(h);
    h.net.clearSent();
    h.net.deliver(query(qn, 41917), '192.168.1.10');
    h.sched.advance(250);
    assert.equal(h.net.allSent().length, 0);
  });
});

describe('p2a-validation discovery: bye, replay and clocks', () => {
  it('a bye needs ts >= stored ts; an older captured bye cannot remove a peer that has since re-announced', async () => {
    const h = await started();
    const r = remote('Peer');
    const t = h.sched.now();
    h.net.deliver(announce(r, { ts: t }), '10.0.0.1');
    const capturedBye = bye(r, t);
    h.sched.advance(100);
    h.net.deliver(announce(r, { ts: t + 50 }), '10.0.0.1');
    h.net.deliver(capturedBye, '10.0.0.66');
    assert.deepEqual(names(h), ['Peer']);
    // equal ts is allowed
    h.net.deliver(bye(r, t + 50), '10.0.0.67');
    assert.deepEqual(names(h), []);
  });

  it('a replayed bye (same bytes) from another ip after the peer returned does nothing', async () => {
    const h = await started();
    const r = remote('Peer');
    const t = h.sched.now();
    h.net.deliver(announce(r, { ts: t }), '10.0.0.1');
    const b = bye(r, t + 10);
    h.net.deliver(b, '10.0.0.1');
    assert.deepEqual(names(h), []);
    h.sched.advance(100);
    h.net.deliver(announce(r, { ts: t + 1000 }), '10.0.0.1');
    h.net.deliver(b, '10.0.0.2');
    h.net.deliver(b, '10.0.0.3');
    assert.deepEqual(names(h), ['Peer']);
  });

  it('[HAZARD->FIXED] after a bye an old captured announce no longer resurrects a ghost: a 60 s tombstone ignores announces with ts <= the bye ts', async () => {
    // Changed behaviour: bounded LRU of id -> bye ts kept for 60 s (monotonic). Before the fix a replayer could keep
    // a departed peer on screen by replaying from a fresh source ip every < 60 s.
    const h = await started();
    const r = remote('Ghost');
    const t = h.sched.now();
    const old = announce(r, { ts: t });
    h.net.deliver(old, '10.0.0.1');
    h.net.deliver(bye(r, t + 5), '10.0.0.1');
    assert.deepEqual(names(h), []);
    for (let i = 0; i < 5; i++) {
      h.sched.advance(10_000);
      h.net.deliver(old, `10.0.1.${i + 1}`);
      assert.equal(h.d.getPeer(r.id.deviceId), undefined, `replay ${i} ignored inside the tombstone window`);
    }
    h.sched.advance(10_000); // 60 s since the bye: the tombstone expires and the ts is forgotten (spec)
    h.net.deliver(old, '10.0.2.1');
    assert.ok(h.d.getPeer(r.id.deviceId), 'a peer whose clock stepped back can reappear after the window');
    // a genuinely newer announce is never blocked
    const h2 = await started();
    h2.net.deliver(announce(r, { ts: t }), '10.0.0.1');
    h2.net.deliver(bye(r, t + 5), '10.0.0.1');
    h2.net.deliver(announce(r, { ts: t + 6 }), '10.0.0.1');
    assert.ok(h2.d.getPeer(r.id.deviceId));
  });

  it('peer expiry uses the monotonic clock: wall-clock jumps neither expire nor immortalise peers', async () => {
    const h = await started();
    const r = remote('Clocky');
    h.net.deliver(announce(r, { ts: h.sched.now() }), '10.0.0.1');
    h.sched.jumpWall(+86_400_000);
    assert.equal(h.d.getPeers().length, 1);
    h.sched.advance(59_999);
    h.sched.jumpWall(-86_400_000 * 2);
    assert.equal(h.d.getPeers().length, 1);
    h.sched.advance(1);
    assert.equal(h.d.getPeers().length, 0);
  });

  it('our own announce/bye ts never decrease across stop/start and wall-clock step-backs; bye ts >= last announce ts', async () => {
    const h = await started();
    const tsOf = (): number[] =>
      h.net.allSent().flatMap((s) => {
        const p = decode(s);
        return p.kind === 'announce' || p.kind === 'bye' ? [p.ts] : [];
      });
    await h.d.updateSelf({ ...SELF, name: 'A' }, SELF_TCP);
    h.sched.jumpWall(-3_600_000);
    await h.d.updateSelf({ ...SELF, name: 'B' }, SELF_TCP);
    await h.d.stop();
    h.sched.jumpWall(-3_600_000);
    await h.d.start(SELF, h.me, SELF_TCP);
    const ts = tsOf();
    for (let i = 1; i < ts.length; i++) assert.ok(ts[i]! >= ts[i - 1]!, `ts went backwards at ${i}: ${ts.join(',')}`);
  });

  it('an announce for an unchanged peer view does not emit peers-changed spam (equal ts via second interface)', async () => {
    const h = harness();
    h.net.interfaces.wlan0 = [nic('10.0.0.5', '255.255.0.0')];
    await h.d.start(SELF, h.me, SELF_TCP);
    let changes = 0;
    h.d.on('peers-changed', () => changes++);
    const r = remote('Multi');
    const pkt = announce(r, { ts: h.sched.now() });
    h.net.deliver(pkt, '192.168.1.40');
    h.net.deliver(pkt, '10.0.0.40');
    assert.equal(h.d.getPeer(r.id.deviceId)!.addresses.length, 2);
    assert.ok(changes <= 2);
  });
});

describe('p2a-validation discovery: lifecycle, timers and sockets (spec section 2)', () => {
  const live = (h: H) => h.sched.pending();

  it('zero live timers when idle; exactly one repeating timer while the refresh is active', async () => {
    const h = await started();
    h.sched.advance(2001); // loopback one-shot fires
    assert.deepEqual(live(h), []);
    h.d.setRefreshActive(true);
    h.d.setRefreshActive(true);
    h.d.setRefreshActive(true);
    assert.equal(live(h).length, 1);
    assert.equal(live(h)[0]!.repeating, true);
    assert.equal(live(h)[0]!.tag, 'discovery-refresh');
    assert.equal(live(h)[0]!.ms, 20_000);
    h.sched.advance(20_000);
    h.sched.advance(2_000);
    assert.equal(live(h).filter((t) => t.repeating).length, 1);
    assert.equal(live(h).filter((t) => !t.repeating).length, 0);
    h.d.setRefreshActive(false);
    h.d.setRefreshActive(false);
    assert.deepEqual(live(h), []);
  });

  it('no timer leaks across 25 start/stop/start cycles with refresh, queries, replies and pending bye', async () => {
    const h = await started();
    for (let i = 0; i < 25; i++) {
      h.d.setRefreshActive(true);
      h.d.queryNow();
      h.net.deliver(query(qnOf(1000 + i), 5000), `10.0.${i}.1`);
      await h.d.stop();
      assert.deepEqual(live(h), [], `cycle ${i} after stop`);
      h.d.setRefreshActive(true); // wished while stopped
      assert.deepEqual(live(h), []);
      await h.d.start(SELF, h.me, SELF_TCP);
      assert.equal(live(h).filter((t) => t.repeating).length, 1, 'a wish made while stopped arms exactly one timer on start');
      h.d.setRefreshActive(false);
      h.sched.advance(2500);
    }
    assert.deepEqual(live(h), []);
    assert.equal(h.net.listeners.length, 1);
  });

  it('a burst of queryNow/announce keeps at most one settle timer and one loopback timer', async () => {
    const h = await started();
    for (let i = 0; i < 100; i++) h.d.queryNow();
    for (let i = 0; i < 30; i++) await h.d.updateSelf({ ...SELF, name: `N${i}` }, SELF_TCP);
    assert.ok(live(h).length <= 2, `pending=${live(h).length}`);
    h.sched.advance(2500);
    assert.deepEqual(live(h), []);
  });

  it('refresh timer stays single across rebuilds and port-in-use recovery; none while unavailable', async () => {
    const h = harness();
    let busy = true;
    h.net.bindError = (s, port) => (s.isListener && port === 41917 && busy ? errno('EADDRINUSE') : undefined);
    await h.d.start(SELF, h.me, SELF_TCP);
    h.d.setRefreshActive(true);
    assert.deepEqual(live(h), []);
    busy = false;
    assert.equal(await h.d.refreshNetwork(), true);
    assert.equal(live(h).filter((t) => t.repeating).length, 1);
    h.net.interfaces.wlan0 = [nic('10.0.0.5', '255.255.0.0')];
    assert.equal(await h.d.refreshNetwork(), true);
    assert.equal(live(h).filter((t) => t.repeating).length, 1);
    busy = true;
    h.net.interfaces.wlan1 = [nic('10.9.0.5', '255.255.0.0')];
    // listener port now "busy" but the rebuild path must degrade to unavailable and drop the timer
    await h.d.refreshNetwork();
    assert.equal(h.d.state.state, 'unavailable');
    assert.equal(live(h).filter((t) => t.repeating).length, 0);
    busy = false;
    assert.equal(await h.d.refreshNetwork(), true);
    assert.equal(live(h).filter((t) => t.repeating).length, 1);
  });

  it('stop() closes every socket ever opened, including listeners replaced by rebuilds and those from a failed bind', async () => {
    const h = harness();
    h.net.bindError = (s, port, addr) => (!s.isListener && addr === '10.0.0.5' ? errno('EADDRNOTAVAIL') : undefined);
    h.net.interfaces.wlan0 = [nic('10.0.0.5', '255.255.0.0')];
    await h.d.start(SELF, h.me, SELF_TCP);
    h.net.interfaces.wlan2 = [nic('10.7.0.5', '255.255.0.0')];
    await h.d.refreshNetwork();
    h.net.interfaces.wlan3 = [nic('10.8.0.5', '255.255.0.0')];
    await h.d.refreshNetwork();
    await h.d.stop();
    const open = h.net.sockets.filter((s) => !s.closed);
    assert.deepEqual(open.map((s) => s.bound?.address ?? '(unbound)'), []);
  });

  it('after a failed start (port in use) every socket is closed; stop() afterwards is clean', async () => {
    const h = harness();
    h.net.bindError = (s, port) => (s.isListener && port === 41917 ? errno('EADDRINUSE') : undefined);
    const st = await h.d.start(SELF, h.me, SELF_TCP);
    assert.equal(st.state, 'unavailable');
    assert.equal(st.reason, 'port-in-use');
    assert.deepEqual(h.net.sockets.filter((s) => !s.closed), []);
    await h.d.stop();
    assert.equal(h.d.state.state, 'stopped');
  });

  it('late socket errors after stop never throw', async () => {
    const h = await started();
    const socks = [...h.net.sockets];
    await h.d.stop();
    for (const s of socks) assert.doesNotThrow(() => s.emit('error', errno('EPERM')));
    assert.equal(h.d.health.needsRebuild, false);
  });

  it('an error marks the network; ONE refreshNetwork rebuilds; a second does nothing (rebuild only on change)', async () => {
    const h = await started();
    h.net.listener.emit('error', errno('ENETDOWN'));
    assert.equal(h.d.health.needsRebuild, true);
    assert.equal(await h.d.refreshNetwork(), true);
    assert.equal(await h.d.refreshNetwork(), false);
    assert.equal(await h.d.refreshNetwork(), false);
  });

  it('[BUG][low] an interface whose sender socket can never bind must not cause a full socket rebuild + re-announce on EVERY focus event', async () => {
    const h = harness();
    h.net.interfaces.wlan0 = [nic('10.0.0.5', '255.255.0.0')];
    h.net.bindError = (s, _port, addr) => (!s.isListener && addr === '10.0.0.5' ? errno('EADDRNOTAVAIL') : undefined);
    await h.d.start(SELF, h.me, SELF_TCP);
    assert.equal(h.d.state.state, 'running');
    const sockBefore = h.net.sockets.length;
    const rebuilds = [await h.d.refreshNetwork(), await h.d.refreshNetwork(), await h.d.refreshNetwork()];
    assert.deepEqual(rebuilds, [false, false, false], `rebuilt on unchanged interfaces; ${h.net.sockets.length - sockBefore} new sockets`);
  });

  it('port in use => unavailable (spec message), no manual add, no queries, then a later retry recovers and announces', async () => {
    const h = harness();
    let busy = true;
    h.net.bindError = (s, port) => (s.isListener && port === 41917 && busy ? errno('EADDRINUSE') : undefined);
    const events: string[] = [];
    h.d.on('state-changed', (s) => events.push(s.state));
    const st = await h.d.start(SELF, h.me, SELF_TCP);
    assert.equal(st.state, 'unavailable');
    assert.equal(st.message, 'Discovery unavailable on this computer (port 41917 in use)');
    assert.deepEqual(await h.d.addManual('192.168.1.5'), { ok: false, reason: 'unavailable' });
    h.d.queryNow();
    assert.equal(h.net.allSent().length, 0);
    assert.equal(await h.d.refreshNetwork(), false, 'still busy');
    busy = false;
    assert.equal(await h.d.refreshNetwork(), true);
    assert.equal(h.d.state.state, 'running');
    assert.ok(sentOfKind(h.net.allSent(), 'announce').length > 0);
    assert.deepEqual(events, ['starting', 'unavailable', 'starting', 'unavailable', 'starting', 'running']);
  });

  it('[BUG][low] a failed bind must not leave a stale EADDRINUSE "send error" / needsRebuild in the health snapshot', async () => {
    const h = harness();
    h.net.bindError = (s, port) => (s.isListener && port === 41917 ? errno('EADDRINUSE') : undefined);
    await h.d.start(SELF, h.me, SELF_TCP);
    const hl = h.d.health;
    assert.equal(hl.lastSendError, undefined, `lastSendError=${JSON.stringify(hl.lastSendError)}`);
    assert.equal(hl.needsRebuild, false);
  });
});

describe('p2a-validation discovery: health classification', () => {
  const sendFail = (h: ReturnType<typeof harness>, code: string, only?: (port: number, addr: string) => boolean) => {
    h.net.sendError = (_s, port, addr) => (only && !only(port, addr) ? null : errno(code));
  };

  it('EPERM/EACCES => permission, EHOSTUNREACH/ENETUNREACH/ENETDOWN => unreachable, others => other (not suspect)', async () => {
    const cases: Array<[string, string, boolean]> = [
      ['EPERM', 'permission', true],
      ['EACCES', 'permission', true],
      ['EHOSTUNREACH', 'unreachable', true],
      ['ENETUNREACH', 'unreachable', true],
      ['ENETDOWN', 'unreachable', true],
      ['ENOBUFS', 'other', false],
      ['EMSGSIZE', 'other', false],
    ];
    for (const [code, cls, suspect] of cases) {
      const h = harness();
      sendFail(h, code);
      await h.d.start(SELF, h.me, SELF_TCP);
      const hl = h.d.health;
      assert.equal(hl.lastSendError?.class, cls, code);
      assert.equal(hl.suspect, suspect, code);
      assert.equal(hl.needsRebuild, true);
    }
  });

  it('unicast reply/manual send failures never mark the network or the health hint', async () => {
    const h = await started();
    h.net.sendError = (_s, port) => (port === 5000 ? errno('EPERM') : null);
    h.net.deliver(query(qnOf(1), 5000), '192.168.1.99');
    h.sched.advance(250);
    assert.equal(h.d.health.lastSendError, undefined);
    assert.equal(h.d.health.needsRebuild, false);
  });

  it('no own announce within 2 s => loopbackOk false + suspect; later proof flips it back and clears the send error', async () => {
    const h = await started();
    assert.equal(h.d.health.loopbackOk, undefined);
    h.sched.advance(2000);
    assert.equal(h.d.health.loopbackOk, false);
    assert.equal(h.d.health.suspect, true);
    h.net.clearSent();
    await h.d.updateSelf({ ...SELF, name: 'Renamed' }, SELF_TCP);
    const ann = h.net.allSent().find((s) => decode(s).kind === 'announce')!;
    h.net.deliver(ann.buf, '192.168.1.10');
    assert.equal(h.d.health.loopbackOk, true);
    assert.equal(h.d.health.suspect, false);
  });
});

describe('p2a-validation discovery: Connect by IP validation', () => {
  it('accepts / rejects edge inputs exactly', async () => {
    const h = await started();
    const ok: Array<[string, number | undefined, string, number]> = [
      [' 1.2.3.4', undefined, '1.2.3.4', 41917],
      ['1.2.3.4 ', undefined, '1.2.3.4', 41917],
      ['\t10.0.0.9\n', 7, '10.0.0.9', 7],
      ['192.168.1.20:65535', undefined, '192.168.1.20', 65535],
      ['192.168.1.20:1', undefined, '192.168.1.20', 1],
      ['127.0.0.1', undefined, '127.0.0.1', 41917],
      ['223.255.255.255', undefined, '223.255.255.255', 41917],
    ];
    for (const [text, port, ip, p] of ok) {
      const r = port === undefined ? await h.d.addManual(text) : await h.d.addManual(text, port);
      assert.deepEqual(r, { ok: true, ip, port: p }, text);
    }
    const badIp = [
      '01.2.3.4', '1.2.3', '1.2.3.4.5', '1.2.3.', '.1.2.3', '1..2.3', '::1', '[::1]', '[::1]:80', 'fe80::1%en0', '::ffff:1.2.3.4',
      '0x7f.0.0.1', '1.2.3.0x4', '2130706433', '1.2.3.256', '999.0.0.1', '0.0.0.0', '0.1.2.3', '224.0.0.1', '240.0.0.1',
      '255.255.255.255', ' ', '', 'localhost', 'example.com', '1.2.3.4/24', '١.٢.٣.٤', '1.2.3.4\u0000', '1 .2.3.4', '１.２.３.４',
    ];
    for (const t of badIp) assert.deepEqual(await h.d.addManual(t), { ok: false, reason: 'invalid-ip' }, JSON.stringify(t));
    const badPort = ['1.2.3.4:0', '1.2.3.4:65536', '1.2.3.4:80abc', '1.2.3.4:', '1.2.3.4:-1', '1.2.3.4:+80', '1.2.3.4:0080', '1.2.3.4:8 0', '1.2.3.4:80:80', '1.2.3.4:1e3', '1.2.3.4:0x50', '1.2.3.4:99999999999', '1.2.3.4: 80'];
    for (const t of badPort) assert.deepEqual(await h.d.addManual(t), { ok: false, reason: 'invalid-port' }, JSON.stringify(t));
    for (const p of [0, 65536, -1, 1.5, NaN, Infinity]) {
      assert.deepEqual(await h.d.addManual('1.2.3.4', p), { ok: false, reason: 'invalid-port' }, String(p));
    }
    assert.deepEqual(await h.d.addManual('1.2.3.4', '80' as unknown as number), { ok: false, reason: 'invalid-port' });
    assert.equal(h.d.snapshot().manual.length, 6, 'only the accepted inputs were remembered (two of them are the same address)');
  });

  it('[BUG][low] non-string input from an untrusted caller resolves to invalid-ip instead of rejecting/throwing', async () => {
    const h = await started();
    for (const bad of [undefined, null, 5, {}, ['1.2.3.4'], { trim: () => '1.2.3.4' }]) {
      const r = await h.d.addManual(bad as unknown as string).catch((e: unknown) => ({ threw: String(e) }));
      assert.deepEqual(r, { ok: false, reason: 'invalid-ip' }, JSON.stringify(bad));
    }
  });

  it('[BUG][low] concurrent addManual calls cannot exceed maxManual (the cap is checked before the awaited send)', async () => {
    const limits = withLimits({ discovery: { maxManual: 2 } });
    const h = await started({ limits });
    for (const s of h.net.sockets) s.deferSends = true;
    const results = Array.from({ length: 6 }, (_, i) => h.d.addManual(`10.0.0.${i + 1}`));
    await tick(10);
    for (const s of h.net.sockets) {
      s.deferSends = false;
      for (const cb of s.pendingCallbacks.splice(0)) cb();
    }
    const rs = await Promise.all(results);
    assert.ok(h.d.snapshot().manual.length <= 2, `manual=${h.d.snapshot().manual.length} results=${JSON.stringify(rs.map((r) => r.ok))}`);
  });

  it('the reply to a manual query tags the peer addedByIp; a multicast-only peer is untagged; removal clears it', async () => {
    const h = await started();
    const r = remote('Manual');
    const res = await h.d.addManual('192.168.1.55', 5555);
    assert.equal(res.ok, true);
    const q = sentOfKind(h.net.allSent(), 'query').find((s) => s.address === '192.168.1.55')!;
    assert.equal(q.port, 5555);
    const qp = decode(q);
    assert.equal(qp.kind, 'query');
    h.net.deliver(announce(r, { ts: h.sched.now(), qn: (qp as { qn: Buffer }).qn }), '192.168.1.55');
    assert.equal(h.d.getPeer(r.id.deviceId)!.addedByIp, true);
    h.d.removeManual('192.168.1.55', 5555);
    assert.equal(h.d.getPeer(r.id.deviceId)!.addedByIp, false);
  });

  it('sends the manual query without any shell-ish formatting: unicast datagram to exactly ip:port', async () => {
    const h = await started();
    h.net.clearSent();
    await h.d.addManual('192.168.1.55:6000');
    const sent = h.net.allSent();
    assert.equal(sent.length, 1);
    assert.deepEqual([sent[0]!.address, sent[0]!.port], ['192.168.1.55', 6000]);
  });
});

describe('p2a-validation discovery: event/getter hygiene', () => {
  it('[HAZARD] getPeers()/snapshot() prune and may emit peers-changed from inside the getter (re-entrancy)', async () => {
    const h = await started();
    h.net.deliver(announce(remote('Soon gone'), { ts: h.sched.now() }), '10.0.0.1');
    h.sched.advance(60_000);
    let emitted = 0;
    h.d.on('peers-changed', () => emitted++);
    h.d.getPeers();
    assert.equal(emitted, 1, 'a read emitted an event; UI code that re-renders on the event and reads again must be reentrancy safe');
  });

  it('PeerInfo times are scheduler-monotonic, not wall-clock (must not be persisted or displayed as dates)', async () => {
    const h = await started();
    h.sched.advance(12345);
    const r = remote('T');
    h.net.deliver(announce(r, { ts: h.sched.now() }), '10.0.0.1');
    const p = h.d.getPeer(r.id.deviceId) as PeerInfo;
    assert.equal(p.firstSeen, 12345);
    assert.ok(p.firstSeen < 1e9);
  });
});

// -------------------------------------------------------------------------------------------------
// Real sockets: two OpenFile instances (e.g. VS Code + Cursor) on one machine share UDP port 41917.
// -------------------------------------------------------------------------------------------------

const LO = { address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', internal: false };

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = dgram.createSocket('udp4');
    s.once('error', reject);
    s.bind(0, '0.0.0.0', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

async function waitUntil(pred: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return pred();
}

describe('p2a-validation discovery: two instances on one machine share the discovery port (real sockets)', function () {
  this.timeout(20000);

  it('OS sanity: with SO_REUSEADDR only ONE of two sockets bound to the same port receives unicast datagrams', async () => {
    const a = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    const b = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    let ga = 0;
    let gb = 0;
    a.on('message', () => ga++);
    b.on('message', () => gb++);
    await new Promise<void>((r) => a.bind(0, '0.0.0.0', () => r()));
    const port = a.address().port;
    await new Promise<void>((r) => b.bind(port, '0.0.0.0', () => r()));
    const s = dgram.createSocket('udp4');
    for (let i = 0; i < 10; i++) await new Promise<void>((r) => s.send(Buffer.from('x'), port, '127.0.0.1', () => r()));
    await new Promise((r) => setTimeout(r, 200));
    console.log(`      [os] ${process.platform}: first-bound got ${ga}, second-bound got ${gb}`);
    assert.equal(ga + gb, 10);
    assert.ok(ga === 10 || gb === 10, 'unicast is NOT shared between the two sockets');
    for (const x of [a, b, s]) x.close();
  });

  for (const order of ['first-started queries', 'second-started queries'] as const) {
    it(`[BUG][high] the instance that sends a query gets its own replies even when a second instance shares the port (${order})`, async function () {
      const P = await freePort();
      const mk = (port: number): Discovery =>
        new Discovery({ scheduler: new RealScheduler(), limits: withLimits({ discovery: { port } }), networkInterfaces: () => ({ lo: [LO] }) });
      const first = mk(P);
      const second = mk(P);
      const remoteD = mk(0);
      const idR = Identity.generate();
      try {
        await first.start({ name: 'Editor1', host: 'H', editor: 'VS Code', os: 'macOS' }, Identity.generate(), 45001);
        await second.start({ name: 'Editor2', host: 'H', editor: 'Cursor', os: 'macOS' }, Identity.generate(), 45002);
        if (first.state.state !== 'running' || second.state.state !== 'running') return this.skip();
        await remoteD.start({ name: 'Remote', host: 'R', editor: 'VS Code', os: 'Linux' }, idR, 45003);
        const querier = order === 'first-started queries' ? first : second;
        const r = await querier.addManual('127.0.0.1', remoteD.port);
        assert.equal(r.ok, true);
        const got = await waitUntil(() => querier.getPeers().some((p) => p.id === idR.deviceId && p.confirmed), 1500);
        assert.equal(got, true, 'the reply was delivered to the other instance sharing the port, so the querier never confirmed the peer');
      } finally {
        await first.stop();
        await second.stop();
        await remoteD.stop();
      }
    });
  }
});
