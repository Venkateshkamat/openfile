// Host callbacks are written by other people (the UI, the engine) and may throw or reject. Nothing
// they do may wedge a transfer, leak an unhandled rejection, or stop the prompt queue.
//
//   * EVENT callbacks (onProgress, onQueueChanged, ...) are notifications: a failure is logged via
//     onLog and ignored (safeEvents / safeCall).
//   * DECISION callbacks (isPinned, isFlagged, onRequest, resolveDestination, confirmCode) fail just
//     the one session cleanly; that is handled where they are called (receiver.ts / sender.ts).

import type { ReceiverEvents } from './types';

type Log = ReceiverEvents['onLog'];

/** Call `fn` and swallow (but log) anything it throws. Returns undefined on failure. */
export function safeCall<A extends unknown[], R>(log: Log, what: string, fn: ((...a: A) => R) | undefined, ...args: A): R | undefined {
  if (!fn) return undefined;
  try {
    const r = fn(...args);
    if (r instanceof Promise) r.catch((e: unknown) => report(log, what, e));
    return r;
  } catch (e) {
    report(log, what, e);
    return undefined;
  }
}

function report(log: Log, what: string, e: unknown): void {
  try {
    log?.('warn', `${what} callback failed`, e);
  } catch {
    /* the logger itself failed: nothing more to do */
  }
}

const EVENT_NAMES = [
  'onConnecting',
  'onConnectingEnded',
  'onQueueChanged',
  'onRequestWithdrawn',
  'onReceiveStarted',
  'onProgress',
  'onFinished',
] as const;

/** Wrap every ReceiverEvents callback so a throw or rejection is logged and ignored. */
export function safeEvents(events: ReceiverEvents | undefined): ReceiverEvents {
  const src = events ?? {};
  const log: Log = (level, message, error) => {
    try {
      src.onLog?.(level, message, error);
    } catch {
      /* ignore */
    }
  };
  const out: ReceiverEvents = { onLog: log };
  for (const name of EVENT_NAMES) {
    const fn = src[name] as ((...a: unknown[]) => unknown) | undefined;
    if (fn) (out as Record<string, unknown>)[name] = (...a: unknown[]) => safeCall(log, name, fn.bind(src), ...a);
  }
  return out;
}
