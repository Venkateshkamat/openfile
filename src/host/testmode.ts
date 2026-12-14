// Test mode (env OPENFILE_TEST=1) and its one hidden override. vscode-free so it can be unit tested.

import { DEFAULT_LIMITS, withLimits, type Limits } from '../core/limits';

export const TEST_ENV = 'OPENFILE_TEST';
export const TEST_PORT_ENV = 'OPENFILE_DISCOVERY_PORT';

export function isTestMode(env: Record<string, string | undefined> = process.env): boolean {
  return env[TEST_ENV] === '1';
}

/**
 * The discovery port override. Honoured ONLY in test mode (so a stray variable can never move a real user's
 * port), and only for a valid port number in 1..65535 (0 means "ephemeral" and is allowed for tests).
 */
export function discoveryLimits(env: Record<string, string | undefined> = process.env): Limits {
  if (!isTestMode(env)) return DEFAULT_LIMITS;
  const raw = env[TEST_PORT_ENV];
  if (raw === undefined || !/^\d{1,5}$/.test(raw)) return DEFAULT_LIMITS;
  const port = Number(raw);
  if (port > 65535) return DEFAULT_LIMITS;
  return withLimits({ discovery: { port } });
}
