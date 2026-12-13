import { ClientHandshake, Identity, ServerHandshake, type HandshakeResult } from '../../src/core/crypto';
import type { DeviceInfo } from '../../src/core/protocol';

export const hex = (s: string): Buffer => Buffer.from(s.replace(/\s+/g, ''), 'hex');

/** Build a string from code points without writing non-ASCII or \u escapes in source. */
export const cp = (...points: number[]): string => String.fromCodePoint(...points);

export const ALICE: DeviceInfo = { name: 'Alice', host: 'Alice-MBP', editor: 'VS Code' };
export const BOB: DeviceInfo = { name: 'Bob', host: 'Bobs-ThinkPad', editor: 'Cursor' };

export interface Pair {
  clientId: Identity;
  serverId: Identity;
  client: ClientHandshake;
  server: ServerHandshake;
}

export function makePair(opts: { expectedDeviceId?: string } = {}): Pair {
  const clientId = Identity.generate();
  const serverId = Identity.generate();
  const client = new ClientHandshake({
    identity: clientId,
    self: ALICE,
    expectedDeviceId: opts.expectedDeviceId ?? serverId.deviceId,
  });
  const server = new ServerHandshake({ identity: serverId, self: BOB });
  return { clientId, serverId, client, server };
}

export interface Completed {
  c: HandshakeResult;
  s: HandshakeResult;
  frames: Buffer[];
}

/** Drive a full handshake in memory and return both results plus every frame in wire order. */
export function runHandshake(client: ClientHandshake, server: ServerHandshake): Completed {
  const frames: Buffer[] = [];
  const f1 = client.start();
  frames.push(f1);
  const s1 = server.receive(f1);
  frames.push(...s1.send);
  const c1 = client.receive(s1.send[0]!);
  frames.push(...c1.send);
  const [reveal, auth] = c1.send;
  server.receive(reveal!);
  const s2 = server.receive(auth!);
  frames.push(...s2.send);
  const c2 = client.receive(s2.send[0]!);
  if (!c2.done || !s2.done) throw new Error('handshake did not complete');
  return { c: c2.done, s: s2.done, frames };
}
