// Mutual HMAC challenge-response over an IpcChannel (spec §3.3). The token never travels.
//
//   1. C -> S  nC, iidC                      (iid = 16-byte per-instance nonce)
//   2. S -> C  nS, iidS, HMAC(token, "server" | nC | nS | iidC | iidS)
//      C verifies; on failure C closes WITHOUT sending anything else (a squatter learns nothing).
//   3. C -> S  HMAC(token, "client" | nC | nS | iidC | iidS)
//      S verifies, then
//   4. S -> C  ok                            (so the client knows it was accepted)
//
// All comparisons use crypto.timingSafeEqual (after an explicit length check, which does not depend
// on secret data). The instance ids ride inside the MACs, so the self-check in spec §3.2 step 1
// ("is the leader that answered us this very instance?") cannot be forged by a token-less peer.
// The two role labels make the two MACs different, so a reflected MAC is useless.

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IpcChannel } from './ipc';

// SPEC-QUESTION: spec 3.3 lists HMAC(token, "server" | nC | nS). The brief asks for an instance-nonce exchange
// for the 3.2 self-check, so the instance ids are appended to what is MACed (authenticated, not just sent),
// and the server sends a final `ok` (step 4) so the client knows it was accepted. The token still never travels.
export const NONCE_BYTES = 32;
export const INSTANCE_ID_BYTES = 16;
const MAC_BYTES = 32;

export type AuthErrorCode = 'bad-mac' | 'protocol' | 'timeout' | 'closed';

export class AuthError extends Error {
  readonly code: AuthErrorCode;
  constructor(code: AuthErrorCode, message: string) {
    super(message);
    this.name = 'AuthError';
    this.code = code;
  }
}

export interface AuthOutcome {
  /** Hex of the other side's authenticated instance id. */
  peerInstanceId: string;
}

export function newInstanceId(): Buffer {
  return randomBytes(INSTANCE_ID_BYTES);
}

export function authMac(
  token: Uint8Array,
  role: 'server' | 'client',
  nC: Uint8Array,
  nS: Uint8Array,
  iidC: Uint8Array,
  iidS: Uint8Array,
): Buffer {
  return createHmac('sha256', token).update(role).update(nC).update(nS).update(iidC).update(iidS).digest();
}

/** Constant-time MAC comparison. Unequal lengths are rejected up front (lengths are public). */
export function macEquals(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function decodeFixed(v: unknown, bytes: number): Buffer | undefined {
  if (typeof v !== 'string' || v.length > 4 * Math.ceil(bytes / 3) + 4) return undefined;
  const b = Buffer.from(v, 'base64');
  if (b.length !== bytes || b.toString('base64') !== v) return undefined;
  return b;
}

type Settle = { resolve: (o: AuthOutcome) => void; reject: (e: AuthError) => void };

function wire(): { promise: Promise<AuthOutcome>; settle: Settle } {
  let settle!: Settle;
  const promise = new Promise<AuthOutcome>((resolve, reject) => {
    settle = { resolve, reject };
  });
  return { promise, settle };
}

/** Client side. Rejects with AuthError('bad-mac') when the server cannot prove it knows the token. */
export function authenticateAsClient(
  channel: IpcChannel,
  token: Uint8Array,
  instanceId: Uint8Array,
  timeoutMs?: number,
): Promise<AuthOutcome> {
  const { promise, settle } = wire();
  if (channel.closed) return Promise.reject(new AuthError('closed', channel.closeReason?.message ?? 'closed'));
  const nC = randomBytes(NONCE_BYTES);
  let step: 2 | 4 | 0 = 2;
  let nS: Buffer | undefined;
  let iidS: Buffer | undefined;
  let done = false;

  const fail = (code: AuthErrorCode, message: string, destroy = true): void => {
    if (done) return;
    done = true;
    sub.dispose();
    if (destroy) channel.destroy({ code: 'auth', message });
    settle.reject(new AuthError(code, message));
  };
  const sub = channel.closeListeners.add((reason) => {
    if (done) return;
    fail(reason.code === 'timeout' ? 'timeout' : 'closed', reason.message, false);
  });

  channel.beginAuth((h) => {
    if (done) return;
    if (h.s !== step) return fail('protocol', 'unexpected auth step');
    if (step === 2) {
      const ns = decodeFixed(h.ns, NONCE_BYTES);
      const si = decodeFixed(h.si, INSTANCE_ID_BYTES);
      const mac = decodeFixed(h.mac, MAC_BYTES);
      if (!ns || !si || !mac) return fail('protocol', 'malformed server challenge');
      const expected = authMac(token, 'server', nC, ns, instanceId, si);
      if (!macEquals(expected, mac)) {
        // The server does not know the token. Say nothing more to it.
        return fail('bad-mac', 'server failed to prove knowledge of the token');
      }
      nS = ns;
      iidS = si;
      step = 4;
      void channel.send({ k: 'auth', s: 3, mac: authMac(token, 'client', nC, ns, instanceId, si).toString('base64') });
      return;
    }
    if (step === 4) {
      if (h.ok !== true || !iidS || !nS) return fail('protocol', 'server rejected the client');
      step = 0;
      done = true;
      sub.dispose();
      channel.markAuthenticated();
      settle.resolve({ peerInstanceId: iidS.toString('hex') });
    }
  }, timeoutMs);

  void channel.send({ k: 'auth', s: 1, nc: nC.toString('base64'), ci: Buffer.from(instanceId).toString('base64') });
  return promise;
}

/** Server side. Rejects with AuthError('bad-mac') when the client cannot prove it knows the token. */
export function authenticateAsServer(
  channel: IpcChannel,
  token: Uint8Array,
  instanceId: Uint8Array,
  timeoutMs?: number,
): Promise<AuthOutcome> {
  const { promise, settle } = wire();
  if (channel.closed) return Promise.reject(new AuthError('closed', channel.closeReason?.message ?? 'closed'));
  let step: 1 | 3 | 0 = 1;
  let nC: Buffer | undefined;
  let nS: Buffer | undefined;
  let iidC: Buffer | undefined;
  let done = false;

  const fail = (code: AuthErrorCode, message: string, destroy = true): void => {
    if (done) return;
    done = true;
    sub.dispose();
    if (destroy) channel.destroy({ code: 'auth', message });
    settle.reject(new AuthError(code, message));
  };
  const sub = channel.closeListeners.add((reason) => {
    if (done) return;
    fail(reason.code === 'timeout' ? 'timeout' : 'closed', reason.message, false);
  });

  channel.beginAuth((h) => {
    if (done) return;
    if (h.s !== step) return fail('protocol', 'unexpected auth step');
    if (step === 1) {
      const nc = decodeFixed(h.nc, NONCE_BYTES);
      const ci = decodeFixed(h.ci, INSTANCE_ID_BYTES);
      if (!nc || !ci) return fail('protocol', 'malformed client hello');
      nC = nc;
      iidC = ci;
      nS = randomBytes(NONCE_BYTES);
      step = 3;
      void channel.send({
        k: 'auth',
        s: 2,
        ns: nS.toString('base64'),
        si: Buffer.from(instanceId).toString('base64'),
        mac: authMac(token, 'server', nc, nS, ci, instanceId).toString('base64'),
      });
      return;
    }
    if (step === 3) {
      const mac = decodeFixed(h.mac, MAC_BYTES);
      if (!mac || !nC || !nS || !iidC) return fail('protocol', 'malformed client proof');
      const expected = authMac(token, 'client', nC, nS, iidC, instanceId);
      if (!macEquals(expected, mac)) return fail('bad-mac', 'client failed to prove knowledge of the token');
      step = 0;
      done = true;
      sub.dispose();
      void channel.send({ k: 'auth', s: 4, ok: true });
      channel.markAuthenticated();
      settle.resolve({ peerInstanceId: iidC.toString('hex') });
    }
  }, timeoutMs);

  return promise;
}
