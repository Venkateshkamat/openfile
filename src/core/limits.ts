// Every numeric limit and constant from docs/ARCHITECTURE.md in one place.
// Functions that enforce a limit take a `limits` parameter defaulting to DEFAULT_LIMITS, so tests
// can shrink them (see withLimits) without monkey-patching.

const KiB = 1024;
const MiB = 1024 * 1024;

const BASE = {
  /** Spec §7 "Framing": max frame body (after the u32 length) per protocol state. */
  frame: {
    handshakeBody: 96,
    authBody: 2 * KiB,
    controlBody: 4 * MiB,
    /** 64 KiB payload + 1 type byte + 16 byte GCM tag = 64 KiB + 17. */
    dataBody: 64 * KiB + 17,
    /** Max plaintext payload of one data frame. */
    dataPayload: 64 * KiB,
    gcmTag: 16,
  },

  /** Spec §7 handshake rules. */
  handshake: {
    firstFrameMs: 3_000,
    totalMs: 10_000,
    preAuthSlotsGlobal: 32,
    preAuthSlotsPerIp: 4,
    rateWindowMs: 60_000,
    ratePerIpPerWindow: 6,
    rateGlobalPerWindow: 20,
  },

  /** Spec §7 "Liveness after auth". */
  liveness: {
    keepaliveMs: 10_000,
    abortAfterSilenceMs: 30_000,
  },

  /** Spec §5 identity text limits (characters = Unicode code points). */
  text: {
    nameMaxChars: 32,
    hostMaxChars: 64,
    editorMaxChars: 32,
    osMaxChars: 16,
    /** Free-form remote text shown in the UI (file names, failure reasons). */
    displayMaxChars: 1024,
  },

  /** Spec §1 and §7 offer limits (enforced by sender AND receiver). */
  offer: {
    maxEntries: 10_000,
    maxPathBytes: 1024,
    maxTotalPathBytes: 1 * MiB,
    maxSegments: 64,
    maxSegmentBytes: 240,
    /** SI: 2 GB = 2,000,000,000 bytes. */
    maxTotalBytes: 2_000_000_000,
    /** Collision suffixes `name (1)` .. `name (999)`. */
    maxCollisionSuffix: 999,
    /** Free space must be >= totalBytes + 10 MB (SI). */
    spaceMarginBytes: 10_000_000,
    /** Windows: longest temp and final path must both be <= 250 characters. */
    windowsMaxPath: 250,
    /** Reserve for a ` (999)` suffix on the final top-level name when checking Windows path length. */
    windowsCollisionReserve: 6,
  },

  /** Spec §7 session flow timing and request bounds. */
  session: {
    requestExpiryMs: 5 * 60_000,
    confirmTimeoutMs: 5 * 60_000,
    /** Sender waits 5 min + 15 s for the receiver's reply. */
    replyWaitMs: 5 * 60_000 + 15_000,
    cooldownMs: 30_000,
    pendingPerDevice: 1,
    pendingPerIp: 2,
    pendingGlobal: 5,
  },

  /** Spec §6 discovery. */
  discovery: {
    group: '239.255.70.70',
    port: 41917,
    ttl: 1,
    maxDatagramBytes: 1200,
    intakePerIpPerSec: 20,
    intakeGlobalPerSec: 200,
    replyPerKeyPerSec: 1,
    replyGlobalPerSec: 50,
    replyDelayMaxMs: 250,
    maxInterfaces: 16,
    lruEntries: 512,
    maxCandidatesPerPeer: 4,
    maxPeers: 256,
    maxPeersPerIp: 4,
    peerExpiryMs: 60_000,
    refreshEveryMs: 20_000,
    selfLoopbackMs: 2_000,
    connectTimeoutMs: 5_000,
    minReplyPort: 1024,
    /** Connect-by-IP addresses remembered and re-queried on every refresh. */
    maxManual: 16,
    /** A query nonce confirms replies only this long after it was sent (replies arrive within ~250 ms). */
    queryNonceTtlMs: 10_000,
    /** After a query, peers not yet confirmed are only considered "settled stale" after this long. */
    refreshSettleMs: 1_500,
    /** stop(): how long to wait for the best-effort bye datagrams to flush before closing sockets. */
    byeFlushMs: 500,
    /** Lazy peer-expiry sweeps triggered by packet intake run at most this often. */
    pruneEveryMs: 1_000,
  },

  /** Spec §3.6 key store. */
  keystore: {
    /** SecretStorage access is async with a 5 s timeout (spec §2.5, §3.6). */
    secretTimeoutMs: 5_000,
  },

  /** Platform helpers (spec §7 Receiver writing, §1 computer name). */
  platform: {
    /** `scutil` / `reg query` timeout. */
    execTimeoutMs: 3_000,
    /** The single `xattr -w -r` spawn over a received tree. */
    xattrTimeoutMs: 30_000,
    /** Files marked with a Zone.Identifier stream concurrently. */
    motwConcurrency: 8,
  },

  /** Spec §3.4 IPC framing. */
  ipc: {
    maxHeaderBytes: 8 * MiB,
    maxPayloadBytes: 1 * MiB,
    controlTimeoutMs: 15_000,
    chunkTimeoutMs: 30_000,
    /** Max header before auth completes (auth messages are tiny; unauthenticated peers get no 8 MiB). */
    preAuthMaxHeaderBytes: 1024,
    /** Whole mutual-auth exchange. */
    authTimeoutMs: 5_000,
    /** Connect attempt to the hub endpoint. */
    connectTimeoutMs: 3_000,
    /** Concurrent connections that have not finished auth (leader side). */
    maxPreAuthConnections: 32,
    /** Authenticated clients per leader. */
    maxClients: 256,
    /** Inbound requests being handled / outbound requests awaiting a response, per connection. */
    maxInflightRequests: 256,
    /** Messages and bytes queued while no consumer has attached handlers yet (both limits apply). */
    maxQueuedMessages: 256,
    maxQueuedBytes: 8 * MiB,
    /** A queued request that still has no handler after this long is answered `no_handler` (< controlTimeoutMs). */
    handlerWaitMs: 10_000,
    /** Sends waiting for the socket to drain (request/notify backpressure queue) per connection. */
    maxUnsentBytes: 128 * MiB,
    /** Spec 3.3 squatting: protocol garbage / an unexpected close right after connect counts after this many in a row. */
    squatStrikes: 2,
    /** A contested bind (a live leader record for someone else) waits this long for that leader to yield. Only that rare case waits;
     *  generous because a loaded machine can take over a second to deliver the old leader's directory event. */
    leaderYieldMs: 3_000,
    /** While waiting, the contester touches the socket directory (first now, then after this, doubling) so a leader whose directory watch missed the change re-checks. */
    leaderPokeMs: 25,
    /** A peer that stops reading is dropped once this much is queued for it. */
    maxWriteBufferBytes: 32 * MiB,
    /** After close(), how long to wait for the socket to flush before destroying it. */
    closeGraceMs: 1_000,
    /** Spec §3.2 step 3: a lock older than this is stale. */
    lockStaleMs: 10_000,
    /** Spec §3.2 step 4: failed rounds before standalone. */
    electionRounds: 20,
    /** Spec §3.2 step 3: random backoff range. */
    backoffMinMs: 50,
    backoffMaxMs: 250,
    /** Spec §3.2 step 5: random delay before re-electing after the leader connection drops. */
    reelectMaxMs: 200,
    /** Spec §3.3: endpoint generation suffix bumps on squatting (-1 .. -3). */
    maxGeneration: 3,
  },

  /** Spec §7 dropped-item pull protocol and streaming. */
  stream: {
    chunkBytes: 64 * KiB,
    pullMaxBytes: 1 * MiB,
    pullOutstanding: 4,
  },

  /** Transfer engine (src/core/transfer) tuning that the spec leaves implicit. */
  transfer: {
    /** After a graceful close() the socket is destroyed if the peer has not finished within this long. */
    closeGraceMs: 1_000,
    /** Progress callbacks are throttled to at most 1000 / this per second (spec section 2: 10/s). */
    progressMinIntervalMs: 100,
    /** Windows EPERM/EBUSY retry: delays are base, base*3, base*9 (100, 300, 900 ms). */
    windowsRetryBaseMs: 100,
    windowsRetries: 3,
    /** A leftover `.openfile-*` temp directory older than this is stale even if its pid is alive. */
    staleTempMs: 24 * 60 * 60_000,
    /** A dropped-item pull() that has not answered within this long fails the transfer ("<name> changed or was deleted"). */
    pullTimeoutMs: 30_000,
  },

  /** Engine orchestration and RPC (src/core/engine, src/core/rpc). */
  engine: {
    /** State snapshots are emitted at most this often (leading edge immediate, one trailing one-shot timer). */
    stateThrottleMs: 100,
    /** After an ECONNREFUSED re-query, wait at most this long for fresh addresses before the single retry. */
    requeryWaitMs: 1_500,
    /** "X is connecting" banners: at most this many at once (a new one drops the oldest). */
    maxConnectingBanners: 3,
    /** Items listed in an incoming-request prompt before "and N more". */
    promptItemsShown: 5,
    /** Windows attached to one engine, and sends in flight at once. */
    maxWindows: 64,
    maxActiveSends: 16,
    /** Network re-checks / queries asked for by windows are coalesced to one per this long. */
    refreshMinIntervalMs: 1_000,
    /** Concurrent read-only scanPaths() walks. */
    maxScans: 4,
    /** Window ids chosen by clients: [A-Za-z0-9_-]{min,max}. */
    windowIdMin: 8,
    windowIdMax: 64,
    /** Longest custom path / name accepted from an RPC message. */
    maxRpcPathChars: 4096,
    maxRpcPaths: 10_000,
  },

  /** Misc UI-visible bounds. */
  ui: {
    historyEntries: 20,
    progressRendersPerSec: 10,
  },
} as const;

/** Recursively widen the `as const` literal types to plain numbers/strings. */
type Widen<T> = T extends number ? number : T extends string ? string : { -readonly [K in keyof T]: Widen<T[K]> };
type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K] };

export type Limits = Widen<typeof BASE>;
export type LimitOverrides = DeepPartial<Limits>;

function deepFreeze<T>(o: T): T {
  if (typeof o === 'object' && o !== null) {
    for (const v of Object.values(o)) deepFreeze(v);
    Object.freeze(o);
  }
  return o;
}

export const DEFAULT_LIMITS: Readonly<Limits> = deepFreeze(BASE as Limits);

/** Returns a new Limits object with the given nested overrides applied. Never mutates DEFAULT_LIMITS. */
export function withLimits(overrides: LimitOverrides, base: Readonly<Limits> = DEFAULT_LIMITS): Limits {
  return merge(base, overrides) as Limits;
}

function merge(base: unknown, over: unknown): unknown {
  if (over === undefined) return base;
  if (typeof base !== 'object' || base === null) return over;
  const out: Record<string, unknown> = {};
  const o = over as Record<string, unknown>;
  for (const k of Object.keys(base)) {
    out[k] = merge((base as Record<string, unknown>)[k], o[k]);
  }
  return deepFreeze(out);
}
