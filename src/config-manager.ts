import { readFileSync, writeFileSync, mkdirSync, renameSync, unlinkSync, readdirSync, rmSync, type Dirent } from 'node:fs'
import { join, dirname } from 'node:path'
import { looksLikePublicKey } from './communities.js'
import type { BoardConfig, GlobalConfig, InvalidBoardConfig, ModerationReasons, MultiBoardConfig } from './types.js'

/** Return the path to global.json inside a config directory */
export function globalConfigPath(configDir: string): string {
  return join(configDir, 'global.json')
}

/** Return the directory for a specific board, named after its community's public key */
export function boardDir(configDir: string, publicKey: string): string {
  return join(configDir, 'boards', publicKey)
}

/** Return the path to a board config file inside the board's subdirectory */
export function boardConfigPath(configDir: string, publicKey: string): string {
  return join(configDir, 'boards', publicKey, 'config.json')
}

/**
 * Load a full MultiBoardConfig by reading global.json + boards/<publicKey>/config.json.
 * Returns a default config with empty boards when directories/files are missing.
 * Throws on an invalid global config. A board whose config cannot be loaded is listed in
 * `invalidBoards` instead, so one bad directory does not take the other boards down.
 */
export function loadConfig(configDir: string): MultiBoardConfig {
  const global = loadGlobalConfig(configDir)
  const { boards, invalidBoards } = loadAllBoardConfigs(configDir)

  return {
    ...global,
    boards,
    ...(invalidBoards.length > 0 ? { invalidBoards } : {}),
  }
}

/**
 * Load global.json from a config directory.
 * Returns {} on ENOENT. Throws on invalid JSON or validation errors.
 */
export function loadGlobalConfig(configDir: string): GlobalConfig {
  const filePath = globalConfigPath(configDir)
  let raw: string
  try {
    raw = readFileSync(filePath, 'utf-8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return {}
    }
    throw new Error(`Failed to read global config "${filePath}": ${(err as Error).message}`)
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    throw new Error(`Invalid JSON in global config "${filePath}": ${(err as Error).message}`)
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Global config "${filePath}" must contain a JSON object`)
  }

  const config = parsed as Record<string, unknown>

  if (config.rpcUrl !== undefined && typeof config.rpcUrl !== 'string') {
    throw new Error(`Global config "${filePath}": "rpcUrl" must be a string`)
  }

  if (config.userAgent !== undefined && typeof config.userAgent !== 'string') {
    throw new Error(`Global config "${filePath}": "userAgent" must be a string`)
  }

  if (config.defaults !== undefined) {
    if (typeof config.defaults !== 'object' || config.defaults === null || Array.isArray(config.defaults)) {
      throw new Error(`Global config "${filePath}": "defaults" must be an object`)
    }
    validateNumericFields(config.defaults as Record<string, unknown>, 'defaults', filePath)
    validateModerationReasons(config.defaults as Record<string, unknown>, 'defaults', filePath)
  }

  return config as unknown as GlobalConfig
}

/**
 * Load a single board config file.
 * Throws on ENOENT, invalid JSON, or validation errors.
 */
export function loadBoardConfig(filePath: string): BoardConfig {
  let raw: string
  try {
    raw = readFileSync(filePath, 'utf-8')
  } catch (err) {
    throw new Error(`Failed to read board config "${filePath}": ${(err as Error).message}`)
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    throw new Error(`Invalid JSON in board config "${filePath}": ${(err as Error).message}`)
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Board config "${filePath}" must contain a JSON object`)
  }

  const board = parsed as Record<string, unknown>

  if (board.address !== undefined) {
    throw new Error(`Board config "${filePath}": "address" is no longer supported, a board is identified by "publicKey" (the public key of its community) and lives in boards/<publicKey>/`)
  }

  if (typeof board.publicKey !== 'string' || !looksLikePublicKey(board.publicKey)) {
    throw new Error(`Board config "${filePath}": publicKey must be the public key of the board's community`)
  }

  validateNumericFields(board, 'board', filePath)
  validateModerationReasons(board, 'board', filePath)

  return board as unknown as BoardConfig
}

/**
 * Load all board configs from the boards/ subdirectory.
 * Each board is a subdirectory, named after its community's public key, containing a config.json
 * that names the same key. Returns no boards if the directory doesn't exist.
 * A directory that fails to load is reported in `invalidBoards` and skipped.
 */
function loadAllBoardConfigs(configDir: string): { boards: BoardConfig[]; invalidBoards: InvalidBoardConfig[] } {
  const boardsDir = join(configDir, 'boards')
  let entries: Dirent[]
  try {
    entries = readdirSync(boardsDir, { withFileTypes: true })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { boards: [], invalidBoards: [] }
    }
    throw new Error(`Failed to read boards directory "${boardsDir}": ${(err as Error).message}`)
  }

  const dirs = entries.filter((e) => e.isDirectory()).map((e) => e.name).sort()
  const boards: BoardConfig[] = []
  const invalidBoards: InvalidBoardConfig[] = []

  for (const dirName of dirs) {
    const filePath = join(boardsDir, dirName, 'config.json')
    try {
      const board = loadBoardConfig(filePath)
      // The directory name is the board's identity on disk (state and lock live in it), so a
      // config naming another key would run one community on another community's signer state.
      if (dirName !== board.publicKey) {
        throw new Error(`Board config "${filePath}": directory name "${dirName}" does not match publicKey "${board.publicKey}"`)
      }
      boards.push(board)
    } catch (err) {
      invalidBoards.push({ dirName, error: err instanceof Error ? err : new Error(String(err)) })
    }
  }

  return { boards, invalidBoards }
}

/**
 * Save global config to global.json with atomic write.
 */
export function saveGlobalConfig(configDir: string, config: GlobalConfig): void {
  const filePath = globalConfigPath(configDir)
  atomicWriteJson(filePath, config)
}

/**
 * Save a board config to boards/{publicKey}/config.json with atomic write.
 */
export function saveBoardConfig(configDir: string, board: BoardConfig): void {
  const filePath = boardConfigPath(configDir, board.publicKey)
  atomicWriteJson(filePath, board)
}

/**
 * Delete a board directory and all its contents. Throws if not found.
 */
export function deleteBoardConfig(configDir: string, publicKey: string): void {
  const dir = boardDir(configDir, publicKey)
  try {
    rmSync(dir, { recursive: true })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`Board "${publicKey}" not found in config`)
    }
    throw err
  }
}

/**
 * Update an existing board's config.
 * Fields in `updates` are merged onto the existing board.
 * Fields listed in `resetFields` are removed (reverts to defaults).
 * Returns the updated board config.
 */
export function updateBoardConfig(
  board: BoardConfig,
  updates: Partial<Omit<BoardConfig, 'publicKey'>>,
  resetFields?: ReadonlyArray<keyof Omit<BoardConfig, 'publicKey'>>,
): BoardConfig {
  if (resetFields) {
    for (const field of resetFields) {
      if (field in updates) {
        throw new Error(`Cannot set and reset the same field "${field}"`)
      }
    }
  }

  const updated: BoardConfig = { ...board, ...updates }

  if (resetFields) {
    for (const field of resetFields) {
      delete updated[field]
    }
  }

  return updated
}

function validateNumericFields(obj: Record<string, unknown>, prefix: string, configPath: string): void {
  const numericKeys = ['perPage', 'pages', 'bumpLimit', 'archivePurgeSeconds'] as const
  for (const key of numericKeys) {
    if (obj[key] !== undefined) {
      if (typeof obj[key] !== 'number' || !Number.isInteger(obj[key]) || (obj[key] as number) <= 0) {
        throw new Error(`Config file "${configPath}": ${prefix}.${key} must be a positive integer`)
      }
    }
  }
}

// archiveBumpLimit and lockBumpLimit are deprecated and ignored, but still accepted so older configs load
const MODERATION_REASONS_KEYS = ['archiveCapacity', 'archiveBumpLimit', 'purgeArchived', 'purgeDeleted', 'purgeCapacity', 'lockBumpLimit'] as const

function validateModerationReasons(obj: Record<string, unknown>, prefix: string, configPath: string): void {
  if (obj.moderationReasons === undefined) return
  if (typeof obj.moderationReasons !== 'object' || obj.moderationReasons === null || Array.isArray(obj.moderationReasons)) {
    throw new Error(`Config file "${configPath}": ${prefix}.moderationReasons must be an object`)
  }
  const reasons = obj.moderationReasons as Record<string, unknown>
  const allowed = new Set<string>(MODERATION_REASONS_KEYS)
  for (const key of Object.keys(reasons)) {
    if (!allowed.has(key)) {
      throw new Error(`Config file "${configPath}": ${prefix}.moderationReasons has unknown key "${key}"`)
    }
    if (typeof reasons[key] !== 'string') {
      throw new Error(`Config file "${configPath}": ${prefix}.moderationReasons.${key} must be a string`)
    }
  }
}

function moderationReasonsChanged(a: ModerationReasons | undefined, b: ModerationReasons | undefined): boolean {
  return (
    a?.archiveCapacity !== b?.archiveCapacity ||
    a?.purgeArchived !== b?.purgeArchived ||
    a?.purgeDeleted !== b?.purgeDeleted ||
    a?.purgeCapacity !== b?.purgeCapacity
  )
}

function boardConfigChanged(a: BoardConfig, b: BoardConfig): boolean {
  return (
    a.perPage !== b.perPage ||
    a.pages !== b.pages ||
    a.bumpLimit !== b.bumpLimit ||
    a.archivePurgeSeconds !== b.archivePurgeSeconds ||
    moderationReasonsChanged(a.moderationReasons, b.moderationReasons)
  )
}

/**
 * Compute the diff between two configs for hot-reload.
 * Returns boards that were added, removed, or changed.
 */
export function diffBoards(
  oldConfig: MultiBoardConfig,
  newConfig: MultiBoardConfig,
): { added: BoardConfig[]; removed: string[]; changed: BoardConfig[] } {
  const oldKeys = new Set(oldConfig.boards.map((b) => b.publicKey))
  const newKeys = new Set(newConfig.boards.map((b) => b.publicKey))
  const oldByKey = new Map(oldConfig.boards.map((b) => [b.publicKey, b]))

  const added = newConfig.boards.filter((b) => !oldKeys.has(b.publicKey))
  const removed = oldConfig.boards
    .filter((b) => !newKeys.has(b.publicKey))
    .map((b) => b.publicKey)

  const changed: BoardConfig[] = []
  for (const newBoard of newConfig.boards) {
    const oldBoard = oldByKey.get(newBoard.publicKey)
    if (oldBoard && boardConfigChanged(oldBoard, newBoard)) {
      changed.push(newBoard)
    }
  }

  return { added, removed, changed }
}

/** Atomic write: write to .tmp, then rename */
export function atomicWriteJson(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmpPath = filePath + '.tmp'
  try {
    writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n')
    renameSync(tmpPath, filePath)
  } catch (err) {
    try { unlinkSync(tmpPath) } catch {}
    throw err
  }
}
