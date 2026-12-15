// RPC protocol between the leader's engine and client windows (spec §3.4, §3.7), carried over the hub's
// authenticated IpcPeer. Every inbound message is validated STRICTLY: exact key sets, types, lengths.
// Unknown methods and bad shapes are errors (the IPC layer answers `handler_error` with the message).

import type { RawEntry } from '../paths';
import type { Limits } from '../limits';
import { isWindowId } from '../engine/engine';

export const RPC_VERSION = 1;

/** Client -> leader requests. */
export const REQ = {
  hello: 'hello',
  resync: 'resync',
  refresh: 'refresh',
  setName: 'setName',
  setDiscoverable: 'setDiscoverable',
  connectByIp: 'connectByIp',
  forgetDevice: 'forgetDevice',
  clearHistory: 'clearHistory',
  retry: 'retry',
  dismissWarning: 'dismissWarning',
  scanPaths: 'scanPaths',
  send: 'send',
  confirmCode: 'confirmCode',
  cancelTransfer: 'cancelTransfer',
  answerPrompt: 'answerPrompt',
  resolveHistoryPath: 'resolveHistoryPath',
} as const;

/** Client -> leader fire-and-forget events. */
export const EVT_UP = { panel: 'panel', focus: 'focus' } as const;

/** Leader -> client fire-and-forget events. */
export const EVT_DOWN = { state: 'state', progress: 'progress', notice: 'notice', pullAbort: 'pullAbort', pullEnd: 'pullEnd' } as const;

/** Leader -> client request: fetch bytes of a dropped file. */
export const REQ_DOWN = { pull: 'pull' } as const;

export class RpcBad extends Error {
  constructor(message: string) {
    super(`bad_request: ${message}`);
    this.name = 'RpcBad';
  }
}

// ---------------------------------------------------------------------------------------------
// Tiny strict validators
// ---------------------------------------------------------------------------------------------

export type V<T> = (v: unknown, what: string) => T;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export const str =
  (max: number, min = 0): V<string> =>
  (v, what) => {
    if (typeof v !== 'string' || v.length < min || v.length > max) throw new RpcBad(`${what} must be a string of ${min}..${max} characters`);
    return v;
  };

export const bool: V<boolean> = (v, what) => {
  if (typeof v !== 'boolean') throw new RpcBad(`${what} must be a boolean`);
  return v;
};

export const int =
  (min: number, max: number): V<number> =>
  (v, what) => {
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min || v > max) throw new RpcBad(`${what} must be an integer in ${min}..${max}`);
    return v;
  };

export const lit =
  <T extends string>(...vals: T[]): V<T> =>
  (v, what) => {
    if (typeof v !== 'string' || !(vals as string[]).includes(v)) throw new RpcBad(`${what} must be one of ${vals.join(', ')}`);
    return v as T;
  };

export const arr =
  <T>(item: V<T>, max: number, min = 0): V<T[]> =>
  (v, what) => {
    if (!Array.isArray(v) || v.length > max || v.length < min) throw new RpcBad(`${what} must be an array of ${min}..${max} items`);
    return v.map((x, i) => item(x, `${what}[${i}]`));
  };

export const opt =
  <T>(inner: V<T>): V<T | undefined> =>
  (v, what) =>
    v === undefined ? undefined : inner(v, what);

/** An object with EXACTLY these keys (optional ones may be absent); anything else is rejected. */
export function shape<T>(fields: { [K in keyof T]-?: V<T[K]> }): V<T> {
  const keys = Object.keys(fields);
  return (v, what) => {
    if (!isObj(v)) throw new RpcBad(`${what} must be an object`);
    for (const k of Object.keys(v)) if (!keys.includes(k)) throw new RpcBad(`${what} has an unknown field "${k}"`);
    const out: Record<string, unknown> = {};
    for (const k of keys) {
      const x = (fields as Record<string, V<unknown>>)[k]!(v[k], `${what}.${k}`);
      if (x !== undefined) out[k] = x;
    }
    return out as T;
  };
}

export const deviceId: V<string> = (v, what) => {
  if (typeof v !== 'string' || !/^[0-9a-f]{32}$/.test(v)) throw new RpcBad(`${what} must be a device id`);
  return v;
};

const idToken: V<string> = (v, what) => {
  if (typeof v !== 'string' || !/^[0-9a-zA-Z_-]{1,64}$/.test(v)) throw new RpcBad(`${what} must be an id`);
  return v;
};

export const refToken: V<string> = (v, what) => {
  if (typeof v !== 'string' || !/^[0-9a-zA-Z_-]{8,64}$/.test(v)) throw new RpcBad(`${what} must be a reference token`);
  return v;
};

export function windowIdValidator(limits: Limits): V<string> {
  return (v, what) => {
    if (!isWindowId(v, limits)) throw new RpcBad(`${what} must be a window id`);
    return v;
  };
}

export const rawEntry = (limits: Limits): V<RawEntry> =>
  shape<RawEntry>({
    segments: arr(str(limits.offer.maxPathBytes, 1), limits.offer.maxSegments, 1),
    kind: lit('file', 'dir'),
    size: int(0, limits.offer.maxTotalBytes),
  });

// ---------------------------------------------------------------------------------------------
// Request bodies
// ---------------------------------------------------------------------------------------------

export type SendRequest = {
  peerId: string;
  source: { kind: 'paths'; paths: string[] } | { kind: 'pulled'; items: RawEntry[]; ref: string };
};

export function requestParsers(limits: Limits): {
  hello: V<{ v: number; windowId: string }>;
  none: V<undefined>;
  setName: V<{ name: string }>;
  setDiscoverable: V<{ on: boolean }>;
  connectByIp: V<{ text: string }>;
  device: V<{ id: string }>;
  send: V<SendRequest>;
  confirmCode: V<{ transferId: string; matches: boolean }>;
  transfer: V<{ transferId: string }>;
  answerPrompt: V<{ promptId: string; answer: 'accept-verified' | 'accept' | 'decline' }>;
  scanPaths: V<{ paths: string[] }>;
  warning: V<{ code: 'key-regenerated' | 'key-file' | 'state-recovered' | 'save-location' | 'mark-failed' }>;
  historyPath: V<{ historyId: string; action: 'reveal' | 'open'; index?: number }>;
  panel: V<{ visible: boolean; focused: boolean }>;
} {
  const e = limits.engine;
  const sendShape = shape<{ peerId: string; source: unknown }>({ peerId: deviceId, source: (v) => v });
  const pathsSource = shape<{ kind: 'paths'; paths: string[] }>({
    kind: lit('paths'),
    // Only the SHAPE is checked here (and the 8 MiB header bound caps the size): whether a path is acceptable
    // (absolute, not empty, not too long) is the engine's call, so a bad path gives the very same error sentence
    // in the leader window and in a client window.
    paths: arr(str(1_000_000), e.maxRpcPaths),
  });
  const pulledSource = shape<{ kind: 'pulled'; items: RawEntry[]; ref: string }>({
    kind: lit('pulled'),
    items: arr(rawEntry(limits), limits.offer.maxEntries, 1),
    ref: refToken,
  });
  return {
    hello: shape({ v: int(RPC_VERSION, RPC_VERSION), windowId: windowIdValidator(limits) }),
    none: (v, what) => {
      if (v !== undefined && !(isObj(v) && Object.keys(v).length === 0)) throw new RpcBad(`${what} takes no arguments`);
      return undefined;
    },
    setName: shape({ name: str(256) }),
    setDiscoverable: shape({ on: bool }),
    connectByIp: shape({ text: str(64) }),
    device: shape({ id: deviceId }),
    send: (v, what) => {
      const base = sendShape(v, what);
      const src = base.source;
      if (!isObj(src)) throw new RpcBad(`${what}.source must be an object`);
      if (src.kind === 'paths') return { peerId: base.peerId, source: pathsSource(src, `${what}.source`) };
      if (src.kind === 'pulled') return { peerId: base.peerId, source: pulledSource(src, `${what}.source`) };
      throw new RpcBad(`${what}.source.kind is unknown`);
    },
    confirmCode: shape({ transferId: idToken, matches: bool }),
    transfer: shape({ transferId: idToken }),
    answerPrompt: shape({ promptId: idToken, answer: lit('accept-verified', 'accept', 'decline') }),
    scanPaths: shape({ paths: arr(str(1_000_000), e.maxRpcPaths) }),
    warning: shape({ code: lit('key-regenerated', 'key-file', 'state-recovered', 'save-location', 'mark-failed') }),
    historyPath: shape({ historyId: idToken, action: lit('reveal', 'open'), index: opt(int(0, 64)) }),
    panel: shape({ visible: bool, focused: bool }),
  };
}

/** Body of a `pull` request (leader -> client). */
export const parsePull = (limits: Limits): V<{ ref: string; seq: number; entryIndex: number; offset: number; maxBytes: number }> =>
  shape({
    ref: refToken,
    seq: int(0, Number.MAX_SAFE_INTEGER),
    entryIndex: int(0, limits.offer.maxEntries),
    offset: int(0, limits.offer.maxTotalBytes),
    maxBytes: int(1, limits.stream.pullMaxBytes),
  });

/** The `segments` of a pull reply. */
export const parseSegments: V<Array<{ entryIndex: number; offset: number; length: number }>> = (v, what) => {
  if (!isObj(v)) throw new RpcBad(`${what} must be an object`);
  return arr(shape({ entryIndex: int(0, Number.MAX_SAFE_INTEGER), offset: int(0, Number.MAX_SAFE_INTEGER), length: int(0, Number.MAX_SAFE_INTEGER) }), 1_000_000)(v.segments, `${what}.segments`);
};
