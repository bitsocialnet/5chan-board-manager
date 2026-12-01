import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  loadConfig, loadGlobalConfig, loadBoardConfig, saveGlobalConfig,
  saveBoardConfig, deleteBoardConfig, updateBoardConfig, diffBoards,
  globalConfigPath, boardConfigPath,
} from './config-manager.js'
import type { BoardConfig, GlobalConfig, MultiBoardConfig } from './types.js'

function makeTmpDir(): string {
  return mkdtempSync(join(tmpdir(), 'config-manager-test-'))
}

function writeGlobalConfig(dir: string, config: unknown): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'global.json'), JSON.stringify(config))
}

function writeBoardConfig(dir: string, board: unknown): void {
  const b = board as { publicKey: string }
  const boardDir = join(dir, 'boards', b.publicKey)
  mkdirSync(boardDir, { recursive: true })
  writeFileSync(join(boardDir, 'config.json'), JSON.stringify(board))
}

/** The reason the only board directory failed to load. */
function boardLoadError(dir: string): string {
  const config = loadConfig(dir)
  expect(config.boards).toEqual([])
  expect(config.invalidBoards).toHaveLength(1)
  return config.invalidBoards![0]!.error.message
}

describe('path helpers', () => {
  it('globalConfigPath returns global.json path', () => {
    expect(globalConfigPath('/foo/bar')).toBe(join('/foo/bar', 'global.json'))
  })

  it('boardConfigPath returns boards/{publicKey}/config.json path', () => {
    expect(boardConfigPath('/foo/bar', '12D3KooWtestbso')).toBe(join('/foo/bar', 'boards', '12D3KooWtestbso', 'config.json'))
  })
})

describe('loadConfig', () => {
  const dirs: string[] = []

  function tmpDir(): string {
    const d = makeTmpDir()
    dirs.push(d)
    return d
  }

  afterEach(() => {
    for (const d of dirs) {
      rmSync(d, { recursive: true, force: true })
    }
    dirs.length = 0
  })

  it('returns default config with empty boards when directory is empty', () => {
    const dir = tmpDir()
    const config = loadConfig(dir)
    expect(config).toEqual({ boards: [] })
  })

  it('returns default config with empty boards when directory does not exist', () => {
    const config = loadConfig('/no/such/path/config-dir')
    expect(config).toEqual({ boards: [] })
  })

  it('loads global.json + single board file', () => {
    const dir = tmpDir()
    writeGlobalConfig(dir, { rpcUrl: 'ws://custom:9138' })
    writeBoardConfig(dir, { publicKey: '12D3KooWboardbso' })

    const config = loadConfig(dir)
    expect(config.rpcUrl).toBe('ws://custom:9138')
    expect(config.boards).toHaveLength(1)
    expect(config.boards[0].publicKey).toBe('12D3KooWboardbso')
  })

  it('loads full config with all fields', () => {
    const dir = tmpDir()
    writeGlobalConfig(dir, {
      rpcUrl: 'ws://custom:9138',
      defaults: { perPage: 20, pages: 5, bumpLimit: 400, archivePurgeSeconds: 86400 },
    })
    writeBoardConfig(dir, { publicKey: '12D3KooWabso' })
    writeBoardConfig(dir, { publicKey: '12D3KooWbbso', bumpLimit: 600 })

    const config = loadConfig(dir)
    expect(config.rpcUrl).toBe('ws://custom:9138')
    expect(config.defaults?.perPage).toBe(20)
    expect(config.boards).toHaveLength(2)
    expect(config.boards.find((b) => b.publicKey === '12D3KooWbbso')?.bumpLimit).toBe(600)
  })

  it('returns empty boards when boards/ directory is missing', () => {
    const dir = tmpDir()
    writeGlobalConfig(dir, { rpcUrl: 'ws://x:9138' })
    const config = loadConfig(dir)
    expect(config.boards).toEqual([])
  })

  it('throws on invalid JSON in global.json', () => {
    const dir = tmpDir()
    writeFileSync(join(dir, 'global.json'), '{ not valid }')
    expect(() => loadConfig(dir)).toThrow('Invalid JSON')
  })

  it('throws when global.json is not an object', () => {
    const dir = tmpDir()
    writeGlobalConfig(dir, [1, 2, 3])
    expect(() => loadConfig(dir)).toThrow('must contain a JSON object')
  })

  it('skips a directory whose name does not match its publicKey, and loads the others', () => {
    const dir = tmpDir()
    writeBoardConfig(dir, { publicKey: '12D3KooWboardbso', perPage: 20 })
    const wrongDir = join(dir, 'boards', 'wrong')
    mkdirSync(wrongDir, { recursive: true })
    writeFileSync(join(wrongDir, 'config.json'), JSON.stringify({ publicKey: '12D3KooWboardbso' }))

    const config = loadConfig(dir)
    expect(config.boards).toEqual([{ publicKey: '12D3KooWboardbso', perPage: 20 }])
    expect(config.invalidBoards?.map((entry) => entry.dirName)).toEqual(['wrong'])
    expect(config.invalidBoards?.[0]?.error.message).toContain('directory name "wrong" does not match publicKey "12D3KooWboardbso"')
  })

  it('has no invalidBoards when every board loads', () => {
    const dir = tmpDir()
    writeBoardConfig(dir, { publicKey: '12D3KooWboardbso' })
    expect(loadConfig(dir)).not.toHaveProperty('invalidBoards')
  })

  it('rejects a config from before the boards/<publicKey>/ layout', () => {
    const dir = tmpDir()
    const legacyDir = join(dir, 'boards', 'board.bso')
    mkdirSync(legacyDir, { recursive: true })
    writeFileSync(join(legacyDir, 'config.json'), JSON.stringify({ address: 'board.bso' }))
    expect(boardLoadError(dir)).toContain('"address" is no longer supported')
  })

  it('rejects a name where the publicKey belongs', () => {
    const dir = tmpDir()
    const boardDir = join(dir, 'boards', 'board.bso')
    mkdirSync(boardDir, { recursive: true })
    writeFileSync(join(boardDir, 'config.json'), JSON.stringify({ publicKey: 'board.bso' }))
    expect(boardLoadError(dir)).toContain("publicKey must be the public key of the board's community")
  })

  it('throws when a numeric field is not a positive integer', () => {
    const dir = tmpDir()
    writeBoardConfig(dir, { publicKey: '12D3KooWxbso', perPage: -1 })
    expect(boardLoadError(dir)).toContain('perPage must be a positive integer')
  })

  it('throws when rpcUrl is not a string', () => {
    const dir = tmpDir()
    writeGlobalConfig(dir, { rpcUrl: 123 })
    expect(() => loadConfig(dir)).toThrow('"rpcUrl" must be a string')
  })

  it('throws when userAgent is not a string', () => {
    const dir = tmpDir()
    writeGlobalConfig(dir, { userAgent: 123 })
    expect(() => loadConfig(dir)).toThrow('"userAgent" must be a string')
  })

  it('accepts valid userAgent string', () => {
    const dir = tmpDir()
    writeGlobalConfig(dir, { userAgent: 'custom-agent:1.0' })
    writeBoardConfig(dir, { publicKey: '12D3KooWxbso' })
    const config = loadConfig(dir)
    expect(config.userAgent).toBe('custom-agent:1.0')
  })

  it('throws when defaults is not an object', () => {
    const dir = tmpDir()
    writeGlobalConfig(dir, { defaults: 'bad' })
    expect(() => loadConfig(dir)).toThrow('"defaults" must be an object')
  })

  it('rejects an empty publicKey', () => {
    const dir = tmpDir()
    const boardDir = join(dir, 'boards', 'some-dir')
    mkdirSync(boardDir, { recursive: true })
    writeFileSync(join(boardDir, 'config.json'), JSON.stringify({ publicKey: '  ' }))
    expect(boardLoadError(dir)).toContain("publicKey must be the public key of the board's community")
  })

  it('loads config with moderationReasons in defaults', () => {
    const dir = tmpDir()
    writeGlobalConfig(dir, { defaults: { moderationReasons: { archiveCapacity: 'custom' } } })
    writeBoardConfig(dir, { publicKey: '12D3KooWxbso' })
    const config = loadConfig(dir)
    expect(config.defaults?.moderationReasons?.archiveCapacity).toBe('custom')
  })

  it('loads the no-archive moderation reasons', () => {
    const dir = tmpDir()
    writeBoardConfig(dir, { publicKey: '12D3KooWxbso', moderationReasons: { purgeCapacity: 'purge', lockBumpLimit: 'lock' } })
    const config = loadConfig(dir)
    expect(config.boards[0].moderationReasons).toEqual({ purgeCapacity: 'purge', lockBumpLimit: 'lock' })
  })

  it('rejects non-object moderationReasons', () => {
    const dir = tmpDir()
    writeBoardConfig(dir, { publicKey: '12D3KooWxbso', moderationReasons: 42 })
    expect(boardLoadError(dir)).toContain('moderationReasons must be an object')
  })

  it('rejects unknown keys in moderationReasons', () => {
    const dir = tmpDir()
    writeBoardConfig(dir, { publicKey: '12D3KooWxbso', moderationReasons: { badKey: 'val' } })
    expect(boardLoadError(dir)).toContain('moderationReasons has unknown key "badKey"')
  })

  it('rejects non-string values in moderationReasons', () => {
    const dir = tmpDir()
    writeBoardConfig(dir, { publicKey: '12D3KooWxbso', moderationReasons: { purgeDeleted: true } })
    expect(boardLoadError(dir)).toContain('moderationReasons.purgeDeleted must be a string')
  })
})

describe('saveGlobalConfig', () => {
  const dirs: string[] = []

  function tmpDir(): string {
    const d = makeTmpDir()
    dirs.push(d)
    return d
  }

  afterEach(() => {
    for (const d of dirs) {
      rmSync(d, { recursive: true, force: true })
    }
    dirs.length = 0
  })

  it('writes global config as pretty-printed JSON', () => {
    const dir = tmpDir()
    const config: GlobalConfig = { rpcUrl: 'ws://test:9138' }
    saveGlobalConfig(dir, config)
    const written = readFileSync(join(dir, 'global.json'), 'utf-8')
    expect(JSON.parse(written)).toEqual(config)
    expect(written).toContain('\n')
    expect(written.endsWith('\n')).toBe(true)
  })

  it('creates parent directories', () => {
    const dir = tmpDir()
    const nested = join(dir, 'nested', 'deep')
    saveGlobalConfig(nested, { rpcUrl: 'ws://test:1234' })
    const written = readFileSync(join(nested, 'global.json'), 'utf-8')
    expect(JSON.parse(written)).toEqual({ rpcUrl: 'ws://test:1234' })
  })
})

describe('saveBoardConfig', () => {
  const dirs: string[] = []

  function tmpDir(): string {
    const d = makeTmpDir()
    dirs.push(d)
    return d
  }

  afterEach(() => {
    for (const d of dirs) {
      rmSync(d, { recursive: true, force: true })
    }
    dirs.length = 0
  })

  it('writes board config to boards/{publicKey}/config.json', () => {
    const dir = tmpDir()
    const board: BoardConfig = { publicKey: '12D3KooWtestbso', bumpLimit: 500 }
    saveBoardConfig(dir, board)
    const written = readFileSync(join(dir, 'boards', '12D3KooWtestbso', 'config.json'), 'utf-8')
    expect(JSON.parse(written)).toEqual(board)
    expect(written.endsWith('\n')).toBe(true)
  })

  it('creates boards/ directory if missing', () => {
    const dir = tmpDir()
    saveBoardConfig(dir, { publicKey: '12D3KooWnewbso' })
    expect(existsSync(join(dir, 'boards', '12D3KooWnewbso', 'config.json'))).toBe(true)
  })

  it('overwrites existing board config', () => {
    const dir = tmpDir()
    saveBoardConfig(dir, { publicKey: '12D3KooWabso', bumpLimit: 300 })
    saveBoardConfig(dir, { publicKey: '12D3KooWabso', bumpLimit: 500 })
    const written = JSON.parse(readFileSync(join(dir, 'boards', '12D3KooWabso', 'config.json'), 'utf-8'))
    expect(written.bumpLimit).toBe(500)
  })

  it('does not leave a .tmp file after successful write', () => {
    const dir = tmpDir()
    saveBoardConfig(dir, { publicKey: '12D3KooWabso' })
    const filePath = join(dir, 'boards', '12D3KooWabso', 'config.json')
    expect(existsSync(filePath)).toBe(true)
    expect(existsSync(filePath + '.tmp')).toBe(false)
  })
})

describe('deleteBoardConfig', () => {
  const dirs: string[] = []

  function tmpDir(): string {
    const d = makeTmpDir()
    dirs.push(d)
    return d
  }

  afterEach(() => {
    for (const d of dirs) {
      rmSync(d, { recursive: true, force: true })
    }
    dirs.length = 0
  })

  it('deletes a board directory', () => {
    const dir = tmpDir()
    saveBoardConfig(dir, { publicKey: '12D3KooWabso' })
    expect(existsSync(join(dir, 'boards', '12D3KooWabso'))).toBe(true)

    deleteBoardConfig(dir, '12D3KooWabso')
    expect(existsSync(join(dir, 'boards', '12D3KooWabso'))).toBe(false)
  })

  it('throws when board not found', () => {
    const dir = tmpDir()
    mkdirSync(join(dir, 'boards'), { recursive: true })
    expect(() => deleteBoardConfig(dir, '12D3KooWmissingbso')).toThrow('Board "12D3KooWmissingbso" not found')
  })
})

describe('updateBoardConfig', () => {
  it('updates a single field on an existing board', () => {
    const board: BoardConfig = { publicKey: '12D3KooWabso', bumpLimit: 300 }
    const result = updateBoardConfig(board, { bumpLimit: 500 })
    expect(result.bumpLimit).toBe(500)
  })

  it('adds a new field to an existing board', () => {
    const board: BoardConfig = { publicKey: '12D3KooWabso' }
    const result = updateBoardConfig(board, { perPage: 25 })
    expect(result.perPage).toBe(25)
  })

  it('updates multiple fields at once', () => {
    const board: BoardConfig = { publicKey: '12D3KooWabso' }
    const result = updateBoardConfig(board, { perPage: 25, pages: 3 })
    expect(result.perPage).toBe(25)
    expect(result.pages).toBe(3)
  })

  it('resets a field to undefined', () => {
    const board: BoardConfig = { publicKey: '12D3KooWabso', bumpLimit: 500 }
    const result = updateBoardConfig(board, {}, ['bumpLimit'])
    expect(Object.hasOwn(result, 'bumpLimit')).toBe(false)
  })

  it('resets multiple fields', () => {
    const board: BoardConfig = { publicKey: '12D3KooWabso', perPage: 25, pages: 3, bumpLimit: 500, archivePurgeSeconds: 86400 }
    const result = updateBoardConfig(board, {}, ['perPage', 'bumpLimit'])
    expect(Object.hasOwn(result, 'perPage')).toBe(false)
    expect(Object.hasOwn(result, 'bumpLimit')).toBe(false)
    expect(result.pages).toBe(3)
    expect(result.archivePurgeSeconds).toBe(86400)
  })

  it('allows setting one field and resetting another simultaneously', () => {
    const board: BoardConfig = { publicKey: '12D3KooWabso', perPage: 25, bumpLimit: 300 }
    const result = updateBoardConfig(board, { perPage: 30 }, ['bumpLimit'])
    expect(result.perPage).toBe(30)
    expect(Object.hasOwn(result, 'bumpLimit')).toBe(false)
  })

  it('throws when setting and resetting the same field', () => {
    const board: BoardConfig = { publicKey: '12D3KooWabso' }
    expect(() => updateBoardConfig(board, { perPage: 25 }, ['perPage'])).toThrow(
      'Cannot set and reset the same field "perPage"',
    )
  })

  it('does not mutate the original board', () => {
    const board: BoardConfig = { publicKey: '12D3KooWabso', bumpLimit: 300 }
    const result = updateBoardConfig(board, { bumpLimit: 500 })
    expect(board.bumpLimit).toBe(300)
    expect(result.bumpLimit).toBe(500)
  })

  it('preserves the publicKey field', () => {
    const board: BoardConfig = { publicKey: '12D3KooWabso' }
    const result = updateBoardConfig(board, { bumpLimit: 500 })
    expect(result.publicKey).toBe('12D3KooWabso')
  })

  it('updates moderationReasons on a board', () => {
    const board: BoardConfig = { publicKey: '12D3KooWabso' }
    const result = updateBoardConfig(board, { moderationReasons: { archiveCapacity: 'custom' } })
    expect(result.moderationReasons?.archiveCapacity).toBe('custom')
  })

  it('resets moderationReasons on a board', () => {
    const board: BoardConfig = { publicKey: '12D3KooWabso', moderationReasons: { archiveCapacity: 'val' } }
    const result = updateBoardConfig(board, {}, ['moderationReasons'])
    expect(Object.hasOwn(result, 'moderationReasons')).toBe(false)
  })
})

describe('diffBoards', () => {
  it('detects added boards', () => {
    const oldConfig: MultiBoardConfig = { boards: [{ publicKey: '12D3KooWabso' }] }
    const newConfig: MultiBoardConfig = {
      boards: [{ publicKey: '12D3KooWabso' }, { publicKey: '12D3KooWbbso' }],
    }
    const diff = diffBoards(oldConfig, newConfig)
    expect(diff.added).toHaveLength(1)
    expect(diff.added[0].publicKey).toBe('12D3KooWbbso')
    expect(diff.removed).toHaveLength(0)
  })

  it('detects removed boards', () => {
    const oldConfig: MultiBoardConfig = {
      boards: [{ publicKey: '12D3KooWabso' }, { publicKey: '12D3KooWbbso' }],
    }
    const newConfig: MultiBoardConfig = { boards: [{ publicKey: '12D3KooWabso' }] }
    const diff = diffBoards(oldConfig, newConfig)
    expect(diff.added).toHaveLength(0)
    expect(diff.removed).toEqual(['12D3KooWbbso'])
  })

  it('detects both added and removed boards', () => {
    const oldConfig: MultiBoardConfig = {
      boards: [{ publicKey: '12D3KooWabso' }, { publicKey: '12D3KooWbbso' }],
    }
    const newConfig: MultiBoardConfig = {
      boards: [{ publicKey: '12D3KooWabso' }, { publicKey: '12D3KooWcbso' }],
    }
    const diff = diffBoards(oldConfig, newConfig)
    expect(diff.added).toHaveLength(1)
    expect(diff.added[0].publicKey).toBe('12D3KooWcbso')
    expect(diff.removed).toEqual(['12D3KooWbbso'])
  })

  it('returns empty diff when configs are identical', () => {
    const config: MultiBoardConfig = {
      boards: [{ publicKey: '12D3KooWabso' }, { publicKey: '12D3KooWbbso' }],
    }
    const diff = diffBoards(config, config)
    expect(diff.added).toHaveLength(0)
    expect(diff.removed).toHaveLength(0)
  })

  it('handles empty old config', () => {
    const oldConfig: MultiBoardConfig = { boards: [] }
    const newConfig: MultiBoardConfig = {
      boards: [{ publicKey: '12D3KooWabso' }],
    }
    const diff = diffBoards(oldConfig, newConfig)
    expect(diff.added).toHaveLength(1)
    expect(diff.removed).toHaveLength(0)
  })

  it('handles empty new config', () => {
    const oldConfig: MultiBoardConfig = {
      boards: [{ publicKey: '12D3KooWabso' }],
    }
    const newConfig: MultiBoardConfig = { boards: [] }
    const diff = diffBoards(oldConfig, newConfig)
    expect(diff.added).toHaveLength(0)
    expect(diff.removed).toEqual(['12D3KooWabso'])
  })

  it('preserves board config details in added boards', () => {
    const oldConfig: MultiBoardConfig = { boards: [] }
    const newConfig: MultiBoardConfig = {
      boards: [{ publicKey: '12D3KooWabso', bumpLimit: 500, perPage: 30 }],
    }
    const diff = diffBoards(oldConfig, newConfig)
    expect(diff.added[0]).toEqual({ publicKey: '12D3KooWabso', bumpLimit: 500, perPage: 30 })
  })

  it('detects changed boards when a field is modified', () => {
    const oldConfig: MultiBoardConfig = {
      boards: [{ publicKey: '12D3KooWabso', bumpLimit: 300 }],
    }
    const newConfig: MultiBoardConfig = {
      boards: [{ publicKey: '12D3KooWabso', bumpLimit: 500 }],
    }
    const diff = diffBoards(oldConfig, newConfig)
    expect(diff.added).toHaveLength(0)
    expect(diff.removed).toHaveLength(0)
    expect(diff.changed).toHaveLength(1)
    expect(diff.changed[0]).toEqual({ publicKey: '12D3KooWabso', bumpLimit: 500 })
  })

  it('detects changed boards when a no-archive moderation reason changes', () => {
    const oldConfig: MultiBoardConfig = {
      boards: [{ publicKey: '12D3KooWabso', moderationReasons: { purgeCapacity: 'old purge' } }],
    }
    const newConfig: MultiBoardConfig = {
      boards: [{ publicKey: '12D3KooWabso', moderationReasons: { purgeCapacity: 'new purge' } }],
    }
    expect(diffBoards(oldConfig, newConfig).changed).toHaveLength(1)
  })

  it('does not restart a board when only a deprecated bump-limit reason changes', () => {
    const oldConfig: MultiBoardConfig = {
      boards: [{ publicKey: '12D3KooWabso', moderationReasons: { archiveBumpLimit: 'old archive', lockBumpLimit: 'old lock' } }],
    }
    const newConfig: MultiBoardConfig = {
      boards: [{ publicKey: '12D3KooWabso', moderationReasons: { archiveBumpLimit: 'new archive', lockBumpLimit: 'new lock' } }],
    }
    expect(diffBoards(oldConfig, newConfig).changed).toHaveLength(0)
  })

  it('detects changed boards when a field is added', () => {
    const oldConfig: MultiBoardConfig = {
      boards: [{ publicKey: '12D3KooWabso' }],
    }
    const newConfig: MultiBoardConfig = {
      boards: [{ publicKey: '12D3KooWabso', perPage: 25 }],
    }
    const diff = diffBoards(oldConfig, newConfig)
    expect(diff.changed).toHaveLength(1)
    expect(diff.changed[0].perPage).toBe(25)
  })

  it('detects changed boards when a field is removed', () => {
    const oldConfig: MultiBoardConfig = {
      boards: [{ publicKey: '12D3KooWabso', bumpLimit: 300 }],
    }
    const newConfig: MultiBoardConfig = {
      boards: [{ publicKey: '12D3KooWabso' }],
    }
    const diff = diffBoards(oldConfig, newConfig)
    expect(diff.changed).toHaveLength(1)
    expect(diff.changed[0]).toEqual({ publicKey: '12D3KooWabso' })
  })

  it('returns empty changed when board configs are identical', () => {
    const config: MultiBoardConfig = {
      boards: [{ publicKey: '12D3KooWabso', bumpLimit: 300 }],
    }
    const diff = diffBoards(config, { ...config, boards: [{ publicKey: '12D3KooWabso', bumpLimit: 300 }] })
    expect(diff.changed).toHaveLength(0)
  })

  it('separates added, removed, and changed correctly', () => {
    const oldConfig: MultiBoardConfig = {
      boards: [{ publicKey: '12D3KooWabso', perPage: 10 }, { publicKey: '12D3KooWbbso' }],
    }
    const newConfig: MultiBoardConfig = {
      boards: [{ publicKey: '12D3KooWabso', perPage: 20 }, { publicKey: '12D3KooWcbso' }],
    }
    const diff = diffBoards(oldConfig, newConfig)
    expect(diff.added).toHaveLength(1)
    expect(diff.added[0].publicKey).toBe('12D3KooWcbso')
    expect(diff.removed).toEqual(['12D3KooWbbso'])
    expect(diff.changed).toHaveLength(1)
    expect(diff.changed[0]).toEqual({ publicKey: '12D3KooWabso', perPage: 20 })
  })

  it('detects moderationReasons changes', () => {
    const oldConfig: MultiBoardConfig = {
      boards: [{ publicKey: '12D3KooWabso', moderationReasons: { archiveCapacity: 'old' } }],
    }
    const newConfig: MultiBoardConfig = {
      boards: [{ publicKey: '12D3KooWabso', moderationReasons: { archiveCapacity: 'new' } }],
    }
    const diff = diffBoards(oldConfig, newConfig)
    expect(diff.changed).toHaveLength(1)
    expect(diff.changed[0].moderationReasons?.archiveCapacity).toBe('new')
  })

  it('no change when moderationReasons are identical', () => {
    const reasons = { archiveCapacity: 'same' }
    const config: MultiBoardConfig = {
      boards: [{ publicKey: '12D3KooWabso', moderationReasons: reasons }],
    }
    const diff = diffBoards(config, { ...config, boards: [{ publicKey: '12D3KooWabso', moderationReasons: { ...reasons } }] })
    expect(diff.changed).toHaveLength(0)
  })
})
