import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, existsSync, writeFileSync, renameSync, readdirSync, readFileSync, statSync, utimesSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir, hostname } from 'node:os'
import { createRequire } from 'node:module'
import { EventEmitter } from 'node:events'
import { formatWithOptions } from 'node:util'
import lockfile from '@pkcprotocol/proper-lock-file'
import { daemonLogger } from './daemon-logger.js'
import Logger, { type LogEntry } from '@pkcprotocol/pkc-logger'
import { loadState, saveState } from './state.js'
import { loadConfig } from './config-manager.js'
import type { BoardManagerState, PKCInstance, Page, ThreadComment, BoardManagerOptions } from './types.js'
import { startBoardManager, resolvePurgeSweepIntervalMs } from './board-manager.js'

interface DebugModule {
  log: (...args: unknown[]) => void
}

function getPkcLoggerDebugModule(): DebugModule {
  const pkcLoggerPkg = createRequire(import.meta.url).resolve('@pkcprotocol/pkc-logger/package.json')
  const pkcLoggerRequire = createRequire(pkcLoggerPkg)
  return pkcLoggerRequire('debug') as DebugModule
}

vi.mock('./pkc-rpc.js', () => ({
  connectToPkcRpc: vi.fn(),
  watchRpcDisconnect: vi.fn(() => vi.fn()),
}))

import { connectToPkcRpc, watchRpcDisconnect } from './pkc-rpc.js'

// Helper to create a mock thread
function mockThread(cid: string, overrides: Record<string, unknown> = {}): ThreadComment {
  return { cid, pinned: false, archived: false, replyCount: 0, ...overrides } as unknown as ThreadComment
}

interface MockModerationRecord {
  commentCid: string
  commentModeration: { archived?: boolean; purged?: boolean; locked?: boolean; reason?: string }
  communityPublicKey: string
  signer: { address: string; privateKey: string; type: 'ed25519' }
}

// Helper to create a mock PKC instance (RPC-only, no dataPath)
/** A community hosted by the RPC node, as pkc-js >= 0.0.129 lists it (pkcprotocol/pkc-js#460). */
function hostedEntry(name: string, publicKey = name): PKCInstance['communities'][number] {
  return { name, publicKey, address: name, started: true }
}

function createMockPKC(publishDelayMs = 0) {
  const mockSigner = { address: 'mock-address-123', privateKey: 'mock-pk-123' }
  const publishedModerations: MockModerationRecord[] = []
  /** Recorded when publish() is entered, before any delay — i.e. work in flight. */
  const publishStarts: MockModerationRecord[] = []

  const communitiesChangeListeners = new Set<() => void>()

  const instance = {
    on: vi.fn().mockImplementation((event: string, listener: () => void) => {
      if (event === 'communitieschange') communitiesChangeListeners.add(listener)
    }),
    removeListener: vi.fn().mockImplementation((event: string, listener: () => void) => {
      if (event === 'communitieschange') communitiesChangeListeners.delete(listener)
    }),
    createSigner: vi.fn().mockResolvedValue({ ...mockSigner }),
    getCommunity: vi.fn(),
    // The node hosts every board these tests start, unless a test says otherwise
    communities: ['board.bso', 'board1.bso', 'board2.bso'].map((name) => hostedEntry(name)),
    // An emitter, like a pkc-js publication, so tests can deliver the board's challengeverification
    createCommentModeration: vi.fn().mockImplementation((opts: MockModerationRecord) => Object.assign(new EventEmitter(), {
      ...opts,
      publish: vi.fn().mockImplementation(async () => {
        // Lets tests hold a moderation in flight, e.g. across a stop().
        publishStarts.push(opts)
        if (publishDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, publishDelayMs))
        }
        publishedModerations.push(opts)
      }),
    })),
    destroy: vi.fn().mockResolvedValue(undefined),
  } as unknown as PKCInstance

  vi.mocked(connectToPkcRpc).mockResolvedValue(instance)

  return {
    instance,
    mockSigner,
    publishedModerations,
    publishStarts,
    /** What the RPC node does when a community is created, deleted, renamed, started or stopped. */
    setHostedCommunities(communities: PKCInstance['communities']): void {
      instance.communities = communities
      for (const listener of [...communitiesChangeListeners]) listener()
    },
    communitiesChangeListenerCount: () => communitiesChangeListeners.size,
  }
}

// Helper to create a mock community with posts configuration
function createMockCommunity(postsConfig: {
  pageCids?: Partial<Record<string, string>>
  pages?: Partial<Record<string, Page>>
  getPage?: (args: { cid: string }) => Promise<Page>
}, address?: string) {
  let updateCallback: (() => void) | undefined
  return {
    address: address ?? 'board.bso',
    roles: { 'mock-address-123': { role: 'moderator' as const } },
    posts: {
      pageCids: postsConfig.pageCids ?? {},
      pages: postsConfig.pages ?? {},
      getPage: postsConfig.getPage ?? vi.fn(),
    },
    on: vi.fn().mockImplementation((event: string, cb: () => void) => {
      if (event === 'update') updateCallback = cb
    }),
    update: vi.fn().mockImplementation(async () => {
      updateCallback?.()
    }),
    edit: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
    removeListener: vi.fn(),
    // expose for tests to trigger update events manually
    _triggerUpdate: () => updateCallback?.(),
  }
}

/**
 * Deliver the board's rejection of the n-th moderation the manager created. Over RPC, publish()
 * resolves when the RPC server takes the request; the verdict arrives later as this event.
 */
function rejectModeration(instance: PKCInstance, index: number, reason: string): void {
  const mod = vi.mocked(instance.createCommentModeration).mock.results[index]?.value as unknown as EventEmitter
  mod.emit('challengeverification', { challengeSuccess: false, reason })
}

/**
 * pkc-js's reason (ERR_PUBLICATION_PARENT_DOES_NOT_EXIST_IN_COMMUNITY) for a moderation of a
 * comment the board has no record of. A purge deletes the record, so a purge of a comment already
 * purged gets it.
 */
const NO_COMMENT_TO_MODERATE = 'The parent of this publication does not exist within the community\'s records'

describe('board manager logic', () => {
  let dir: string
  let boardDir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'board-manager-test-'))
    boardDir = join(dir, 'boards', 'board.bso')
    mkdirSync(boardDir, { recursive: true })
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('releases the state lock and notifies the supervisor when RPC startup fails', async () => {
    const error = new Error('RPC unavailable')
    vi.mocked(connectToPkcRpc).mockRejectedValueOnce(error)
    const onRpcDisconnect = vi.fn()
    await expect(startBoardManager({
      boardDir, communityPublicKey: 'board.bso', pkcRpcUrl: 'ws://localhost:9138', onRpcDisconnect,
    })).rejects.toBe(error)
    expect(onRpcDisconnect).toHaveBeenCalledOnce()
    expect(existsSync(join(boardDir, 'state.json.lock'))).toBe(false)
  })

  it('releases the state lock and RPC client if community startup fails', async () => {
    const { instance } = createMockPKC()
    vi.mocked(instance.getCommunity).mockRejectedValueOnce(new Error('community unavailable'))
    await expect(startBoardManager({
      boardDir, communityPublicKey: 'board.bso', pkcRpcUrl: 'ws://localhost:9138',
    })).rejects.toThrow('community unavailable')
    expect(instance.destroy).toHaveBeenCalledOnce()
    expect(existsSync(join(boardDir, 'state.json.lock'))).toBe(false)
  })

  it('detaches disconnect monitoring before intentional RPC teardown', async () => {
    const { instance } = createMockPKC()
    const community = createMockCommunity({})
    vi.mocked(instance.getCommunity).mockResolvedValue(community as never)
    const unwatch = vi.fn()
    vi.mocked(watchRpcDisconnect).mockReturnValueOnce(unwatch)
    const onRpcDisconnect = vi.fn()
    const manager = await startBoardManager({
      boardDir, communityPublicKey: 'board.bso', pkcRpcUrl: 'ws://localhost:9138', onRpcDisconnect,
    })
    try {
      expect(watchRpcDisconnect).toHaveBeenLastCalledWith(instance, onRpcDisconnect)
    } finally {
      await manager.stop()
    }
    expect(unwatch).toHaveBeenCalled()
    expect(unwatch.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(instance.destroy).mock.invocationCallOrder[0])
  })

  it('keeps disconnect recovery armed while a hot-reload stop drains a publication', async () => {
    const { instance, publishStarts } = createMockPKC(100)
    const community = createMockCommunity({
      pages: { active: { comments: [mockThread('QmNew'), mockThread('QmOld')] } as Page },
    })
    vi.mocked(instance.getCommunity).mockResolvedValue(community as never)
    let disconnect = () => {}
    const unwatch = vi.fn(() => { disconnect = () => {} })
    vi.mocked(watchRpcDisconnect).mockImplementationOnce((_pkc, handler) => {
      disconnect = handler
      return unwatch
    })
    const onRpcDisconnect = vi.fn()
    const manager = await startBoardManager({
      boardDir, communityPublicKey: 'board.bso', pkcRpcUrl: 'ws://localhost:9138',
      perPage: 1, pages: 1, onRpcDisconnect,
    })
    await vi.waitFor(() => expect(publishStarts).toHaveLength(1))
    const stopping = manager.stop()
    try {
      disconnect()
      expect(onRpcDisconnect).toHaveBeenCalledOnce()
      expect(unwatch).not.toHaveBeenCalled()
    } finally {
      await stopping
    }
    expect(unwatch).toHaveBeenCalled()
  })

  it('requests supervisor recovery when RPC cleanup hangs during config reload', async () => {
    const { instance } = createMockPKC()
    const community = createMockCommunity({})
    vi.mocked(instance.getCommunity).mockResolvedValue(community as never)
    vi.mocked(instance.destroy).mockImplementationOnce(() => new Promise<void>(() => {}))
    const onRpcDisconnect = vi.fn()
    const manager = await startBoardManager({
      boardDir, communityPublicKey: 'board.bso', pkcRpcUrl: 'ws://localhost:9138', onRpcDisconnect,
    })
    vi.useFakeTimers()
    try {
      const result = manager.stop().catch((error: unknown) => error)
      await vi.waitFor(() => expect(instance.destroy).toHaveBeenCalled())
      await vi.advanceTimersByTimeAsync(10_001)
      expect(await result).toMatchObject({ message: 'RPC cleanup timed out after 10 seconds' })
      expect(onRpcDisconnect).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  describe('state-based thread tracking', () => {
    it('records archivedTimestamp when adding an archived thread', () => {
      const filePath = join(dir, 'test-state.json')
      const state: BoardManagerState = { signers: {}, archivedThreads: {} }
      const now = Math.floor(Date.now() / 1000)
      state.archivedThreads['QmTest'] = { archivedTimestamp: now }
      saveState(filePath, state)

      const loaded = loadState(filePath)
      expect(loaded.archivedThreads['QmTest'].archivedTimestamp).toBe(now)
    })

    it('removes thread from state on purge', () => {
      const filePath = join(dir, 'test-state.json')
      const state: BoardManagerState = {
        signers: {},
        archivedThreads: {
          'QmKeep': { archivedTimestamp: 1000 },
          'QmPurge': { archivedTimestamp: 500 },
        },
      }
      delete state.archivedThreads['QmPurge']
      saveState(filePath, state)

      const loaded = loadState(filePath)
      expect(loaded.archivedThreads['QmKeep']).toBeDefined()
      expect(loaded.archivedThreads['QmPurge']).toBeUndefined()
    })
  })

  describe('thread filtering', () => {
    it('filters out pinned threads', () => {
      const threads = [
        mockThread('Qm1', { pinned: true }),
        mockThread('Qm2'),
        mockThread('Qm3'),
        mockThread('Qm4', { pinned: true }),
      ]
      const nonPinned = threads.filter((t) => !t.pinned)
      expect(nonPinned).toHaveLength(2)
      expect(nonPinned.map((t) => t.cid)).toEqual(['Qm2', 'Qm3'])
    })

    it('identifies threads beyond capacity', () => {
      const perPage = 2
      const pages = 2
      const maxThreads = perPage * pages // 4

      const threads = Array.from({ length: 6 }, (_, i) => mockThread(`Qm${i}`))
      const nonPinned = threads.filter((t) => !t.pinned)
      const beyondCapacity = nonPinned.slice(maxThreads)

      expect(beyondCapacity).toHaveLength(2)
      expect(beyondCapacity.map((t) => t.cid)).toEqual(['Qm4', 'Qm5'])
    })

    it('skips already archived threads', () => {
      const threads = [
        mockThread('Qm1'),
        mockThread('Qm2'),
        mockThread('Qm3', { archived: true }),
        mockThread('Qm4'),
        mockThread('Qm5'),
      ]
      const maxThreads = 2
      const nonPinned = threads.filter((t) => !t.pinned)
      const beyondCapacity = nonPinned.slice(maxThreads)
      const toArchive = beyondCapacity.filter((t) => !t.archived)

      expect(toArchive).toHaveLength(2)
      expect(toArchive.map((t) => t.cid)).toEqual(['Qm4', 'Qm5'])
    })
  })

  describe('active sort from hot pages', () => {
    it('sorts threads by lastReplyTimestamp descending', () => {
      const threads = [
        mockThread('QmA', { lastReplyTimestamp: 100 }),
        mockThread('QmB', { lastReplyTimestamp: 300 }),
        mockThread('QmC', { lastReplyTimestamp: 200 }),
      ]
      threads.sort((a, b) => {
        const diff = (b.lastReplyTimestamp ?? 0) - (a.lastReplyTimestamp ?? 0)
        if (diff !== 0) return diff
        return (b.postNumber ?? 0) - (a.postNumber ?? 0)
      })
      expect(threads.map((t) => t.cid)).toEqual(['QmB', 'QmC', 'QmA'])
    })

    it('breaks ties by postNumber descending', () => {
      const threads = [
        mockThread('QmX', { lastReplyTimestamp: 500, postNumber: 10 }),
        mockThread('QmY', { lastReplyTimestamp: 500, postNumber: 30 }),
        mockThread('QmZ', { lastReplyTimestamp: 500, postNumber: 20 }),
      ]
      threads.sort((a, b) => {
        const diff = (b.lastReplyTimestamp ?? 0) - (a.lastReplyTimestamp ?? 0)
        if (diff !== 0) return diff
        return (b.postNumber ?? 0) - (a.postNumber ?? 0)
      })
      // Same timestamp → sorted by postNumber desc: 30, 20, 10
      expect(threads.map((t) => t.cid)).toEqual(['QmY', 'QmZ', 'QmX'])
    })
  })

  describe('bump limit detection', () => {
    it('identifies threads at or above bump limit', () => {
      const bumpLimit = 300
      const threads = [
        mockThread('Qm1', { replyCount: 100 }),
        mockThread('Qm2', { replyCount: 300 }),
        mockThread('Qm3', { replyCount: 500 }),
        mockThread('Qm4', { replyCount: 299 }),
      ]
      const atBumpLimit = threads.filter((t) => t.replyCount >= bumpLimit)
      expect(atBumpLimit.map((t) => t.cid)).toEqual(['Qm2', 'Qm3'])
    })

    it('skips archived threads when checking bump limit', () => {
      const bumpLimit = 300
      const threads = [
        mockThread('Qm1', { replyCount: 300, archived: true }),
        mockThread('Qm2', { replyCount: 400 }),
      ]
      const toArchive = threads.filter((t) => t.replyCount >= bumpLimit && !t.archived)
      expect(toArchive).toHaveLength(1)
      expect(toArchive[0].cid).toBe('Qm2')
    })
  })

  describe('purge timing', () => {
    it('identifies threads past archive_purge_seconds', () => {
      const archivePurgeSeconds = 172800 // 48h
      const now = Math.floor(Date.now() / 1000)
      const state: BoardManagerState = {
        signers: {},
        archivedThreads: {
          'QmOld': { archivedTimestamp: now - 200000 }, // > 48h ago
          'QmRecent': { archivedTimestamp: now - 1000 }, // < 48h ago
          'QmExact': { archivedTimestamp: now - 172800 }, // exactly 48h ago
        },
      }

      const toPurge = Object.entries(state.archivedThreads)
        .filter(([_, info]) => now - info.archivedTimestamp > archivePurgeSeconds)
      // "QmExact" is exactly at the boundary (not >), so only QmOld
      expect(toPurge.map(([cid]) => cid)).toEqual(['QmOld'])
    })

    it('does not purge threads archived less than archive_purge_seconds ago', () => {
      const archivePurgeSeconds = 172800
      const now = Math.floor(Date.now() / 1000)
      const state: BoardManagerState = {
        signers: {},
        archivedThreads: {
          'Qm1': { archivedTimestamp: now - 100 },
          'Qm2': { archivedTimestamp: now },
        },
      }

      const toPurge = Object.entries(state.archivedThreads)
        .filter(([_, info]) => now - info.archivedTimestamp > archivePurgeSeconds)
      expect(toPurge).toHaveLength(0)
    })
  })

  // Purging is time-based, but archiving is driven by community `update` events.
  // A board that goes quiet emits no updates, so a purge that is only ever
  // reached from the update handler never runs. That is what made the e2e test
  // "purges archived thread after archivePurgeSeconds" flaky: it passed only when
  // an unrelated update happened to arrive inside the wait window.
  describe('purge sweep without update events', () => {
    /** A board with two threads, one already archived, well within capacity. */
    function createQuietBoard(publishDelayMs = 0) {
      const { instance, publishedModerations, publishStarts } = createMockPKC(publishDelayMs)
      const getPage = vi.fn().mockResolvedValue({
        comments: [mockThread('QmArchived', { archived: true }), mockThread('QmLive')],
        nextCid: undefined,
      } as Page)
      const mockSub = createMockCommunity({ pageCids: { active: 'QmPage1' }, pages: {}, getPage })
      vi.mocked(instance.getCommunity).mockResolvedValue(
        mockSub as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>,
      )
      return { instance, publishedModerations, publishStarts, mockSub }
    }

    function seedArchivedThread(archivedSecondsAgo: number): void {
      const state: BoardManagerState = {
        signers: {},
        archivedThreads: {
          QmArchived: { archivedTimestamp: Math.floor(Date.now() / 1000) - archivedSecondsAgo },
        },
      }
      saveState(join(boardDir, 'state.json'), state)
    }

    it('never gives an untracked archive a purge deadline after state loss', async () => {
      const { mockSub, publishedModerations } = createQuietBoard()
      const manager = await startBoardManager({
        communityPublicKey: 'board.bso',
        pkcRpcUrl: 'ws://localhost:9138',
        boardDir,
        archivePurgeSeconds: 60,
        purgeSweepIntervalMs: 0,
      })
      const now = Date.now()
      const clock = vi.spyOn(Date, 'now')
      try {
        await vi.waitFor(() => expect(mockSub.posts.getPage).toHaveBeenCalledTimes(1))
        clock.mockReturnValue(now + 120_000)
        mockSub._triggerUpdate()
        await vi.waitFor(() => expect(mockSub.posts.getPage).toHaveBeenCalledTimes(2))
      } finally {
        clock.mockRestore()
        await manager.stop()
      }

      expect(publishedModerations).toHaveLength(0)
      expect(loadState(join(boardDir, 'state.json')).archivedThreads).toEqual({})
    })

    it('purges an expired archived thread with no further update events', async () => {
      const { publishedModerations } = createQuietBoard()
      // Not yet expired at startup, so the startup update cannot be what purges it.
      seedArchivedThread(0)

      const boardManager = await startBoardManager({
        communityPublicKey: 'board.bso',
        pkcRpcUrl: 'ws://localhost:9138',
        boardDir,
        archivePurgeSeconds: 1,
        purgeSweepIntervalMs: 50,
      })

      expect(publishedModerations).toHaveLength(0)

      // No update event is ever fired from here on — only the sweep can purge.
      await vi.waitFor(
        () => {
          expect(publishedModerations).toHaveLength(1)
        },
        { timeout: 5_000 },
      )

      expect(publishedModerations[0]?.commentCid).toBe('QmArchived')
      expect(publishedModerations[0]?.commentModeration.purged).toBe(true)
      expect(loadState(join(boardDir, 'state.json')).archivedThreads['QmArchived']).toBeUndefined()

      await boardManager.stop()
    })

    it('keeps tracking a thread whose purge the board rejected, and purges it again later', async () => {
      const { instance, publishedModerations, mockSub } = createQuietBoard()
      seedArchivedThread(60) // expired, so the startup update purges it
      const statePath = join(boardDir, 'state.json')

      const boardManager = await startBoardManager({
        communityPublicKey: 'board.bso',
        pkcRpcUrl: 'ws://localhost:9138',
        boardDir,
        archivePurgeSeconds: 1,
        purgeSweepIntervalMs: 0,
      })
      await vi.waitFor(() => {
        expect(loadState(statePath).archivedThreads['QmArchived']).toBeUndefined()
      })

      rejectModeration(instance, 0, 'not a moderator')
      // Back in state, so its retention still runs out and it is not left in the archive for good
      expect(loadState(statePath).archivedThreads['QmArchived']).toBeDefined()

      mockSub._triggerUpdate()
      await vi.waitFor(() => {
        expect(publishedModerations).toHaveLength(2)
      })
      await boardManager.stop()

      expect(publishedModerations.map((m) => [m.commentCid, m.commentModeration.purged])).toEqual([
        ['QmArchived', true],
        ['QmArchived', true],
      ])
      expect(loadState(statePath).archivedThreads['QmArchived']).toBeUndefined()
    })

    it('persists a purge rejection delivered during RPC teardown before unlocking', async () => {
      const { instance, publishedModerations, mockSub } = createQuietBoard()
      seedArchivedThread(60)
      const statePath = join(boardDir, 'state.json')
      const manager = await startBoardManager({
        communityPublicKey: 'board.bso', boardDir, pkcRpcUrl: 'ws://localhost:9138',
        archivePurgeSeconds: 1, purgeSweepIntervalMs: 0,
      })
      await vi.waitFor(() => expect(publishedModerations).toHaveLength(1))
      expect(loadState(statePath).archivedThreads['QmArchived']).toBeUndefined()
      let heldWhileStopping = false
      mockSub.stop.mockImplementationOnce(async () => {
        heldWhileStopping = existsSync(statePath + '.lock')
        rejectModeration(instance, 0, 'not a moderator')
      })
      await manager.stop()
      expect(loadState(statePath).archivedThreads['QmArchived']).toBeDefined()
      expect(heldWhileStopping).toBe(true)
      expect(existsSync(statePath + '.lock')).toBe(false)
      expect(instance.destroy).toHaveBeenCalledOnce()
    })

    it('stops tracking a thread whose purge the board rejected because it was already purged', async () => {
      const { instance, publishedModerations, mockSub } = createQuietBoard()
      seedArchivedThread(60) // expired, so the startup update purges it
      const statePath = join(boardDir, 'state.json')

      const boardManager = await startBoardManager({
        communityPublicKey: 'board.bso',
        pkcRpcUrl: 'ws://localhost:9138',
        boardDir,
        archivePurgeSeconds: 1,
        purgeSweepIntervalMs: 0,
      })
      await vi.waitFor(() => {
        expect(loadState(statePath).archivedThreads['QmArchived']).toBeUndefined()
      })

      // e.g. a moderator purged it from the archive by hand, or this manager purged it before a
      // crash lost the state save: there is nothing left to purge, so the purge is done
      rejectModeration(instance, 0, NO_COMMENT_TO_MODERATE)
      expect(loadState(statePath).archivedThreads['QmArchived']).toBeUndefined()

      mockSub._triggerUpdate()
      await vi.waitFor(() => {
        expect(mockSub.posts.getPage).toHaveBeenCalledTimes(2)
      })
      await new Promise((resolve) => setTimeout(resolve, 50))
      await boardManager.stop()

      expect(publishedModerations).toHaveLength(1)
    })

    it('stops tracking a thread whose purge the board rejected as already purged before publish() returned', async () => {
      const { instance, publishedModerations } = createQuietBoard()
      vi.mocked(instance.createCommentModeration).mockImplementationOnce((opts) => {
        const mod = Object.assign(new EventEmitter(), opts, {
          publish: vi.fn().mockImplementation(async () => {
            publishedModerations.push(opts as unknown as MockModerationRecord)
            mod.emit('challengeverification', { challengeSuccess: false, reason: NO_COMMENT_TO_MODERATE })
          }),
        })
        return mod as unknown as ReturnType<PKCInstance['createCommentModeration']>
      })
      seedArchivedThread(60)

      const boardManager = await startBoardManager({
        communityPublicKey: 'board.bso',
        pkcRpcUrl: 'ws://localhost:9138',
        boardDir,
        archivePurgeSeconds: 1,
        purgeSweepIntervalMs: 0,
      })
      await vi.waitFor(() => {
        expect(publishedModerations).toHaveLength(1)
      })
      await boardManager.stop()

      expect(loadState(join(boardDir, 'state.json')).archivedThreads).toEqual({})
    })

    it('leaves archived threads alone until their retention expires', async () => {
      const { publishedModerations } = createQuietBoard()
      seedArchivedThread(0)

      const boardManager = await startBoardManager({
        communityPublicKey: 'board.bso',
        pkcRpcUrl: 'ws://localhost:9138',
        boardDir,
        archivePurgeSeconds: 3_600,
        purgeSweepIntervalMs: 50,
      })

      await new Promise((resolve) => setTimeout(resolve, 300))

      expect(publishedModerations).toHaveLength(0)
      expect(loadState(join(boardDir, 'state.json')).archivedThreads['QmArchived']).toBeDefined()

      await boardManager.stop()
    })

    it('stops sweeping once the board manager is stopped', async () => {
      const { publishedModerations } = createQuietBoard()
      // Retention expires *after* stop() is called, so the thread is not purgeable
      // at any point while the manager is running. A sweep that kept ticking after
      // shutdown would purge it; a stopped one leaves it alone.
      seedArchivedThread(0)

      const boardManager = await startBoardManager({
        communityPublicKey: 'board.bso',
        pkcRpcUrl: 'ws://localhost:9138',
        boardDir,
        archivePurgeSeconds: 1,
        purgeSweepIntervalMs: 50,
      })

      // Nothing was due while it was running.
      expect(publishedModerations).toHaveLength(0)
      await boardManager.stop()

      // Comfortably past the retention window and many sweep intervals. Retention
      // is compared in whole seconds (`now - archivedAt > 1`), so this has to clear
      // two full seconds before a still-running sweep would purge.
      await new Promise((resolve) => setTimeout(resolve, 2_600))

      expect(publishedModerations).toHaveLength(0)
      expect(loadState(join(boardDir, 'state.json')).archivedThreads['QmArchived']).toBeDefined()
    })

    // stop() tears down the file lock and the PKC instance. Work already in flight
    // must finish first, or it resumes against destroyed dependencies and writes
    // state while holding no lock.
    it('waits for in-flight moderation work before tearing down', async () => {
      const { publishedModerations, publishStarts } = createQuietBoard(300)
      seedArchivedThread(60) // expired, so the startup update begins purging it

      const boardManager = await startBoardManager({
        communityPublicKey: 'board.bso',
        pkcRpcUrl: 'ws://localhost:9138',
        boardDir,
        archivePurgeSeconds: 1,
        purgeSweepIntervalMs: 0, // isolate the update path
      })

      // Stop only once a purge is genuinely mid-publish, otherwise the `stopped`
      // flag would short-circuit it before it ever started and prove nothing.
      await vi.waitFor(() => {
        expect(publishStarts).toHaveLength(1)
      })
      expect(publishedModerations).toHaveLength(0)

      await boardManager.stop()

      // If stop() returned while the purge was still inside publish(), this would
      // still be 0 — the publish would land afterwards, against a destroyed PKC.
      expect(publishedModerations).toHaveLength(1)
    })
  })

  describe('resolvePurgeSweepIntervalMs', () => {
    it('prefers an explicit option over the environment', () => {
      expect(resolvePurgeSweepIntervalMs(1_500, '60')).toBe(1_500)
    })

    it('reads seconds from the environment', () => {
      expect(resolvePurgeSweepIntervalMs(undefined, '5')).toBe(5_000)
    })

    it('defaults to 60s when unset', () => {
      expect(resolvePurgeSweepIntervalMs(undefined, undefined)).toBe(60_000)
    })

    it('treats 0 as a deliberate disable', () => {
      expect(resolvePurgeSweepIntervalMs(undefined, '0')).toBe(0)
      expect(resolvePurgeSweepIntervalMs(0, undefined)).toBe(0)
    })

    // A malformed value parses to NaN. Left unguarded that disables the sweep
    // silently, which would quietly reintroduce the "expired threads never get
    // purged on a quiet board" bug.
    it('falls back to the default rather than silently disabling on a malformed value', () => {
      expect(resolvePurgeSweepIntervalMs(undefined, 'not-a-number')).toBe(60_000)
      expect(resolvePurgeSweepIntervalMs(undefined, '')).toBe(60_000)
    })

    it('rejects negative intervals', () => {
      expect(resolvePurgeSweepIntervalMs(undefined, '-5')).toBe(60_000)
    })

    // parseInt stops at the first non-digit, so "0oops" would resolve to 0 and
    // silently disable the sweep — the exact failure this fallback exists to catch.
    it('rejects partially numeric values instead of truncating them', () => {
      expect(resolvePurgeSweepIntervalMs(undefined, '0oops')).toBe(60_000)
      expect(resolvePurgeSweepIntervalMs(undefined, '60oops')).toBe(60_000)
      expect(resolvePurgeSweepIntervalMs(undefined, '1.5')).toBe(60_000)
    })

    it('tolerates surrounding whitespace', () => {
      expect(resolvePurgeSweepIntervalMs(undefined, ' 30 ')).toBe(30_000)
    })

    it('rejects a non-integer or negative option value', () => {
      expect(resolvePurgeSweepIntervalMs(Number.NaN, undefined)).toBe(60_000)
      expect(resolvePurgeSweepIntervalMs(-1, undefined)).toBe(60_000)
    })
  })

  describe('signer management', () => {
    it('persists signer to state file', () => {
      const filePath = join(dir, 'test-state.json')
      const state: BoardManagerState = { signers: {}, archivedThreads: {} }
      state.signers['my-board.bso'] = { privateKey: 'test-private-key' }
      saveState(filePath, state)

      const loaded = loadState(filePath)
      expect(loaded.signers['my-board.bso'].privateKey).toBe('test-private-key')
    })

    it('retrieves existing signer from state', () => {
      const filePath = join(dir, 'test-state.json')
      const state: BoardManagerState = {
        signers: { 'board.bso': { privateKey: 'existing-key' } },
        archivedThreads: {},
      }
      saveState(filePath, state)

      const loaded = loadState(filePath)
      expect(loaded.signers['board.bso']).toBeDefined()
      expect(loaded.signers['board.bso'].privateKey).toBe('existing-key')
    })

    it('handles multiple signers for different communities', () => {
      const filePath = join(dir, 'test-state.json')
      const state: BoardManagerState = {
        signers: {
          'board1.bso': { privateKey: 'key1' },
          'board2.bso': { privateKey: 'key2' },
        },
        archivedThreads: {},
      }
      saveState(filePath, state)

      const loaded = loadState(filePath)
      expect(Object.keys(loaded.signers)).toHaveLength(2)
      expect(loaded.signers['board1.bso'].privateKey).toBe('key1')
      expect(loaded.signers['board2.bso'].privateKey).toBe('key2')
    })
  })

  describe('idempotency', () => {
    it('skips threads already tracked in archivedThreads state', () => {
      const state: BoardManagerState = {
        signers: {},
        archivedThreads: { 'QmAlready': { archivedTimestamp: 1000 } },
      }
      const threads = [mockThread('QmAlready'), mockThread('QmNew')]
      const maxThreads = 0 // all beyond capacity

      const nonPinned = threads.filter((t) => !t.pinned)
      const beyondCapacity = nonPinned.slice(maxThreads)
      const toArchive = beyondCapacity.filter((t) => !t.archived && !state.archivedThreads[t.cid])

      expect(toArchive).toHaveLength(1)
      expect(toArchive[0].cid).toBe('QmNew')
    })
  })

  describe('cold start', () => {
    it('handles many threads needing archive at once', () => {
      const perPage = 2
      const pages = 1
      const maxThreads = perPage * pages // 2

      // Simulate 50 threads on a board that's been running without board manager
      const threads = Array.from({ length: 50 }, (_, i) => mockThread(`Qm${i}`))
      const nonPinned = threads.filter((t) => !t.pinned)
      const beyondCapacity = nonPinned.slice(maxThreads)
      const toArchive = beyondCapacity.filter((t) => !t.archived)

      expect(toArchive).toHaveLength(48)
    })
  })

  describe('createCommentModeration mock', () => {
    it('creates archive moderation with correct shape', async () => {
      const { instance } = createMockPKC()
      const mod = await instance.createCommentModeration({
        commentCid: 'QmTest',
        commentModeration: { archived: true },
        communityPublicKey: 'board.bso',
        signer: { address: 'addr', privateKey: 'pk', type: 'ed25519' },
      })
      expect(instance.createCommentModeration).toHaveBeenCalledWith({
        commentCid: 'QmTest',
        commentModeration: { archived: true },
        communityPublicKey: 'board.bso',
        signer: { address: 'addr', privateKey: 'pk', type: 'ed25519' },
      })
      expect(mod.publish).toBeDefined()
    })

    it('creates purge moderation with correct shape', async () => {
      const { instance } = createMockPKC()
      const mod = await instance.createCommentModeration({
        commentCid: 'QmTest',
        commentModeration: { purged: true },
        communityPublicKey: 'board.bso',
        signer: { address: 'addr', privateKey: 'pk', type: 'ed25519' },
      })
      expect(mod.commentModeration.purged).toBe(true)
    })

    it('tracks published moderations', async () => {
      const { instance, publishedModerations } = createMockPKC()
      const mod = await instance.createCommentModeration({
        commentCid: 'QmTest',
        commentModeration: { archived: true },
        communityPublicKey: 'board.bso',
        signer: { address: 'addr', privateKey: 'pk', type: 'ed25519' },
      })
      await mod.publish()
      expect(publishedModerations).toHaveLength(1)
      expect(publishedModerations[0].commentCid).toBe('QmTest')
    })
  })

  describe('thread fetching scenarios', () => {
    it('returns early when community has no posts', async () => {
      const { instance, publishedModerations } = createMockPKC()
      const mockSub = createMockCommunity({
        pageCids: {},
        pages: {},
      })
      vi.mocked(instance.getCommunity).mockResolvedValue(mockSub as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)

      const boardManager = await startBoardManager({
        communityPublicKey: 'board.bso',
        pkcRpcUrl: 'ws://localhost:9138',
        boardDir: boardDir,
        perPage: 15,
        pages: 10,
      })

      // No moderations should have been published
      expect(publishedModerations).toHaveLength(0)
      await boardManager.stop()
    })

    it('fetches all threads via pageCids.active with single page', async () => {
      const { instance, publishedModerations } = createMockPKC()
      const threadsOnPage = Array.from({ length: 5 }, (_, i) => mockThread(`QmActive${i}`))
      const getPage = vi.fn().mockResolvedValue({
        comments: threadsOnPage,
        nextCid: undefined,
      } as Page)

      const mockSub = createMockCommunity({
        pageCids: { active: 'QmActivePage1' },
        pages: {},
        getPage,
      })
      vi.mocked(instance.getCommunity).mockResolvedValue(mockSub as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)

      const boardManager = await startBoardManager({
        communityPublicKey: 'board.bso',
        pkcRpcUrl: 'ws://localhost:9138',
        boardDir: boardDir,
        perPage: 2,
        pages: 1, // capacity = 2, so 3 threads should get archived
      })

      // Wait for moderations to be published (3 threads beyond capacity of 2)
      await vi.waitFor(() => {
        expect(publishedModerations).toHaveLength(3)
      })

      expect(getPage).toHaveBeenCalledWith({ cid: 'QmActivePage1' })

      const archivedCids = publishedModerations.map((m) => m.commentCid)
      expect(archivedCids).toEqual(['QmActive2', 'QmActive3', 'QmActive4'])
      await boardManager.stop()
    })

    it('paginates via nextCid when multiple pages exist', async () => {
      const { instance, publishedModerations } = createMockPKC()
      const page1Threads = [mockThread('QmP1a'), mockThread('QmP1b')]
      const page2Threads = [mockThread('QmP2a'), mockThread('QmP2b')]

      const getPage = vi.fn()
        .mockResolvedValueOnce({ comments: page1Threads, nextCid: 'QmPage2Cid' } as Page)
        .mockResolvedValueOnce({ comments: page2Threads, nextCid: undefined } as Page)

      const mockSub = createMockCommunity({
        pageCids: { active: 'QmPage1Cid' },
        pages: {},
        getPage,
      })
      vi.mocked(instance.getCommunity).mockResolvedValue(mockSub as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)

      const boardManager = await startBoardManager({
        communityPublicKey: 'board.bso',
        pkcRpcUrl: 'ws://localhost:9138',
        boardDir: boardDir,
        perPage: 1,
        pages: 1, // capacity = 1, so 3 threads should get archived
      })

      // 4 total threads, capacity 1 → 3 archived
      await vi.waitFor(() => {
        expect(publishedModerations).toHaveLength(3)
      })

      // Verify both pages were fetched with correct CIDs
      expect(getPage).toHaveBeenCalledTimes(2)
      expect(getPage).toHaveBeenCalledWith({ cid: 'QmPage1Cid' })
      expect(getPage).toHaveBeenCalledWith({ cid: 'QmPage2Cid' })

      const archivedCids = publishedModerations.map((m) => m.commentCid)
      expect(archivedCids).toEqual(['QmP1b', 'QmP2a', 'QmP2b'])
      await boardManager.stop()
    })

    it('falls back to preloaded hot page when pageCids.active is absent', async () => {
      const { instance, publishedModerations } = createMockPKC()
      // Threads with lastReplyTimestamp so active sort is deterministic
      const hotThreads = [
        mockThread('QmHot0', { lastReplyTimestamp: 400, postNumber: 1 }),
        mockThread('QmHot1', { lastReplyTimestamp: 300, postNumber: 2 }),
        mockThread('QmHot2', { lastReplyTimestamp: 200, postNumber: 3 }),
        mockThread('QmHot3', { lastReplyTimestamp: 100, postNumber: 4 }),
      ]

      const mockSub = createMockCommunity({
        pageCids: {}, // no active pageCid
        pages: {
          hot: { comments: hotThreads, nextCid: undefined } as Page,
        },
      })
      vi.mocked(instance.getCommunity).mockResolvedValue(mockSub as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)

      const boardManager = await startBoardManager({
        communityPublicKey: 'board.bso',
        pkcRpcUrl: 'ws://localhost:9138',
        boardDir: boardDir,
        perPage: 1,
        pages: 2, // capacity = 2, so 2 threads should get archived
      })

      await vi.waitFor(() => {
        expect(publishedModerations).toHaveLength(2)
      })

      // After sort by lastReplyTimestamp desc: QmHot0(400), QmHot1(300), QmHot2(200), QmHot3(100)
      // Capacity 2 → QmHot2 and QmHot3 get archived
      const archivedCids = publishedModerations.map((m) => m.commentCid)
      expect(archivedCids).toEqual(['QmHot2', 'QmHot3'])
      await boardManager.stop()
    })

    it('paginates hot pages via nextCid when pageCids.active is absent', async () => {
      const { instance, publishedModerations } = createMockPKC()
      // Page 1 (preloaded): newer threads
      const page1Threads = [
        mockThread('QmH1', { lastReplyTimestamp: 500, postNumber: 10 }),
        mockThread('QmH2', { lastReplyTimestamp: 400, postNumber: 9 }),
      ]
      // Page 2 (fetched via nextCid): older threads
      const page2Threads = [
        mockThread('QmH3', { lastReplyTimestamp: 300, postNumber: 8 }),
        mockThread('QmH4', { lastReplyTimestamp: 200, postNumber: 7 }),
      ]

      const getPage = vi.fn().mockResolvedValue({
        comments: page2Threads,
        nextCid: undefined,
      } as Page)

      const mockSub = createMockCommunity({
        pageCids: {}, // no active pageCid
        pages: {
          hot: { comments: page1Threads, nextCid: 'QmHotPage2' } as Page,
        },
        getPage,
      })
      vi.mocked(instance.getCommunity).mockResolvedValue(mockSub as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)

      const boardManager = await startBoardManager({
        communityPublicKey: 'board.bso',
        pkcRpcUrl: 'ws://localhost:9138',
        boardDir: boardDir,
        perPage: 1,
        pages: 1, // capacity = 1, so 3 threads archived
      })

      // All 4 threads collected, sorted by lastReplyTimestamp desc: QmH1(500), QmH2(400), QmH3(300), QmH4(200)
      // Capacity 1 → 3 archived
      await vi.waitFor(() => {
        expect(publishedModerations).toHaveLength(3)
      })

      expect(getPage).toHaveBeenCalledWith({ cid: 'QmHotPage2' })

      const archivedCids = publishedModerations.map((m) => m.commentCid)
      expect(archivedCids).toEqual(['QmH2', 'QmH3', 'QmH4'])
      await boardManager.stop()
    })

    it('refuses to start a board on a community the node does not host', async () => {
      const { instance } = createMockPKC()
      instance.communities = [hostedEntry('other.bso')]

      await expect(startBoardManager({
        communityPublicKey: 'board.bso',
        pkcRpcUrl: 'ws://localhost:9138/secret-auth-key',
        boardDir: boardDir,
      })).rejects.toThrow(
        // Without the RPC URL: its path can hold the auth key
        'Community board.bso is not hosted by the RPC node. The board manager only manages communities of the node it connects to: create or import the community there, or remove the board with "5chan board remove board.bso".'
      )

      expect(instance.getCommunity).not.toHaveBeenCalled()
      expect(instance.destroy).toHaveBeenCalledOnce()
      expect(existsSync(join(boardDir, 'state.json.lock'))).toBe(false)
    })

    it('leaves the roles alone when the signer already has a mod role', async () => {
      const { instance } = createMockPKC()

      const mockSub = createMockCommunity({
        pageCids: {},
        pages: {},
      })
      // Signer already has moderator role
      mockSub.roles = { 'mock-address-123': { role: 'moderator' as const } }
      vi.mocked(instance.getCommunity).mockResolvedValue(mockSub as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)

      const boardManager = await startBoardManager({
        communityPublicKey: 'board.bso',
        pkcRpcUrl: 'ws://localhost:9138',
        boardDir: boardDir,
      })

      // Should not have called edit (role already exists)
      expect(mockSub.edit).not.toHaveBeenCalled()
      await boardManager.stop()
    })

    it('grants its signer the mod role when it has none', async () => {
      const { instance } = createMockPKC()

      const mockSub = createMockCommunity({
        pageCids: {},
        pages: {},
      })
      // Signer has no role
      ;(mockSub as unknown as { roles: Record<string, unknown> }).roles = {}
      vi.mocked(instance.getCommunity).mockResolvedValue(mockSub as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)

      const boardManager = await startBoardManager({
        communityPublicKey: 'board.bso',
        pkcRpcUrl: 'ws://localhost:9138',
        boardDir: boardDir,
      })

      // Should have called edit to auto-grant moderator role
      expect(mockSub.edit).toHaveBeenCalledWith({
        roles: { 'mock-address-123': { role: 'moderator' } },
      })
      await boardManager.stop()
    })

  })

  describe('bump order from the active sort', () => {
    it('keeps the order of an embedded active page instead of re-sorting by lastReplyTimestamp', async () => {
      const { instance, publishedModerations } = createMockPKC()
      // @pkcprotocol/active-page-sort ranks a thread past the bump limit (or saged) below its
      // latest reply: QmSunk has the newest reply but sits last in the published order.
      const activeThreads = [
        mockThread('QmTop', { lastReplyTimestamp: 300 }),
        mockThread('QmSecond', { lastReplyTimestamp: 200 }),
        mockThread('QmSunk', { lastReplyTimestamp: 900, replyCount: 400 }),
      ]
      const mockSub = createMockCommunity({
        pageCids: {},
        pages: { active: { comments: activeThreads, nextCid: undefined } as Page },
      })
      vi.mocked(instance.getCommunity).mockResolvedValue(mockSub as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)

      const boardManager = await startBoardManager({
        communityPublicKey: 'board.bso', pkcRpcUrl: 'ws://localhost:9138', boardDir, perPage: 1, pages: 2, bumpLimit: 300,
      })

      await vi.waitFor(() => {
        expect(publishedModerations).toHaveLength(1)
      })
      await boardManager.stop()

      expect(publishedModerations.map((m) => m.commentCid)).toEqual(['QmSunk'])
    })

    it('follows nextCid from an embedded active page in published order', async () => {
      const { instance, publishedModerations } = createMockPKC()
      const getPage = vi.fn().mockResolvedValue({
        comments: [mockThread('QmPage2', { lastReplyTimestamp: 999 })],
        nextCid: undefined,
      } as Page)
      const mockSub = createMockCommunity({
        pageCids: {},
        pages: { active: { comments: [mockThread('QmPage1', { lastReplyTimestamp: 1 })], nextCid: 'QmActivePage2' } as Page },
        getPage,
      })
      vi.mocked(instance.getCommunity).mockResolvedValue(mockSub as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)

      const boardManager = await startBoardManager({
        communityPublicKey: 'board.bso', pkcRpcUrl: 'ws://localhost:9138', boardDir, perPage: 1, pages: 1,
      })

      await vi.waitFor(() => {
        expect(publishedModerations).toHaveLength(1)
      })
      await boardManager.stop()

      expect(getPage).toHaveBeenCalledWith({ cid: 'QmActivePage2' })
      expect(publishedModerations.map((m) => m.commentCid)).toEqual(['QmPage2'])
    })

    it('reads the active page even when another sort is preloaded first', async () => {
      const { instance, publishedModerations } = createMockPKC()
      const mockSub = createMockCommunity({
        pageCids: {},
        pages: {
          hot: { comments: [mockThread('QmHotOnly', { lastReplyTimestamp: 1 })], nextCid: undefined } as Page,
          active: { comments: [mockThread('QmA'), mockThread('QmB')], nextCid: undefined } as Page,
        },
      })
      vi.mocked(instance.getCommunity).mockResolvedValue(mockSub as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)

      const boardManager = await startBoardManager({
        communityPublicKey: 'board.bso', pkcRpcUrl: 'ws://localhost:9138', boardDir, perPage: 1, pages: 1,
      })

      await vi.waitFor(() => {
        expect(publishedModerations).toHaveLength(1)
      })
      await boardManager.stop()

      expect(publishedModerations.map((m) => m.commentCid)).toEqual(['QmB'])
    })

    it('keeps the order of active pages fetched by CID', async () => {
      const { instance, publishedModerations } = createMockPKC()
      const getPage = vi.fn().mockResolvedValue({
        comments: [mockThread('QmTop', { lastReplyTimestamp: 100 }), mockThread('QmSunk', { lastReplyTimestamp: 900, replyCount: 400 })],
        nextCid: undefined,
      } as Page)
      const mockSub = createMockCommunity({ pageCids: { active: 'QmActive' }, pages: {}, getPage })
      vi.mocked(instance.getCommunity).mockResolvedValue(mockSub as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)

      const boardManager = await startBoardManager({
        communityPublicKey: 'board.bso', pkcRpcUrl: 'ws://localhost:9138', boardDir, perPage: 1, pages: 1, bumpLimit: 300,
      })

      await vi.waitFor(() => {
        expect(publishedModerations).toHaveLength(1)
      })
      await boardManager.stop()

      expect(publishedModerations.map((m) => m.commentCid)).toEqual(['QmSunk'])
    })
  })

  describe('bump limit in the page sort', () => {
    const CHALLENGES = [{ name: 'fail', options: { error: 'no' } }]

    function settingsWithSort(options: Record<string, string>) {
      return {
        fetchThumbnailUrls: true,
        challenges: CHALLENGES,
        pages: {
          posts: [{ name: '@pkcprotocol/active-page-sort', options, preloaded: true }],
          replies: [{ name: 'old', preloaded: true }, { name: 'new' }],
        },
      }
    }

    function startLocalBoard(instance: PKCInstance, settings: unknown, bumpLimit?: number) {
      instance.communities = [hostedEntry('board.bso')]
      const mockSub = Object.assign(
        createMockCommunity({
          pageCids: {},
          // One thread past capacity, so a moderation marks the end of each update pass
          pages: { active: { comments: [mockThread('QmKeep'), mockThread('QmOverflow')], nextCid: undefined } as Page },
        }),
        { settings },
      )
      vi.mocked(instance.getCommunity).mockResolvedValue(mockSub as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)
      const boardManagerPromise = startBoardManager({
        communityPublicKey: 'board.bso', pkcRpcUrl: 'ws://localhost:9138', boardDir, perPage: 1, pages: 1, bumpLimit,
      })
      return { mockSub, boardManagerPromise }
    }

    it('writes the configured bump limit into the sort, keeping the other settings', async () => {
      const { instance, publishedModerations } = createMockPKC()
      const { mockSub, boardManagerPromise } = startLocalBoard(instance, settingsWithSort({ noBumpKeywords: 'sage', bumpLimit: '300' }), 500)
      const boardManager = await boardManagerPromise

      await vi.waitFor(() => {
        expect(mockSub.edit).toHaveBeenCalledOnce()
      })
      await boardManager.stop()

      // Archiving waits for pages sorted with the new limit
      expect(publishedModerations).toHaveLength(0)
      expect(mockSub.edit).toHaveBeenCalledWith({
        settings: {
          fetchThumbnailUrls: true,
          challenges: CHALLENGES,
          pages: {
            posts: [{ name: '@pkcprotocol/active-page-sort', options: { noBumpKeywords: 'sage', bumpLimit: '500' }, preloaded: true }],
            replies: [{ name: 'old', preloaded: true }, { name: 'new' }],
          },
        },
      })
    })

    it('adds the bump limit when the sort has none, using the default of 300', async () => {
      const { instance, publishedModerations } = createMockPKC()
      const { mockSub, boardManagerPromise } = startLocalBoard(instance, settingsWithSort({ noBumpKeywords: 'sage' }))
      const boardManager = await boardManagerPromise

      await vi.waitFor(() => {
        expect(mockSub.edit).toHaveBeenCalledOnce()
      })
      await boardManager.stop()

      expect(publishedModerations).toHaveLength(0)
      const edited = vi.mocked(mockSub.edit).mock.calls[0][0] as { settings: ReturnType<typeof settingsWithSort> }
      expect(edited.settings.pages.posts[0].options).toEqual({ noBumpKeywords: 'sage', bumpLimit: '300' })
    })

    it('does not edit the board when the sort already has the configured limit', async () => {
      const { instance, publishedModerations } = createMockPKC()
      const { mockSub, boardManagerPromise } = startLocalBoard(instance, settingsWithSort({ noBumpKeywords: 'sage', bumpLimit: '300' }), 300)
      const boardManager = await boardManagerPromise

      await vi.waitFor(() => {
        expect(publishedModerations).toHaveLength(1)
      })
      await boardManager.stop()

      expect(mockSub.edit).not.toHaveBeenCalled()
    })

    it('does not edit a board that does not run the sort', async () => {
      const { instance, publishedModerations } = createMockPKC()
      const { mockSub, boardManagerPromise } = startLocalBoard(instance, {
        challenges: CHALLENGES,
        pages: { posts: [{ path: '/somewhere/active-page-sort/dist/index.js', options: { bumpLimit: '300' }, preloaded: true }] },
      }, 500)
      const boardManager = await boardManagerPromise

      await vi.waitFor(() => {
        expect(publishedModerations).toHaveLength(1)
      })
      await boardManager.stop()

      expect(mockSub.edit).not.toHaveBeenCalled()
    })

    it('checks only once per start', async () => {
      const { instance, publishedModerations } = createMockPKC()
      const { mockSub, boardManagerPromise } = startLocalBoard(instance, settingsWithSort({ bumpLimit: '300' }), 500)
      const boardManager = await boardManagerPromise

      await vi.waitFor(() => {
        expect(mockSub.edit).toHaveBeenCalledOnce()
      })
      // A record generated after the edit lets archiving run
      Object.assign(mockSub, { updatedAt: Math.floor(Date.now() / 1000) + 60 })
      mockSub._triggerUpdate()
      await vi.waitFor(() => {
        expect(publishedModerations).toHaveLength(1)
      })
      // The mock keeps the old settings, so a second check would edit again
      mockSub.posts.pages = { active: { comments: [mockThread('QmKeep'), mockThread('QmOverflow2')], nextCid: undefined } as Page }
      mockSub._triggerUpdate()
      await vi.waitFor(() => {
        expect(publishedModerations).toHaveLength(2)
      })
      await boardManager.stop()

      expect(mockSub.edit).toHaveBeenCalledOnce()
    })

    it('waits for a hosted board to load its settings before checking', async () => {
      const { instance, publishedModerations } = createMockPKC()
      const { mockSub, boardManagerPromise } = startLocalBoard(instance, undefined, 500)
      const boardManager = await boardManagerPromise

      await vi.waitFor(() => {
        expect(publishedModerations).toHaveLength(1)
      })
      expect(mockSub.edit).not.toHaveBeenCalled()

      Object.assign(mockSub, { settings: settingsWithSort({ bumpLimit: '300' }) })
      mockSub._triggerUpdate()
      await vi.waitFor(() => {
        expect(mockSub.edit).toHaveBeenCalledOnce()
      })
      await boardManager.stop()
    })

    it('keeps moderating when the edit fails', async () => {
      const { instance, publishedModerations } = createMockPKC()
      const { mockSub, boardManagerPromise } = startLocalBoard(instance, settingsWithSort({ bumpLimit: '300' }), 500)
      vi.mocked(mockSub.edit).mockRejectedValueOnce(new Error('ERR_PAGE_SORT_SETTINGS_VALIDATION_FAILED'))
      const boardManager = await boardManagerPromise

      await vi.waitFor(() => {
        expect(publishedModerations).toHaveLength(1)
      })
      await boardManager.stop()

      expect(mockSub.edit).toHaveBeenCalledOnce()
      expect(publishedModerations[0].commentCid).toBe('QmOverflow')
    })

    it('holds capacity archiving until the board publishes pages sorted with the new limit', async () => {
      const { instance, publishedModerations } = createMockPKC()
      const editedAt = Math.floor(Date.now() / 1000)
      const { mockSub, boardManagerPromise } = startLocalBoard(instance, settingsWithSort({ bumpLimit: '300' }), 500)
      // The record that was current when the manager edited the sort, still ordered by the old limit
      Object.assign(mockSub, { updatedAt: editedAt })
      const boardManager = await boardManagerPromise

      await vi.waitFor(() => {
        expect(mockSub.edit).toHaveBeenCalledOnce()
      })
      // Another update carrying the same, pre-edit record
      mockSub._triggerUpdate()
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(publishedModerations).toHaveLength(0)

      // The next record may come from a publish cycle that was already running at the edit
      Object.assign(mockSub, { updatedAt: editedAt + 1 })
      mockSub._triggerUpdate()
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(publishedModerations).toHaveLength(0)

      // A record generated after the edit
      Object.assign(mockSub, { updatedAt: editedAt + 60 })
      mockSub._triggerUpdate()
      await vi.waitFor(() => {
        expect(publishedModerations).toHaveLength(1)
      })
      await boardManager.stop()

      expect(publishedModerations[0].commentCid).toBe('QmOverflow')
    })

    // pkc-js applies an edit to the board's settings at once but regenerates its pages in a later
    // publish cycle. A manager started in between (another `board edit`, `defaults set`, a daemon
    // restart) finds the limit already set, so only a hold kept from the edit stops it archiving
    // by pages still sorted with the old limit.
    it('keeps holding capacity archiving across a restart before the board publishes the new pages', async () => {
      const editedAt = Math.floor(Date.now() / 1000)
      const first = createMockPKC()
      const { mockSub: firstSub, boardManagerPromise: firstPromise } = startLocalBoard(first.instance, settingsWithSort({ bumpLimit: '300' }), 500)
      Object.assign(firstSub, { updatedAt: editedAt })
      const firstManager = await firstPromise
      await vi.waitFor(() => {
        expect(firstSub.edit).toHaveBeenCalledOnce()
      })
      await firstManager.stop()

      const second = createMockPKC()
      const { mockSub, boardManagerPromise } = startLocalBoard(second.instance, settingsWithSort({ bumpLimit: '500' }), 500)
      // The record current at the edit: settings with the new limit, pages sorted by the old one
      Object.assign(mockSub, { updatedAt: editedAt })
      const boardManager = await boardManagerPromise
      mockSub._triggerUpdate()
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(second.publishedModerations).toHaveLength(0)
      expect(mockSub.edit).not.toHaveBeenCalled()

      // A record generated after the edit
      Object.assign(mockSub, { updatedAt: editedAt + 60 })
      mockSub._triggerUpdate()
      await vi.waitFor(() => {
        expect(second.publishedModerations).toHaveLength(1)
      })
      await boardManager.stop()

      expect(first.publishedModerations).toHaveLength(0)
      expect(second.publishedModerations[0].commentCid).toBe('QmOverflow')
      // Released for good: the next start archives on its first update again
      expect(loadState(join(boardDir, 'state.json')).holdArchivingUntilUpdatedAt).toBeUndefined()
    })

    it('does not hold archiving when the sort already had the configured limit', async () => {
      const { instance, publishedModerations } = createMockPKC()
      const { mockSub, boardManagerPromise } = startLocalBoard(instance, settingsWithSort({ bumpLimit: '500' }), 500)
      Object.assign(mockSub, { updatedAt: 1 })
      const boardManager = await boardManagerPromise

      await vi.waitFor(() => {
        expect(publishedModerations).toHaveLength(1)
      })
      await boardManager.stop()
    })
  })

  describe('update serialization', () => {
    it('serializes concurrent update events', async () => {
      const { instance } = createMockPKC()

      // Use a deferred promise to block getPage so we can control timing
      let resolveGetPage: ((value: Page) => void) | undefined
      const getPageCalls: string[] = []
      const getPage = vi.fn().mockImplementation(({ cid }: { cid: string }) => {
        getPageCalls.push(cid)
        return new Promise<Page>((resolve) => {
          resolveGetPage = resolve
        })
      })

      const threads = [mockThread('Qm1'), mockThread('Qm2'), mockThread('Qm3')]

      const mockSub = createMockCommunity({
        pageCids: { active: 'QmPage1' },
        pages: {},
        getPage,
      })
      vi.mocked(instance.getCommunity).mockResolvedValue(mockSub as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)

      const boardManager = await startBoardManager({
        communityPublicKey: 'board.bso',
        pkcRpcUrl: 'ws://localhost:9138',
        boardDir: boardDir,
        perPage: 15,
        pages: 10,
      })

      // First update is now in progress (blocked on getPage).
      // Wait for the first getPage call to be made.
      await vi.waitFor(() => {
        expect(getPageCalls).toHaveLength(1)
      })

      // Fire two more updates while the first is blocked.
      // Due to serialization, these should coalesce into a single re-run.
      mockSub._triggerUpdate()
      mockSub._triggerUpdate()

      // Resolve the first getPage — first handleUpdate completes
      resolveGetPage!({ comments: threads, nextCid: undefined } as Page)

      // Wait for the coalesced re-run's getPage call
      await vi.waitFor(() => {
        expect(getPageCalls).toHaveLength(2)
      })

      // Resolve the second getPage
      resolveGetPage!({ comments: threads, nextCid: undefined } as Page)

      // Wait for the second run to complete
      await new Promise((r) => setTimeout(r, 50))

      // getPage should have been called exactly 2 times (initial + one coalesced re-run),
      // NOT 3 times (which would indicate no coalescing)
      expect(getPageCalls).toHaveLength(2)

      await boardManager.stop()
    })

    it('does not re-run when no update arrives during handleUpdate', async () => {
      const { instance } = createMockPKC()
      const getPageCalls: string[] = []
      const getPage = vi.fn().mockImplementation(({ cid }: { cid: string }) => {
        getPageCalls.push(cid)
        return Promise.resolve({ comments: [mockThread('Qm1')], nextCid: undefined } as Page)
      })

      const mockSub = createMockCommunity({
        pageCids: { active: 'QmPage1' },
        pages: {},
        getPage,
      })
      vi.mocked(instance.getCommunity).mockResolvedValue(mockSub as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)

      const boardManager = await startBoardManager({
        communityPublicKey: 'board.bso',
        pkcRpcUrl: 'ws://localhost:9138',
        boardDir: boardDir,
        perPage: 15,
        pages: 10,
      })

      // The initial update from community.update() triggers one handleUpdate
      await vi.waitFor(() => {
        expect(getPageCalls).toHaveLength(1)
      })

      // Wait a bit to confirm no additional runs happen
      await new Promise((r) => setTimeout(r, 50))
      expect(getPageCalls).toHaveLength(1)

      await boardManager.stop()
    })
  })

  describe('process lock', () => {
    it('throws when another holder currently owns the lock', async () => {
      const statePath = join(boardDir, 'state.json')
      const lockPath = statePath + '.lock'
      // Stand in for a concurrent live daemon — proper-lockfile rejects the
      // second acquire because the first holder's mtime is being refreshed.
      const release = await lockfile.lock(statePath, {
        lockfilePath: lockPath,
        realpath: false,
        stale: 30_000,
        update: 10_000,
        retries: { retries: 0 },
      })

      const { instance } = createMockPKC()
      const mockSub = createMockCommunity({ pageCids: {}, pages: {} })
      vi.mocked(instance.getCommunity).mockResolvedValue(mockSub as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)

      await expect(startBoardManager({
        communityPublicKey: 'board.bso',
        pkcRpcUrl: 'ws://localhost:9138',
        boardDir: boardDir,
      })).rejects.toThrow(/lock.*board\.bso/i)

      await release()
    })

    it('succeeds when only a legacy PID-format lock file is left over', async () => {
      // Old daemons wrote the lock as a regular file. proper-lockfile uses an
      // mkdir-based directory lock, so acquireLock detects the legacy file and
      // removes it before locking. The leftover file's contents are irrelevant.
      const lockPath = join(boardDir, 'state.json.lock')
      writeFileSync(lockPath, '999999')

      const { instance } = createMockPKC()
      const mockSub = createMockCommunity({ pageCids: {}, pages: {} })
      vi.mocked(instance.getCommunity).mockResolvedValue(mockSub as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)

      const boardManager = await startBoardManager({
        communityPublicKey: 'board.bso',
        pkcRpcUrl: 'ws://localhost:9138',
        boardDir: boardDir,
      })

      expect(existsSync(lockPath)).toBe(true)
      await boardManager.stop()
    })

    it('releases lock on stop()', async () => {
      const { instance } = createMockPKC()
      const mockSub = createMockCommunity({ pageCids: {}, pages: {} })
      vi.mocked(instance.getCommunity).mockResolvedValue(mockSub as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)

      const boardManager = await startBoardManager({
        communityPublicKey: 'board.bso',
        pkcRpcUrl: 'ws://localhost:9138',
        boardDir: boardDir,
      })

      const lockPath = join(boardDir, 'state.json.lock')
      expect(existsSync(lockPath)).toBe(true)

      await boardManager.stop()

      expect(existsSync(lockPath)).toBe(false)
    })

    it('can start again after stop()', async () => {
      const { instance } = createMockPKC()
      const mockSub = createMockCommunity({ pageCids: {}, pages: {} })
      vi.mocked(instance.getCommunity).mockResolvedValue(mockSub as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)

      const lockPath = join(boardDir, 'state.json.lock')

      const boardManager1 = await startBoardManager({
        communityPublicKey: 'board.bso',
        pkcRpcUrl: 'ws://localhost:9138',
        boardDir: boardDir,
      })
      expect(existsSync(lockPath)).toBe(true)
      await boardManager1.stop()
      expect(existsSync(lockPath)).toBe(false)

      // Re-mock PKC for second call since mock is consumed
      const { instance: instance2 } = createMockPKC()
      const mockSub2 = createMockCommunity({ pageCids: {}, pages: {} })
      vi.mocked(instance2.getCommunity).mockResolvedValue(mockSub2 as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)

      const boardManager2 = await startBoardManager({
        communityPublicKey: 'board.bso',
        pkcRpcUrl: 'ws://localhost:9138',
        boardDir: boardDir,
      })
      expect(existsSync(lockPath)).toBe(true)
      await boardManager2.stop()
      expect(existsSync(lockPath)).toBe(false)
    })

    // Reproduces the prod restart loop on new-plebbit (May 2026): bitsocial_cli_5chan_board
    // container crash-looped for 3 days because each restart kept the same hostname AND the
    // node entrypoint kept landing on the same PID, so isPidAlive(storedPid) returned true
    // (it was checking the daemon's own freshly-started PID). The daemon should treat a lock
    // from a prior crash as stale: we just started, so the lock can't actually be ours.
    it('treats lock from prior crash as stale when stored PID equals own PID (docker-restart scenario)', async () => {
      const lockPath = join(boardDir, 'state.json.lock')
      writeFileSync(lockPath, `${process.pid}\n${hostname()}`)

      const { instance } = createMockPKC()
      const mockSub = createMockCommunity({ pageCids: {}, pages: {} })
      vi.mocked(instance.getCommunity).mockResolvedValue(mockSub as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)

      const boardManager = await startBoardManager({
        communityPublicKey: 'board.bso',
        pkcRpcUrl: 'ws://localhost:9138',
        boardDir: boardDir,
      })
      expect(existsSync(lockPath)).toBe(true)
      await boardManager.stop()
    })
  })

  // `5chan board remove` deletes boards/<address>/ while the daemon still runs that board's
  // manager; the next config reload stops it. A state write after the removal must not bring
  // the directory back: without its config.json, every later loadConfig() throws on it.
  describe('board directory removed while running', () => {
    it.each([false, true])('preserves the re-added board during teardown (replacement lock: %s)', async (relocked) => {
      const { instance } = createMockPKC()
      const mockSub = createMockCommunity({ pageCids: {}, pages: {} })
      vi.mocked(instance.getCommunity).mockResolvedValue(mockSub as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)
      const statePath = join(boardDir, 'state.json')
      const nextState: BoardManagerState = { signers: {}, archivedThreads: {}, holdArchivingUntilUpdatedAt: 12345 }
      const manager = await startBoardManager({ communityPublicKey: 'board.bso', pkcRpcUrl: 'ws://localhost:9138', boardDir })
      mockSub.stop.mockImplementationOnce(async () => {
        const lockPath = statePath + '.lock'
        const mtime = statSync(lockPath).mtime
        rmSync(boardDir, { recursive: true })
        mkdirSync(boardDir)
        saveState(statePath, nextState)
        if (relocked) {
          mkdirSync(lockPath)
          // Both owners can land in the same filesystem timestamp tick.
          utimesSync(lockPath, mtime, mtime)
          expect(statSync(lockPath).mtime.getTime()).toBe(mtime.getTime())
        }
      })
      await manager.stop()
      expect(loadState(statePath)).toEqual(nextState)
      expect(existsSync(statePath + '.lock')).toBe(relocked)
    })

    it('does not recreate the board directory when stopped after it was removed', async () => {
      const { instance } = createMockPKC()
      const mockSub = createMockCommunity({ pageCids: {}, pages: {} })
      vi.mocked(instance.getCommunity).mockResolvedValue(mockSub as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)
      writeFileSync(join(boardDir, 'config.json'), JSON.stringify({ publicKey: 'board.bso' }))

      const boardManager = await startBoardManager({
        communityPublicKey: 'board.bso',
        pkcRpcUrl: 'ws://localhost:9138',
        boardDir,
      })
      rmSync(boardDir, { recursive: true })

      await boardManager.stop()

      expect(existsSync(boardDir)).toBe(false)
      expect(loadConfig(dir).boards).toEqual([])
      // The rest of the teardown still ran
      expect(mockSub.stop).toHaveBeenCalledOnce()
      expect(instance.destroy).toHaveBeenCalledOnce()
    })

    it('does not recreate the board directory when a moderation lands after it was removed', async () => {
      const { instance, publishStarts, publishedModerations } = createMockPKC(300)
      const mockSub = createMockCommunity({
        pageCids: {},
        pages: { active: { comments: [mockThread('QmKeep'), mockThread('QmOverflow')], nextCid: undefined } as Page },
      })
      vi.mocked(instance.getCommunity).mockResolvedValue(mockSub as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)

      const boardManager = await startBoardManager({
        communityPublicKey: 'board.bso',
        pkcRpcUrl: 'ws://localhost:9138',
        boardDir,
        perPage: 1,
        pages: 1,
        purgeSweepIntervalMs: 0,
      })
      await vi.waitFor(() => {
        expect(publishStarts).toHaveLength(1)
      })
      rmSync(boardDir, { recursive: true })

      await vi.waitFor(() => {
        expect(publishedModerations).toHaveLength(1)
      })
      await boardManager.stop()

      expect(existsSync(boardDir)).toBe(false)
    })

    it('still reports a final save that failed for another reason, after releasing the lock and the RPC client', async () => {
      const { instance } = createMockPKC()
      const mockSub = createMockCommunity({ pageCids: {}, pages: {} })
      vi.mocked(instance.getCommunity).mockResolvedValue(mockSub as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)
      const onRpcDisconnect = vi.fn()
      const statePath = join(boardDir, 'state.json')

      const boardManager = await startBoardManager({
        communityPublicKey: 'board.bso',
        pkcRpcUrl: 'ws://localhost:9138',
        boardDir,
        onRpcDisconnect,
      })
      // The board directory is still there, but a directory in the way of state.json makes the
      // save fail with EISDIR instead of ENOENT
      rmSync(statePath)
      mkdirSync(join(statePath, 'blocker'), { recursive: true })

      await expect(boardManager.stop()).rejects.toMatchObject({ code: 'EISDIR' })

      expect(existsSync(`${statePath}.lock`)).toBe(false)
      expect(mockSub.stop).toHaveBeenCalledOnce()
      expect(instance.destroy).toHaveBeenCalledOnce()
      expect(onRpcDisconnect).not.toHaveBeenCalled()
    })
  })

  describe('moderations the board rejects', () => {
    it.each(['expired', 'deleted'])('does not restore a rejected archive when its later %s purge is rejected', async (kind) => {
      const { instance, publishedModerations } = createMockPKC()
      const thread = mockThread('QmOverflow')
      const mockSub = createMockCommunity({
        pages: { active: { comments: [mockThread('QmKeep'), thread], nextCid: undefined } as Page },
      })
      vi.mocked(instance.getCommunity).mockResolvedValue(mockSub as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)
      const statePath = join(boardDir, 'state.json')
      const manager = await startBoardManager({
        communityPublicKey: 'board.bso', pkcRpcUrl: 'ws://localhost:9138', boardDir,
        perPage: 1, pages: 1, purgeSweepIntervalMs: 0, archivePurgeSeconds: 60,
      })
      const clock = vi.spyOn(Date, 'now')
      try {
        await vi.waitFor(() => expect(loadState(statePath).archivedThreads.QmOverflow).toBeDefined())
        if (kind === 'expired') clock.mockReturnValue(Date.now() + 120_000)
        else Object.assign(thread, { deleted: true })
        mockSub._triggerUpdate()
        await vi.waitFor(() => expect(publishedModerations).toHaveLength(2))
        expect(publishedModerations[1]?.commentModeration.purged).toBe(true)
        rejectModeration(instance, 0, 'archive denied')
        rejectModeration(instance, 1, 'purge denied')
        expect(loadState(statePath).archivedThreads.QmOverflow).toBeUndefined()
        Object.assign(thread, { deleted: false })
        mockSub._triggerUpdate()
        await vi.waitFor(() => expect(publishedModerations).toHaveLength(3))
        expect(publishedModerations[2]?.commentModeration.archived).toBe(true)
      } finally {
        clock.mockRestore()
        await manager.stop()
      }
    })

    it('forgets an archive the board rejected and archives the thread again on the next update', async () => {
      const { instance, publishedModerations } = createMockPKC()
      const mockSub = createMockCommunity({
        pageCids: {},
        pages: { active: { comments: [mockThread('QmKeep'), mockThread('QmOverflow')], nextCid: undefined } as Page },
      })
      vi.mocked(instance.getCommunity).mockResolvedValue(mockSub as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)
      const statePath = join(boardDir, 'state.json')

      const boardManager = await startBoardManager({
        communityPublicKey: 'board.bso',
        pkcRpcUrl: 'ws://localhost:9138',
        boardDir,
        perPage: 1,
        pages: 1,
        purgeSweepIntervalMs: 0,
      })
      await vi.waitFor(() => {
        expect(loadState(statePath).archivedThreads['QmOverflow']).toBeDefined()
      })

      // e.g. the signer lost its moderator role after the startup check
      rejectModeration(instance, 0, 'not a moderator')
      expect(loadState(statePath).archivedThreads['QmOverflow']).toBeUndefined()

      // The board still lists the thread unarchived, so it is archived again instead of being
      // left open past capacity and purged later as if it had spent its time in the archive
      mockSub._triggerUpdate()
      await vi.waitFor(() => {
        expect(publishedModerations).toHaveLength(2)
      })
      await boardManager.stop()

      expect(publishedModerations.map((m) => [m.commentCid, m.commentModeration.archived])).toEqual([
        ['QmOverflow', true],
        ['QmOverflow', true],
      ])
      expect(loadState(statePath).archivedThreads['QmOverflow']).toBeDefined()
    })

    it('does not record an archive the board rejected before publish() returned', async () => {
      const { instance, publishedModerations } = createMockPKC()
      vi.mocked(instance.createCommentModeration).mockImplementationOnce((opts) => {
        const mod = Object.assign(new EventEmitter(), opts, {
          publish: vi.fn().mockImplementation(async () => {
            publishedModerations.push(opts as unknown as MockModerationRecord)
            mod.emit('challengeverification', { challengeSuccess: false, reason: 'not a moderator' })
          }),
        })
        return mod as unknown as ReturnType<PKCInstance['createCommentModeration']>
      })
      const mockSub = createMockCommunity({
        pageCids: {},
        pages: { active: { comments: [mockThread('QmKeep'), mockThread('QmOverflow')], nextCid: undefined } as Page },
      })
      vi.mocked(instance.getCommunity).mockResolvedValue(mockSub as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)

      const boardManager = await startBoardManager({
        communityPublicKey: 'board.bso',
        pkcRpcUrl: 'ws://localhost:9138',
        boardDir,
        perPage: 1,
        pages: 1,
        purgeSweepIntervalMs: 0,
      })
      await vi.waitFor(() => {
        expect(publishedModerations).toHaveLength(1)
      })
      await boardManager.stop()

      expect(loadState(join(boardDir, 'state.json')).archivedThreads).toEqual({})
    })
  })

  describe('deleted comment purging', () => {
    it('purges a deleted top-level thread', async () => {
      const { instance, publishedModerations } = createMockPKC()
      const threads = [
        mockThread('QmNormal', { deleted: false }),
        mockThread('QmDeleted', { deleted: true }),
      ]
      const getPage = vi.fn().mockResolvedValue({
        comments: threads,
        nextCid: undefined,
      } as Page)

      const mockSub = createMockCommunity({
        pageCids: { active: 'QmPage1' },
        pages: {},
        getPage,
      })
      vi.mocked(instance.getCommunity).mockResolvedValue(mockSub as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)

      const boardManager = await startBoardManager({
        communityPublicKey: 'board.bso',
        pkcRpcUrl: 'ws://localhost:9138',
        boardDir: boardDir,
        perPage: 15,
        pages: 10,
      })

      await vi.waitFor(() => {
        const purges = publishedModerations.filter((m) => m.commentModeration.purged === true)
        expect(purges).toHaveLength(1)
      })

      const purges = publishedModerations.filter((m) => m.commentModeration.purged === true)
      expect(purges[0].commentCid).toBe('QmDeleted')
      expect(purges[0].communityPublicKey).toBe('board.bso')
      expect(purges[0].signer).toBeDefined()
      expect(purges[0].commentModeration).toEqual({ purged: true, reason: '5chan board manager: content purged — author-deleted' })

      // Verify createCommentModeration was called with correct purge args
      expect(instance.createCommentModeration).toHaveBeenCalledWith(
        expect.objectContaining({
          commentCid: 'QmDeleted',
          commentModeration: { purged: true, reason: '5chan board manager: content purged — author-deleted' },
          communityPublicKey: 'board.bso',
        })
      )
      await boardManager.stop()
    })

    it('purges a deleted reply in preloaded replies.pages', async () => {
      const { instance, publishedModerations } = createMockPKC()
      const threads = [
        mockThread('QmThread1', {
          replies: {
            pages: {
              newFlat: {
                comments: [
                  mockThread('QmReply1', { deleted: false }),
                  mockThread('QmReply2', { deleted: true }),
                ],
                nextCid: undefined,
              },
            },
            pageCids: {},
          },
        }),
      ]
      const getPage = vi.fn().mockResolvedValue({
        comments: threads,
        nextCid: undefined,
      } as Page)

      const mockSub = createMockCommunity({
        pageCids: { active: 'QmPage1' },
        pages: {},
        getPage,
      })
      vi.mocked(instance.getCommunity).mockResolvedValue(mockSub as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)

      const boardManager = await startBoardManager({
        communityPublicKey: 'board.bso',
        pkcRpcUrl: 'ws://localhost:9138',
        boardDir: boardDir,
        perPage: 15,
        pages: 10,
      })

      await vi.waitFor(() => {
        const purges = publishedModerations.filter((m) => m.commentModeration.purged === true)
        expect(purges).toHaveLength(1)
      })

      const purges = publishedModerations.filter((m) => m.commentModeration.purged === true)
      expect(purges[0].commentCid).toBe('QmReply2')
      expect(purges[0].communityPublicKey).toBe('board.bso')
      expect(purges[0].signer).toBeDefined()
      expect(purges[0].commentModeration).toEqual({ purged: true, reason: '5chan board manager: content purged — author-deleted' })
      await boardManager.stop()
    })

    it('cleans up archivedThreads when deleted thread is purged', async () => {
      const { instance, publishedModerations } = createMockPKC()
      const threads = [
        mockThread('QmArchived', { deleted: true }),
      ]
      const getPage = vi.fn().mockResolvedValue({
        comments: threads,
        nextCid: undefined,
      } as Page)

      const mockSub = createMockCommunity({
        pageCids: { active: 'QmPage1' },
        pages: {},
        getPage,
      })
      vi.mocked(instance.getCommunity).mockResolvedValue(mockSub as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)

      // Pre-seed state with thread in archivedThreads (recent timestamp to avoid archive-purge)
      const statePath = join(boardDir, 'state.json')
      saveState(statePath, {
        signers: {},
        archivedThreads: { 'QmArchived': { archivedTimestamp: Math.floor(Date.now() / 1000) } },
      })

      const boardManager = await startBoardManager({
        communityPublicKey: 'board.bso',
        pkcRpcUrl: 'ws://localhost:9138',
        boardDir: boardDir,
        perPage: 15,
        pages: 10,
      })

      await vi.waitFor(() => {
        const purges = publishedModerations.filter((m) => m.commentModeration.purged === true)
        expect(purges).toHaveLength(1)
      })

      const loaded = loadState(statePath)
      expect(loaded.archivedThreads['QmArchived']).toBeUndefined()
      await boardManager.stop()
    })

    it('does not track an archived thread again when its purge is rejected because it was already purged', async () => {
      const { instance, publishedModerations } = createMockPKC()
      const getPage = vi.fn().mockResolvedValue({
        comments: [mockThread('QmArchived', { deleted: true })],
        nextCid: undefined,
      } as Page)
      const mockSub = createMockCommunity({ pageCids: { active: 'QmPage1' }, pages: {}, getPage })
      vi.mocked(instance.getCommunity).mockResolvedValue(mockSub as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)
      const statePath = join(boardDir, 'state.json')
      saveState(statePath, {
        signers: {},
        archivedThreads: { 'QmArchived': { archivedTimestamp: Math.floor(Date.now() / 1000) } },
      })

      const boardManager = await startBoardManager({
        communityPublicKey: 'board.bso',
        pkcRpcUrl: 'ws://localhost:9138',
        boardDir: boardDir,
        purgeSweepIntervalMs: 0,
      })
      await vi.waitFor(() => {
        expect(publishedModerations).toHaveLength(1)
      })

      // Tracked again, its retention would run out and purge it, be rejected the same way and
      // track it again, on every sweep for good
      rejectModeration(instance, 0, NO_COMMENT_TO_MODERATE)
      await boardManager.stop()

      expect(loadState(statePath).archivedThreads['QmArchived']).toBeUndefined()
    })

    it('purges deleted pinned threads', async () => {
      const { instance, publishedModerations } = createMockPKC()
      const threads = [
        mockThread('QmPinned', { pinned: true, deleted: true }),
        mockThread('QmNormal', { deleted: false }),
      ]
      const getPage = vi.fn().mockResolvedValue({
        comments: threads,
        nextCid: undefined,
      } as Page)

      const mockSub = createMockCommunity({
        pageCids: { active: 'QmPage1' },
        pages: {},
        getPage,
      })
      vi.mocked(instance.getCommunity).mockResolvedValue(mockSub as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)

      const boardManager = await startBoardManager({
        communityPublicKey: 'board.bso',
        pkcRpcUrl: 'ws://localhost:9138',
        boardDir: boardDir,
        perPage: 15,
        pages: 10,
      })

      await vi.waitFor(() => {
        const purges = publishedModerations.filter((m) => m.commentModeration.purged === true)
        expect(purges).toHaveLength(1)
      })

      const purges = publishedModerations.filter((m) => m.commentModeration.purged === true)
      expect(purges[0].commentCid).toBe('QmPinned')
      await boardManager.stop()
    })

  })

  describe('moderation reasons', () => {
    it('uses default moderation reasons when not configured', async () => {
      const { instance, publishedModerations } = createMockPKC()
      const threads = Array.from({ length: 5 }, (_, i) => mockThread(`QmR${i}`))
      const getPage = vi.fn().mockResolvedValue({
        comments: threads,
        nextCid: undefined,
      } as Page)

      const mockSub = createMockCommunity({
        pageCids: { active: 'QmPage1' },
        pages: {},
        getPage,
      })
      vi.mocked(instance.getCommunity).mockResolvedValue(mockSub as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)

      const boardManager = await startBoardManager({
        communityPublicKey: 'board.bso',
        pkcRpcUrl: 'ws://localhost:9138',
        boardDir: boardDir,
        perPage: 2,
        pages: 1, // capacity = 2, so 3 archived
      })

      await vi.waitFor(() => {
        expect(publishedModerations).toHaveLength(3)
      })

      for (const mod of publishedModerations) {
        expect(mod.commentModeration.reason).toBe('5chan board manager: thread archived — exceeded board capacity')
      }
      await boardManager.stop()
    })

    it('uses custom moderation reasons from options (partial override)', async () => {
      const { instance, publishedModerations } = createMockPKC()
      const threads = Array.from({ length: 4 }, (_, i) => mockThread(`QmC${i}`))
      const getPage = vi.fn().mockResolvedValue({
        comments: threads,
        nextCid: undefined,
      } as Page)

      const mockSub = createMockCommunity({
        pageCids: { active: 'QmPage1' },
        pages: {},
        getPage,
      })
      vi.mocked(instance.getCommunity).mockResolvedValue(mockSub as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)

      const boardManager = await startBoardManager({
        communityPublicKey: 'board.bso',
        pkcRpcUrl: 'ws://localhost:9138',
        boardDir: boardDir,
        perPage: 1,
        pages: 1, // capacity = 1, so 3 archived
        moderationReasons: {
          archiveCapacity: 'Custom capacity reason',
        },
      })

      await vi.waitFor(() => {
        expect(publishedModerations).toHaveLength(3)
      })

      for (const mod of publishedModerations) {
        expect(mod.commentModeration.reason).toBe('Custom capacity reason')
      }
      await boardManager.stop()
    })

    it('does not archive a thread at the bump limit', async () => {
      const { instance, publishedModerations } = createMockPKC()
      const threads = [mockThread('QmBump', { replyCount: 300 }), mockThread('QmOverflow')]
      const getPage = vi.fn().mockResolvedValue({ comments: threads, nextCid: undefined } as Page)

      const mockSub = createMockCommunity({ pageCids: { active: 'QmPage1' }, pages: {}, getPage })
      vi.mocked(instance.getCommunity).mockResolvedValue(mockSub as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)

      const boardManager = await startBoardManager({
        communityPublicKey: 'board.bso',
        pkcRpcUrl: 'ws://localhost:9138',
        boardDir: boardDir,
        perPage: 1,
        pages: 1,
        bumpLimit: 300,
        // Deprecated and ignored: kept in old configs, never used for a moderation
        moderationReasons: { archiveBumpLimit: 'old bump-limit archive reason' },
      })

      await vi.waitFor(() => {
        expect(publishedModerations).toHaveLength(1)
      })
      await boardManager.stop()

      // Only the thread past capacity is archived; the one at the bump limit stays open
      expect(publishedModerations.map((m) => [m.commentCid, m.commentModeration])).toEqual([
        ['QmOverflow', { archived: true, reason: '5chan board manager: thread archived — exceeded board capacity' }],
      ])
    })

    it('passes purge reason for archived thread purge', async () => {
      const { instance, publishedModerations } = createMockPKC()
      const threads = [mockThread('QmKeep')]
      const getPage = vi.fn().mockResolvedValue({
        comments: threads,
        nextCid: undefined,
      } as Page)

      const mockSub = createMockCommunity({
        pageCids: { active: 'QmPage1' },
        pages: {},
        getPage,
      })
      vi.mocked(instance.getCommunity).mockResolvedValue(mockSub as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)

      // Pre-seed state with an old archived thread
      const statePath = join(boardDir, 'state.json')
      saveState(statePath, {
        signers: {},
        archivedThreads: { 'QmOldArchived': { archivedTimestamp: 0 } },
      })

      const boardManager = await startBoardManager({
        communityPublicKey: 'board.bso',
        pkcRpcUrl: 'ws://localhost:9138',
        boardDir: boardDir,
        perPage: 15,
        pages: 10,
        archivePurgeSeconds: 1,
      })

      await vi.waitFor(() => {
        const purges = publishedModerations.filter((m) => m.commentModeration.purged === true)
        expect(purges).toHaveLength(1)
      })

      const purges = publishedModerations.filter((m) => m.commentModeration.purged === true)
      expect(purges[0].commentModeration).toEqual({
        purged: true,
        reason: '5chan board manager: thread purged — archive retention expired',
      })
      await boardManager.stop()
    })

    it('passes purge reason for author-deleted comment', async () => {
      const { instance, publishedModerations } = createMockPKC()
      const threads = [
        mockThread('QmDel', { deleted: true }),
      ]
      const getPage = vi.fn().mockResolvedValue({
        comments: threads,
        nextCid: undefined,
      } as Page)

      const mockSub = createMockCommunity({
        pageCids: { active: 'QmPage1' },
        pages: {},
        getPage,
      })
      vi.mocked(instance.getCommunity).mockResolvedValue(mockSub as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)

      const boardManager = await startBoardManager({
        communityPublicKey: 'board.bso',
        pkcRpcUrl: 'ws://localhost:9138',
        boardDir: boardDir,
        perPage: 15,
        pages: 10,
      })

      await vi.waitFor(() => {
        const purges = publishedModerations.filter((m) => m.commentModeration.purged === true)
        expect(purges).toHaveLength(1)
      })

      const purges = publishedModerations.filter((m) => m.commentModeration.purged === true)
      expect(purges[0].commentModeration).toEqual({
        purged: true,
        reason: '5chan board manager: content purged — author-deleted',
      })
      await boardManager.stop()
    })
  })

  describe('boards without an archive', () => {
    type MockCommunity = ReturnType<typeof createMockCommunity>

    function withNoArchive(community: MockCommunity) {
      return Object.assign(community, { features: { noArchive: true } })
    }

    async function startNoArchiveBoard(instance: PKCInstance, getPage: NonNullable<Parameters<typeof createMockCommunity>[0]['getPage']>, options: { perPage: number; pages: number; bumpLimit?: number }) {
      const mockSub = withNoArchive(createMockCommunity({ pageCids: { active: 'QmPage1' }, pages: {}, getPage }))
      vi.mocked(instance.getCommunity).mockResolvedValue(mockSub as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)
      const boardManager = await startBoardManager({
        communityPublicKey: 'board.bso',
        pkcRpcUrl: 'ws://localhost:9138',
        boardDir,
        ...options,
      })
      return { boardManager, mockSub }
    }

    it('purges threads past capacity instead of archiving them', async () => {
      const { instance, publishedModerations } = createMockPKC()
      const threads = Array.from({ length: 4 }, (_, i) => mockThread(`QmN${i}`))
      const getPage = vi.fn().mockResolvedValue({ comments: threads, nextCid: undefined } as Page)

      const { boardManager } = await startNoArchiveBoard(instance, getPage, { perPage: 2, pages: 1 })

      await vi.waitFor(() => {
        expect(publishedModerations).toHaveLength(2)
      })
      await boardManager.stop()

      expect(publishedModerations.map((m) => m.commentCid)).toEqual(['QmN2', 'QmN3'])
      for (const mod of publishedModerations) {
        expect(mod.commentModeration).toEqual({
          purged: true,
          reason: '5chan board manager: thread purged — exceeded board capacity',
        })
      }
      expect(loadState(join(boardDir, 'state.json')).archivedThreads).toEqual({})
    })

    it('does not lock threads at the bump limit', async () => {
      const { instance, publishedModerations } = createMockPKC()
      const threads = [
        mockThread('QmBumped', { replyCount: 300 }),
        mockThread('QmActive', { replyCount: 10 }),
        mockThread('QmOverflow'),
      ]
      const getPage = vi.fn().mockResolvedValue({ comments: threads, nextCid: undefined } as Page)

      const { boardManager } = await startNoArchiveBoard(instance, getPage, { perPage: 2, pages: 1, bumpLimit: 300 })

      await vi.waitFor(() => {
        expect(publishedModerations).toHaveLength(1)
      })
      await boardManager.stop()

      expect(publishedModerations.map((m) => [m.commentCid, m.commentModeration])).toEqual([
        ['QmOverflow', { purged: true, reason: '5chan board manager: thread purged — exceeded board capacity' }],
      ])
    })

    it('does not republish a purge before the board reflects it', async () => {
      const { instance, publishedModerations } = createMockPKC()
      const threads = [mockThread('QmKeep'), mockThread('QmOverflow')]
      const getPage = vi.fn().mockResolvedValue({ comments: threads, nextCid: undefined } as Page)

      const { boardManager, mockSub } = await startNoArchiveBoard(instance, getPage, { perPage: 1, pages: 1 })

      await vi.waitFor(() => {
        expect(publishedModerations).toHaveLength(1)
      })
      mockSub._triggerUpdate()
      await vi.waitFor(() => {
        expect(getPage).toHaveBeenCalledTimes(2)
      })
      await boardManager.stop()

      expect(publishedModerations.map((m) => [m.commentCid, m.commentModeration.purged ?? false])).toEqual([
        ['QmOverflow', true],
      ])
    })

    it('purges a thread again on the next update when the board rejected its purge', async () => {
      const { instance, publishedModerations } = createMockPKC()
      const threads = [mockThread('QmKeep'), mockThread('QmOverflow')]
      const getPage = vi.fn().mockResolvedValue({ comments: threads, nextCid: undefined } as Page)

      const { boardManager, mockSub } = await startNoArchiveBoard(instance, getPage, { perPage: 1, pages: 1 })

      await vi.waitFor(() => {
        expect(publishedModerations).toHaveLength(1)
      })
      rejectModeration(instance, 0, 'not a moderator')
      mockSub._triggerUpdate()
      await vi.waitFor(() => {
        expect(publishedModerations).toHaveLength(2)
      })
      await boardManager.stop()

      expect(publishedModerations.map((m) => [m.commentCid, m.commentModeration.purged ?? false])).toEqual([
        ['QmOverflow', true],
        ['QmOverflow', true],
      ])
    })

    it('purges a thread past the bump limit once it sinks past capacity', async () => {
      const { instance, publishedModerations } = createMockPKC()
      // The sort ranks the thread past the bump limit below a newer thread, so it sinks
      const getPage = vi.fn()
        .mockResolvedValueOnce({ comments: [mockThread('QmBumped', { replyCount: 300 })], nextCid: undefined } as Page)
        .mockResolvedValue({ comments: [mockThread('QmNew'), mockThread('QmBumped', { replyCount: 301 })], nextCid: undefined } as Page)

      const { boardManager, mockSub } = await startNoArchiveBoard(instance, getPage, { perPage: 1, pages: 1, bumpLimit: 300 })

      await vi.waitFor(() => {
        expect(getPage).toHaveBeenCalledTimes(1)
      })
      expect(publishedModerations).toHaveLength(0)
      mockSub._triggerUpdate()
      await vi.waitFor(() => {
        expect(publishedModerations).toHaveLength(1)
      })
      await boardManager.stop()

      expect(publishedModerations[0]).toMatchObject({ commentCid: 'QmBumped', commentModeration: { purged: true } })
    })

    it('purges threads archived earlier once they are past capacity', async () => {
      const { instance, publishedModerations } = createMockPKC()
      const threads = [
        mockThread('QmKeep'),
        mockThread('QmArchivedOnBoard', { archived: true }),
        mockThread('QmArchivedByManager', { archived: true }),
        mockThread('QmArchivedByHand', { archived: true }),
      ]
      const getPage = vi.fn().mockResolvedValue({ comments: threads, nextCid: undefined } as Page)
      const archivedTimestamp = Math.floor(Date.now() / 1000)
      saveState(join(boardDir, 'state.json'), {
        signers: {},
        archivedThreads: { QmArchivedOnBoard: { archivedTimestamp }, QmArchivedByManager: { archivedTimestamp } },
      })

      const { boardManager } = await startNoArchiveBoard(instance, getPage, { perPage: 2, pages: 1 })

      await vi.waitFor(() => {
        expect(publishedModerations).toHaveLength(2)
      })
      await boardManager.stop()

      expect(publishedModerations.map((m) => [m.commentCid, m.commentModeration.purged])).toEqual([
        ['QmArchivedByManager', true],
        ['QmArchivedByHand', true],
      ])
      // Still on the board, so it keeps its retention window
      expect(Object.keys(loadState(join(boardDir, 'state.json')).archivedThreads)).toEqual(['QmArchivedOnBoard'])
    })

    it('never purges pinned threads past capacity', async () => {
      const { instance, publishedModerations } = createMockPKC()
      const threads = [mockThread('QmA'), mockThread('QmPinned', { pinned: true }), mockThread('QmB')]
      const getPage = vi.fn().mockResolvedValue({ comments: threads, nextCid: undefined } as Page)

      const { boardManager } = await startNoArchiveBoard(instance, getPage, { perPage: 1, pages: 1 })

      await vi.waitFor(() => {
        expect(publishedModerations).toHaveLength(1)
      })
      await boardManager.stop()

      expect(publishedModerations[0]).toMatchObject({ commentCid: 'QmB', commentModeration: { purged: true } })
    })

    it('follows features.noArchive as it changes between updates', async () => {
      const { instance, publishedModerations } = createMockPKC()
      const getPage = vi.fn()
        .mockResolvedValueOnce({ comments: [mockThread('QmA'), mockThread('QmFirst')], nextCid: undefined } as Page)
        .mockResolvedValueOnce({ comments: [mockThread('QmA'), mockThread('QmSecond')], nextCid: undefined } as Page)
        .mockResolvedValue({ comments: [mockThread('QmA'), mockThread('QmThird')], nextCid: undefined } as Page)
      const mockSub = createMockCommunity({ pageCids: { active: 'QmPage1' }, pages: {}, getPage }) as ReturnType<typeof createMockCommunity> & { features?: { noArchive?: boolean } }
      vi.mocked(instance.getCommunity).mockResolvedValue(mockSub as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)

      const boardManager = await startBoardManager({ communityPublicKey: 'board.bso', pkcRpcUrl: 'ws://localhost:9138', boardDir, perPage: 1, pages: 1 })
      await vi.waitFor(() => {
        expect(publishedModerations).toHaveLength(1)
      })

      mockSub.features = { noArchive: true }
      mockSub._triggerUpdate()
      await vi.waitFor(() => {
        expect(publishedModerations).toHaveLength(2)
      })

      mockSub.features = {}
      mockSub._triggerUpdate()
      await vi.waitFor(() => {
        expect(publishedModerations).toHaveLength(3)
      })
      await boardManager.stop()

      expect(publishedModerations.map((m) => [m.commentCid, m.commentModeration.archived ?? false, m.commentModeration.purged ?? false])).toEqual([
        ['QmFirst', true, false],
        ['QmSecond', false, true],
        ['QmThird', true, false],
      ])
    })

    it('uses a custom reason for capacity purges', async () => {
      const { instance, publishedModerations } = createMockPKC()
      const threads = [mockThread('QmBumped', { replyCount: 300 }), mockThread('QmOverflow')]
      const getPage = vi.fn().mockResolvedValue({ comments: threads, nextCid: undefined } as Page)
      const mockSub = withNoArchive(createMockCommunity({ pageCids: { active: 'QmPage1' }, pages: {}, getPage }))
      vi.mocked(instance.getCommunity).mockResolvedValue(mockSub as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)

      const boardManager = await startBoardManager({
        communityPublicKey: 'board.bso',
        pkcRpcUrl: 'ws://localhost:9138',
        boardDir,
        perPage: 1,
        pages: 1,
        moderationReasons: { purgeCapacity: 'Custom purge', lockBumpLimit: 'Custom lock' },
      })

      await vi.waitFor(() => {
        expect(publishedModerations).toHaveLength(1)
      })
      await boardManager.stop()

      expect(publishedModerations.map((m) => [m.commentCid, m.commentModeration.reason])).toEqual([['QmOverflow', 'Custom purge']])
    })
  })

  describe('community rename', () => {
    // A board is stored under its community's public key, so a rename (a board that gets a name
    // through bitsocial-cli) must leave its directory, its state and its lock where they are.
    const KEY = '12D3KooWHash123'
    const unnamed = { publicKey: KEY, address: KEY, started: true }
    const named = (name: string) => ({ name, publicKey: KEY, address: name, started: true })

    function communityWithThreads(threads: ThreadComment[], address: string) {
      return createMockCommunity({
        pageCids: { active: 'QmPage1' },
        pages: {},
        getPage: vi.fn().mockImplementation(async () => ({ comments: [...threads], nextCid: undefined }) as Page),
      }, address)
    }

    async function startKeyedBoard(options: Partial<BoardManagerOptions> = {}) {
      const keyBoardDir = join(dir, 'boards', KEY)
      mkdirSync(keyBoardDir, { recursive: true })

      const mock = createMockPKC()
      mock.instance.communities = [unnamed]
      const threads = [mockThread('QmAddr0'), mockThread('QmAddr1')]
      const mockSub = communityWithThreads(threads, KEY)
      vi.mocked(mock.instance.getCommunity).mockResolvedValue(mockSub as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)

      // capacity 1: every thread but the first is archived
      const boardManager = await startBoardManager({
        communityPublicKey: KEY,
        pkcRpcUrl: 'ws://localhost:9138',
        boardDir: keyBoardDir,
        perPage: 1,
        pages: 1,
        ...options,
      })
      await vi.waitFor(() => {
        expect(mock.publishedModerations).toHaveLength(1)
      })
      return { ...mock, boardManager, mockSub, keyBoardDir, threads }
    }

    it('loads the community by its public key and addresses moderations to the key', async () => {
      const { boardManager, instance, publishedModerations } = await startKeyedBoard()

      expect(instance.getCommunity).toHaveBeenCalledWith({ publicKey: KEY })
      expect(publishedModerations[0].communityPublicKey).toBe(KEY)
      expect(publishedModerations[0]).not.toHaveProperty('communityAddress')

      await boardManager.stop()
    })

    it('keeps the board directory, state and lock in place when the community is renamed', async () => {
      const { boardManager, setHostedCommunities, keyBoardDir } = await startKeyedBoard()
      const boardsBefore = readdirSync(join(dir, 'boards'))
      const stateBefore = readFileSync(join(keyBoardDir, 'state.json'), 'utf-8')

      setHostedCommunities([named('random.bso')])
      await new Promise((r) => setTimeout(r, 100))

      expect(readdirSync(join(dir, 'boards'))).toEqual(boardsBefore)
      expect(existsSync(join(keyBoardDir, 'state.json.lock'))).toBe(true)
      expect(readFileSync(join(keyBoardDir, 'state.json'), 'utf-8')).toBe(stateBefore)

      await boardManager.stop()
      expect(Object.keys(loadState(join(keyBoardDir, 'state.json')).signers)).toEqual([KEY])
    })

    // pkc-js ties a loaded community to the name it had and refuses later records that claim
    // another one, so the instance loaded before a rename emits no more updates. Without
    // loading the community again the board manager would stay up and moderate nothing.
    it('loads the community again after a rename and moderates on its updates', async () => {
      const { boardManager, instance, setHostedCommunities, mockSub, publishedModerations, threads } = await startKeyedBoard()

      const renamedThreads = [mockThread('QmAddrNew'), ...threads]
      const renamedSub = communityWithThreads(renamedThreads, 'random.bso')
      vi.mocked(instance.getCommunity).mockResolvedValue(renamedSub as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)
      setHostedCommunities([named('random.bso')])

      await vi.waitFor(() => {
        expect(publishedModerations).toHaveLength(2)
      })
      expect(instance.getCommunity).toHaveBeenCalledTimes(2)
      expect(instance.getCommunity).toHaveBeenLastCalledWith({ publicKey: KEY })
      expect(mockSub.stop).toHaveBeenCalledOnce()
      expect(mockSub.removeListener).toHaveBeenCalledWith('update', expect.any(Function))
      expect(publishedModerations[1]).toMatchObject({ commentCid: 'QmAddr0', communityPublicKey: KEY })
      // One signer for the board's whole life: it is the one holding the moderator role
      expect(vi.mocked(instance.createSigner).mock.calls.filter((call) => call.length === 0)).toHaveLength(1)

      // The instance from before the rename is no longer listened to
      threads.unshift(mockThread('QmIgnored'))
      mockSub._triggerUpdate()
      await new Promise((r) => setTimeout(r, 100))
      expect(publishedModerations).toHaveLength(2)

      await boardManager.stop()
      expect(renamedSub.stop).toHaveBeenCalledOnce()
    })

    describe('what the log says about a rename', () => {
      const debugModule = getPkcLoggerDebugModule()
      let originalDebugLog: typeof debugModule.log
      let lines: string[]

      beforeEach(() => {
        Logger.enable('bitsocial:5chan-board-manager*')
        originalDebugLog = debugModule.log
        lines = []
        debugModule.log = (...args: unknown[]) => { lines.push(args.map(String).join(' ')) }
      })

      afterEach(() => {
        debugModule.log = originalDebugLog
        Logger.disable()
      })

      const indexOfLine = (text: string) => lines.findIndex((line) => line.includes(text))

      it('logs the rename, that the community is loaded again, and that moderation continues', async () => {
        const { boardManager, instance, setHostedCommunities } = await startKeyedBoard()
        const renamedSub = communityWithThreads([], 'random.bso')
        vi.mocked(instance.getCommunity).mockResolvedValue(renamedSub as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)

        setHostedCommunities([named('random.bso')])
        await vi.waitFor(() => {
          expect(indexOfLine('moderation continues')).toBeGreaterThan(-1)
        })
        await boardManager.stop()

        const renamed = indexOfLine(`community ${KEY} is now addressed as random.bso (was ${KEY})`)
        const loading = indexOfLine(`loading community ${KEY} again as random.bso: the one loaded before the rename receives no more updates`)
        const loaded = indexOfLine(`community ${KEY} loaded again as random.bso, moderation continues`)
        expect(renamed).toBeGreaterThan(-1)
        expect(loading).toBeGreaterThan(renamed)
        expect(loaded).toBeGreaterThan(loading)
      })

      it('logs an error saying it will try again when the community cannot be loaded again', async () => {
        const { boardManager, instance, setHostedCommunities } = await startKeyedBoard()
        vi.mocked(instance.getCommunity).mockRejectedValue(new Error('community unavailable'))

        setHostedCommunities([named('random.bso')])
        await vi.waitFor(() => {
          expect(indexOfLine('failed to follow the rename')).toBeGreaterThan(-1)
        })
        await boardManager.stop()

        expect(lines[indexOfLine('failed to follow the rename')]).toContain(
          `failed to follow the rename of ${KEY} to random.bso, it is not moderated until this works, trying again in 30s: Error: community unavailable`,
        )
        expect(indexOfLine('moderation continues')).toBe(-1)
      })
    })

    it('tries again until the renamed community loads, then moderates it', async () => {
      const { boardManager, instance, setHostedCommunities, publishedModerations } = await startKeyedBoard({ renameRetryIntervalMs: 20 })
      const renamedSub = communityWithThreads([mockThread('QmNew0'), mockThread('QmNew1')], 'random.bso')
      vi.mocked(instance.getCommunity)
        .mockRejectedValueOnce(new Error('community unavailable'))
        .mockRejectedValueOnce(new Error('community unavailable'))
        .mockResolvedValue(renamedSub as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)

      setHostedCommunities([named('random.bso')])

      await vi.waitFor(() => {
        expect(publishedModerations.map((m) => m.commentCid)).toContain('QmNew1')
      })
      // the start, two failed reloads and the one that worked
      expect(instance.getCommunity).toHaveBeenCalledTimes(4)
      await boardManager.stop()
    })

    it('does not reload a second time when a later rename loaded after an earlier one failed', async () => {
      const { boardManager, instance, setHostedCommunities } = await startKeyedBoard({ renameRetryIntervalMs: 50 })
      const renamedSub = communityWithThreads([], 'second.bso')
      vi.mocked(instance.getCommunity)
        .mockRejectedValueOnce(new Error('community unavailable'))
        .mockResolvedValue(renamedSub as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)

      // The second rename arrives while the reload for the first is still pending
      setHostedCommunities([named('first.bso')])
      setHostedCommunities([named('second.bso')])
      await vi.waitFor(() => {
        expect(instance.getCommunity).toHaveBeenCalledTimes(3)
      })
      await new Promise((r) => setTimeout(r, 200))

      // the start, the failed reload and the one that worked: no retry of the failed one
      expect(instance.getCommunity).toHaveBeenCalledTimes(3)
      expect(renamedSub.stop).not.toHaveBeenCalled()
      await boardManager.stop()
    })

    it('follows a rename that happened while the board was starting', async () => {
      const keyBoardDir = join(dir, 'boards', KEY)
      mkdirSync(keyBoardDir, { recursive: true })
      const mock = createMockPKC()
      mock.instance.communities = [unnamed]
      const loadedBeforeRename = communityWithThreads([], KEY)
      const loadedAfterRename = communityWithThreads([], 'random.bso')
      vi.mocked(mock.instance.getCommunity)
        .mockImplementationOnce(async () => {
          // Renamed before the board manager listens for renames: no event will tell it
          mock.instance.communities = [named('random.bso')]
          return loadedBeforeRename as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>
        })
        .mockResolvedValue(loadedAfterRename as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)

      const boardManager = await startBoardManager({ communityPublicKey: KEY, pkcRpcUrl: 'ws://localhost:9138', boardDir: keyBoardDir })
      await vi.waitFor(() => {
        expect(mock.instance.getCommunity).toHaveBeenCalledTimes(2)
        expect(loadedAfterRename.update).toHaveBeenCalled()
      })
      expect(loadedBeforeRename.stop).toHaveBeenCalled()
      await boardManager.stop()
    })

    it('stops trying to load a renamed community once stopped', async () => {
      const { boardManager, instance, setHostedCommunities } = await startKeyedBoard({ renameRetryIntervalMs: 20 })
      vi.mocked(instance.getCommunity).mockRejectedValue(new Error('community unavailable'))

      setHostedCommunities([named('random.bso')])
      await vi.waitFor(() => {
        expect(vi.mocked(instance.getCommunity).mock.calls.length).toBeGreaterThanOrEqual(2)
      })
      await boardManager.stop()
      const callsAtStop = vi.mocked(instance.getCommunity).mock.calls.length
      await new Promise((r) => setTimeout(r, 100))

      expect(instance.getCommunity).toHaveBeenCalledTimes(callsAtStop)
    })

    it('does not load the community again when other communities change', async () => {
      const { boardManager, instance, setHostedCommunities } = await startKeyedBoard()

      setHostedCommunities([unnamed, { name: 'other.bso', publicKey: '12D3KooWOther', address: 'other.bso', started: true }])
      await new Promise((r) => setTimeout(r, 100))

      expect(instance.getCommunity).toHaveBeenCalledTimes(1)
      await boardManager.stop()
    })

    it('stops watching for renames when stopped', async () => {
      const { boardManager, instance, setHostedCommunities, communitiesChangeListenerCount } = await startKeyedBoard()
      expect(communitiesChangeListenerCount()).toBe(1)

      await boardManager.stop()

      expect(communitiesChangeListenerCount()).toBe(0)
      setHostedCommunities([named('random.bso')])
      await new Promise((r) => setTimeout(r, 50))
      expect(instance.getCommunity).toHaveBeenCalledTimes(1)
    })
  })

  describe('per-community state isolation', () => {
    it('two board managers for different communities use separate state files', async () => {
      const board1Dir = join(dir, 'boards', 'board1.bso')
      const board2Dir = join(dir, 'boards', 'board2.bso')
      mkdirSync(board1Dir, { recursive: true })
      mkdirSync(board2Dir, { recursive: true })

      // First board manager for board1.bso
      const { instance: instance1 } = createMockPKC()
      const mockSub1 = createMockCommunity({
        pageCids: { active: 'QmPage1' },
        pages: {},
        getPage: vi.fn().mockResolvedValue({
          comments: [mockThread('QmBoard1Thread')],
          nextCid: undefined,
        } as Page),
      }, 'board1.bso')
      vi.mocked(instance1.getCommunity).mockResolvedValue(mockSub1 as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)

      const boardManager1 = await startBoardManager({
        communityPublicKey: 'board1.bso',
        pkcRpcUrl: 'ws://localhost:9138',
        boardDir: board1Dir,
        perPage: 15,
        pages: 10,
      })

      // Second board manager for board2.bso
      const { instance: instance2 } = createMockPKC()
      const mockSub2 = createMockCommunity({
        pageCids: { active: 'QmPage2' },
        pages: {},
        getPage: vi.fn().mockResolvedValue({
          comments: [mockThread('QmBoard2Thread')],
          nextCid: undefined,
        } as Page),
      }, 'board2.bso')
      vi.mocked(instance2.getCommunity).mockResolvedValue(mockSub2 as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)

      const boardManager2 = await startBoardManager({
        communityPublicKey: 'board2.bso',
        pkcRpcUrl: 'ws://localhost:9138',
        boardDir: board2Dir,
        perPage: 15,
        pages: 10,
      })

      // Wait for both board managers to process
      await vi.waitFor(() => {
        expect(existsSync(join(board1Dir, 'state.json'))).toBe(true)
        expect(existsSync(join(board2Dir, 'state.json'))).toBe(true)
      })

      // Verify each state file has its own signer and they don't clobber each other
      const state1 = loadState(join(board1Dir, 'state.json'))
      const state2 = loadState(join(board2Dir, 'state.json'))

      expect(state1.signers['board1.bso']).toBeDefined()
      expect(state2.signers['board2.bso']).toBeDefined()

      // Each file only has its own community's signer
      expect(state1.signers['board2.bso']).toBeUndefined()
      expect(state2.signers['board1.bso']).toBeUndefined()

      await boardManager1.stop()
      await boardManager2.stop()
    })
  })

  describe('log tags', () => {
    // Each line about a board carries the board's identifiers as pkc-logger tags, under the
    // keys pkc-js uses for its own lines, so one search of the log finds a board or a comment.
    const KEY = '12D3KooWTagKey'
    const named = (name: string) => ({ name, publicKey: KEY, address: name, started: true })
    let entries: LogEntry[]
    let stopListening: () => void

    beforeEach(() => {
      Logger.enable('bitsocial:5chan-board-manager*')
      entries = []
      stopListening = daemonLogger.addListener((entry) => { entries.push(entry) })
    })

    afterEach(() => {
      stopListening()
      Logger.disable()
    })

    const entryWith = (text: string) => {
      const entry = entries.find((candidate) => candidate.msg.includes(text))
      if (!entry) throw new Error(`no log line containing "${text}" in:\n${entries.map((e) => e.msg).join('\n')}`)
      return entry
    }

    function threadsWithDeletedReply() {
      return [
        mockThread('QmNewest'),
        mockThread('QmOverCapacity', {
          replies: {
            pages: { newFlat: { comments: [mockThread('QmDeletedReply', { deleted: true })], nextCid: undefined } },
            pageCids: {},
          },
        }),
      ]
    }

    async function startTaggedBoard(hosted: PKCInstance['communities'], communityProps: { address?: string; name?: string } = {}) {
      const mock = createMockPKC()
      mock.instance.communities = hosted
      const threads = threadsWithDeletedReply()
      const mockSub = createMockCommunity({
        pageCids: { active: 'QmPage1' },
        pages: {},
        getPage: vi.fn().mockImplementation(async () => ({ comments: [...threads], nextCid: undefined }) as Page),
      }, communityProps.address ?? hosted[0]?.address ?? KEY)
      Object.assign(mockSub, { name: communityProps.name })
      vi.mocked(mock.instance.getCommunity).mockResolvedValue(mockSub as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)

      // capacity 1: QmOverCapacity is archived, its deleted reply is purged
      const boardManager = await startBoardManager({
        communityPublicKey: KEY,
        pkcRpcUrl: 'ws://localhost:9138',
        boardDir,
        perPage: 1,
        pages: 1,
      })
      await vi.waitFor(() => {
        expect(mock.publishedModerations).toHaveLength(2)
      })
      return { ...mock, boardManager, mockSub, threads }
    }

    it('tags every line with the public key, and with the name once the RPC node has been reached', async () => {
      const { boardManager } = await startTaggedBoard([named('tagged.bso')])
      await boardManager.stop()

      // Logged before the connection: the name is not known yet
      expect(entryWith('starting board manager for').tags).toEqual({ publicKey: KEY })
      expect(entryWith('board manager running for').tags).toEqual({ publicKey: KEY, name: 'tagged.bso' })
      expect(entryWith('board manager stopped for').tags).toEqual({ publicKey: KEY, name: 'tagged.bso' })
      expect(boardManager.name).toBe('tagged.bso')
      for (const entry of entries) {
        expect(entry.tags.publicKey, entry.msg).toBe(KEY)
        expect(entry.namespace).toBe('bitsocial:5chan-board-manager:archiver')
      }
    })

    it('adds cid to a line about a comment, and parentCid when it is a reply', async () => {
      const { boardManager } = await startTaggedBoard([named('tagged.bso')])
      await boardManager.stop()

      expect(entryWith('archiving thread QmOverCapacity').tags).toEqual({
        publicKey: KEY, name: 'tagged.bso', cid: 'QmOverCapacity',
      })
      expect(entryWith('purging author-deleted comment QmDeletedReply').tags).toEqual({
        publicKey: KEY, name: 'tagged.bso', cid: 'QmDeletedReply', parentCid: 'QmOverCapacity',
      })
    })

    it('tags the line of a failed moderation with the comment it was for', async () => {
      const mock = createMockPKC()
      mock.instance.communities = [named('tagged.bso')]
      vi.mocked(mock.instance.createCommentModeration).mockRejectedValue(new Error('publish refused'))
      const threads = threadsWithDeletedReply()
      const mockSub = createMockCommunity({
        pageCids: { active: 'QmPage1' },
        pages: {},
        getPage: vi.fn().mockResolvedValue({ comments: threads, nextCid: undefined } as Page),
      }, 'tagged.bso')
      vi.mocked(mock.instance.getCommunity).mockResolvedValue(mockSub as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)

      const boardManager = await startBoardManager({ communityPublicKey: KEY, pkcRpcUrl: 'ws://localhost:9138', boardDir, perPage: 1, pages: 1 })
      await vi.waitFor(() => {
        expect(entries.some((entry) => entry.msg.includes('failed to purge deleted reply'))).toBe(true)
      })
      await boardManager.stop()

      expect(entryWith('failed to archive thread QmOverCapacity')).toMatchObject({
        level: 'error', tags: { publicKey: KEY, name: 'tagged.bso', cid: 'QmOverCapacity' },
      })
      expect(entryWith('failed to purge deleted reply QmDeletedReply').tags).toEqual({
        publicKey: KEY, name: 'tagged.bso', cid: 'QmDeletedReply', parentCid: 'QmOverCapacity',
      })
    })

    it('has no name tag for a community without a name', async () => {
      const { boardManager } = await startTaggedBoard([{ publicKey: KEY, address: KEY, started: true }])
      await boardManager.stop()

      expect(entries.length).toBeGreaterThan(3)
      for (const entry of entries) {
        expect(entry.tags, entry.msg).not.toHaveProperty('name')
        expect(Object.values(entry.tags)).not.toContain('')
      }
      expect(boardManager.name).toBeUndefined()
    })

    it('tags a start failure with the public key only when the RPC node is unreachable', async () => {
      vi.mocked(connectToPkcRpc).mockRejectedValueOnce(new Error('RPC unavailable'))

      await expect(startBoardManager({ communityPublicKey: KEY, pkcRpcUrl: 'ws://localhost:9138', boardDir }))
        .rejects.toThrow('RPC unavailable')

      expect(entries.map((entry) => entry.tags)).toEqual([{ publicKey: KEY }])
    })

    it('follows a rename: later lines carry the new name', async () => {
      const { boardManager, instance, setHostedCommunities, threads, publishedModerations } = await startTaggedBoard([named('tagged.bso')])

      const renamedSub = createMockCommunity({
        pageCids: { active: 'QmPage1' },
        pages: {},
        getPage: vi.fn().mockResolvedValue({ comments: [mockThread('QmAfterRename'), mockThread('QmNewest'), ...threads.slice(1)], nextCid: undefined } as Page),
      }, 'renamed.bso')
      vi.mocked(instance.getCommunity).mockResolvedValue(renamedSub as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)
      setHostedCommunities([named('renamed.bso')])
      await vi.waitFor(() => {
        expect(publishedModerations.some((mod) => mod.commentCid === 'QmNewest')).toBe(true)
      })
      await boardManager.stop()

      expect(entryWith('archiving thread QmOverCapacity').tags.name).toBe('tagged.bso')
      expect(entryWith('archiving thread QmNewest').tags).toEqual({ publicKey: KEY, name: 'renamed.bso', cid: 'QmNewest' })
      expect(entryWith('board manager stopped for').tags).toEqual({ publicKey: KEY, name: 'renamed.bso' })
      expect(boardManager.name).toBe('renamed.bso')
    })

    it('drops the name tag when a community loses its name', async () => {
      const { boardManager, setHostedCommunities } = await startTaggedBoard([named('tagged.bso')])

      setHostedCommunities([{ publicKey: KEY, address: KEY, started: true }])
      await new Promise((r) => setTimeout(r, 50))
      await boardManager.stop()

      expect(entryWith('board manager stopped for').tags).toEqual({ publicKey: KEY })
    })
  })

  describe('heartbeat', () => {
    const debugModule = getPkcLoggerDebugModule()
    let originalDebugLog: typeof debugModule.log
    let debugLogSpy: ReturnType<typeof vi.fn<(...args: unknown[]) => void>>

    beforeEach(() => {
      Logger.enable('bitsocial:5chan-board-manager*')
      originalDebugLog = debugModule.log
      debugLogSpy = vi.fn<(...args: unknown[]) => void>()
      debugModule.log = debugLogSpy
    })

    afterEach(() => {
      debugModule.log = originalDebugLog
      Logger.disable()
    })

    // pkc-logger hands `debug` a format string and its arguments ("[%s] %s", tags, message for a
    // tagged line), so the message is not in a fixed position: match on the line as printed.
    function printedLines(): string[] {
      return debugLogSpy.mock.calls.map((call) => formatWithOptions({ colors: false }, ...(call as [unknown, ...unknown[]])))
    }

    function heartbeatLogs(): string[] {
      return printedLines().filter((line) => line.includes('heartbeat — last update'))
    }

    function staleLogs(): string[] {
      return printedLines().filter((line) => line.includes('no update events for'))
    }

    it('touches the heartbeat file and logs a heartbeat line on each tick', async () => {
      const { instance } = createMockPKC()
      const mockSub = createMockCommunity({ pageCids: {}, pages: {}, getPage: vi.fn() })
      vi.mocked(instance.getCommunity).mockResolvedValue(mockSub as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)

      const heartbeatPath = join(dir, 'heartbeat')

      const boardManager = await startBoardManager({
        communityPublicKey: 'board.bso',
        pkcRpcUrl: 'ws://localhost:9138',
        boardDir,
        heartbeatPath,
        heartbeatIntervalMs: 30,
        heartbeatStaleUpdateMs: 60_000,
      })

      await vi.waitFor(() => {
        expect(existsSync(heartbeatPath)).toBe(true)
      })

      await vi.waitFor(() => {
        expect(heartbeatLogs().length).toBeGreaterThanOrEqual(1)
      })

      await boardManager.stop()
    })

    it('does not start a heartbeat interval when heartbeatPath is undefined', async () => {
      const { instance } = createMockPKC()
      const mockSub = createMockCommunity({ pageCids: {}, pages: {}, getPage: vi.fn() })
      vi.mocked(instance.getCommunity).mockResolvedValue(mockSub as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)

      const boardManager = await startBoardManager({
        communityPublicKey: 'board.bso',
        pkcRpcUrl: 'ws://localhost:9138',
        boardDir,
        heartbeatIntervalMs: 30,
      })

      await new Promise((r) => setTimeout(r, 100))

      expect(heartbeatLogs()).toHaveLength(0)

      await boardManager.stop()
    })

    it('logs a stale-update warning each tick when no update events arrive', async () => {
      const { instance } = createMockPKC()
      const mockSub = createMockCommunity({ pageCids: {}, pages: {}, getPage: vi.fn() })
      vi.mocked(instance.getCommunity).mockResolvedValue(mockSub as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)

      const heartbeatPath = join(dir, 'heartbeat')

      const boardManager = await startBoardManager({
        communityPublicKey: 'board.bso',
        pkcRpcUrl: 'ws://localhost:9138',
        boardDir,
        heartbeatPath,
        heartbeatIntervalMs: 20,
        heartbeatStaleUpdateMs: 1,
      })

      try {
        await vi.waitFor(
          () => {
            expect(staleLogs().length).toBeGreaterThanOrEqual(2)
          },
          { timeout: 1000 },
        )
      } finally {
        await boardManager.stop()
      }
    })

    it('does not log a stale-update warning while updates keep arriving', async () => {
      const { instance } = createMockPKC()
      const mockSub = createMockCommunity({ pageCids: {}, pages: {}, getPage: vi.fn() })
      vi.mocked(instance.getCommunity).mockResolvedValue(mockSub as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)

      const heartbeatPath = join(dir, 'heartbeat')

      const boardManager = await startBoardManager({
        communityPublicKey: 'board.bso',
        pkcRpcUrl: 'ws://localhost:9138',
        boardDir,
        heartbeatPath,
        heartbeatIntervalMs: 20,
        heartbeatStaleUpdateMs: 50,
      })

      // Refresher fires updates every 10ms — well within the 50ms staleness window,
      // so each heartbeat tick should see a fresh lastUpdateAt and not warn.
      const refresher = setInterval(() => {
        mockSub._triggerUpdate()
      }, 10)

      try {
        await new Promise((r) => setTimeout(r, 200))
        expect(staleLogs()).toHaveLength(0)
      } finally {
        clearInterval(refresher)
        await boardManager.stop()
      }
    })

    it('clears the heartbeat interval on stop()', async () => {
      const { instance } = createMockPKC()
      const mockSub = createMockCommunity({ pageCids: {}, pages: {}, getPage: vi.fn() })
      vi.mocked(instance.getCommunity).mockResolvedValue(mockSub as unknown as Awaited<ReturnType<PKCInstance['getCommunity']>>)

      const heartbeatPath = join(dir, 'heartbeat')

      const boardManager = await startBoardManager({
        communityPublicKey: 'board.bso',
        pkcRpcUrl: 'ws://localhost:9138',
        boardDir,
        heartbeatPath,
        heartbeatIntervalMs: 20,
        heartbeatStaleUpdateMs: 60_000,
      })

      await vi.waitFor(() => {
        expect(heartbeatLogs().length).toBeGreaterThanOrEqual(1)
      })

      await boardManager.stop()

      const ticksBeforeWait = heartbeatLogs().length
      await new Promise((r) => setTimeout(r, 80))
      const ticksAfterWait = heartbeatLogs().length

      expect(ticksAfterWait).toBe(ticksBeforeWait)
    })
  })
})
