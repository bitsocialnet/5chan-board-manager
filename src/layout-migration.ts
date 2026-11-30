import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWriteJson } from './config-manager.js'
import { looksLikePublicKey } from './communities.js'
import { connectToRpcOrExplain } from './board-validator.js'
import type { PKCInstance } from './types.js'

/**
 * Version of the config directory layout. 2 is boards/<publicKey>/config.json holding
 * `publicKey`; before it a board lived in boards/<address>/ and its config held `address`.
 */
export const LAYOUT_VERSION = 2

const NAME_RESOLUTION_TIMEOUT_MS = 60_000

export function layoutMarkerPath(configDir: string): string {
  return join(configDir, '.layout-version')
}

export interface MigratedBoard {
  /** The address the board was stored under. */
  from: string
  publicKey: string
}

interface PlannedBoard {
  dirName: string
  publicKey: string
  /** Undefined for a directory an interrupted run already rewrote and only has to rename. */
  legacy?: {
    address: string
    config: Record<string, unknown>
    state?: Record<string, unknown>
  }
}

function readJsonObject(filePath: string, what: string): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf-8'))
  } catch (err) {
    throw new Error(`cannot read ${what} "${filePath}": ${(err as Error).message}`)
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${what} "${filePath}" must contain a JSON object`)
  }
  return parsed as Record<string, unknown>
}

async function resolvePublicKey(pkc: PKCInstance, address: string): Promise<string> {
  const hosted = pkc.communities.find((entry) => entry.address === address)
  if (hosted) return hosted.publicKey
  if (looksLikePublicKey(address)) return address

  // A name the RPC node does not host: a board moderated on someone else's community.
  let timer: NodeJS.Timeout | undefined
  try {
    const community = await Promise.race([
      pkc.getCommunity({ address }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('timed out')), NAME_RESOLUTION_TIMEOUT_MS)
      }),
    ])
    if (community.publicKey) return community.publicKey
    throw new Error('the community has no public key yet')
  } catch (err) {
    throw new Error(`cannot find the public key of board "${address}": the RPC node does not host it and its name did not resolve (${(err as Error).message}). Remove boards/${address}/ or make the name resolvable, then start again`)
  } finally {
    clearTimeout(timer)
  }
}

/**
 * One-time move of a config directory from boards/<address>/ to boards/<publicKey>/.
 *
 * Runs before anything reads the config, from `5chan start` and every `5chan board` command.
 * Once the marker file exists it does nothing, and a config still holding `address` is a
 * validation error rather than something to convert.
 *
 * Nothing on disk changes until every board's public key is known, so an unreachable RPC node
 * or an unresolvable board leaves the directory as it was and the next start tries again. A run
 * interrupted while applying is picked up where it stopped: each board's state is rewritten
 * before its config, and its config before its directory is renamed.
 */
export async function migrateBoardLayoutIfNeeded(configDir: string, rpcUrl: string): Promise<MigratedBoard[]> {
  const markerPath = layoutMarkerPath(configDir)
  if (existsSync(markerPath)) return []

  const boardsDir = join(configDir, 'boards')
  const dirNames = existsSync(boardsDir)
    ? readdirSync(boardsDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort()
    : []

  const planned: PlannedBoard[] = []
  let pkc: PKCInstance | undefined
  try {
    for (const dirName of dirNames) {
      const dir = join(boardsDir, dirName)
      const config = readJsonObject(join(dir, 'config.json'), 'board config')

      if (config.address === undefined && typeof config.publicKey === 'string') {
        planned.push({ dirName, publicKey: config.publicKey })
        continue
      }
      if (typeof config.address !== 'string' || config.address.trim() === '') {
        throw new Error(`board config "${join(dir, 'config.json')}" has neither "address" nor "publicKey"`)
      }

      pkc ??= await connectToRpcOrExplain(rpcUrl)
      const statePath = join(dir, 'state.json')
      planned.push({
        dirName,
        publicKey: await resolvePublicKey(pkc, config.address),
        legacy: {
          address: config.address,
          config,
          state: existsSync(statePath) ? readJsonObject(statePath, 'board state') : undefined,
        },
      })
    }
  } catch (err) {
    throw new Error(`Could not move the config directory to the boards/<publicKey>/ layout, nothing was changed: ${(err as Error).message}`)
  } finally {
    if (pkc) void pkc.destroy().catch(() => {})
  }

  const byKey = new Map<string, string>()
  for (const board of planned) {
    // The key becomes a directory name: one read from a hand-written config, or returned for a
    // name, must not be able to move a board outside boards/ ("../somewhere").
    if (!looksLikePublicKey(board.publicKey)) {
      throw new Error(`Could not move the config directory to the boards/<publicKey>/ layout, nothing was changed: "${board.publicKey}" (boards/${board.dirName}/) is not a community public key`)
    }
    const other = byKey.get(board.publicKey)
    if (other !== undefined) {
      throw new Error(`Could not move the config directory to the boards/<publicKey>/ layout, nothing was changed: boards/${other}/ and boards/${board.dirName}/ are the same community (${board.publicKey}). Remove one of them, then start again`)
    }
    byKey.set(board.publicKey, board.dirName)
  }

  const migrated: MigratedBoard[] = []
  for (const board of planned) {
    const dir = join(boardsDir, board.dirName)
    if (board.legacy) {
      const { address, config, state } = board.legacy
      if (state) {
        const signers = (typeof state.signers === 'object' && state.signers !== null ? state.signers : {}) as Record<string, unknown>
        if (address !== board.publicKey && signers[address] !== undefined) {
          signers[board.publicKey] = signers[address]
          delete signers[address]
          atomicWriteJson(join(dir, 'state.json'), { ...state, signers })
        }
      }
      const { address: _address, ...settings } = config
      atomicWriteJson(join(dir, 'config.json'), { publicKey: board.publicKey, ...settings })
    }
    if (board.dirName !== board.publicKey) {
      renameSync(dir, join(boardsDir, board.publicKey))
      migrated.push({ from: board.legacy?.address ?? board.dirName, publicKey: board.publicKey })
    }
  }

  if (existsSync(configDir)) writeFileSync(markerPath, `${LAYOUT_VERSION}\n`)
  return migrated
}
