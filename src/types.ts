import type PKCFn from '@pkcprotocol/pkc-js'

/** The PKC instance type returned by `await PKC()` */
export type PKCInstance = Awaited<ReturnType<typeof PKCFn>>

/** Community returned by `pkc.getCommunity()` */
export type Community = Awaited<ReturnType<PKCInstance['getCommunity']>>

/** Signer returned by `pkc.createSigner()` */
export type Signer = Awaited<ReturnType<PKCInstance['createSigner']>>

/** Comment returned by `pkc.getComment()` */
export type Comment = Awaited<ReturnType<PKCInstance['getComment']>>

/** Moderation returned by `pkc.createCommentModeration()` */
export type CommentModeration = Awaited<ReturnType<PKCInstance['createCommentModeration']>>

/** A single page returned by `community.posts.getPage()` */
export type Page = Awaited<ReturnType<Community['posts']['getPage']>>

/** A comment/thread within a page */
export type ThreadComment = Page['comments'][number]

export interface ModerationReasons {
  archiveCapacity?: string
  /** @deprecated Ignored: threads at the bump limit sink in the page sort instead of being archived. */
  archiveBumpLimit?: string
  purgeArchived?: string
  purgeDeleted?: string
  purgeCapacity?: string
  /** @deprecated Ignored: threads at the bump limit sink in the page sort instead of being locked. */
  lockBumpLimit?: string
}

/** Moderation reasons still accepted in configs so they keep loading, but no longer used. */
export type DeprecatedModerationReason = 'archiveBumpLimit' | 'lockBumpLimit'

export interface BoardManagerOptions {
  /** Public key of the board's community: the board's identity, which a rename does not change. */
  communityPublicKey: string
  pkcRpcUrl: string
  boardDir: string
  userAgent?: string
  /** Daemon supervisor callback: rebuild all RPC subscriptions after a disconnect. */
  onRpcDisconnect?: () => void
  perPage?: number
  pages?: number
  bumpLimit?: number
  archivePurgeSeconds?: number
  moderationReasons?: ModerationReasons
  /**
   * How often to sweep for archived threads whose retention has expired, in ms.
   * Archiving is driven by community `update` events, but purging is time-based:
   * a quiet board emits no updates, so without this sweep an expired thread would
   * sit in the archive until unrelated activity happened to wake the manager.
   * Defaults from `PURGE_SWEEP_INTERVAL_SECONDS` env or 60_000. Set to `0` to
   * disable the sweep entirely, leaving purges to happen only on update events.
   */
  purgeSweepIntervalMs?: number
  /** How long to wait before loading a renamed community again after that failed. Default 30s. */
  renameRetryIntervalMs?: number
  /** Path to a shared heartbeat file the board ticks `mtime` on. Disabled if undefined. */
  heartbeatPath?: string
  /** Heartbeat tick interval in ms. Defaults from `HEARTBEAT_INTERVAL_SECONDS` env or 300_000. */
  heartbeatIntervalMs?: number
  /** If `now - lastUpdateAt` exceeds this, a stale-update warning is logged each tick. Defaults from `HEARTBEAT_STALE_UPDATE_SECONDS` env or 1_800_000. */
  heartbeatStaleUpdateMs?: number
}

export interface BoardManagerResult {
  /** The community's name as the RPC node last reported it. Undefined for a community without one. */
  readonly name?: string
  /** False if the board directory was removed or its state lock replaced. */
  ownsState?: () => boolean
  stop: () => Promise<void>
}

export interface SignerState {
  privateKey: string
}

export interface ArchivedThread {
  archivedTimestamp: number
}

export interface FileLock {
  lockPath: string
  isCurrent: () => boolean
  release: () => Promise<void>
}

export interface BoardManagerState {
  /** Keyed by the community's public key. */
  signers: Record<string, SignerState>
  archivedThreads: Record<string, ArchivedThread>
  /**
   * Set after the board manager changed the board's bump limit: capacity archiving waits for a
   * record whose `updatedAt` is past it. Persisted so a restart during the wait keeps waiting.
   */
  holdArchivingUntilUpdatedAt?: number
}

/** Per-board config entry in the multi-board config file */
export interface BoardConfig {
  /**
   * Public key of the board's community, also the name of the board's directory. The community's
   * name is not stored: it is read from the RPC node, which owns it.
   */
  publicKey: string
  perPage?: number
  pages?: number
  bumpLimit?: number
  archivePurgeSeconds?: number
  moderationReasons?: ModerationReasons
}

/** Default settings applied to all boards unless overridden per-board */
export interface BoardDefaults {
  perPage?: number
  pages?: number
  bumpLimit?: number
  archivePurgeSeconds?: number
  moderationReasons?: ModerationReasons
}

/** Global config stored in global.json */
export interface GlobalConfig {
  rpcUrl?: string
  userAgent?: string
  defaults?: BoardDefaults
}

/** Top-level multi-board JSON config */
export interface MultiBoardConfig {
  rpcUrl?: string
  userAgent?: string
  defaults?: BoardDefaults
  boards: BoardConfig[]
  /** Board directories whose config could not be loaded. The other boards are unaffected. */
  invalidBoards?: InvalidBoardConfig[]
}

/** A directory under boards/ whose config.json is missing, malformed or not for that directory. */
export interface InvalidBoardConfig {
  dirName: string
  error: Error
}

/** Result of starting multi-board managers */
export interface MultiBoardResult {
  boardManagers: Map<string, BoardManagerResult>
  errors: Map<string, Error>
  stop: () => Promise<void>
}
