import { asRpcError } from './rpc-error.js'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import chokidar, { type FSWatcher } from 'chokidar'
import { daemonLogger } from './daemon-logger.js'
import { startBoardManager } from './board-manager.js'
import { loadConfig, globalConfigPath } from './config-manager.js'
import { resolveBoardManagerOptions } from './multi-config.js'
import type { BoardManagerResult, InvalidBoardConfig, MultiBoardConfig } from './types.js'

const log = daemonLogger.child({ namespace: 'bitsocial:5chan-board-manager' })

/**
 * A board whose manager failed to start is retried by the reconcile loop, first after this
 * delay, doubling after each failed retry up to START_RETRY_MAX_MS. The cause is often fixed
 * outside the config (a board is imported on the RPC node, a stale state lock
 * expires), so nothing else would ever start the board again before a daemon restart.
 */
const START_RETRY_BASE_MS = 30_000
const START_RETRY_MAX_MS = 10 * 60_000

export interface BoardManagers {
  readonly boardManagers: ReadonlyMap<string, BoardManagerResult>
  readonly errors: ReadonlyMap<string, Error>
  stop(): Promise<void>
}

/**
 * Runtime-only options forwarded to every board manager.
 * Distinct from board config — these come from CLI flags / runtime context, not from config files.
 */
export interface BoardManagersRuntimeOptions {
  /** Shared heartbeat file path. Each board's heartbeat tick touches it. */
  heartbeatPath?: string
  onRpcDisconnect?: () => void
}

/**
 * Start board managers that watch the config directory for changes.
 * Watches both boards/ directory and global.json for hot-reload.
 * On config change, diffs the old and new config, stops removed board managers,
 * and starts added board managers. Boards that failed to start are retried with backoff.
 */
export async function startBoardManagers(
  configDir: string,
  initialConfig: MultiBoardConfig,
  runtimeOptions: BoardManagersRuntimeOptions = {},
): Promise<BoardManagers> {
  const boardManagers = new Map<string, BoardManagerResult>()
  const errors = new Map<string, Error>()
  /** Boards in `errors`, with how many starts failed in a row and when to try again. */
  const startRetries = new Map<string, { failures: number; retryAt: number }>()
  let currentConfig = initialConfig
  let reloading: Promise<void> | undefined
  let reloadPending = false
  let stopped = false

  // A reload and shutdown can encounter the same child before either has
  // finished draining it. Only one caller may tear down its RPC and lock.
  const stopping = new WeakMap<BoardManagerResult, Promise<void>>()
  function stopOnce(manager: BoardManagerResult): Promise<void> {
    let task = stopping.get(manager)
    if (!task) {
      task = Promise.resolve().then(() => manager.stop())
      stopping.set(manager, task)
    }
    return task
  }

  function recordStartFailure(publicKey: string, err: unknown): void {
    const error = asRpcError(err)
    const failures = (startRetries.get(publicKey)?.failures ?? 0) + 1
    const retryDelayMs = Math.min(START_RETRY_BASE_MS * 2 ** (failures - 1), START_RETRY_MAX_MS)
    startRetries.set(publicKey, { failures, retryAt: Date.now() + retryDelayMs })
    boardLog(publicKey).error(`failed to start board manager for ${publicKey}: ${error.message} (retrying in ${retryDelayMs / 1000}s)`)
    errors.set(publicKey, error)
  }

  function forgetStartFailure(publicKey: string): void {
    errors.delete(publicKey)
    startRetries.delete(publicKey)
  }

  // The supervisor's lines about a board carry the tags the board's own lines do, so a search
  // for a board's public key also shows why it was stopped or failed to start. The supervisor
  // has no RPC connection: it learns a board's name from its running manager, and keeps the
  // last one for lines logged while the board is down.
  const knownNames = new Map<string, string>()
  function boardLog(publicKey: string) {
    // The remembered name is only for a board that is down: a running board without a name
    // has lost it, and its lines must not keep the old one.
    const manager = boardManagers.get(publicKey)
    const name = manager ? manager.name : knownNames.get(publicKey)
    if (manager) {
      if (name) knownNames.set(publicKey, name)
      else knownNames.delete(publicKey)
    }
    return log.child({ tags: { publicKey, name } })
  }

  // A board directory that fails to load is reported once per distinct problem, not on every
  // reconcile. It is keyed by directory name in `errors`, beside the boards that failed to start.
  /** Running boards whose config was unreadable while the global settings changed. */
  const missedGlobalChange = new Set<string>()
  const reportedInvalid = new Map<string, string>()
  function reportInvalidBoards(invalidBoards: InvalidBoardConfig[] = []): void {
    const current = new Set(invalidBoards.map((entry) => entry.dirName))
    for (const dirName of [...reportedInvalid.keys()]) {
      if (current.has(dirName)) continue
      reportedInvalid.delete(dirName)
      if (!boardManagers.has(dirName)) errors.delete(dirName)
    }
    for (const { dirName, error } of invalidBoards) {
      if (reportedInvalid.get(dirName) === error.message) continue
      reportedInvalid.set(dirName, error.message)
      log.error(`cannot load board directory ${dirName}: ${error.message}`)
      if (!boardManagers.has(dirName)) errors.set(dirName, error)
    }
  }
  reportInvalidBoards(initialConfig.invalidBoards)

  // Start initial board managers sequentially
  for (const board of initialConfig.boards) {
    const options = resolveBoardManagerOptions(board, initialConfig, configDir)
    try {
      boardLog(board.publicKey)(`starting board manager for ${board.publicKey}`)
      const result = await startBoardManager({ ...options, ...runtimeOptions })
      boardManagers.set(board.publicKey, result)
    } catch (err) {
      recordStartFailure(board.publicKey, err)
    }
  }

  if (boardManagers.size === 0 && errors.size > 0) {
    throw new AggregateError(
      [...errors.values()],
      `All ${errors.size} board(s) failed to start`,
    )
  }

  function handleConfigChange(): void {
    if (stopped) return
    if (reloading) {
      // A reload is already running — remember that another change arrived so
      // it gets picked up right after, instead of being dropped until the next
      // unrelated fs event.
      reloadPending = true
      return
    }
    reloading = (async () => {
      try {
        do {
          reloadPending = false
          await reloadOnce()
        } while (reloadPending && !stopped)
      } catch (error) {
        log.error(`failed to reconcile config: ${error}`)
      } finally {
        reloading = undefined
      }
    })()
  }

  async function reloadOnce(): Promise<void> {
    let newConfig: MultiBoardConfig
    try {
      newConfig = loadConfig(configDir)
    } catch (err) {
      log.error(`failed to reload config: ${(err as Error).message}`)
      return
    }

    reportInvalidBoards(newConfig.invalidBoards)
    // A running board whose config has become unreadable (a hand edit gone wrong) keeps running on
    // the config it started with, and stays in the stored config under it. Otherwise fixing the
    // file would look like a new board and start a second manager beside the one still holding
    // the lock, and deleting the directory would never stop it.
    const unreadable = new Set((newConfig.invalidBoards ?? []).map((entry) => entry.dirName))
    // Only a board that is running: one that failed to start has nothing to keep, and carrying
    // it over would make its repaired config look unchanged, so it would never be started.
    const keptRunning = currentConfig.boards.filter((board) => unreadable.has(board.publicKey) && boardManagers.has(board.publicKey))
    if (keptRunning.length > 0) {
      newConfig = { ...newConfig, boards: [...newConfig.boards, ...keptRunning] }
    }
    const { added, removed, changed, globalChanged } = diffConfigsWithGlobal(currentConfig, newConfig, keptRunning, missedGlobalChange)
    // A remove/add between watcher events can have identical config but a
    // different state file. Drop the old signer and load the replacement.
    for (const board of newConfig.boards) {
      if (unreadable.has(board.publicKey) || changed.some((entry) => entry.publicKey === board.publicKey)) continue
      if (boardManagers.get(board.publicKey)?.ownsState?.() === false) changed.push(board)
    }
    // A board kept running through a change of the global settings still runs on the old ones
    if (globalChanged) for (const board of keptRunning) missedGlobalChange.add(board.publicKey)
    for (const publicKey of [...removed, ...changed.map((board) => board.publicKey)]) missedGlobalChange.delete(publicKey)

    if (added.length === 0 && removed.length === 0 && changed.length === 0) {
      currentConfig = newConfig
      await retryFailedBoards(newConfig)
      return
    }

    // Stop removed board managers
    for (const publicKey of removed) {
      const manager = boardManagers.get(publicKey)
      if (manager) {
        try {
          boardLog(publicKey)(`stopping board manager for removed board ${publicKey}`)
          await stopOnce(manager)
        } catch (err) {
          boardLog(publicKey).error(`failed to stop board manager for ${publicKey}: ${asRpcError(err).message}`)
        }
        boardManagers.delete(publicKey)
      }
      // A directory that does not load keeps the error reported for it above
      if (!unreadable.has(publicKey)) errors.delete(publicKey)
      startRetries.delete(publicKey)
      knownNames.delete(publicKey)
    }

    // Restart changed board managers
    for (const board of changed) {
      const manager = boardManagers.get(board.publicKey)
      if (manager) {
        try {
          boardLog(board.publicKey)(`stopping board manager for changed board ${board.publicKey}`)
          await stopOnce(manager)
        } catch (err) {
          boardLog(board.publicKey).error(`failed to stop board manager for ${board.publicKey}: ${asRpcError(err).message}`)
        }
        boardManagers.delete(board.publicKey)
      }
      forgetStartFailure(board.publicKey)
      if (stopped) return

      const options = resolveBoardManagerOptions(board, newConfig, configDir)
      try {
        boardLog(board.publicKey)(`starting board manager for changed board ${board.publicKey}`)
        const result = await startBoardManager({ ...options, ...runtimeOptions })
        boardManagers.set(board.publicKey, result)
      } catch (err) {
        recordStartFailure(board.publicKey, err)
      }
    }

    // Start added board managers
    for (const board of added) {
      if (stopped) return
      const options = resolveBoardManagerOptions(board, newConfig, configDir)
      try {
        boardLog(board.publicKey)(`starting board manager for added board ${board.publicKey}`)
        const result = await startBoardManager({ ...options, ...runtimeOptions })
        boardManagers.set(board.publicKey, result)
        forgetStartFailure(board.publicKey)
      } catch (err) {
        recordStartFailure(board.publicKey, err)
      }
    }

    currentConfig = newConfig

    if (added.length > 0 || removed.length > 0 || changed.length > 0) {
      log(`config reloaded: +${added.length} added, -${removed.length} removed, ~${changed.length} changed, ${boardManagers.size} running`)
    }

    await retryFailedBoards(newConfig)
  }

  /** Start again each configured board whose last start failed and whose retry delay is over. */
  async function retryFailedBoards(config: MultiBoardConfig): Promise<void> {
    for (const board of config.boards) {
      if (stopped) return
      const retry = startRetries.get(board.publicKey)
      if (!retry || Date.now() < retry.retryAt || boardManagers.has(board.publicKey)) continue

      // A previous retry may have waited for RPC while this board was
      // removed or edited. Never recreate its state directory from a stale
      // snapshot. A fresh pass will reconcile the new settings.
      const current = loadConfig(configDir)
      const diff = diffConfigsWithGlobal(config, current)
      if (diff.removed.includes(board.publicKey) || diff.changed.some((entry) => entry.publicKey === board.publicKey)) {
        reloadPending = true
        continue
      }
      const options = resolveBoardManagerOptions(board, current, configDir)
      try {
        boardLog(board.publicKey)(`retrying board manager for ${board.publicKey} after ${retry.failures} failed start(s)`)
        const result = await startBoardManager({ ...options, ...runtimeOptions })
        boardManagers.set(board.publicKey, result)
        forgetStartFailure(board.publicKey)
        boardLog(board.publicKey)(`board manager for ${board.publicKey} started on retry, ${boardManagers.size} running`)
      } catch (err) {
        recordStartFailure(board.publicKey, err)
      }
    }
  }

  // Watch config directory for changes with debounce
  let debounceTimer: ReturnType<typeof setTimeout> | undefined
  const watchers: FSWatcher[] = []

  function triggerReload(): void {
    if (stopped) return
    if (debounceTimer) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(() => {
      handleConfigChange()
    }, 200)
  }

  // Watch boards/ directory via chokidar — manages per-subdirectory inotify
  // watches explicitly, avoiding the native fs.watch recursive race where
  // events for files created inside brand-new subdirectories can be lost.
  // On macOS (dev machines only — production is Linux/Docker per AGENTS.md),
  // fs.watch is FSEvents-backed and can silently drop events that occur right
  // after the watcher reports ready, so fall back to stat-polling there; the
  // config tree is tiny, making the polling cost negligible.
  const usePolling = process.platform === 'darwin'
  const boardsDir = join(configDir, 'boards')
  mkdirSync(boardsDir, { recursive: true })
  const boardsWatcher = chokidar.watch(boardsDir, {
    ignoreInitial: true,
    persistent: true,
    usePolling,
    awaitWriteFinish: {
      stabilityThreshold: 100,
      pollInterval: 50,
    },
  })
  boardsWatcher.on('all', triggerReload)
  watchers.push(boardsWatcher)

  // Watch global.json — chokidar tolerates the file not existing yet
  const globalPath = globalConfigPath(configDir)
  const globalWatcher = chokidar.watch(globalPath, {
    ignoreInitial: true,
    persistent: true,
    usePolling,
  })
  globalWatcher.on('all', triggerReload)
  watchers.push(globalWatcher)

  // Chokidar installs inotify watches asynchronously; wait until both are
  // fully ready so callers observing hot-reload immediately after this
  // function returns don't race the watcher setup.
  await Promise.all([
    new Promise<void>((resolve) => boardsWatcher.once('ready', () => resolve())),
    new Promise<void>((resolve) => globalWatcher.once('ready', () => resolve())),
  ])

  // Safety net: fs watchers can drop events entirely (inotify queue overflow
  // on Linux, FSEvents/startup races on macOS dev machines), which would leave
  // a config change unapplied until the next unrelated fs event. Reloads are
  // diff-based and idempotent, and the config tree is tiny, so periodically
  // reconcile against disk as a guaranteed fallback to the watcher fast path.
  const reconcileTimer = setInterval(() => {
    handleConfigChange()
  }, 2000)
  reconcileTimer.unref()

  return {
    get boardManagers() {
      return boardManagers as ReadonlyMap<string, BoardManagerResult>
    },
    get errors() {
      return errors as ReadonlyMap<string, Error>
    },
    async stop() {
      stopped = true
      clearInterval(reconcileTimer)
      if (debounceTimer) clearTimeout(debounceTimer)
      // Give healthy children the entire shutdown window even if a retry
      // is still blocked on RPC. Then drain any child that registered late.
      const seen = new Set<BoardManagerResult>()
      const stopChildren = () => Promise.allSettled(
        [...boardManagers.entries()].filter(([, manager]) => !seen.has(manager)).map(async ([publicKey, manager]) => {
          seen.add(manager)
          try {
            await stopOnce(manager)
          } catch (err) {
            boardLog(publicKey).error(`error stopping board manager for ${publicKey}: ${asRpcError(err).message}`)
            throw err
          }
        }),
      )
      const early = stopChildren()
      const closing = Promise.allSettled(watchers.map((watcher) => watcher.close()))
      await reloading
      const late = stopChildren()
      const results = [...await early, ...await late]
      for (const watcher of await closing) {
        if (watcher.status === 'rejected') log.error(`failed to close config watcher: ${watcher.reason}`)
      }
      const failures = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected')
      if (failures.length > 0) {
        log.error(`${failures.length} board manager(s) failed to stop cleanly`)
      }
    },
  }
}

/**
 * Diff two configs, treating global config changes (rpcUrl, defaults)
 * as triggering all existing boards to be "changed" (restart needed).
 */
function diffConfigsWithGlobal(
  oldConfig: MultiBoardConfig,
  newConfig: MultiBoardConfig,
  /** Boards carried over unchanged because their config could not be read: never restarted. */
  keptRunning: MultiBoardConfig['boards'] = [],
  /** Boards that were kept running through an earlier global change, restarted once readable. */
  missedGlobalChange: ReadonlySet<string> = new Set(),
): { added: MultiBoardConfig['boards']; removed: string[]; changed: MultiBoardConfig['boards']; globalChanged: boolean } {
  const oldKeys = new Set(oldConfig.boards.map((b) => b.publicKey))
  const newKeys = new Set(newConfig.boards.map((b) => b.publicKey))
  const oldByKey = new Map(oldConfig.boards.map((b) => [b.publicKey, b]))
  const added = newConfig.boards.filter((b) => !oldKeys.has(b.publicKey))
  const removed = oldConfig.boards
    .filter((b) => !newKeys.has(b.publicKey))
    .map((b) => b.publicKey)

  // Check if global settings changed
  const globalChanged =
    oldConfig.rpcUrl !== newConfig.rpcUrl ||
    oldConfig.userAgent !== newConfig.userAgent ||
    JSON.stringify(oldConfig.defaults) !== JSON.stringify(newConfig.defaults)

  const changed: MultiBoardConfig['boards'] = []
  for (const newBoard of newConfig.boards) {
    const oldBoard = oldByKey.get(newBoard.publicKey)
    if (!oldBoard) continue // added, not changed
    if (keptRunning.includes(newBoard)) continue

    if (globalChanged || missedGlobalChange.has(newBoard.publicKey)) {
      // Global config changed — restart all existing boards
      changed.push(newBoard)
    } else if (boardConfigChanged(oldBoard, newBoard)) {
      changed.push(newBoard)
    }
  }

  return { added, removed, changed, globalChanged }
}

function boardConfigChanged(a: MultiBoardConfig['boards'][number], b: MultiBoardConfig['boards'][number]): boolean {
  return (
    a.perPage !== b.perPage ||
    a.pages !== b.pages ||
    a.bumpLimit !== b.bumpLimit ||
    a.archivePurgeSeconds !== b.archivePurgeSeconds ||
    a.moderationReasons?.archiveCapacity !== b.moderationReasons?.archiveCapacity ||
    a.moderationReasons?.purgeArchived !== b.moderationReasons?.purgeArchived ||
    a.moderationReasons?.purgeDeleted !== b.moderationReasons?.purgeDeleted ||
    a.moderationReasons?.purgeCapacity !== b.moderationReasons?.purgeCapacity
  )
}
