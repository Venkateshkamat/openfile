// A COMPLETE snapshot for the moments when no engine can answer yet (electing, a client before the leader's
// hello reply, a leader that was lost). The UI dereferences every field, so no partial snapshot is ever emitted.

import { DEFAULT_LIMITS, type Limits } from '../limits';
import type { EngineSnapshot, LinkView } from './types';

export function placeholderSnapshot(link: LinkView, rev: number, limits: Limits = DEFAULT_LIMITS): EngineSnapshot {
  return {
    rev,
    link: { ...link },
    phase: 'starting',
    self: { name: null, host: '', editor: '', os: '', label: '' },
    onboardingNeeded: false,
    discoverable: true,
    online: false,
    offlineReason: 'starting',
    key: { state: 'pending' },
    discovery: { state: 'stopped', port: limits.discovery.port, refreshActive: false, roundSettled: true, suspect: false, manual: [], ownIps: [] },
    settings: { discoverable: true, saveLocation: '' },
    peers: [],
    transfers: [],
    prompts: [],
    queued: 0,
    connecting: [],
    history: [],
    warnings: [],
  };
}
