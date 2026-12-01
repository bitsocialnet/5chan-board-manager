import Logger from '@pkcprotocol/pkc-logger'
import { startBoardManager } from './board-manager.js'
import { resolveBoardManagerOptions } from './multi-config.js'
import type { BoardManagerResult, MultiBoardConfig, MultiBoardResult } from './types.js'

const log = Logger('bitsocial:5chan-board-manager:multi')

/**
 * Start board managers for all boards in the config.
 *
 * Boards are started sequentially to avoid overwhelming the RPC server.
 * If a board fails to start, the error is recorded and remaining boards continue.
 * If ALL boards fail, throws an AggregateError.
 */
export async function startMultiBoardManager(config: MultiBoardConfig, configDir: string): Promise<MultiBoardResult> {
  const boardManagers = new Map<string, BoardManagerResult>()
  const errors = new Map<string, Error>()
  let stopping = false

  for (const board of config.boards) {
    if (stopping) {
      log(`skipping ${board.publicKey} — shutdown requested`)
      break
    }

    const options = resolveBoardManagerOptions(board, config, configDir)
    try {
      log(`starting board manager for ${board.publicKey}`)
      const result = await startBoardManager(options)
      boardManagers.set(board.publicKey, result)
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err))
      log.error(`failed to start board manager for ${board.publicKey}: ${error.message}`)
      errors.set(board.publicKey, error)
    }
  }

  if (boardManagers.size === 0 && errors.size > 0) {
    throw new AggregateError(
      [...errors.values()],
      `All ${errors.size} board(s) failed to start`,
    )
  }

  return {
    boardManagers,
    errors,
    async stop() {
      stopping = true
      const results = await Promise.allSettled(
        [...boardManagers.entries()].map(async ([publicKey, manager]) => {
          try {
            await manager.stop()
          } catch (err) {
            log.error(`error stopping board manager for ${publicKey}: ${err}`)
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
