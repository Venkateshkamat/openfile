import assert from 'node:assert/strict';
import { describe, it } from 'mocha';
import { DEFAULT_LIMITS, withLimits, type Limits } from '../../../src/core/limits';
import { FakeScheduler, RealScheduler, type Scheduler } from '../../../src/core/scheduler';
import {
  encodeMessage,
  IpcChannel,
  IpcError,
  IpcParser,
  IpcPeer,
  IpcProtocolError,
  safeParseObject,
  type CloseReason,
} from '../../../src/hub/ipc';
import { sleepMs, socketPair, waitFor } from './util';

const MiB = 1024 * 1024;

function frame(header: unknown, payload: Buffer = Buffer.alloc(0)): Buffer {
  const h = Buffer.from(typeof header === 'string' ? header : JSON.stringify(header));
  const prefix = Buffer.alloc(8);
  prefix.writeUInt32BE(h.length, 0);
  prefix.writeUInt32BE(payload.length, 4);
  return Buffer.concat([prefix, h, payload]);
}

function prefixOnly(h: number, p: number): Buffer {
  const b = Buffer.alloc(8);
  b.writeUInt32BE(h, 0);
  b.writeUInt32BE(p, 4);
  return b;
}

describe('hub ipc framing (spec 3.4)', () => {
  it('uses the spec limits by default (8 MiB header, 1 MiB payload)', () => {
    assert.equal(DEFAULT_LIMITS.ipc.maxHeaderBytes, 8 * MiB);
    assert.equal(DEFAULT_LIMITS.ipc.maxPayloadBytes, 1 * MiB);
    assert.equal(DEFAULT_LIMITS.ipc.controlTimeoutMs, 15_000);
    assert.equal(DEFAULT_LIMITS.ipc.chunkTimeoutMs, 30_000);
  });

  it('round-trips a message however the bytes are chunked', () => {
    const header = { v: 1, k: 'evt', m: 'x', d: { a: [1, 2, 3], s: 'héllo' } };
    const payload = Buffer.from('0123456789'.repeat(100));
    const wire = frame(header, payload);
    for (let trial = 0; trial < 200; trial++) {
      const p = new IpcParser(1024, 4096);
      let got: { header: Buffer; payload: Buffer } | undefined;
      let off = 0;
      while (off < wire.length) {
        const n = 1 + Math.floor(Math.random() * 40);
        p.feed(wire.subarray(off, off + n));
        off += n;
        const m = p.next();
        if (m) {
          assert.equal(got, undefined, 'one message only');
          got = m;
        }
      }
      assert.ok(got);
      assert.deepEqual(JSON.parse(got.header.toString()), header);
      assert.deepEqual(got.payload, payload);
      assert.equal(p.next(), undefined);
      assert.equal(p.pendingBytes, 0);
    }
  });

  it('splits several messages in one chunk and keeps the rest buffered', () => {
    const p = new IpcParser(1024, 1024);
    const a = frame({ v: 1, n: 1 }, Buffer.from('aa'));
    const b = frame({ v: 1, n: 2 });
    const c = frame({ v: 1, n: 3 }, Buffer.from('c'));
    p.feed(Buffer.concat([a, b, c.subarray(0, 5)]));
    assert.equal(JSON.parse(p.next()!.header.toString()).n, 1);
    const m2 = p.next()!;
    assert.equal(JSON.parse(m2.header.toString()).n, 2);
    assert.equal(m2.payload.length, 0);
    assert.equal(p.next(), undefined);
    p.feed(c.subarray(5));
    const m3 = p.next()!;
    assert.equal(m3.payload.toString(), 'c');
  });

  it('accepts exactly the limit and rejects one byte more (header and payload)', () => {
    const ok = new IpcParser(64, 32);
    const hdr = '{"v":1,"pad":"' + 'x'.repeat(64 - 14 - 2) + '"}';
    assert.equal(Buffer.byteLength(hdr), 64);
    ok.feed(frame(hdr, Buffer.alloc(32)));
    assert.ok(ok.next());

    const badH = new IpcParser(64, 32);
    badH.feed(prefixOnly(65, 0));
    assert.throws(() => badH.next(), IpcProtocolError);

    const badP = new IpcParser(64, 32);
    badP.feed(prefixOnly(10, 33));
    assert.throws(() => badP.next(), IpcProtocolError);
  });

  it('rejects oversized lengths from the 8-byte prefix alone, BEFORE allocating', () => {
    const sizes: number[] = [];
    const orig = Buffer.allocUnsafe;
    (Buffer as unknown as { allocUnsafe: (n: number) => Buffer }).allocUnsafe = (n: number) => {
      sizes.push(n);
      return orig.call(Buffer, n);
    };
    try {
      for (const [h, p] of [
        [8 * MiB + 1, 0],
        [0xffffffff, 0],
        [10, MiB + 1],
        [10, 0xffffffff],
        [0xffffffff, 0xffffffff],
      ] as const) {
        const parser = new IpcParser(DEFAULT_LIMITS.ipc.maxHeaderBytes, DEFAULT_LIMITS.ipc.maxPayloadBytes);
        parser.feed(prefixOnly(h, p)); // only the prefix: no body bytes exist yet
        assert.throws(() => parser.next(), IpcProtocolError, `h=${h} p=${p}`);
        assert.equal(parser.pendingBytes, 0);
      }
    } finally {
      (Buffer as unknown as { allocUnsafe: typeof orig }).allocUnsafe = orig;
    }
    assert.ok(Math.max(0, ...sizes) < MiB, `allocated ${Math.max(0, ...sizes)} bytes while rejecting`);
  });

  it('rejects an empty header and stays poisoned afterwards', () => {
    const p = new IpcParser(64, 64);
    p.feed(prefixOnly(0, 0));
    assert.throws(() => p.next(), IpcProtocolError);
    assert.throws(() => p.next(), IpcProtocolError);
    assert.throws(() => p.feed(Buffer.from('x')), IpcProtocolError);
  });

  it('encodeMessage enforces the limits on the sending side too', () => {
    const lim = { maxHeaderBytes: 40, maxPayloadBytes: 8 };
    assert.doesNotThrow(() => encodeMessage({ v: 1 }, Buffer.alloc(8), lim));
    assert.throws(() => encodeMessage({ v: 1 }, Buffer.alloc(9), lim), (e: unknown) => e instanceof IpcError && e.code === 'too-large');
    assert.throws(() => encodeMessage({ v: 1, pad: 'x'.repeat(40) }, undefined, lim), (e: unknown) => e instanceof IpcError && e.code === 'too-large');
    const enc = encodeMessage({ v: 1 }, Buffer.alloc(3), lim);
    assert.equal(enc.head.readUInt32BE(4), 3);
  });
});

describe('hub ipc safe JSON', () => {
  it('drops __proto__, constructor and prototype keys at every depth', () => {
    const text =
      '{"__proto__":{"polluted":"yes"},"ok":1,"n":{"__proto__":{"deep":1},"constructor":{"prototype":{"x":1}},"keep":[{"__proto__":{"a":1},"b":2}]}}';
    const o = safeParseObject(text)!;
    assert.ok(o);
    assert.equal(o.ok, 1);
    assert.ok(!Object.prototype.hasOwnProperty.call(o, '__proto__'));
    const n = o.n as Record<string, unknown>;
    assert.ok(!('constructor' in n) || n.constructor === Object);
    assert.ok(!Object.prototype.hasOwnProperty.call(n, 'constructor'));
    assert.deepEqual((n.keep as object[])[0], { b: 2 });
    // careless consumers cannot be tricked into polluting Object.prototype
    const merged = Object.assign({}, o, n);
    const spread = { ...o };
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
    assert.equal(({} as Record<string, unknown>).deep, undefined);
    assert.equal(({} as Record<string, unknown>).x, undefined);
    assert.equal(Object.getPrototypeOf(merged), Object.prototype);
    assert.equal(Object.getPrototypeOf(spread), Object.prototype);
  });

  it('accepts only a JSON object at the top level and never throws', () => {
    for (const bad of ['', '{', 'null', '[]', '"s"', '12', 'true', '{"a":}', '\u0000', '{"a":1}garbage']) {
      assert.equal(safeParseObject(bad), undefined, JSON.stringify(bad));
    }
    assert.deepEqual(safeParseObject('{"a":1}'), { a: 1 });
    // very deep nesting must not blow the stack
    const deep = '['.repeat(200_000) + ']'.repeat(200_000);
    assert.doesNotThrow(() => safeParseObject(`{"d":${deep}}`));
  });
});

// -------------------------------------------------------------------------------------------

interface Rig {
  a: IpcPeer;
  b: IpcPeer;
  chA: IpcChannel;
  chB: IpcChannel;
  rawA: import('node:net').Socket;
  rawB: import('node:net').Socket;
  close(): void;
}

async function rig(opts: { schedA?: Scheduler; schedB?: Scheduler; limits?: Limits } = {}): Promise<Rig> {
  const { a, b, close } = await socketPair();
  const limits = opts.limits ?? DEFAULT_LIMITS;
  const chA = new IpcChannel(a, { scheduler: opts.schedA ?? new RealScheduler(), limits });
  const chB = new IpcChannel(b, { scheduler: opts.schedB ?? new RealScheduler(), limits });
  chA.markAuthenticated();
  chB.markAuthenticated();
  const pa = new IpcPeer(chA, 'bb', { scheduler: opts.schedA ?? new RealScheduler(), limits });
  const pb = new IpcPeer(chB, 'aa', { scheduler: opts.schedB ?? new RealScheduler(), limits });
  return { a: pa, b: pb, chA, chB, rawA: a, rawB: b, close };
}

describe('hub ipc peer', () => {
  it('request/response with data and binary payload', async () => {
    const r = await rig();
    try {
      r.b.onRequest((m, d, p) => ({ data: { m, d, len: p.length }, payload: Buffer.from(p).reverse() }));
      const res = await r.a.request<{ m: string; d: unknown; len: number }>('echo', { x: [1, 2] }, { payload: Buffer.from([1, 2, 3]) });
      assert.deepEqual(res.data, { m: 'echo', d: { x: [1, 2] }, len: 3 });
      assert.deepEqual([...res.payload], [3, 2, 1]);
    } finally {
      r.close();
    }
  });

  it('matches responses by id when they arrive out of order', async () => {
    const r = await rig();
    try {
      r.b.onRequest(async (_m, d) => {
        const n = (d as { n: number }).n;
        await sleepMs(n === 1 ? 60 : n === 2 ? 30 : 0);
        return { data: { n } };
      });
      const rs = await Promise.all([1, 2, 3].map((n) => r.a.request<{ n: number }>('x', { n })));
      assert.deepEqual(rs.map((x) => x.data!.n), [1, 2, 3]);
    } finally {
      r.close();
    }
  });

  it('answers a handler exception with a remote error and keeps the connection', async () => {
    const r = await rig();
    try {
      r.b.onRequest((m) => {
        if (m === 'boom') throw new Error('kaboom');
        return { data: 'fine' };
      });
      await assert.rejects(r.a.request('boom'), (e: unknown) => e instanceof IpcError && e.code === 'remote' && e.remoteCode === 'handler_error' && /kaboom/.test(e.message));
      assert.equal((await r.a.request('ok')).data, 'fine');
    } finally {
      r.close();
    }
  });

  it('answers a request with no handler instead of hanging', async () => {
    const r = await rig();
    try {
      r.b.onEvent(() => undefined); // attached (held messages are only answered no_handler after a consumer attached or handlerWaitMs)
      await assert.rejects(r.a.request('nobody-home'), (e: unknown) => e instanceof IpcError && e.remoteCode === 'no_handler');
    } finally {
      r.close();
    }
  });

  it('delivers events (fire-and-forget) with payloads, in order', async () => {
    const r = await rig();
    try {
      const got: string[] = [];
      r.b.onEvent((m, d, p) => got.push(`${m}:${JSON.stringify(d)}:${p.length}`));
      await r.a.notify('one', { i: 1 });
      await r.a.notify('two', undefined, Buffer.alloc(5));
      await r.a.notify('three', [3]);
      await waitFor(() => got.length === 3);
      assert.deepEqual(got, ['one:{"i":1}:0', 'two:undefined:5', 'three:[3]:0']);
    } finally {
      r.close();
    }
  });

  it('a throwing event listener neither kills the connection nor starves other listeners', async () => {
    const r = await rig();
    try {
      const got: string[] = [];
      r.b.onEvent(() => {
        throw new Error('bad listener');
      });
      r.b.onEvent((m) => got.push(m));
      await r.a.notify('e1');
      await r.a.notify('e2');
      await waitFor(() => got.length === 2);
      assert.equal(r.b.closed, false);
    } finally {
      r.close();
    }
  });

  it('events that arrive right after attach are queued, not lost', async () => {
    const { a, b, close } = await socketPair();
    try {
      const chA = new IpcChannel(a, { scheduler: new RealScheduler() });
      const chB = new IpcChannel(b, { scheduler: new RealScheduler() });
      chA.markAuthenticated();
      chB.markAuthenticated();
      const pa = new IpcPeer(chA, 'x', { scheduler: new RealScheduler() });
      await pa.notify('early', 1);
      await pa.notify('early', 2);
      await sleepMs(50); // bytes are already at B's channel, but no peer is attached yet
      const pb = new IpcPeer(chB, 'y', { scheduler: new RealScheduler() });
      const got: unknown[] = [];
      pb.onEvent((_m, d) => got.push(d));
      await waitFor(() => got.length === 2);
      assert.deepEqual(got, [1, 2]);
    } finally {
      close();
    }
  });

  it('control requests time out after 15 s, chunk requests after 30 s (FakeScheduler)', async () => {
    const fake = new FakeScheduler();
    const r = await rig({ schedA: fake });
    try {
      r.b.onRequest(() => new Promise(() => undefined)); // never answers
      const control = r.a.request('c');
      const chunk = r.a.request('k', undefined, { chunk: true });
      const custom = r.a.request('z', undefined, { timeoutMs: 100 });
      const outcomes: string[] = [];
      for (const [name, p] of [['control', control], ['chunk', chunk], ['custom', custom]] as const) {
        p.then(
          () => outcomes.push(`${name}:ok`),
          (e: IpcError) => outcomes.push(`${name}:${e.code}`),
        );
      }
      assert.equal(fake.pending().length, 3);
      fake.advance(99);
      await sleepMs(5);
      assert.deepEqual(outcomes, []);
      fake.advance(1);
      await waitFor(() => outcomes.length === 1);
      assert.deepEqual(outcomes, ['custom:timeout']);
      fake.advance(14_899);
      await sleepMs(5);
      assert.equal(outcomes.length, 1);
      fake.advance(1);
      await waitFor(() => outcomes.length === 2);
      assert.deepEqual(outcomes, ['custom:timeout', 'control:timeout']);
      fake.advance(14_999);
      await sleepMs(5);
      assert.equal(outcomes.length, 2);
      fake.advance(1);
      await waitFor(() => outcomes.length === 3);
      assert.equal(outcomes[2], 'chunk:timeout');
      assert.equal(fake.pending().length, 0, 'no timers left behind');
    } finally {
      r.close();
    }
  });

  it('a response that arrives after the timeout is ignored and leaves no timer behind', async () => {
    const fake = new FakeScheduler();
    const r = await rig({ schedA: fake });
    try {
      let release!: () => void;
      r.b.onRequest(() => new Promise<{ data: string }>((res) => (release = () => res({ data: 'late' }))));
      const p = r.a.request('slow');
      await waitFor(() => typeof release === 'function');
      fake.advance(15_000);
      await assert.rejects(p, (e: unknown) => e instanceof IpcError && e.code === 'timeout');
      release();
      await sleepMs(30);
      assert.equal(r.a.closed, false);
      r.b.onRequest(() => ({ data: 'again' }));
      const again = r.a.request('next');
      assert.equal((await again).data, 'again');
      assert.equal(fake.pending().length, 0);
    } finally {
      r.close();
    }
  });

  it('a completed request cancels its timer', async () => {
    const fake = new FakeScheduler();
    const r = await rig({ schedA: fake });
    try {
      r.b.onRequest(() => ({ data: 1 }));
      await r.a.request('x');
      assert.equal(fake.pending().length, 0);
    } finally {
      r.close();
    }
  });

  it('close rejects pending requests, fires onClose exactly once, and later requests fail fast', async () => {
    const r = await rig();
    try {
      r.b.onRequest(() => new Promise(() => undefined));
      let closes = 0;
      const reasons: CloseReason[] = [];
      r.a.onClose((x) => {
        closes++;
        reasons.push(x);
      });
      const pending = r.a.request('hang');
      r.a.close();
      r.a.close();
      await assert.rejects(pending, (e: unknown) => e instanceof IpcError && e.code === 'closed');
      await assert.rejects(r.a.request('x'), (e: unknown) => e instanceof IpcError && e.code === 'closed');
      assert.equal(await r.a.notify('x'), undefined);
      await waitFor(() => r.b.closed);
      assert.equal(closes, 1);
      assert.equal(reasons[0]!.code, 'local');
    } finally {
      r.close();
    }
  });

  it('the other side seeing the socket die closes the peer', async () => {
    const r = await rig();
    try {
      const reasons: CloseReason[] = [];
      r.b.onClose((x) => reasons.push(x));
      const p = r.b.request('into-the-void');
      r.rawA.destroy();
      await assert.rejects(p, (e: unknown) => e instanceof IpcError && e.code === 'closed');
      assert.equal(reasons.length, 1);
      assert.ok(['remote', 'error'].includes(reasons[0]!.code), reasons[0]!.code); // FIN or RST
    } finally {
      r.close();
    }
  });

  it('refuses to send over-limit messages (synchronously for notify, rejected for request)', async () => {
    const r = await rig();
    try {
      assert.throws(() => r.a.notify('big', undefined, Buffer.alloc(MiB + 1)), (e: unknown) => e instanceof IpcError && e.code === 'too-large');
      await assert.rejects(r.a.request('big', undefined, { payload: Buffer.alloc(MiB + 1) }), (e: unknown) => e instanceof IpcError && e.code === 'too-large');
      assert.throws(() => r.a.notify(''), IpcError);
      assert.throws(() => r.a.notify('m'.repeat(129)), IpcError);
      // exactly 1 MiB is fine
      let seen = 0;
      r.b.onEvent((_m, _d, p) => (seen = p.length));
      await r.a.notify('exact', undefined, Buffer.alloc(MiB));
      await waitFor(() => seen === MiB);
      assert.equal(r.a.closed, false);
    } finally {
      r.close();
    }
  });

  it('a reply that is too large becomes an error response, not a hang', async () => {
    const r = await rig();
    try {
      r.b.onRequest(() => ({ payload: Buffer.alloc(MiB + 1) }));
      await assert.rejects(r.a.request('big'), (e: unknown) => e instanceof IpcError && e.remoteCode === 'reply_too_large');
    } finally {
      r.close();
    }
  });

  it('bounds in-flight requests per connection', async () => {
    const limits = withLimits({ ipc: { maxInflightRequests: 2 } });
    const r = await rig({ limits });
    try {
      r.b.onRequest(() => new Promise(() => undefined));
      const p1 = r.a.request('1');
      const p2 = r.a.request('2');
      await assert.rejects(r.a.request('3'), (e: unknown) => e instanceof IpcError && e.code === 'busy');
      p1.catch(() => undefined);
      p2.catch(() => undefined);
    } finally {
      r.close();
    }
  });

  it('write backpressure: notify() stays pending while the peer is not reading, resolves when it does', async () => {
    const limits = withLimits({ ipc: { maxWriteBufferBytes: 1024 * MiB } });
    const r = await rig({ limits });
    try {
      r.rawB.pause();
      const chunk = Buffer.alloc(MiB, 1);
      let blocked: Promise<void> | undefined;
      for (let i = 0; i < 400 && !blocked; i++) {
        const p = r.a.notify('c', undefined, chunk);
        const settled = await Promise.race([p.then(() => true), sleepMs(2).then(() => false)]);
        if (!settled) blocked = p;
      }
      assert.ok(blocked, 'a write must report backpressure once the kernel buffers are full');
      let resolved = false;
      void blocked.then(() => (resolved = true));
      await sleepMs(30);
      assert.equal(resolved, false);
      let received = 0;
      r.b.onEvent(() => received++);
      r.rawB.resume();
      await waitFor(() => resolved, 10_000, 'drain');
      await waitFor(() => received > 0);
    } finally {
      r.close();
    }
  });

  it('a peer that never reads is dropped once maxWriteBufferBytes is exceeded', async () => {
    const limits = withLimits({ ipc: { maxWriteBufferBytes: 2 * MiB } });
    const r = await rig({ limits });
    try {
      r.rawB.pause();
      const reasons: CloseReason[] = [];
      r.a.onClose((x) => reasons.push(x));
      const chunk = Buffer.alloc(MiB, 1);
      for (let i = 0; i < 2000 && !r.a.closed; i++) {
        void r.a.notify('c', undefined, chunk);
        if (i % 4 === 0) await sleepMs(1);
      }
      await waitFor(() => r.a.closed, 5000, 'overflow close');
      assert.equal(reasons[0]!.code, 'overflow');
    } finally {
      r.close();
    }
  });
});

describe('hub ipc hostile input', () => {
  async function victim(limits: Limits = DEFAULT_LIMITS, authenticated = true) {
    const { a, b, close } = await socketPair();
    const channel = new IpcChannel(a, { scheduler: new RealScheduler(), limits });
    if (authenticated) channel.markAuthenticated();
    const reasons: CloseReason[] = [];
    channel.closeListeners.add((r) => reasons.push(r));
    let peer: IpcPeer | undefined;
    const events: string[] = [];
    if (authenticated) {
      peer = new IpcPeer(channel, 'x', { scheduler: new RealScheduler(), limits });
      peer.onEvent((m) => events.push(m));
    }
    return { channel, raw: b, reasons, events, close, peer };
  }

  it('an unknown protocol version closes the connection (and nothing is dispatched)', async () => {
    for (const v of [2, 0, '1', null, undefined, 1.5]) {
      const x = await victim();
      try {
        x.raw.write(frame({ v, k: 'evt', m: 'sneaky' }));
        await waitFor(() => x.channel.closed);
        assert.equal(x.reasons[0]!.code, 'protocol');
        assert.match(x.reasons[0]!.message, /version/);
        assert.deepEqual(x.events, []);
      } finally {
        x.close();
      }
    }
  });

  it('malformed headers close the connection', async () => {
    for (const bad of ['{', '[]', 'null', '"x"', '\u0000\u0001', '{"v":1', '{"v":1,"k":"nope"}', '{"k":"evt"}']) {
      const x = await victim();
      try {
        x.raw.write(frame(bad));
        await waitFor(() => x.channel.closed);
        assert.equal(x.reasons[0]!.code, 'protocol', JSON.stringify(bad));
      } finally {
        x.close();
      }
    }
  });

  it('oversized lengths on the wire close the connection without buffering a body', async () => {
    for (const [h, p] of [[8 * MiB + 1, 0], [0xffffffff, 0], [10, MiB + 1], [10, 0xffffffff]] as const) {
      const x = await victim();
      try {
        x.raw.write(prefixOnly(h, p));
        await waitFor(() => x.channel.closed);
        assert.equal(x.reasons[0]!.code, 'protocol');
        assert.match(x.reasons[0]!.message, /exceeds/);
      } finally {
        x.close();
      }
    }
  });

  it('before auth completes the header limit is tiny (unauthenticated peers get no 8 MiB)', async () => {
    const x = await victim(DEFAULT_LIMITS, false);
    try {
      x.channel.beginAuth(() => undefined);
      x.raw.write(prefixOnly(DEFAULT_LIMITS.ipc.preAuthMaxHeaderBytes + 1, 0));
      await waitFor(() => x.channel.closed);
      assert.equal(x.reasons[0]!.code, 'protocol');
    } finally {
      x.close();
    }
  });

  it('req/res/evt are refused before auth completes', async () => {
    for (const k of ['req', 'res', 'evt']) {
      const x = await victim(DEFAULT_LIMITS, false);
      try {
        x.channel.beginAuth(() => undefined);
        x.raw.write(frame({ v: 1, k, id: 1, m: 'x' }));
        await waitFor(() => x.channel.closed);
        assert.equal(x.reasons[0]!.code, 'protocol');
      } finally {
        x.close();
      }
    }
  });

  it('auth messages are refused after auth completes', async () => {
    const x = await victim();
    try {
      x.raw.write(frame({ v: 1, k: 'auth', s: 1 }));
      await waitFor(() => x.channel.closed);
      assert.equal(x.reasons[0]!.code, 'protocol');
    } finally {
      x.close();
    }
  });

  it('the auth deadline closes a connection that never authenticates (FakeScheduler)', async () => {
    const fake = new FakeScheduler();
    const { a, b, close } = await socketPair();
    try {
      const ch = new IpcChannel(a, { scheduler: fake });
      const reasons: CloseReason[] = [];
      ch.closeListeners.add((r) => reasons.push(r));
      ch.beginAuth(() => undefined);
      void b;
      fake.advance(DEFAULT_LIMITS.ipc.authTimeoutMs - 1);
      assert.equal(ch.closed, false);
      fake.advance(1);
      assert.equal(ch.closed, true);
      assert.equal(reasons[0]!.code, 'timeout');
      assert.equal(fake.pending().length, 0);
    } finally {
      close();
    }
  });

  it('random garbage never throws out of the handler: it just closes', async () => {
    for (let i = 0; i < 60; i++) {
      const x = await victim();
      try {
        const len = 1 + Math.floor(Math.random() * 300);
        const junk = Buffer.alloc(len);
        for (let j = 0; j < len; j++) junk[j] = Math.floor(Math.random() * 256);
        x.raw.write(junk);
        // either it parsed as an (incomplete) frame and waits, or it closed; both are fine, a throw is not
        await sleepMs(4);
        if (!x.channel.closed) x.channel.close();
      } finally {
        x.close();
      }
    }
  });

  it('protocol garbage with a valid prefix is rejected at the JSON layer', async () => {
    const x = await victim();
    try {
      x.raw.write(frame(Buffer.from([0xff, 0xfe, 0xfd, 0x00, 0x7b])));
      await waitFor(() => x.channel.closed);
      assert.equal(x.reasons[0]!.code, 'protocol');
    } finally {
      x.close();
    }
  });

  it('prototype pollution attempts in a request do not reach Object.prototype or the handler', async () => {
    const x = await victim();
    try {
      let seen: unknown;
      x.peer!.onRequest((_m, d) => {
        seen = d;
        return { data: 'ok' };
      });
      const text =
        '{"v":1,"k":"req","id":1,"m":"m","__proto__":{"polluted":1},"d":{"__proto__":{"polluted2":1},"constructor":{"prototype":{"polluted3":1}},"a":1}}';
      x.raw.write(frame(text));
      await waitFor(() => seen !== undefined);
      assert.deepEqual(seen, { a: 1 });
      const copy = { ...(seen as object) };
      assert.equal((copy as Record<string, unknown>).polluted2, undefined);
      for (const k of ['polluted', 'polluted2', 'polluted3']) assert.equal(({} as Record<string, unknown>)[k], undefined);
      assert.equal(x.channel.closed, false);
    } finally {
      x.close();
    }
  });

  it('a request without a usable id closes the connection (it can never be answered)', async () => {
    for (const id of [undefined, 'x', 0, -1, 1.5, null]) {
      const x = await victim();
      try {
        x.peer!.onRequest(() => ({ data: 1 }));
        x.raw.write(frame({ v: 1, k: 'req', id, m: 'm' }));
        await waitFor(() => x.channel.closed);
        assert.equal(x.reasons[0]!.code, 'protocol');
      } finally {
        x.close();
      }
    }
  });

  it('responses with unknown ids and events with bad method names are ignored', async () => {
    const x = await victim();
    try {
      x.raw.write(
        Buffer.concat([
          frame({ v: 1, k: 'res', id: 999, ok: true }),
          frame({ v: 1, k: 'res', id: 'abc', ok: true }),
          frame({ v: 1, k: 'evt', m: '' }),
          frame({ v: 1, k: 'evt', m: 42 }),
          frame({ v: 1, k: 'evt', m: 'good' }),
        ]),
      );
      await waitFor(() => x.events.length === 1);
      assert.deepEqual(x.events, ['good']);
      assert.equal(x.channel.closed, false);
    } finally {
      x.close();
    }
  });

  it('too many messages queued before a consumer attaches closes the connection', async () => {
    const limits = withLimits({ ipc: { maxQueuedMessages: 3 } });
    const { a, b, close } = await socketPair();
    try {
      const ch = new IpcChannel(a, { scheduler: new RealScheduler(), limits });
      ch.markAuthenticated();
      const reasons: CloseReason[] = [];
      ch.closeListeners.add((r) => reasons.push(r));
      const one = frame({ v: 1, k: 'evt', m: 'x' });
      b.write(Buffer.concat([one, one, one, one, one]));
      await waitFor(() => ch.closed);
      assert.equal(reasons[0]!.code, 'protocol');
    } finally {
      close();
    }
  });
});
