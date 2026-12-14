import assert from 'node:assert/strict';
import fc from 'fast-check';
import { describe, it } from 'mocha';
import { parseWebviewMessage, REQUEST_TYPES, type WebviewMessage } from '../../../src/host/protocol';

const DEV = 'a1f3'.padEnd(32, '0');
const item = { segments: ['dir', 'a.txt'], kind: 'file', size: 10 };

const valid: Record<string, unknown> = {
  ready: { type: 'ready' },
  'set-name': { type: 'set-name', reqId: 1, name: 'Sam' },
  'set-discoverable': { type: 'set-discoverable', reqId: 2, on: false },
  retry: { type: 'retry', reqId: 3 },
  refresh: { type: 'refresh', reqId: 4 },
  'dismiss-warning': { type: 'dismiss-warning', reqId: 5, code: 'key-file' },
  'forget-device': { type: 'forget-device', reqId: 6, deviceId: DEV },
  'clear-history': { type: 'clear-history', reqId: 7 },
  'connect-ip': { type: 'connect-ip', reqId: 8, text: '192.168.1.20:41917' },
  'choose-files': { type: 'choose-files', reqId: 9 },
  'remove-staged': { type: 'remove-staged', reqId: 10, index: 3 },
  'clear-staged': { type: 'clear-staged', reqId: 11 },
  'send-disk': { type: 'send', reqId: 12, peerId: DEV, source: { kind: 'disk' } },
  'send-dropped': { type: 'send', reqId: 13, peerId: DEV, source: { kind: 'dropped', srcId: 1, items: [item, { segments: ['dir'], kind: 'dir', size: 0 }] } },
  'confirm-code': { type: 'confirm-code', reqId: 14, transferId: 'abcd1234', matches: true },
  'cancel-transfer': { type: 'cancel-transfer', reqId: 15, transferId: 'abcd1234' },
  'answer-prompt': { type: 'answer-prompt', reqId: 16, promptId: 'abcd1234', answer: 'accept-verified' },
  'history-action': { type: 'history-action', reqId: 17, historyId: 'abcd1234', action: 'reveal' },
  'open-settings': { type: 'open-settings', reqId: 18 },
  'pull-result': { type: 'pull-result', srcId: 1, seq: 0, segments: [{ entryIndex: 0, offset: 0, length: 4 }], data: new Uint8Array(4).buffer },
  'pull-error': { type: 'pull-error', srcId: 1, seq: 0, message: 'changed' },
  'test-result': { type: 'test-result', reqId: 1, ok: true, value: { a: 1 } },
};

const ok = (m: unknown): WebviewMessage => {
  const r = parseWebviewMessage(m);
  assert.equal(r.ok, true, JSON.stringify(r));
  return (r as { ok: true; value: WebviewMessage }).value;
};
const bad = (m: unknown, why = ''): void => {
  const r = parseWebviewMessage(m);
  assert.equal(r.ok, false, `should reject ${why || JSON.stringify(m)?.slice(0, 120)}`);
};

describe('p4 protocol: inbound webview messages', () => {
  it('accepts a well-formed message of every type', () => {
    for (const [name, m] of Object.entries(valid)) {
      const v = ok(m);
      assert.equal(v.type, (m as { type: string }).type, name);
    }
  });

  it('covers every request type in REQUEST_TYPES', () => {
    const covered = new Set(Object.values(valid).map((m) => (m as { type: string }).type));
    for (const t of REQUEST_TYPES) assert.ok(covered.has(t), `a valid example for ${t}`);
  });

  it('rejects non-objects, arrays and class instances', () => {
    for (const m of [undefined, null, 0, 'ready', true, [], [{ type: 'ready' }], new Map(), new (class X { type = 'ready'; })()]) bad(m);
  });

  it('rejects unknown types and missing types', () => {
    bad({ type: 'nope' });
    bad({});
    bad({ type: 5 });
    bad({ type: 'test-snapshot', reqId: 1 }); // host -> webview only
    bad({ type: 'state' });
  });

  it('rejects extra keys (strict objects), including a __proto__ own key', () => {
    bad({ type: 'ready', extra: 1 });
    bad({ type: 'retry', reqId: 1, path: '/etc/passwd' });
    bad(JSON.parse('{"type":"retry","reqId":1,"__proto__":{"x":1}}'));
    bad({ type: 'send', reqId: 1, peerId: DEV, source: { kind: 'disk', paths: ['/etc/passwd'] } });
  });

  it('the webview can never supply a filesystem path: no message type carries one', () => {
    for (const k of ['path', 'paths', 'file', 'files', 'uri', 'fsPath']) {
      for (const [name, m] of Object.entries(valid)) {
        bad({ ...(m as object), [k]: '/etc/passwd' }, `${name} with ${k}`);
      }
    }
  });

  it('checks reqId bounds and types', () => {
    for (const reqId of [-1, 1.5, 2 ** 31, Number.NaN, Infinity, '1', null, undefined]) bad({ type: 'retry', reqId }, String(reqId));
    ok({ type: 'retry', reqId: 0 });
    ok({ type: 'retry', reqId: 2 ** 31 - 1 });
  });

  it('checks text lengths and enums', () => {
    bad({ type: 'set-name', reqId: 1, name: 'x'.repeat(257) });
    ok({ type: 'set-name', reqId: 1, name: 'x'.repeat(256) });
    bad({ type: 'set-name', reqId: 1, name: 5 });
    bad({ type: 'connect-ip', reqId: 1, text: 'x'.repeat(65) });
    bad({ type: 'dismiss-warning', reqId: 1, code: 'other' });
    bad({ type: 'answer-prompt', reqId: 1, promptId: 'p1', answer: 'yes' });
    bad({ type: 'history-action', reqId: 1, historyId: 'h1', action: 'delete' });
    bad({ type: 'forget-device', reqId: 1, deviceId: 'ABC' });
    bad({ type: 'forget-device', reqId: 1, deviceId: DEV.toUpperCase() });
    bad({ type: 'confirm-code', reqId: 1, transferId: 'a b', matches: true });
    bad({ type: 'confirm-code', reqId: 1, transferId: 'x'.repeat(129), matches: true });
    bad({ type: 'confirm-code', reqId: 1, transferId: 'abcdef12', matches: 'yes' });
  });

  it('validates dropped item lists: counts, sizes, segments', () => {
    const send = (items: unknown, srcId: unknown = 1): unknown => ({ type: 'send', reqId: 1, peerId: DEV, source: { kind: 'dropped', srcId, items } });
    bad(send([]), 'empty');
    bad(send(Array.from({ length: 10_001 }, () => item)), '10,001 items');
    ok(send(Array.from({ length: 10_000 }, () => item)));
    bad(send([item], 0), 'srcId 0');
    bad(send([item], -1));
    bad(send([{ ...item, size: 2_000_000_001 }]), 'over 2 GB');
    bad(send([{ ...item, size: -1 }]));
    bad(send([{ ...item, size: 1.5 }]));
    bad(send([{ segments: ['d'], kind: 'dir', size: 5 }]), 'dir with size');
    bad(send([{ ...item, segments: [] }]), 'no segments');
    bad(send([{ ...item, segments: Array.from({ length: 65 }, () => 'a') }]), '65 segments');
    bad(send([{ ...item, segments: ['x'.repeat(1025)] }]), 'long segment');
    bad(send([{ ...item, segments: [1] }]));
    bad(send([{ ...item, kind: 'link' }]));
    bad(send([{ ...item, extra: 1 }]));
    bad(send('items'));
  });

  it('send: copies items (no aliasing of the caller object)', () => {
    const items = [{ segments: ['a'], kind: 'file', size: 1 }];
    const v = ok({ type: 'send', reqId: 1, peerId: DEV, source: { kind: 'dropped', srcId: 1, items } }) as { source: { items: Array<{ segments: string[] }> } };
    items[0]!.segments.push('mutated');
    assert.deepEqual(v.source.items[0]!.segments, ['a']);
  });

  it('pull results: shapes, binary kinds, segment bounds', () => {
    const base = { type: 'pull-result', srcId: 1, seq: 0, segments: [{ entryIndex: 0, offset: 0, length: 4 }], data: new ArrayBuffer(4) };
    ok(base);
    ok({ ...base, data: new Uint8Array(4) });
    ok({ ...base, data: Buffer.alloc(4) });
    bad({ ...base, data: 'abcd' });
    bad({ ...base, data: [1, 2, 3, 4] });
    bad({ ...base, segments: [{ entryIndex: 0, offset: 0 }] });
    bad({ ...base, segments: [{ entryIndex: -1, offset: 0, length: 1 }] });
    bad({ ...base, segments: [{ entryIndex: 0, offset: 0, length: 1.5 }] });
    bad({ ...base, segments: 'x' });
    bad({ ...base, segments: Array.from({ length: 10_002 }, () => ({ entryIndex: 0, offset: 0, length: 0 })) });
    bad({ ...base, seq: -1 });
  });

  it('fuzz: arbitrary values never throw, and never become a message that is not one of the known types', () => {
    const known = new Set([...REQUEST_TYPES, 'ready', 'pull-result', 'pull-error', 'test-result']);
    fc.assert(
      fc.property(fc.anything({ withNullPrototype: true, withTypedArray: true, withMap: true, withSet: true, withBigInt: true }), (v) => {
        const r = parseWebviewMessage(v);
        if (r.ok) assert.ok(known.has(r.value.type));
        else assert.equal(typeof r.reason, 'string');
      }),
      { numRuns: 3000 },
    );
  });

  it('fuzz: mutating one field of a valid message yields a reject or a still-valid message (idempotent parse)', () => {
    const msgs = Object.values(valid);
    fc.assert(
      fc.property(fc.integer({ min: 0, max: msgs.length - 1 }), fc.string({ maxLength: 12 }), fc.jsonValue(), (i, key, value) => {
        const m = { ...(msgs[i] as Record<string, unknown>) };
        const keys = Object.keys(m);
        const k = keys.includes(key) ? key : keys[(key.length + 1) % keys.length]!;
        m[k] = value;
        const r = parseWebviewMessage(m);
        if (r.ok) {
          const again = parseWebviewMessage(r.value);
          assert.equal(again.ok, true, 'the parsed value parses again');
        }
      }),
      { numRuns: 3000 },
    );
  });

  it('fuzz: random objects with a valid type but random fields are rejected unless they match exactly', () => {
    fc.assert(
      fc.property(fc.constantFrom(...REQUEST_TYPES), fc.dictionary(fc.string({ maxLength: 8 }), fc.jsonValue(), { maxKeys: 5 }), (type, fields) => {
        const r = parseWebviewMessage({ type, ...fields });
        if (r.ok) assert.equal(typeof (r.value as { reqId: unknown }).reqId, 'number');
      }),
      { numRuns: 2000 },
    );
  });
});
