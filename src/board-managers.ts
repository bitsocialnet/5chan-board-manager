import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import chokidar, { type FSWatcher } from 'chokidar'
import Logger from '@pkcprotocol/pkc-logger'
import { startBoardManager } from './board-manager.js'
import { loadConfig, globalConfigPath } from './config-manager.js'
import { resolveBoardManagerOptions } from './multi-config.js'
import type { BoardManagerResult, InvalidBoardConfig, MultiBoardConfig } from './types.js'

const log = Logger({ namespace: 'bitsocial:5chan-board-manager' })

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
 * and starts added board managers.
 */
export async function startBoardManagers(
  configDir: string,
  initialConfig: MultiBoardConfig,
  runtimeOptions: BoardManagersRuntimeOptions = {},
): Promise<BoardManagers> {
  const boardManagers = new Map<string, BoardManagerResult>()
  const errors = new Map<string, Error>()
  let currentConfig = initialConfig
  let reloading = false
  let reloadPending = false
  let stopped = false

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
      const error = err instanceof Error ? err : new Error(String(err))
      boardLog(board.publicKey).error(`failed to start board manager for ${board.publicKey}: ${error.message}`)
      errors.set(board.publicKey, error)
    }
  }

  if (boardManagers.size === 0 && errors.size > 0) {
    throw new AggregateError(
      [...errors.values()],
      `All ${errors.size} board(s) failed to start`,
    )
  }

  async function handleConfigChange(): Promise<void> {
    if (stopped) return
    if (reloading) {
      // A reload is already running — remember that another change arrived so
      // it gets picked up right after, instead of being dropped until the next
      // unrelated fs event.
      reloadPending = true
      return
    }
    reloading = true

    try {
      do {
        reloadPending = false
        await reloadOnce()
      } while (reloadPending && !stopped)
    } finally {
      reloading = false
    }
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
    // A board kept running through a change of the global settings still runs on the old ones
    if (globalChanged) for (const board of keptRunning) missedGlobalChange.add(board.publicKey)
    for (const publicKey of [...removed, ...changed.map((board) => board.publicKey)]) missedGlobalChange.delete(publicKey)

    if (added.length === 0 && removed.length === 0 && changed.length === 0) {
      currentConfig = newConfig
      return
    }

    // Stop removed board managers
    for (const publicKey of removed) {
      const manager = boardManagers.get(publicKey)
      if (manager) {
        try {
          boardLog(publicKey)(`stopping board manager for removed board ${publicKey}`)
          await manager.stop()
        } catch (err) {
          boardLog(publicKey).error(`failed to stop board manager for ${publicKey}: ${err}`)
        }
        boardManagers.delete(publicKey)
      }
      // A directory that does not load keeps the error reported for it above
      if (!unreadable.has(publicKey)) errors.delete(publicKey)
      knownNames.delete(publicKey)
    }

    // Restart changed board managers
    for (const board of changed) {
      const manager = boardManagers.get(board.publicKey)
      if (manager) {
        try {
          boardLog(board.publicKey)(`stopping board manager for changed board ${board.publicKey}`)
          await manager.stop()
        } catch (err) {
          boardLog(board.publicKey).error(`failed to stop board manager for ${board.publicKey}: ${err}`)
        }
        boardManagers.delete(board.publicKey)
      }
      errors.delete(board.publicKey)

      const options = resolveBoardManagerOptions(board, newConfig, configDir)
      try {
        boardLog(board.publicKey)(`starting board manager for changed board ${board.publicKey}`)
        const result = await startBoardManager({ ...options, ...runtimeOptions })
        boardManagers.set(board.publicKey, result)
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err))
        boardLog(board.publicKey).error(`failed to start board manager for ${board.publicKey}: ${error.message}`)
        errors.set(board.publicKey, error)
      }
    }

    // Start added board managers
    for (const board of added) {
      const options = resolveBoardManagerOptions(board, newConfig, configDir)
      try {
        boardLog(board.publicKey)(`starting board manager for added board ${board.publicKey}`)
        const result = await startBoardManager({ ...options, ...runtimeOptions })
        boardManagers.set(board.publicKey, result)
        errors.delete(board.publicKey)
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err))
        boardLog(board.publicKey).error(`failed to start board manager for ${board.publicKey}: ${error.message}`)
        errors.set(board.publicKey, error)
      }
    }

    currentConfig = newConfig

    if (added.length > 0 || removed.length > 0 || changed.length > 0) {
      log(`config reloaded: +${added.length} added, -${removed.length} removed, ~${changed.length} changed, ${boardManagers.size} running`)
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
      await Promise.all(watchers.map((w) => w.close()))
      const results = await Promise.allSettled(
        [...boardManagers.entries()].map(async ([publicKey, manager]) => {
          try {
            await manager.stop()
          } catch (err) {
            boardLog(publicKey).error(`error stopping board manager for ${publicKey}: ${err}`)
            throw err
          }
        }),
      )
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
