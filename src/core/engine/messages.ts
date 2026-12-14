// Human sentences (spec §8 "Errors are short, human sentences"). Pure functions, no state.

import type { ReceiveResult, SendResult } from '../transfer';
import type { DiscoveryHealth } from '../discovery';

/** Spec §8 wording for a failed send. `peerName` is already sanitized display text. */
export function describeSendFailure(r: Exclude<SendResult, { status: 'delivered' }>, peerName: string): string {
  switch (r.status) {
    case 'declined':
      return `${peerName} declined.`;
    case 'busy':
      return `${peerName} is busy right now. Try again in a moment.`;
    case 'expired':
    case 'no-reply':
      return `No response from ${peerName}.`;
    case 'nospace':
      return `${peerName} doesn't have enough free space.`;
    case 'unreachable':
      return `${peerName} isn't reachable. Are you both on the same Wi-Fi?`;
    case 'identity-mismatch':
      return "Identity mismatch: this isn't the device you picked.";
    case 'code-mismatch':
      return "Transfer cancelled: the code didn't match.";
    case 'confirm-timeout':
      return 'Transfer cancelled: the code was not confirmed in time.';
    case 'cancelled':
      return 'Cancelled.';
    case 'cancelled-by-peer':
      return `${peerName} cancelled.`;
    case 'invalid':
      return `${peerName} couldn't accept the transfer.`;
    case 'connection-lost':
      return `The connection to ${peerName} was lost.`;
    case 'protocol-error':
      return `${peerName} sent something unexpected.`;
    case 'source-error':
      return r.message || 'A file could not be read.';
    default:
      return r.message || 'The transfer failed.';
  }
}

export function describeSendSuccess(peerName: string, failedCount: number): string {
  return failedCount > 0 ? `Sent to ${peerName}, but ${failedCount} item${failedCount === 1 ? '' : 's'} could not be saved.` : `Sent to ${peerName}.`;
}

export function describeReceive(r: ReceiveResult, peerName: string): string {
  switch (r.status) {
    case 'completed':
      return r.failed.length > 0
        ? `Received from ${peerName}, but ${r.failed.length} item${r.failed.length === 1 ? '' : 's'} could not be saved.`
        : `Received from ${peerName}.`;
    case 'declined':
      return `You declined ${peerName}.`;
    case 'expired':
      return `The request from ${peerName} expired.`;
    case 'nospace':
      return `There wasn't enough free space for ${peerName}'s files.`;
    case 'cancelled':
      return r.code === 'local' ? `You cancelled the transfer from ${peerName}.` : `${peerName} cancelled.`;
    default:
      // Raw error text stays in the log; the user gets a sentence per cause.
      switch (r.code) {
        case 'path-too-long':
          return 'A file name is too long for this computer to save.';
        case 'destination':
          return "OpenFile couldn't use the save location. Check the openfile.saveLocation setting.";
        case 'timeout':
        case 'protocol':
          return `The connection to ${peerName} was lost.`;
        default:
          return `The transfer from ${peerName} failed.`;
      }
  }
}

/** Spec §6 health hint text, shown softly when the self-loopback check failed or sends failed. */
export function networkHint(platform: NodeJS.Platform, editor: string, health: DiscoveryHealth): string | undefined {
  if (!health.suspect) return undefined;
  if (platform === 'darwin') {
    return `Allow Local Network access for ${editor} in System Settings › Privacy & Security › Local Network, and check the firewall.`;
  }
  if (platform === 'win32') {
    return `Allow ${editor} through Windows Defender Firewall for Private networks, and set this Wi-Fi to Private.`;
  }
  return 'Check that your firewall allows UDP on this network and that both devices are on the same Wi-Fi.';
}

export const WARNING_FLAGGED = (name: string, host: string): string =>
  `⚠ A device named “${name}” on ${host} was trusted before, but now has a different key. Only continue if the codes match.`;

export const WARNING_KEY_REGENERATED =
  'OpenFile could not find its saved key and created a new identity. Devices that trusted this computer will show “New identity”.';

export const WARNING_KEY_FILE = 'The system keychain was not available, so OpenFile keeps its key in a private file instead.';
