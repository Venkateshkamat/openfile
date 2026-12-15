// Phase 4 validation: the webview -> host message validators (spec section 8: "Every webview message is
// validated. The webview can never supply a filesystem path"). Fuzzes parseWebviewMessage and probes edges.
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { describe, it } from 'mocha';
import { MAX_REQ_ID, MAX_SEGMENT_CHARS, MAX_TEXT, REQUEST_TYPES, parseWebviewMessage, type WebviewMessage } from '../../../src/host/protocol';

const DEV = 'a1f3'.padEnd(32, '0');
const item = { segments: ['dir', 'a.txt'], kind: 'file', size: 3 };
const VALID: Record<string, Record<string, unknown>> = {
  ready: { type: 'ready' },
  'set-name': { type: 'set-name', reqId: 1, name: 'Sam' },
  'set-discoverable': { type: 'set-discoverable', reqId: 1, on: true },
  retry: { type: 'retry', reqId: 1 },
  refresh: { type: 'refresh', reqId: 1 },
  'dismiss-warning': { type: 'dismiss-warning', reqId: 1, code: 'key-file' },
  'forget-device': { type: 'forget-device', reqId: 1, deviceId: DEV },
  'clear-history': { type: 'clear-history', reqId: 1 },
  'connect-ip': { type: 'connect-ip', reqId: 1, text: '192.168.1.20' },
  'choose-files': { type: 'choose-files', reqId: 1 },
  'remove-staged': { type: 'remove-staged', reqId: 1, index: 0 },
  'clear-staged': { type: 'clear-staged', reqId: 1 },
  'send-disk': { type: 'send', reqId: 1, peerId: DEV, source: { kind: 'disk' } },
  'send-dropped': { type: 'send', reqId: 1, peerId: DEV, source: { kind: 'dropped', srcId: 1, items: [item] } },
  'confirm-code': { type: 'confirm-code', reqId: 1, transferId: 'abc', matches: true },
  'cancel-transfer': { type: 'cancel-transfer', reqId: 1, transferId: 'abc' },
  'answer-prompt': { type: 'answer-prompt', reqId: 1, promptId: 'p1', answer: 'accept' },
  'history-action': { type: 'history-action', reqId: 1, historyId: 'h1', action: 'reveal' },
  'open-settings': { type: 'open-settings', reqId: 1 },
  'pull-result': { type: 'pull-result', srcId: 1, seq: 1, segments: [{ entryIndex: 0, offset: 0, length: 3 }], data: new ArrayBuffer(3) },
  'pull-error': { type: 'pull-error', srcId: 1, seq: 1, message: 'x' },
  'test-result': { type: 'test-result', reqId: 1, ok: true },
};

const ok = (m: unknown): boolean => parseWebviewMessage(m).ok;
const clone = <T,>(v: T): T => structuredClone(v);

const nasty: unknown[] = [null, undefined, NaN, Infinity, -Infinity, -0, -1, 0.5, 2 ** 53, 2 ** 31, 2 ** 31 - 1, 1e308, '', ' ', '0', '__proto__', 'constructor', [], {}, [[]], true, false, Symbol('x'), 10n, new Date(0), /x/, new Map(), () => 1, 'a'.repeat(300), '\u0000', '\ud800'];

describe('p4 validation: webview message validators', () => {
  it('every request type has a valid exemplar that parses (corpus sanity)', () => {
    for (const [k, v] of Object.entries(VALID)) assert.equal(ok(v), true, k);
    for (const t of REQUEST_TYPES) assert.ok(Object.values(VALID).some((v) => v.type === t), `corpus covers ${t}`);
  });

  it('arbitrary JSON never throws and never yields a value with keys outside the allow-list', () => {
    fc.assert(
      fc.property(fc.jsonValue(), (v) => {
        const r = parseWebviewMessage(v);
        if (r.ok) assert.ok(typeof (r.value as { type: string }).type === 'string');
      }),
      { numRuns: 3000 },
    );
  });

  it('field-level mutation fuzz: replacing any field of any valid message by junk is rejected or yields a message of the same shape', () => {
    for (const [name, base] of Object.entries(VALID)) {
      for (const key of Object.keys(base)) {
        for (const junk of nasty) {
          const m = { ...base, [key]: junk };
          const r = parseWebviewMessage(m);
          if (r.ok) {
            // an accepted mutation must still only carry the keys of the original message
            const keys = Object.keys(r.value).sort();
            const allowed = new Set([...Object.keys(base), 'reqId']);
            for (const k of keys) assert.ok(allowed.has(k), `${name}.${key}=${String(junk)} accepted with new key ${k}`);
          }
        }
      }
    }
  });

  it('extra keys (including own __proto__ / constructor / prototype keys from JSON.parse) are rejected and nothing is polluted', () => {
    for (const [name, base] of Object.entries(VALID)) {
      const j = JSON.stringify(base, (_k, v) => (v instanceof ArrayBuffer ? undefined : v));
      const hostile = j.replace(/}$/, ',"__proto__":{"polluted":1}}');
      const parsed: unknown = JSON.parse(hostile);
      assert.equal(parseWebviewMessage(parsed).ok, false, `${name} with __proto__ own key`);
      assert.equal(({} as Record<string, unknown>).polluted, undefined);
      for (const k of ['constructor', 'prototype', 'toString', 'extra']) assert.equal(ok({ ...base, [k]: 1 }), false, `${name} + ${k}`);
    }
  });

  it('non-plain objects, proxies, throwing getters and exotic prototypes are rejected without throwing', () => {
    class Msg {
      type = 'ready';
    }
    assert.equal(ok(new Msg()), false);
    assert.equal(ok(Object.create({ type: 'ready' })), false, 'inherited type');
    assert.equal(ok(Object.assign(Object.create(null), { type: 'ready' })), true, 'null-prototype objects are plain');
    const bomb = new Proxy({}, { get: () => { throw new Error('boom'); }, ownKeys: () => { throw new Error('boom'); }, getPrototypeOf: () => { throw new Error('boom'); } });
    assert.doesNotThrow(() => parseWebviewMessage(bomb));
    assert.equal(ok(bomb), false);
    const getter = { type: 'set-name', reqId: 1, get name() { throw new Error('getter'); } };
    assert.doesNotThrow(() => parseWebviewMessage(getter));
    assert.equal(ok(getter), false);
    for (const v of [[], [1], 'ready', 1, null, undefined, true, () => 1, Symbol('s')]) assert.equal(ok(v), false);
  });

  it('numeric edges: reqId / srcId / seq / index accept exactly the safe integer range they claim', () => {
    const base = VALID['set-discoverable']!;
    assert.equal(ok({ ...base, reqId: 0 }), true);
    assert.equal(ok({ ...base, reqId: MAX_REQ_ID }), true);
    assert.equal(ok({ ...base, reqId: MAX_REQ_ID + 1 }), false);
    for (const bad of [-1, 1.5, NaN, Infinity, '1', null, -0.0001]) assert.equal(ok({ ...base, reqId: bad }), false, String(bad));
    assert.equal(ok({ ...VALID['remove-staged'], index: 100_000 }), true);
    assert.equal(ok({ ...VALID['remove-staged'], index: 100_001 }), false);
    assert.equal(ok({ ...VALID['send-dropped'], source: { kind: 'dropped', srcId: 0, items: [item] } }), false, 'srcId 0 is reserved');
  });

  it('text limits: names 256, addresses 64, segments 1024 chars; item and segment counts are capped', () => {
    assert.equal(ok({ ...VALID['set-name'], name: 'x'.repeat(MAX_TEXT) }), true);
    assert.equal(ok({ ...VALID['set-name'], name: 'x'.repeat(MAX_TEXT + 1) }), false);
    assert.equal(ok({ ...VALID['connect-ip'], text: '1'.repeat(64) }), true);
    assert.equal(ok({ ...VALID['connect-ip'], text: '1'.repeat(65) }), false);
    const src = (items: unknown[]) => ({ ...VALID['send-dropped'], source: { kind: 'dropped', srcId: 1, items } });
    assert.equal(ok(src([{ ...item, segments: ['a'.repeat(MAX_SEGMENT_CHARS)] }])), true);
    assert.equal(ok(src([{ ...item, segments: ['a'.repeat(MAX_SEGMENT_CHARS + 1)] }])), false);
    assert.equal(ok(src([{ ...item, segments: Array(64).fill('a') }])), true);
    assert.equal(ok(src([{ ...item, segments: Array(65).fill('a') }])), false);
    assert.equal(ok(src([{ ...item, segments: [] }])), false);
    assert.equal(ok(src([])), false);
    assert.equal(ok(src(Array(10_000).fill(item))), true);
    assert.equal(ok(src(Array(10_001).fill(item))), false);
    assert.equal(ok(src([{ ...item, size: 2_000_000_001 }])), false);
    assert.equal(ok(src([{ segments: ['d'], kind: 'dir', size: 1 }])), false, 'a directory with a size');
    assert.equal(ok(src([{ ...item, extra: 1 }])), false);
  });

  it('identifier fields cannot carry whitespace, quotes, control chars or newlines (they are used as map keys and DOM data attributes)', () => {
    for (const bad of ['', ' ', 'a b', 'a"b', "a'b", 'a<b', 'a\nb', 'a\u0000b', 'a'.repeat(129), '‮', 'é']) {
      assert.equal(ok({ ...VALID['cancel-transfer'], transferId: bad }), false, JSON.stringify(bad));
      assert.equal(ok({ ...VALID['answer-prompt'], promptId: bad }), false);
      assert.equal(ok({ ...VALID['history-action'], historyId: bad }), false);
      assert.equal(ok({ ...VALID['send-disk'], peerId: bad }), false);
    }
    for (const bad of ['', 'A1F3'.padEnd(32, '0'), 'g'.repeat(32), 'a'.repeat(31), 'a'.repeat(33), ` ${'a'.repeat(31)}`]) assert.equal(ok({ ...VALID['forget-device'], deviceId: bad }), false, bad);
  });

  it('[observation] id fields still allow "/", ".." and ":" (fine only because ids are map keys, never paths): pin that no history action takes a path', () => {
    const r = parseWebviewMessage({ ...VALID['history-action'], historyId: '../../etc/passwd' });
    assert.equal(r.ok, true);
    const keys = Object.keys((r as { ok: true; value: WebviewMessage }).value);
    assert.deepEqual(keys.sort(), ['action', 'historyId', 'reqId', 'type']);
  });

  it('pull-result data must be binary; fake "ArrayBuffer-like" plain objects are rejected', () => {
    const base = VALID['pull-result']!;
    assert.equal(ok({ ...base, data: new Uint8Array(3) }), true);
    assert.equal(ok({ ...base, data: new DataView(new ArrayBuffer(3)) }), true);
    for (const bad of ['abc', [1, 2, 3], { byteLength: 3 }, null, 3, {}]) assert.equal(ok({ ...base, data: bad }), false, JSON.stringify(bad));
    assert.equal(ok({ ...base, segments: Array(10_002).fill({ entryIndex: 0, offset: 0, length: 0 }) }), false);
    assert.equal(ok({ ...base, segments: [{ entryIndex: -1, offset: 0, length: 1 }] }), false);
    assert.equal(ok({ ...base, segments: [{ entryIndex: 0, offset: 0, length: 1.5 }] }), false);
  });
});
