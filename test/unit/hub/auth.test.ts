import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { describe, it } from 'mocha';
import { DEFAULT_LIMITS } from '../../../src/core/limits';
import { FakeScheduler, RealScheduler } from '../../../src/core/scheduler';
import {
  AuthError,
  authenticateAsClient,
  authenticateAsServer,
  authMac,
  macEquals,
  NONCE_BYTES,
} from '../../../src/hub/auth';
import { IpcChannel, IpcParser, IpcPeer, safeParseObject } from '../../../src/hub/ipc';
import { sleepMs, socketPair, waitFor } from './util';

const sched = new RealScheduler();
const rnd = (n = 32): Buffer => crypto.randomBytes(n);

function frame(header: Record<string, unknown>): Buffer {
  const h = Buffer.from(JSON.stringify({ v: 1, ...header }));
  const p = Buffer.alloc(8);
  p.writeUInt32BE(h.length, 0);
  return Buffer.concat([p, h]);
}

/** A hand-driven peer speaking the auth wire format; records every byte it receives. */
class Raw {
  readonly parser = new IpcParser(1024, 1024);
  readonly msgs: Array<Record<string, unknown>> = [];
  closed = false;
  constructor(readonly sock: net.Socket) {
    sock.on('data', (c: Buffer) => {
      this.parser.feed(c);
      for (let m = this.parser.next(); m; m = this.parser.next()) this.msgs.push(safeParseObject(m.header.toString())!);
    });
    sock.on('close', () => (this.closed = true));
    sock.on('error', () => undefined);
  }
  send(h: Record<string, unknown>): void {
    this.sock.write(frame(h));
  }
}

const b64 = (b: Buffer): string => b.toString('base64');

async function pair() {
  const p = await socketPair();
  const chC = new IpcChannel(p.a, { scheduler: sched });
  const chS = new IpcChannel(p.b, { scheduler: sched });
  return { chC, chS, close: p.close, a: p.a, b: p.b };
}

describe('hub mutual auth (spec 3.3)', () => {
  it('succeeds both ways with the same token and reports each side the other instance id', async () => {
    const token = rnd();
    const iidC = rnd(16);
    const iidS = rnd(16);
    const x = await pair();
    try {
      const [c, s] = await Promise.all([
        authenticateAsClient(x.chC, token, iidC),
        authenticateAsServer(x.chS, token, iidS),
      ]);
      assert.equal(c.peerInstanceId, iidS.toString('hex'));
      assert.equal(s.peerInstanceId, iidC.toString('hex'));
      // the channels are now usable as peers
      const pc = new IpcPeer(x.chC, c.peerInstanceId, { scheduler: sched });
      const ps = new IpcPeer(x.chS, s.peerInstanceId, { scheduler: sched });
      ps.onRequest(() => ({ data: 'pong' }));
      assert.equal((await pc.request('ping')).data, 'pong');
      assert.equal(pc.peerInstanceId, iidS.toString('hex'));
    } finally {
      x.close();
    }
  });

  it('messages sent right behind the final auth step are queued for the new peer, not dropped', async () => {
    const token = rnd();
    const x = await pair();
    try {
      const sPromise = authenticateAsServer(x.chS, token, rnd(16));
      const cPromise = authenticateAsClient(x.chC, token, rnd(16));
      // the server is slow to create its peer; the client already fires a request
      const [c, s] = await Promise.all([cPromise, sPromise]);
      const pc = new IpcPeer(x.chC, c.peerInstanceId, { scheduler: sched });
      const early = pc.request('early');
      await sleepMs(30);
      const ps = new IpcPeer(x.chS, s.peerInstanceId, { scheduler: sched });
      ps.onRequest((m) => ({ data: m }));
      assert.equal((await early).data, 'early');
    } finally {
      x.close();
    }
  });

  it('a different token fails on both sides, and the client says "bad-mac" (squatter)', async () => {
    const x = await pair();
    try {
      const [c, s] = await Promise.allSettled([
        authenticateAsClient(x.chC, rnd(), rnd(16)),
        authenticateAsServer(x.chS, rnd(), rnd(16)),
      ]);
      assert.equal(c.status, 'rejected');
      assert.equal(s.status, 'rejected');
      assert.ok((c as PromiseRejectedResult).reason instanceof AuthError);
      assert.equal(((c as PromiseRejectedResult).reason as AuthError).code, 'bad-mac');
      assert.ok(x.chC.closed && x.chS.closed);
    } finally {
      x.close();
    }
  });

  it('the server rejects a client proof made with the wrong token (bad-mac) and never acknowledges it', async () => {
    const token = rnd();
    const { a, b, close } = await socketPair();
    try {
      const chS = new IpcChannel(b, { scheduler: sched });
      const server = authenticateAsServer(chS, token, rnd(16));
      const raw = new Raw(a);
      const nC = rnd(NONCE_BYTES);
      const iidC = rnd(16);
      raw.send({ k: 'auth', s: 1, nc: b64(nC), ci: b64(iidC) });
      await waitFor(() => raw.msgs.length === 1);
      const s2 = raw.msgs[0]!;
      const nS = Buffer.from(s2.ns as string, 'base64');
      const iidS = Buffer.from(s2.si as string, 'base64');
      // forger: cannot verify the server (no token) but sends a proof anyway, made with a guess
      raw.send({ k: 'auth', s: 3, mac: b64(authMac(rnd(), 'client', nC, nS, iidC, iidS)) });
      await assert.rejects(server, (e: unknown) => e instanceof AuthError && e.code === 'bad-mac');
      await waitFor(() => raw.closed);
      assert.equal(raw.msgs.length, 1, 'no ok/ack was ever sent');
      assert.equal(chS.closed, true);
    } finally {
      close();
    }
  });

  it('a proof recorded from an earlier session is useless (fresh nonces)', async () => {
    const token = rnd();
    // session 1: capture a genuine client proof by playing the client with the real token
    const s1 = await socketPair();
    let recorded: string;
    try {
      const chS = new IpcChannel(s1.b, { scheduler: sched });
      const serverP = authenticateAsServer(chS, token, rnd(16));
      const raw = new Raw(s1.a);
      const nC = rnd(32);
      const iidC = rnd(16);
      raw.send({ k: 'auth', s: 1, nc: b64(nC), ci: b64(iidC) });
      await waitFor(() => raw.msgs.length === 1);
      const nS = Buffer.from(raw.msgs[0]!.ns as string, 'base64');
      const iidS = Buffer.from(raw.msgs[0]!.si as string, 'base64');
      recorded = b64(authMac(token, 'client', nC, nS, iidC, iidS));
      raw.send({ k: 'auth', s: 3, mac: recorded });
      await serverP; // it was genuine
      // session 2: same client hello (nC, iidC replayed too), replay the old proof
      const s2 = await socketPair();
      try {
        const ch2 = new IpcChannel(s2.b, { scheduler: sched });
        const server2 = authenticateAsServer(ch2, token, rnd(16));
        const raw2 = new Raw(s2.a);
        raw2.send({ k: 'auth', s: 1, nc: b64(nC), ci: b64(iidC) });
        await waitFor(() => raw2.msgs.length === 1);
        assert.notEqual(raw2.msgs[0]!.ns, b64(nS), 'server nonce is fresh');
        raw2.send({ k: 'auth', s: 3, mac: recorded });
        await assert.rejects(server2, (e: unknown) => e instanceof AuthError && e.code === 'bad-mac');
      } finally {
        s2.close();
      }
    } finally {
      s1.close();
    }
  });

  it('role labels matter: a server challenge carrying a "client"-role MAC is rejected', async () => {
    const token = rnd();
    const server = net.createServer();
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as net.AddressInfo).port;
    const closers: net.Socket[] = [];
    server.on('connection', (sock) => {
      closers.push(sock);
      const raw = new Raw(sock);
      // an attacker that somehow obtained a *client* proof for these nonces cannot reflect it as a server proof
      const t = setInterval(() => {
        const hello = raw.msgs[0];
        if (!hello) return;
        clearInterval(t);
        const nC = Buffer.from(hello.nc as string, 'base64');
        const iidC = Buffer.from(hello.ci as string, 'base64');
        const nS = rnd(32);
        const iidS = rnd(16);
        raw.send({ k: 'auth', s: 2, ns: b64(nS), si: b64(iidS), mac: b64(authMac(token, 'client', nC, nS, iidC, iidS)) });
      }, 2);
    });
    const sock = net.connect(port, '127.0.0.1');
    sock.on('error', () => undefined);
    try {
      const ch = new IpcChannel(sock, { scheduler: sched });
      await assert.rejects(authenticateAsClient(ch, token, rnd(16)), (e: unknown) => e instanceof AuthError && e.code === 'bad-mac');
    } finally {
      sock.destroy();
      for (const c of closers) c.destroy();
      server.close();
    }
  });

  describe('a squatting server', () => {
    async function squat(reply: (raw: Raw, hello: Record<string, unknown>) => void) {
      const received: Buffer[] = [];
      const server = net.createServer();
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      const port = (server.address() as net.AddressInfo).port;
      const socks: net.Socket[] = [];
      server.on('connection', (sock) => {
        socks.push(sock);
        sock.on('data', (c: Buffer) => received.push(c));
        const raw = new Raw(sock);
        const t = setInterval(() => {
          if (!raw.msgs[0]) return;
          clearInterval(t);
          reply(raw, raw.msgs[0]);
        }, 2);
      });
      return {
        port,
        received,
        close: () => {
          for (const s of socks) s.destroy();
          server.close();
        },
      };
    }

    it('never receives the token or anything derived from it', async () => {
      const token = rnd();
      const iidC = rnd(16);
      const sq = await squat((raw, hello) => {
        // a convincing-looking but token-less challenge
        const nC = Buffer.from(hello.nc as string, 'base64');
        const nS = rnd(32);
        const iidS = rnd(16);
        raw.send({ k: 'auth', s: 2, ns: b64(nS), si: b64(iidS), mac: b64(authMac(rnd(), 'server', nC, nS, Buffer.from(hello.ci as string, 'base64'), iidS)) });
      });
      const sock = net.connect(sq.port, '127.0.0.1');
      sock.on('error', () => undefined);
      try {
        const ch = new IpcChannel(sock, { scheduler: sched });
        await assert.rejects(authenticateAsClient(ch, token, iidC), (e: unknown) => e instanceof AuthError && e.code === 'bad-mac');
        await sleepMs(80); // give a buggy client time to send more
        const all = Buffer.concat(sq.received);
        // exactly one frame: the hello. Nothing after the failed verification.
        const parser = new IpcParser(1024, 1024);
        parser.feed(all);
        const m1 = parser.next()!;
        assert.ok(m1);
        const hello = safeParseObject(m1.header.toString())!;
        assert.deepEqual(Object.keys(hello).sort(), ['ci', 'k', 'nc', 's', 'v']);
        assert.equal(hello.s, 1);
        assert.equal(parser.next(), undefined);
        assert.equal(parser.pendingBytes, 0);
        // the token is nowhere in the bytes, in any common encoding
        for (const enc of [token, Buffer.from(token.toString('hex')), Buffer.from(token.toString('base64'))]) {
          assert.equal(all.includes(enc), false);
        }
        // and neither is any MAC the client would compute for ANY nS this squatter could have chosen: the only
        // client-side secret-derived value is the step-3 proof, which was never sent
        const nC = Buffer.from(hello.nc as string, 'base64');
        const probe = authMac(token, 'client', nC, Buffer.alloc(32), iidC, Buffer.alloc(16));
        assert.equal(all.includes(probe), false);
      } finally {
        sock.destroy();
        sq.close();
      }
    });

    it('a squatter that just echoes the hello back (or says nothing useful) is rejected without leaking', async () => {
      const token = rnd();
      for (const mode of ['echo', 'zeros', 'garbage'] as const) {
        const sq = await squat((raw, hello) => {
          if (mode === 'echo') raw.send({ ...hello, s: 2 });
          else if (mode === 'zeros') raw.send({ k: 'auth', s: 2, ns: b64(Buffer.alloc(32)), si: b64(Buffer.alloc(16)), mac: b64(Buffer.alloc(32)) });
          else raw.sock.write(Buffer.from('HTTP/1.1 200 OK\r\n\r\n'));
        });
        const sock = net.connect(sq.port, '127.0.0.1');
        sock.on('error', () => undefined);
        try {
          const ch = new IpcChannel(sock, { scheduler: sched });
          await assert.rejects(authenticateAsClient(ch, token, rnd(16)), (e: unknown) => e instanceof AuthError, mode);
          await sleepMs(30);
          assert.equal(Buffer.concat(sq.received).includes(token), false);
          assert.equal(ch.closed, true);
        } finally {
          sock.destroy();
          sq.close();
        }
      }
    });
  });

  it('malformed or out-of-order auth messages fail with a protocol error and close', async () => {
    const token = rnd();
    const bad: Array<Record<string, unknown>> = [
      { k: 'auth', s: 3, mac: b64(rnd(32)) }, // step 3 before step 1
      { k: 'auth', s: 1 }, // missing fields
      { k: 'auth', s: 1, nc: b64(rnd(31)), ci: b64(rnd(16)) }, // wrong nonce length
      { k: 'auth', s: 1, nc: b64(rnd(32)), ci: b64(rnd(15)) }, // wrong id length
      { k: 'auth', s: 1, nc: 12, ci: 13 },
      { k: 'auth', s: 1, nc: 'not base64!!', ci: 'x' },
      { k: 'auth', s: 'one' },
    ];
    for (const m of bad) {
      const { a, b, close } = await socketPair();
      try {
        const chS = new IpcChannel(b, { scheduler: sched });
        const server = authenticateAsServer(chS, token, rnd(16));
        a.on('error', () => undefined);
        a.write(frame(m));
        await assert.rejects(server, (e: unknown) => e instanceof AuthError && e.code === 'protocol', JSON.stringify(m));
        assert.ok(chS.closed);
      } finally {
        close();
      }
    }
  });

  it('a client that gets garbage fields in the server challenge fails with a protocol error', async () => {
    const token = rnd();
    const sq = await (async () => {
      const server = net.createServer((sock) => {
        sock.on('error', () => undefined);
        const raw = new Raw(sock);
        const t = setInterval(() => {
          if (!raw.msgs[0]) return;
          clearInterval(t);
          raw.send({ k: 'auth', s: 2, ns: 'AAAA', si: 5, mac: null });
        }, 2);
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      return server;
    })();
    const sock = net.connect((sq.address() as net.AddressInfo).port, '127.0.0.1');
    sock.on('error', () => undefined);
    try {
      const ch = new IpcChannel(sock, { scheduler: sched });
      await assert.rejects(authenticateAsClient(ch, token, rnd(16)), (e: unknown) => e instanceof AuthError && e.code === 'protocol');
    } finally {
      sock.destroy();
      sq.close();
    }
  });

  it('times out when the other side never speaks (FakeScheduler) and leaves no timer behind', async () => {
    const fake = new FakeScheduler();
    const { a, b, close } = await socketPair();
    try {
      void b;
      const ch = new IpcChannel(a, { scheduler: fake });
      const p = authenticateAsClient(ch, rnd(), rnd(16));
      fake.advance(DEFAULT_LIMITS.ipc.authTimeoutMs);
      await assert.rejects(p, (e: unknown) => e instanceof AuthError && e.code === 'timeout');
      assert.equal(fake.pending().length, 0);

      const chS = new IpcChannel(b, { scheduler: fake });
      const ps = authenticateAsServer(chS, rnd(), rnd(16));
      fake.advance(DEFAULT_LIMITS.ipc.authTimeoutMs);
      await assert.rejects(ps, (e: unknown) => e instanceof AuthError);
      assert.equal(fake.pending().length, 0);
    } finally {
      close();
    }
  });

  it('a connection dropped mid-auth rejects with "closed"', async () => {
    const { a, b, close } = await socketPair();
    try {
      const ch = new IpcChannel(a, { scheduler: sched });
      const p = authenticateAsClient(ch, rnd(), rnd(16));
      b.destroy();
      await assert.rejects(p, (e: unknown) => e instanceof AuthError && e.code === 'closed');
    } finally {
      close();
    }
  });

  describe('constant-time comparison', () => {
    it('macEquals is length-safe and exact', () => {
      const a = rnd(32);
      assert.equal(macEquals(a, Buffer.from(a)), true);
      const b = Buffer.from(a);
      b[31]! ^= 1;
      assert.equal(macEquals(a, b), false);
      assert.equal(macEquals(a, a.subarray(0, 31)), false);
      assert.equal(macEquals(a, Buffer.alloc(0)), false);
    });

    it('authentication goes through crypto.timingSafeEqual on both sides', async function () {
      const real = crypto.timingSafeEqual;
      let calls = 0;
      try {
        (crypto as { timingSafeEqual: typeof real }).timingSafeEqual = (a, b) => {
          calls++;
          return real(a, b);
        };
      } catch {
        return this.skip();
      }
      const token = rnd();
      const x = await pair();
      try {
        await Promise.all([authenticateAsClient(x.chC, token, rnd(16)), authenticateAsServer(x.chS, token, rnd(16))]);
      } finally {
        (crypto as { timingSafeEqual: typeof real }).timingSafeEqual = real;
        x.close();
      }
      assert.equal(calls, 2, 'one comparison for the server proof, one for the client proof');
    });

    it('auth.ts never compares MACs with ==/===/Buffer.equals', () => {
      const src = fs.readFileSync(path.resolve(__dirname, '../../../../src/hub/auth.ts'), 'utf8');
      assert.match(src, /timingSafeEqual\(/);
      assert.doesNotMatch(src, /\.equals\(/);
      assert.doesNotMatch(src, /(mac|expected)\w*\s*[!=]==?\s*\w+/i);
      assert.doesNotMatch(src, /Buffer\.compare|\.compare\(/);
    });
  });

  it('the token is only ever used as an HMAC key: it is not part of any frame the client writes', async () => {
    // Drive a full successful auth through a recording proxy and scan both directions.
    const token = rnd();
    const target = await socketPair();
    const rec: Buffer[] = [];
    try {
      target.a.on('data', (c: Buffer) => rec.push(c));
      target.b.on('data', (c: Buffer) => rec.push(c));
      const chC = new IpcChannel(target.a, { scheduler: sched });
      const chS = new IpcChannel(target.b, { scheduler: sched });
      await Promise.all([authenticateAsClient(chC, token, rnd(16)), authenticateAsServer(chS, token, rnd(16))]);
      const wire = Buffer.concat(rec);
      assert.ok(wire.length > 100);
      for (const enc of [token, Buffer.from(token.toString('hex')), Buffer.from(token.toString('base64'))]) {
        assert.equal(wire.includes(enc), false);
      }
    } finally {
      target.close();
    }
  });
});
