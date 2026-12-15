// Public surface of the transfer engine (spec section 7). The engine integration phase imports from here.

export * from './types';
export { Connection, Deadline, normalizeAddress, type ConnectionHandlers, type ConnectionOptions } from './connection';
export { PromptQueue, RequestGate, type QueueItem } from './gate';
export {
  AsyncMutex,
  OWNER_FILE,
  Placer,
  TEMP_PREFIX,
  cleanupStaleTemps,
  pidAlive,
  placementMutex,
  type PlaceOutcome,
  type PlacerFs,
  type PlacerOptions,
  type StaleCleanupOptions,
} from './placer';
export { ReceiveSession, type ReceiverHost } from './receiver';
export { sendTransfer, type SendOptions } from './sender';
export { TransferServer, type ServerStats, type TransferServerOptions } from './server';
export {
  createPulledSource,
  scanDiskPaths,
  type ByteSource,
  type PullFn,
  type PullResponse,
  type PullSegment,
  type PulledSourceOptions,
  type ScanOptions,
  type SkippedCounts,
  type SourceChunk,
} from './sources';
export { ProgressThrottle, randomId } from './util';
