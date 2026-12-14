// Snapshot builders for the Phase 4 tests (plain data; no engine involved).
import type { EngineSnapshot, HistoryView, PeerView, PromptView, TransferView } from '../../../src/core/engine/types';

export const WINDOW = 'a'.repeat(32);

export function snap(over: Partial<EngineSnapshot> = {}): EngineSnapshot {
  return {
    rev: 1,
    link: { role: 'leader', hubId: 'abc123abc123', status: 'ok', coordinationProblem: false },
    phase: 'running',
    self: { id: '0123456789abcdef0123456789abcdef', name: 'Alex', host: 'Alexs-MacBook', editor: 'VS Code', os: 'macOS', label: 'Alexs-MacBook · VS Code', fingerprint: '#0123' },
    onboardingNeeded: false,
    discoverable: true,
    online: true,
    key: { state: 'ready', store: 'secret' },
    discovery: { state: 'running', port: 41917, refreshActive: true, roundSettled: true, suspect: false, manual: [], ownIps: ['192.168.1.24'] },
    settings: { discoverable: true, saveLocation: '' },
    peers: [],
    transfers: [],
    prompts: [],
    queued: 0,
    connecting: [],
    history: [],
    warnings: [],
    ...over,
  };
}

export function peer(id: string, name: string, over: Partial<PeerView> = {}): PeerView {
  const full = id.padEnd(32, '0');
  return { id: full, name, label: name, fingerprint: `#${id.slice(0, 4)}`, host: 'Mac mini', editor: 'Cursor', os: 'macOS', trust: 'pinned', addedByIp: false, stale: false, ...over };
}

export function prompt(over: Partial<PromptView> = {}): PromptView {
  return {
    id: 'p1',
    peerId: 'c9d1'.padEnd(32, '0'),
    peerName: 'Jordan',
    peerLabel: 'Jordan',
    device: 'Mac mini · Cursor',
    fingerprint: '#c9d1',
    trust: 'pinned',
    itemCount: 2,
    totalBytes: 312_600_000,
    items: [
      { name: 'api-schema.json', kind: 'file', size: 210_000 },
      { name: 'demo.mov', kind: 'file', size: 312_400_000 },
    ],
    moreCount: 0,
    sas: '482 913',
    needsVerification: false,
    acceptLabel: 'Accept',
    receivedAt: 1_700_000_000_000,
    expiresAt: 1_700_000_300_000,
    targetWindowId: WINDOW,
    ...over,
  };
}

export function transfer(over: Partial<TransferView> = {}): TransferView {
  return { id: 't1', direction: 'send', peerId: 'a1f3'.padEnd(32, '0'), peerLabel: 'Priya', state: 'sending', bytes: 0, totalBytes: 90_200_000, items: 2, startedAt: 1_700_000_000_000, windowId: WINDOW, ...over };
}

export function history(over: Partial<HistoryView> = {}): HistoryView {
  return { id: 'h1', direction: 'received', at: 1_700_000_000_000, peerId: 'x', peerName: 'Sam', peerHost: 'Sams-PC', items: 1, bytes: 12_000, names: ['notes.md'], status: 'completed', canReveal: true, canOpen: true, ...over };
}
