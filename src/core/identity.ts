// Pinning / trust-on-first-use rules (spec §5, §7 session flow, §9). Pure logic over an injected
// persistence callback: the engine wires `persist` to StateStore.setPinned (single writer, §3.5).

import { isDeviceId, shortFingerprint } from './keys';
import { DEFAULT_LIMITS, type Limits } from './limits';
import { sanitizeDisplayText } from './paths';

/** Spec §5: id -> {name, host, editor, firstSeen, lastSeen}. Times are wall-clock ms. */
export interface PinnedDevice {
  id: string;
  name: string;
  host: string;
  editor: string;
  firstSeen: number;
  lastSeen: number;
}

/** What we know about a device that is on the network or connected to us. */
export interface DeviceRecord {
  id: string;
  name: string;
  host: string;
  editor: string;
}

/** Upper bound on pins kept (most recently seen win). Mirrors store.ts. */
export const MAX_PINNED = 1000;

export const BADGE_NEW_DEVICE = 'New device';
export const BADGE_NEW_IDENTITY = '⚠ New identity';

export type TrustStatus = 'pinned' | 'new' | 'flagged';

export interface PeerBadges {
  /** pinned: this id is remembered. new: unknown. flagged: another id holds this (name, host) pin. */
  status: TrustStatus;
  /** The badge pill to show, or undefined for a pinned device. */
  badge: typeof BADGE_NEW_DEVICE | typeof BADGE_NEW_IDENTITY | undefined;
  /** Flagged only: the pin that would be replaced by re-trusting this device. */
  flaggedAgainst?: PinnedDevice;
  /** Pinned only, soft note when the name or host changed since pinning: "was <old name>" (see wasHost). */
  note?: string;
  wasName?: string;
  wasHost?: string;
}

export interface PinResult {
  /** The stored record. */
  pinned: PinnedDevice;
  /** False if the id was already pinned (its record was refreshed). */
  added: boolean;
  /** Pins removed by re-trust: same (name, host), different id (spec §5). */
  removed: PinnedDevice[];
  /** Pins dropped only because the list hit MAX_PINNED. */
  evicted: PinnedDevice[];
}

export type PersistPins = (pins: PinnedDevice[]) => void | Promise<void>;

export interface PinStoreOptions {
  now?: () => number;
  limits?: Limits;
  /** Called when `persist` throws or rejects (the in-memory pins stay authoritative). */
  onError?: (error: unknown) => void;
}

/** (name, host) comparison key: Unicode-normalized exact text. */
// SPEC-QUESTION: §5 says "(name, host) equals a pinned device". We compare NFC-normalized, case-sensitive text.
function nameHostKey(name: string, host: string): string {
  return name.normalize('NFC') + '\u0000' + host.normalize('NFC');
}

export class PinStore {
  private readonly pins = new Map<string, PinnedDevice>();
  private readonly now: () => number;
  private readonly limits: Limits;
  private readonly onError: (e: unknown) => void;
  private last: Promise<void> = Promise.resolve();

  constructor(
    initial: readonly PinnedDevice[],
    private readonly persist: PersistPins,
    opts: PinStoreOptions = {},
  ) {
    this.now = opts.now ?? ((): number => Date.now());
    this.limits = opts.limits ?? DEFAULT_LIMITS;
    this.onError = opts.onError ?? (() => undefined);
    for (const p of initial) this.pins.set(p.id, { ...p });
  }

  get size(): number {
    return this.pins.size;
  }

  has(id: string): boolean {
    return this.pins.has(id);
  }

  get(id: string): PinnedDevice | undefined {
    const p = this.pins.get(id);
    return p ? { ...p } : undefined;
  }

  /** Copy of all pins, most recently seen first. */
  list(): PinnedDevice[] {
    return [...this.pins.values()].map((p) => ({ ...p })).sort((a, b) => b.lastSeen - a.lastSeen || (a.id < b.id ? -1 : 1));
  }

  /** The pin holding this (name, host) under a DIFFERENT id, if any. */
  private conflictFor(peer: DeviceRecord): PinnedDevice | undefined {
    const key = nameHostKey(peer.name, peer.host);
    for (const p of this.pins.values()) {
      if (p.id !== peer.id && nameHostKey(p.name, p.host) === key) return p;
    }
    return undefined;
  }

  /** Spec §5 badges for a device that is visible on the network. */
  badges(peer: DeviceRecord): PeerBadges {
    const pinned = this.pins.get(peer.id);
    if (pinned) {
      const out: PeerBadges = { status: 'pinned', badge: undefined };
      if (pinned.name.normalize('NFC') !== peer.name.normalize('NFC')) {
        out.wasName = pinned.name;
        out.note = `was ${pinned.name}`;
      }
      if (pinned.host.normalize('NFC') !== peer.host.normalize('NFC')) {
        out.wasHost = pinned.host;
        // SPEC-QUESTION: §5 only defines the note as "was <old name>"; for a host-only change we say "was on <old host>".
        out.note ??= `was on ${pinned.host}`;
      }
      return out;
    }
    const conflict = this.conflictFor(peer);
    if (conflict) return { status: 'flagged', badge: BADGE_NEW_IDENTITY, flaggedAgainst: { ...conflict } };
    return { status: 'new', badge: BADGE_NEW_DEVICE };
  }

  /** True if this id is not pinned but another id holds its (name, host): needs a verified re-trust. */
  isFlagged(peer: DeviceRecord): boolean {
    return !this.pins.has(peer.id) && this.conflictFor(peer) !== undefined;
  }

  /**
   * Pin (or refresh) a device after a verified, completed transfer. Re-trust: any other pin with the
   * same (name, host) is removed (spec §5). Callers decide WHETHER to pin with shouldPinAfterSend /
   * shouldPinAfterReceive.
   */
  pin(device: DeviceRecord): PinResult {
    // Reject a malformed id up front: StateStore.setPinned refuses the whole list otherwise, and one bad
    // entry would then block persistence of every later pin.
    if (!isDeviceId(device.id)) throw new RangeError('device id must be 32 lowercase hex characters');
    const l = this.limits.text;
    const name = sanitizeDisplayText(device.name, l.nameMaxChars);
    const host = sanitizeDisplayText(device.host, l.hostMaxChars);
    const editor = sanitizeDisplayText(device.editor, l.editorMaxChars);
    if (!name || !host || !editor) throw new RangeError('device name, host and editor must not be empty');
    const now = this.now();
    const existing = this.pins.get(device.id);
    const key = nameHostKey(name, host);
    const removed: PinnedDevice[] = [];
    for (const p of [...this.pins.values()]) {
      if (p.id !== device.id && nameHostKey(p.name, p.host) === key) {
        this.pins.delete(p.id);
        removed.push(p);
      }
    }
    const pinned: PinnedDevice = { id: device.id, name, host, editor, firstSeen: existing?.firstSeen ?? now, lastSeen: now };
    this.pins.set(device.id, pinned);
    const evicted: PinnedDevice[] = [];
    while (this.pins.size > MAX_PINNED) {
      let oldest: PinnedDevice | undefined;
      for (const p of this.pins.values()) if (p.id !== device.id && (!oldest || p.lastSeen < oldest.lastSeen)) oldest = p;
      if (!oldest) break;
      this.pins.delete(oldest.id);
      evicted.push(oldest);
    }
    this.save();
    return { pinned: { ...pinned }, added: !existing, removed, evicted };
  }

  /** "Forget device" (spec §5). Returns false if the id was not pinned. */
  forget(id: string): boolean {
    if (!this.pins.delete(id)) return false;
    this.save();
    return true;
  }

  /** Resolves when the most recent persist call has finished. */
  flush(): Promise<void> {
    return this.last;
  }

  private save(): void {
    const snapshot = this.list();
    const run = async (): Promise<void> => {
      try {
        await this.persist(snapshot);
      } catch (e) {
        this.onError(e);
      }
    };
    this.last = this.last.then(run);
  }
}

// ---------------------------------------------------------------------------------------------
// When to pin (spec §5 / §7: pinning happens on `complete`, never earlier)
// ---------------------------------------------------------------------------------------------

/** Sender side: pin the receiver when the transfer completed and it was already pinned or we confirmed the code. */
export function shouldPinAfterSend(a: { completed: boolean; receiverWasPinned: boolean; senderConfirmedCode: boolean }): boolean {
  return a.completed && (a.receiverWasPinned || a.senderConfirmedCode);
}

/** Receiver side: pin the sender when the transfer completed and it was already pinned or we accepted with "Accept · code matches". */
export function shouldPinAfterReceive(a: { completed: boolean; senderWasPinned: boolean; acceptedCodeMatches: boolean }): boolean {
  return a.completed && (a.senderWasPinned || a.acceptedCodeMatches);
}

// ---------------------------------------------------------------------------------------------
// Names and fingerprints
// ---------------------------------------------------------------------------------------------

function foldName(name: string): string {
  return name.normalize('NFC').toLowerCase();
}

/**
 * Spec §5: the short fingerprint is shown next to the name whenever two visible peers share a name.
 * Known hazard (accepted): the fingerprint is only 16 bits, so two grindable ids can display identically
 * (~65k key generations); it disambiguates honest duplicates, it is not a security boundary.
 * Returns the ids that need it.
 */
// SPEC-QUESTION: "share a name" is compared case-insensitively on NFC text, so "Sam" and "sam" also get
// fingerprints (more disambiguation, never less).
export function fingerprintsNeeded(peers: ReadonlyArray<{ id: string; name: string }>): Set<string> {
  const byName = new Map<string, string[]>();
  for (const p of peers) {
    const k = foldName(p.name);
    const list = byName.get(k);
    if (list) list.push(p.id);
    else byName.set(k, [p.id]);
  }
  const out = new Set<string>();
  for (const ids of byName.values()) {
    if (new Set(ids).size > 1) for (const id of ids) out.add(id);
  }
  return out;
}

/** The label shown for a peer: the name, plus " #a1f3" when `needsFingerprint`. */
export function displayLabel(name: string, id: string, needsFingerprint: boolean): string {
  return needsFingerprint ? `${name} ${shortFingerprint(id)}` : name;
}
