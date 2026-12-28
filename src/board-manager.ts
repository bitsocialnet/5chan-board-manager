import { connectToPkcRpc, watchRpcDisconnect } from './pkc-rpc.js'
import { hostedCommunityByPublicKey } from './communities.js'
import { daemonLogger } from './daemon-logger.js'
import { closeSync, openSync, utimesSync } from 'node:fs'
import { join } from 'node:path'
import { loadState, saveState, acquireLock } from './state.js'
import { DEFAULT_BUMP_LIMIT } from './defaults.js'
import { ACTIVE_PAGE_SORT_NAME, archivingHoldAfterSortEdit, runsActivePageSort, withActivePageSortBumpLimit } from './page-sorts.js'
import type { ArchivedThread, BoardManagerOptions, BoardManagerResult, BoardManagerState, Comment, CommentModeration, DeprecatedModerationReason, FileLock, ModerationReasons, Community, Signer, ThreadComment, Page, PKCInstance } from './types.js'

const moduleLog = daemonLogger.child({ namespace: 'bitsocial:5chan-board-manager:archiver' })

/**
 * The challengeverification reason pkc-js gives for a moderation of a comment the board has no
 * record of (ERR_PUBLICATION_PARENT_DOES_NOT_EXIST_IN_COMMUNITY in its errors.js, which it does not
 * export). Its validation checks that a moderation's comment exists before it runs the moderation
 * checks, so this is the reason, not ERR_COMMENT_MODERATION_NO_COMMENT_TO_EDIT.
 */
const NO_COMMENT_TO_MODERATE = 'The parent of this publication does not exist within the community\'s records'

/** Read from old configs but ignored: the bump limit is applied by the page sort now. */
const DEPRECATED_MODERATION_REASONS: readonly DeprecatedModerationReason[] = ['archiveBumpLimit', 'lockBumpLimit']

const DEFAULTS = {
  perPage: 15,
  pages: 10,
  bumpLimit: DEFAULT_BUMP_LIMIT,
  archivePurgeSeconds: 172800,
  purgeSweepIntervalMs: 60_000,
  moderationReasons: {
    archiveCapacity: '5chan board manager: thread archived — exceeded board capacity',
    purgeArchived: '5chan board manager: thread purged — archive retention expired',
    purgeDeleted: '5chan board manager: content purged — author-deleted',
    purgeCapacity: '5chan board manager: thread purged — exceeded board capacity',
  },
} as const

/**
 * Resolve the purge sweep cadence from an explicit option or the environment.
 *
 * `0` disables the sweep deliberately. Anything malformed falls back to the
 * default instead, because the dangerous failure mode here is a bad value
 * silently resolving to "disabled" and quietly restoring the bug this sweep
 * exists to fix.
 */
export function resolvePurgeSweepIntervalMs(
  optionValue: number | undefined,
  envValue: string | undefined,
): number {
  if (optionValue !== undefined) {
    if (!Number.isInteger(optionValue) || optionValue < 0) {
      moduleLog.error(`invalid purge sweep interval ${optionValue}, falling back to ${DEFAULTS.purgeSweepIntervalMs}ms`)
      return DEFAULTS.purgeSweepIntervalMs
    }
    return optionValue
  }

  if (envValue === undefined) {
    return DEFAULTS.purgeSweepIntervalMs
  }

  // Deliberately not parseInt: it stops at the first non-digit, so "0oops" would
  // resolve to 0 and silently disable the sweep. Require the whole value to be a
  // non-negative integer.
  const trimmed = envValue.trim()
  const seconds = /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN
  const intervalMs = seconds * 1000

  if (!Number.isFinite(intervalMs)) {
    moduleLog.error(
      `invalid PURGE_SWEEP_INTERVAL_SECONDS ${JSON.stringify(envValue)}, falling back to ${DEFAULTS.purgeSweepIntervalMs}ms`,
    )
    return DEFAULTS.purgeSweepIntervalMs
  }

  return intervalMs
}

export async function startBoardManager(options: BoardManagerOptions): Promise<BoardManagerResult> {
  const {
    pkcRpcUrl,
    userAgent,
    perPage = DEFAULTS.perPage,
    pages = DEFAULTS.pages,
    bumpLimit = DEFAULTS.bumpLimit,
    archivePurgeSeconds = DEFAULTS.archivePurgeSeconds,
  } = options

  const communityPublicKey = options.communityPublicKey
  // Every line about this board carries its community's public key, the tag pkc-js and the RPC
  // node put on their own lines about it, so one search finds all three. `name` joins it once
  // the RPC node has said what the community is called.
  const log = moduleLog.child({ tags: { publicKey: communityPublicKey } })
  let communityName: string | undefined
  function setCommunityName(name: string | undefined): void {
    communityName = name || undefined
    log.setTags({ publicKey: communityPublicKey, name: communityName })
  }
  /** Logger for lines about one comment: `cid`, and `parentCid` when it is a reply. */
  const commentLog = (cid: string, parentCid?: string) => log.child({ tags: { cid, parentCid: parentCid || undefined } })
  // What the board is called in log lines: the community's name when it has one, its public key
  // otherwise. The RPC node owns the name, so this follows it and is never written to the
  // board's config. Moderations are addressed to the public key, the board's identity, not to
  // this (pkc-js accepts either, see e2e/moderation-addressing.e2e.test.ts).
  let communityAddress = communityPublicKey

  const moderationReasons: Required<Omit<ModerationReasons, DeprecatedModerationReason>> = {
    archiveCapacity: options.moderationReasons?.archiveCapacity ?? DEFAULTS.moderationReasons.archiveCapacity,
    purgeArchived: options.moderationReasons?.purgeArchived ?? DEFAULTS.moderationReasons.purgeArchived,
    purgeDeleted: options.moderationReasons?.purgeDeleted ?? DEFAULTS.moderationReasons.purgeDeleted,
    purgeCapacity: options.moderationReasons?.purgeCapacity ?? DEFAULTS.moderationReasons.purgeCapacity,
  }
  for (const key of DEPRECATED_MODERATION_REASONS) {
    if (options.moderationReasons?.[key] !== undefined) {
      log.error(`moderationReasons.${key} is deprecated and ignored for ${communityAddress}: threads at the bump limit are no longer archived or locked, they sink in ${ACTIVE_PAGE_SORT_NAME}'s bump order`)
    }
  }

  const maxThreads = perPage * pages
  const statePath = join(options.boardDir, 'state.json')

  let fileLock: FileLock
  try {
    fileLock = await acquireLock(statePath)
  } catch (err) {
    throw new Error(`${(err as Error).message} for ${communityAddress}`)
  }

  let state: BoardManagerState = loadState(statePath)

  let stopped = false
  let boardHadNoArchive = false

  // Purges published on a board without an archive leave no state entry, so this keeps
  // the next update from republishing them before the board's pages reflect the change.
  const noArchivePurgedThreads = new Set<string>()
  // A purge can take an archive out of state while its verdict is still
  // pending. A rejected purge must never revive a rejected archive.
  const rejectedArchives = new WeakSet<ArchivedThread>()
  // The bump limit lives in the board's page sort; checked against it once per start.
  let bumpLimitSyncPending = true
  // `state.holdArchivingUntilUpdatedAt` is set after a manager changed the sort's limit, or by
  // `board add --apply-defaults` when it changed the board's post sorts: capacity archiving waits
  // for a record whose `updatedAt` is past it (see archivingHoldAfterSortEdit). Until the board
  // publishes a record generated after the edit, its pages are still ordered by the old limit, so
  // archiving by them would take the wrong threads. `pageSorts` is no signal (pkc-js updates it on
  // edit, before the pages are regenerated). The hold is kept in state.json: a manager started
  // before then finds the limit already set and would not hold by itself.

  log(`starting board manager for ${communityAddress} (capacity=${maxThreads}, bumpLimit=${bumpLimit}, purgeAfter=${archivePurgeSeconds}s)`)

  let pkc: PKCInstance
  try {
    pkc = await connectToPkcRpc(pkcRpcUrl, userAgent)
  } catch (error) {
    await fileLock.release()
    options.onRpcDisconnect?.()
    throw error
  }
  const unwatchRpc = options.onRpcDisconnect
    ? watchRpcDisconnect(pkc, options.onRpcDisconnect)
    : () => {}

  async function failStartup(error: unknown): Promise<never> {
    unwatchRpc()
    void pkc.destroy().catch(() => {})
    await fileLock.release()
    throw error
  }

  // Only a community hosted by the RPC node can be managed: granting the manager's signer its
  // moderator role and writing the bump limit into the page sort are edits of the community
  // itself, which no role can make from another node.
  // The RPC URL stays out of the error: its path can hold the auth key.
  const hosted = hostedCommunityByPublicKey(pkc, communityPublicKey)
  if (hosted === undefined) {
    return failStartup(new Error(
      `Community ${communityPublicKey} is not hosted by the RPC node. The board manager only manages communities of the node it connects to: create or import the community there, or remove the board with "5chan board remove ${communityPublicKey}".`
    ))
  }
  communityAddress = hosted.address
  setCommunityName(hosted.name)

  async function ensureModRole(community: Community, signerAddress: string): Promise<void> {
    const roles = community.roles ?? {}
    if (roles[signerAddress]?.role === 'moderator' || roles[signerAddress]?.role === 'admin' || roles[signerAddress]?.role === 'owner') {
      return
    }
    log(`adding moderator role for ${signerAddress} on ${communityAddress}`)
    await community.edit({
      roles: {
        ...roles,
        [signerAddress]: { role: 'moderator' },
      },
    })
  }

  async function getOrCreateSigner(): Promise<Signer> {
    const saved = state.signers[communityPublicKey]
    if (saved) {
      return pkc.createSigner({ privateKey: saved.privateKey, type: 'ed25519' })
    }
    log(`creating new signer for ${communityAddress}`)
    const signer = await pkc.createSigner()
    state.signers[communityPublicKey] = { privateKey: signer.privateKey }
    saveState(statePath, state, fileLock)
    return signer
  }

  /**
   * Publish a moderation. Over RPC, publish() resolves once the RPC server takes the request, and
   * the board's verdict comes later as a challengeverification. A rejection that arrives before
   * publish() returns makes this throw, so the caller records nothing; one that arrives after runs
   * `undo` to take back what the caller recorded, so the work is tried again like a failed publish.
   * A purge rejected because the board has no record of the comment counts as done: a purge
   * deletes the record, so the comment was already purged (by hand, or by this manager before a
   * crash lost its state save), and retrying would only be rejected again on every pass.
   */
  async function publishModeration(mod: CommentModeration, action: string, apply: () => void, undo: () => void): Promise<void> {
    if (!fileLock.isCurrent()) throw new Error('Board state lock was removed')
    let published = false
    let rejection: string | undefined
    mod.once('challengeverification', (verification) => {
      if (verification.challengeSuccess) return
      if (mod.commentModeration.purged === true && verification.reason === NO_COMMENT_TO_MODERATE) {
        log(`${communityAddress} has no comment ${mod.commentCid} to purge: it was already purged`)
        return
      }
      rejection = [verification.reason, ...Object.values(verification.challengeErrors ?? {})]
        .filter((text) => text !== undefined && text !== '')
        .join('; ') || 'no reason given'
      if (!published) return
      log.error(`${communityAddress} rejected ${action}: ${rejection}`)
      undo()
      // Shutdown drains the RPC client before its final save under the state lock.
      // A timed-out client must never write over a replacement manager's state.
      if (stopped) return
      try {
        saveState(statePath, state, fileLock)
      } catch (err) {
        log.error(`failed to save state for ${communityAddress}: ${err}`)
      }
    })
    await mod.publish()
    if (rejection !== undefined) {
      throw new Error(`${communityAddress} rejected ${action}: ${rejection}`)
    }
    // Record the change in this same turn. A rejection delivered by the
    // next microtask must see the entry it has to undo.
    published = true
    apply()
    saveState(statePath, state, fileLock)
  }

  async function archiveThread(commentCid: string, signer: Signer, reason: string): Promise<void> {
    commentLog(commentCid)(`archiving thread ${commentCid} (${reason})`)
    const mod = await pkc.createCommentModeration({
      commentCid,
      commentModeration: { archived: true, reason },
      communityPublicKey,
      signer,
    })
    let archived: ArchivedThread | undefined
    await publishModeration(mod, `archiving thread ${commentCid}`, () => {
      archived = { archivedTimestamp: Math.floor(Date.now() / 1000) }
      state.archivedThreads[commentCid] = archived
    }, () => {
      if (archived) rejectedArchives.add(archived)
      // Untracked, the thread is archived again on the next update instead of being purged later
      // as if it had spent the retention period in the archive
      if (archived !== undefined && state.archivedThreads[commentCid] === archived) {
        delete state.archivedThreads[commentCid]
      }
    })
  }

  async function purgeThread(commentCid: string, signer: Signer, reason: string, withoutArchive = false): Promise<void> {
    commentLog(commentCid)(`purging thread ${commentCid}`)
    const mod = await pkc.createCommentModeration({
      commentCid,
      commentModeration: { purged: true, reason },
      communityPublicKey,
      signer,
    })
    const archived = state.archivedThreads[commentCid]
    await publishModeration(mod, `purging thread ${commentCid}`, () => {
      delete state.archivedThreads[commentCid]
      if (withoutArchive) noArchivePurgedThreads.add(commentCid)
    }, () => {
      // Tracked again, the purge is retried instead of the thread staying in the archive for good
      if (archived !== undefined && !rejectedArchives.has(archived) && state.archivedThreads[commentCid] === undefined) {
        state.archivedThreads[commentCid] = archived
      }
      noArchivePurgedThreads.delete(commentCid)
    })
  }

  async function purgeDeletedComment(commentCid: string, signer: Signer, reason: string, parentCid?: string): Promise<void> {
    commentLog(commentCid, parentCid)(`purging author-deleted comment ${commentCid}`)
    const mod = await pkc.createCommentModeration({
      commentCid,
      commentModeration: { purged: true, reason },
      communityPublicKey,
      signer,
    })
    const archived = state.archivedThreads[commentCid]
    await publishModeration(mod, `purging author-deleted comment ${commentCid}`, () => {
      delete state.archivedThreads[commentCid]
    }, () => {
      if (archived !== undefined && !rejectedArchives.has(archived) && state.archivedThreads[commentCid] === undefined) {
        state.archivedThreads[commentCid] = archived
      }
    })
  }

  /**
   * Purge every archived thread whose retention window has elapsed.
   *
   * Kept separate from `handleUpdate` because this is the one piece of work that
   * is driven by the clock rather than by board activity — see the purge sweep
   * below.
   */
  async function purgeExpiredArchivedThreads(signer: Signer): Promise<void> {
    const now = Math.floor(Date.now() / 1000)
    for (const [cid, info] of Object.entries(state.archivedThreads)) {
      if (stopped) return
      if (now - info.archivedTimestamp > archivePurgeSeconds) {
        try {
          await purgeThread(cid, signer, moderationReasons.purgeArchived)
        } catch (err) {
          commentLog(cid).error(`failed to purge thread ${cid}: ${err}`)
        }
      }
    }
  }

  async function findDeletedReplies(thread: ThreadComment): Promise<Array<{ cid: string; parentCid: string }>> {
    const deletedCids: Array<{ cid: string; parentCid: string }> = []
    const visited = new Set<string>()
    const queue: Array<{ pageCid: string; parentCid: string }> = []
    const commentCache = new Map<string, Comment>()

    async function getCommentInstance(cid: string): Promise<Comment> {
      let instance = commentCache.get(cid)
      if (!instance) {
        instance = await pkc.getComment({ cid })
        commentCache.set(cid, instance)
      }
      return instance
    }

    function enqueue(pageCid: string | undefined, parentCid: string): void {
      if (!pageCid) return
      const key = `${parentCid}:${pageCid}`
      if (visited.has(key)) return
      visited.add(key)
      queue.push({ pageCid, parentCid })
    }

    function processComments(comments: ThreadComment[], parentCid: string): void {
      for (const comment of comments) {
        if (comment.deleted) {
          deletedCids.push({ cid: comment.cid, parentCid })
        }
        if (comment.replies?.pages) {
          for (const page of Object.values(comment.replies.pages)) {
            if (!page) continue
            processComments(page.comments, comment.cid)
            enqueue(page.nextCid, comment.cid)
          }
        }
        if (comment.replies?.pageCids) {
          for (const pageCid of Object.values(comment.replies.pageCids)) {
            enqueue(pageCid, comment.cid)
          }
        }
      }
    }

    if (thread.replies?.pages) {
      for (const page of Object.values(thread.replies.pages)) {
        if (!page) continue
        processComments(page.comments, thread.cid)
        enqueue(page.nextCid, thread.cid)
      }
    }
    if (thread.replies?.pageCids) {
      for (const pageCid of Object.values(thread.replies.pageCids)) {
        enqueue(pageCid, thread.cid)
      }
    }

    while (queue.length > 0) {
      const { pageCid, parentCid } = queue.shift()!
      try {
        const parentComment = await getCommentInstance(parentCid)
        const page = await parentComment.replies.getPage({ cid: pageCid })
        processComments(page.comments, parentCid)
        enqueue(page.nextCid, parentCid)
      } catch (err) {
        commentLog(parentCid).error(`failed to fetch reply page ${pageCid} for comment ${parentCid}: ${err}`)
      }
    }

    return deletedCids
  }

  /**
   * Make the board's `@pkcprotocol/active-page-sort` entry carry the configured bump limit.
   *
   * The sort applies the limit (past it a thread stays open but sinks), so the manager's
   * `bumpLimit` only takes effect through the sort's `bumpLimit` option. The manager config
   * is the source of truth: a limit edited on the sort by hand is put back on the next start.
   * Runs once per start, on the first update that carries the board's settings.
   */
  async function syncBumpLimit(community: Community): Promise<void> {
    if (!bumpLimitSyncPending) return
    const settings = community.settings
    // The RPC node sends the settings of a community it hosts with its first updates
    if (settings === undefined) return
    bumpLimitSyncPending = false

    if (!runsActivePageSort(settings)) {
      log(`bumpLimit=${bumpLimit} has no effect: ${communityAddress} does not run ${ACTIVE_PAGE_SORT_NAME}`)
      return
    }
    const updatedSettings = withActivePageSortBumpLimit(settings, bumpLimit)
    if (!updatedSettings) return

    const current = settings.pages?.posts?.find((entry) => entry.name === ACTIVE_PAGE_SORT_NAME)?.options?.bumpLimit
    log(`setting ${ACTIVE_PAGE_SORT_NAME} bumpLimit on ${communityAddress}: ${current ?? 'none'} → ${bumpLimit}`)
    const updatedAtBeforeEdit = community.updatedAt ?? 0
    try {
      await community.edit({ settings: updatedSettings })
    } catch (err) {
      log.error(`failed to set bump limit on ${communityAddress} (configured ${bumpLimit}, ${ACTIVE_PAGE_SORT_NAME} has ${current ?? 'none'}): ${err}`)
      return
    }
    state.holdArchivingUntilUpdatedAt = archivingHoldAfterSortEdit(updatedAtBeforeEdit)
    try {
      saveState(statePath, state, fileLock)
    } catch (err) {
      // The hold still applies to this manager; only a restart before the board republishes loses it
      log.error(`failed to save state for ${communityAddress}: ${err}`)
    }
  }

  async function handleUpdate(community: Community, signer: Signer): Promise<void> {
    if (stopped) return

    // Build the full thread list in bump order. The `active` sort is preferred however it is
    // published: embedded in the record (pages.active, with nextCid when it spans several
    // pages) or only by CID (pageCids.active, when its first page did not fit the record).
    // Its order is used as-is, because @pkcprotocol/active-page-sort ranks saged threads and
    // threads past the bump limit below their latest reply; re-sorting by lastReplyTimestamp
    // would bump them back up and capacity archiving would never reach them.
    const threads: ThreadComment[] = []
    const activeFirstPage = community.posts.pages.active
      ?? (community.posts.pageCids.active ? await community.posts.getPage({ cid: community.posts.pageCids.active }) : undefined)

    if (activeFirstPage) {
      let page: Page = activeFirstPage
      threads.push(...page.comments)
      while (page.nextCid) {
        page = await community.posts.getPage({ cid: page.nextCid })
        threads.push(...page.comments)
      }
    } else {
      // No `active` sort at all, e.g. a board without settings.pages whose posts fit the
      // single-chunk shortcut, so only the preloaded `hot` page is published. Rebuild bump
      // order from whichever page is preloaded.
      const preloadedPage = Object.values(community.posts.pages)[0]
      if (!preloadedPage) return // no posts at all — nothing to archive
      threads.push(...preloadedPage.comments)
      let nextCid = preloadedPage.nextCid
      while (nextCid) {
        const page: Page = await community.posts.getPage({ cid: nextCid })
        threads.push(...page.comments)
        nextCid = page.nextCid
      }
      threads.sort((a, b) => {
        const diff = (b.lastReplyTimestamp ?? 0) - (a.lastReplyTimestamp ?? 0)
        if (diff !== 0) return diff
        return (b.postNumber ?? 0) - (a.postNumber ?? 0)
      })
    }

    // A board with features.noArchive has no archive, like 4chan /b/: threads that fall
    // past capacity are purged right away instead of archived.
    const boardHasNoArchive = community.features?.noArchive === true
    if (boardHasNoArchive !== boardHadNoArchive) {
      log(boardHasNoArchive
        ? `${communityAddress} has no archive: purging threads past capacity`
        : `${communityAddress} has an archive again: archiving threads past capacity`)
      boardHadNoArchive = boardHasNoArchive
    }
    const threadCids = new Set(threads.map((thread) => thread.cid))
    for (const cid of noArchivePurgedThreads) {
      if (!threadCids.has(cid)) noArchivePurgedThreads.delete(cid)
    }

    // Filter out pinned threads
    const nonPinned = threads.filter((t: ThreadComment) => !t.pinned)

    if (state.holdArchivingUntilUpdatedAt !== undefined && (community.updatedAt ?? 0) > state.holdArchivingUntilUpdatedAt) {
      delete state.holdArchivingUntilUpdatedAt
      saveState(statePath, state, fileLock)
    }
    const awaitingBumpLimitPages = state.holdArchivingUntilUpdatedAt !== undefined
    if (awaitingBumpLimitPages) {
      log(`waiting for ${communityAddress} to publish pages sorted with bumpLimit ${bumpLimit} before archiving by capacity`)
    }

    // Archive (or, without an archive, purge) threads beyond capacity
    for (const thread of awaitingBumpLimitPages ? [] : nonPinned.slice(maxThreads)) {
      if (boardHasNoArchive) {
        // Includes threads archived earlier, by this manager or by hand: clients list no archive
        // for such a board, so an archived thread would otherwise linger out of reach
        if (noArchivePurgedThreads.has(thread.cid)) continue
        try {
          await purgeThread(thread.cid, signer, moderationReasons.purgeCapacity, true)
        } catch (err) {
          commentLog(thread.cid).error(`failed to purge thread ${thread.cid}: ${err}`)
        }
        continue
      }
      if (thread.archived) continue
      if (state.archivedThreads[thread.cid]) continue
      try {
        await archiveThread(thread.cid, signer, moderationReasons.archiveCapacity)
      } catch (err) {
        commentLog(thread.cid).error(`failed to archive thread ${thread.cid}: ${err}`)
      }
    }

    // Purge archived threads past archive_purge_seconds
    await purgeExpiredArchivedThreads(signer)

    // Purge author-deleted threads and replies
    for (const thread of threads) {
      if (thread.deleted) {
        try {
          await purgeDeletedComment(thread.cid, signer, moderationReasons.purgeDeleted)
        } catch (err) {
          commentLog(thread.cid).error(`failed to purge deleted thread ${thread.cid}: ${err}`)
        }
      }

      if (thread.replies) {
        try {
          const deletedReplyCids = await findDeletedReplies(thread)
          for (const { cid, parentCid } of deletedReplyCids) {
            try {
              await purgeDeletedComment(cid, signer, moderationReasons.purgeDeleted, parentCid)
            } catch (err) {
              commentLog(cid, parentCid).error(`failed to purge deleted reply ${cid}: ${err}`)
            }
          }
        } catch (err) {
          commentLog(thread.cid).error(`failed to scan replies for thread ${thread.cid}: ${err}`)
        }
      }
    }
  }

  // Startup: get signer, community, ensure mod role, subscribe to updates
  let community: Community
  try {
    const signer = await getOrCreateSigner()
    community = await pkc.getCommunity({ publicKey: communityPublicKey })
    if (community.address) communityAddress = community.address
    await ensureModRole(community, signer.address)
  } catch (error) {
    return failStartup(error)
  }

  function noteRename(newAddress: string, newName: string | undefined): void {
    log(`community ${communityPublicKey} is now addressed as ${newAddress} (was ${communityAddress})`)
    communityAddress = newAddress
    setCommunityName(newName)
  }

  let updateRunning = false
  let updatePendingRerun = false
  let lastUpdateAt = Date.now()

  /**
   * Serializes the update handler against the purge sweep. Both publish
   * moderations and mutate `state.archivedThreads`, so letting them overlap
   * could publish two purges for the same thread.
   */
  let workLock: Promise<unknown> = Promise.resolve()
  function withWorkLock<T>(task: () => Promise<T>): Promise<T> {
    const result = workLock.then(task, task)
    workLock = result.catch(() => undefined)
    return result
  }

  const updateHandler = () => {
    lastUpdateAt = Date.now()
    if (updateRunning) {
      updatePendingRerun = true
      return
    }
    updateRunning = true

    const run = async (): Promise<void> => {
      try {
        await withWorkLock(async () => {
          await syncBumpLimit(community)
          const signer = await getOrCreateSigner()
          await handleUpdate(community, signer)
        })
      } catch (err) {
        log.error(`update handler error: ${err}`)
      }
      if (updatePendingRerun && !stopped) {
        updatePendingRerun = false
        return run()
      }
      updateRunning = false
    }

    run()
  }

  community.on('update', updateHandler)
  try {
    await community.update()
  } catch (error) {
    stopped = true
    community.removeListener('update', updateHandler)
    await workLock
    return failStartup(error)
  }
  log(`board manager running for ${communityAddress}`)

  // A rename (a board that gets a name through bitsocial-cli, or a new one) changes nothing on
  // disk: the board is stored under its public key. But pkc-js ties a loaded community to the
  // name it had when it was loaded and refuses every later record that claims another name, so
  // the instance in hand goes silent, even though it was loaded by key (pkcprotocol/pkc-js#634).
  // Load the community again, by key, when the RPC node reports the rename.
  const renameRetryIntervalMs = options.renameRetryIntervalMs ?? 30_000
  let renameRetryTimer: NodeJS.Timeout | undefined

  // A failed reload leaves no community receiving updates, so it is tried again until it works:
  // no later event would do it, the RPC node reports a rename once.
  function reloadRenamedCommunity(hostedAddress: string): void {
    void withWorkLock(async () => {
      if (stopped) return
      log(`loading community ${communityPublicKey} again as ${hostedAddress}: the one loaded before the rename receives no more updates`)
      const renamed = community
      renamed.removeListener('update', updateHandler)
      await renamed.stop?.().catch((err: unknown) => {
        log.error(`failed to stop the updates of ${communityPublicKey} under its previous name: ${err}`)
      })
      community = await pkc.getCommunity({ publicKey: communityPublicKey })
      community.on('update', updateHandler)
      await community.update()
      log(`community ${communityPublicKey} loaded again as ${hostedAddress}, moderation continues`)
      // A retry left by an earlier reload that failed would stop and reload this working one
      clearTimeout(renameRetryTimer)
      renameRetryTimer = undefined
    }).catch((err: unknown) => {
      if (stopped) return
      log.error(`failed to follow the rename of ${communityPublicKey} to ${hostedAddress}, it is not moderated until this works, trying again in ${Math.round(renameRetryIntervalMs / 1000)}s: ${err}`)
      clearTimeout(renameRetryTimer)
      renameRetryTimer = setTimeout(() => {
        renameRetryTimer = undefined
        if (!stopped) reloadRenamedCommunity(communityAddress)
      }, renameRetryIntervalMs)
      renameRetryTimer.unref()
    })
  }

  const onCommunitiesChange = (): void => {
    const hosted = hostedCommunityByPublicKey(pkc, communityPublicKey)
    if (stopped || hosted === undefined || hosted.address === communityAddress) return
    const hostedAddress = hosted.address
    noteRename(hostedAddress, hosted.name)
    // A retry still waiting was for the previous name
    clearTimeout(renameRetryTimer)
    renameRetryTimer = undefined
    reloadRenamedCommunity(hostedAddress)
  }
  pkc.on('communitieschange', onCommunitiesChange)
  // A rename between loading the community and adding this listener is not reported again
  onCommunitiesChange()

  // Archiving reacts to board activity, but purging is purely time-based: once a
  // thread has been archived, nothing else needs to happen for its retention to
  // expire. A quiet board emits no `update` events, so without this sweep an
  // expired thread would linger in the archive until unrelated activity arrived.
  const purgeSweepIntervalMs = resolvePurgeSweepIntervalMs(
    options.purgeSweepIntervalMs,
    process.env['PURGE_SWEEP_INTERVAL_SECONDS'],
  )

  let purgeSweepInterval: NodeJS.Timeout | undefined
  // A sweep with many expired threads publishes moderations one at a time and can
  // outlast the interval. Without this guard every tick would queue another task
  // behind the running one, and update processing would wait behind the backlog.
  //
  // Deliberately untested: queued sweeps are serialized so they never overlap, and
  // after stop() they short-circuit before doing anything observable — every test
  // written for this passed with the guard removed, so none is kept.
  let purgeSweepPending = false

  if (purgeSweepIntervalMs > 0) {
    purgeSweepInterval = setInterval(() => {
      if (stopped || purgeSweepPending) return
      purgeSweepPending = true
      void withWorkLock(async () => {
        if (stopped) return
        const sweepSigner = await getOrCreateSigner()
        await purgeExpiredArchivedThreads(sweepSigner)
      })
        .catch((err) => {
          log.error(`purge sweep error: ${err}`)
        })
        .finally(() => {
          purgeSweepPending = false
        })
    }, purgeSweepIntervalMs)
  }

  const heartbeatPath = options.heartbeatPath
  const heartbeatIntervalMs = options.heartbeatIntervalMs
    ?? parseInt(process.env['HEARTBEAT_INTERVAL_SECONDS'] ?? '300', 10) * 1000
  const heartbeatStaleUpdateMs = options.heartbeatStaleUpdateMs
    ?? parseInt(process.env['HEARTBEAT_STALE_UPDATE_SECONDS'] ?? '1800', 10) * 1000

  let heartbeatInterval: NodeJS.Timeout | undefined

  if (heartbeatPath) {
    heartbeatInterval = setInterval(() => {
      if (stopped) return
      const now = Date.now()
      const sinceLastUpdate = now - lastUpdateAt
      const lastUpdateIso = new Date(lastUpdateAt).toISOString()
      log.trace(`[board ${communityAddress}] heartbeat — last update: ${lastUpdateIso} (${Math.round(sinceLastUpdate / 1000)}s ago)`)

      try {
        utimesSync(heartbeatPath, now / 1000, now / 1000)
      } catch {
        try {
          closeSync(openSync(heartbeatPath, 'w'))
        } catch (err) {
          log.error(`[board ${communityAddress}] failed to touch heartbeat file ${heartbeatPath}: ${err instanceof Error ? err.message : String(err)}`)
        }
      }

      if (sinceLastUpdate > heartbeatStaleUpdateMs) {
        log.error(`[board ${communityAddress}] no update events for ${Math.round(sinceLastUpdate / 1000)}s`)
      }
    }, heartbeatIntervalMs)
  }

  return {
    ownsState: fileLock.isCurrent,
    get name() {
      return communityName
    },
    async stop() {
      stopped = true
      if (purgeSweepInterval) clearInterval(purgeSweepInterval)
      if (heartbeatInterval) clearInterval(heartbeatInterval)
      pkc.removeListener('communitieschange', onCommunitiesChange)
      clearTimeout(renameRetryTimer)
      community.removeListener('update', updateHandler)
      // Clearing the timers only stops future ticks. An update or sweep already
      // inside publish() would otherwise resume after the lock is released and
      // the PKC instance is destroyed, then write state holding no lock. Nothing
      // can queue new work at this point: the timer is cleared, the listener is
      // removed, and both paths bail on `stopped`.
      await workLock
      // Moderation rejections can arrive while unsubscribing. Keep the lock until the
      // RPC client is drained (or its deadline expires), then persist the final verdicts.
      let teardownError: unknown
      let teardownTimer: NodeJS.Timeout | undefined
      try {
        await Promise.race([
          (async () => {
            try {
              await community.stop?.()
            } finally {
              unwatchRpc()
              await pkc.destroy()
            }
          })(),
          new Promise<never>((_, reject) => {
            // stop() also runs during config reload, outside the CLI's
            // shutdown deadline. A lost unsubscribe must not stall reload.
            teardownTimer = setTimeout(() => reject(new Error('RPC cleanup timed out after 10 seconds')), 10_000)
          }),
        ])
      } catch (error) {
        teardownError = error
      } finally {
        clearTimeout(teardownTimer)
        unwatchRpc()
      }
      let finalSaveError: unknown
      try {
        saveState(statePath, state, fileLock)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          log(`board directory for ${communityAddress} is gone, not saving its state`)
        } else {
          finalSaveError = err
        }
      } finally {
        await fileLock.release()
      }
      if (teardownError !== undefined) {
        options.onRpcDisconnect?.()
        if (finalSaveError !== undefined) log.error(`failed to save state for ${communityAddress}: ${finalSaveError}`)
        throw teardownError
      }
      if (finalSaveError !== undefined) throw finalSaveError
      log(`board manager stopped for ${communityAddress}`)
    },
  }
}
