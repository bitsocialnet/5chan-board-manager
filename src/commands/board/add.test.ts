import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

vi.mock('../../board-validator.js', () => ({
  resolveHostedCommunities: vi.fn(),
}))

vi.mock('../../community-defaults.js', () => ({
  applyCommunityDefaultsToBoard: vi.fn(),
  BoardManagerSettingsSchema: { safeParse: vi.fn(() => ({ success: true, data: {} })) },
  CommunityDefaultsPresetBaseSchema: { safeParse: vi.fn(() => ({ success: true, data: {} })) },
  formatZodIssues: vi.fn(() => 'mock error'),
  getCommunityDefaultsPreset: vi.fn(),
  getParseCommunityEditOptions: vi.fn(),
  loadCommunityDefaultsPreset: vi.fn(),
  loadCommunityDefaultsPresetRaw: vi.fn(() => '{}'),
}))

vi.mock('../../preset-editor.js', () => ({
  flattenPreset: vi.fn(() => []),
  formatPresetDisplay: vi.fn(() => 'Preset defaults for "mock":'),
  openPresetInEditor: vi.fn(),
  parsePresetJsonc: vi.fn((raw: string) => JSON.parse(raw)),
}))

import { resolveHostedCommunities } from '../../board-validator.js'
import {
  applyCommunityDefaultsToBoard,
  getCommunityDefaultsPreset,
  loadCommunityDefaultsPreset,
} from '../../community-defaults.js'
import type { CommunityDefaultsPreset } from '../../community-defaults.js'
import { loadConfig, saveGlobalConfig } from '../../config-manager.js'
import { loadState } from '../../state.js'
import BoardAdd from './add.js'

const mockValidate = vi.mocked(resolveHostedCommunities)

/** The public key the fake RPC node hosts a name under. */
function keyOf(name: string): string {
  return '12D3KooW' + name.replace(/[^1-9A-HJ-NP-Za-km-z]/g, '')
}
const mockApplyDefaults = vi.mocked(applyCommunityDefaultsToBoard)
const mockGetPreset = vi.mocked(getCommunityDefaultsPreset)
const mockLoadPreset = vi.mocked(loadCommunityDefaultsPreset)

interface RunCommandOptions {
  interactive?: boolean
  interactiveResult?: CommunityDefaultsPreset | 'skip'
}

const DEFAULT_PRESET: CommunityDefaultsPreset = {
  boardSettings: { features: { noUpvotes: true } },
  boardManagerSettings: {
    perPage: 15,
    pages: 10,
    bumpLimit: 300,
    archivePurgeSeconds: 172800,
  },
}

function makeTmpDir(): string {
  return mkdtempSync(join(tmpdir(), 'board-add-test-'))
}

function writeBoardConfig(dir: string, board: { publicKey: string;[key: string]: unknown }): void {
  const boardDir = join(dir, 'boards', board.publicKey)
  mkdirSync(boardDir, { recursive: true })
  writeFileSync(join(boardDir, 'config.json'), JSON.stringify(board))
}

async function runCommand(
  args: string[],
  configDir: string,
  options: RunCommandOptions = {},
): Promise<{ stdout: string; stderr: string }> {
  let stdout = ''
  let stderr = ''

  const cmd = new BoardAdd(args, {} as never)
  Object.defineProperty(cmd, 'config', {
    value: {
      configDir,
      runHook: async () => ({ successes: [], failures: [] }),
    },
  })
  // Capture output
  cmd.log = (...logArgs: string[]) => {
    stdout += logArgs.join(' ') + '\n'
  }
  cmd.warn = ((...warnArgs: [string | Error]) => {
    stderr += String(warnArgs[0]) + '\n'
  }) as typeof cmd.warn
  ;(cmd as unknown as { isInteractive: () => boolean }).isInteractive = () => options.interactive ?? true
  ;(cmd as unknown as { promptInteractiveDefaults: (addresses: string[], preset: CommunityDefaultsPreset, rawJsonc: string) => Promise<CommunityDefaultsPreset | 'skip'> }).promptInteractiveDefaults = async (
    _addresses: string[],
    preset: CommunityDefaultsPreset,
    _rawJsonc: string,
  ) => options.interactiveResult ?? preset

  await cmd.run()

  return { stdout, stderr }
}

describe('board add command', () => {
  const dirs: string[] = []

  function tmpDir(): string {
    const d = makeTmpDir()
    dirs.push(d)
    return d
  }

  beforeEach(() => {
    mockValidate.mockReset()
    mockValidate.mockImplementation(async (names) =>
      names.map((name) => ({ name, publicKey: keyOf(name), address: name, started: true })))
    mockApplyDefaults.mockReset()
    mockApplyDefaults.mockResolvedValue({ applied: true, changedFields: ['features'] })
    mockGetPreset.mockReset()
    mockGetPreset.mockResolvedValue(DEFAULT_PRESET)
    mockLoadPreset.mockReset()
    mockLoadPreset.mockResolvedValue({
      boardSettings: { features: { requirePostLink: true } },
      boardManagerSettings: {
        perPage: 25,
      },
    })
  })

  afterEach(() => {
    for (const d of dirs) {
      rmSync(d, { recursive: true, force: true })
    }
    dirs.length = 0
  })

  it('adds a board to an empty config', async () => {
    const dir = tmpDir()
    await runCommand(['new-board.bso'], dir)

    const config = loadConfig(dir)
    expect(config.boards).toHaveLength(1)
    expect(config.boards[0]).toEqual({
      publicKey: '12D3KooWnewboardbso',
      perPage: 15,
      pages: 10,
      bumpLimit: 300,
      archivePurgeSeconds: 172800,
    })
  })

  it('validates board address before adding', async () => {
    const dir = tmpDir()
    await runCommand(['board.bso', '--rpc-url', 'ws://test:9138'], dir)

    expect(mockValidate).toHaveBeenCalledWith(['board.bso'], 'ws://test:9138')
  })

  it('uses rpcUrl from global.json when no --rpc-url is given', async () => {
    const dir = tmpDir()
    saveGlobalConfig(dir, { rpcUrl: 'ws://configured:9138' })
    await runCommand(['board.bso'], dir)

    expect(mockValidate).toHaveBeenCalledWith(['board.bso'], 'ws://configured:9138')
    expect(mockApplyDefaults.mock.calls[0][1]).toBe('ws://configured:9138')
  })

  it('applies defaults by default in interactive mode', async () => {
    const dir = tmpDir()
    await runCommand(['board.bso'], dir)
    expect(mockApplyDefaults).toHaveBeenCalledWith(
      '12D3KooWboardbso',
      'ws://localhost:9138',
      await mockGetPreset.mock.results[0].value,
    )
  })

  it('adds a board with per-board overrides', async () => {
    const dir = tmpDir()
    await runCommand([
      'board.bso',
      '--per-page', '25',
      '--pages', '5',
      '--bump-limit', '500',
      '--archive-purge-seconds', '86400',
    ], dir)

    const config = loadConfig(dir)
    expect(config.boards[0]).toEqual({
      publicKey: '12D3KooWboardbso',
      perPage: 25,
      pages: 5,
      bumpLimit: 500,
      archivePurgeSeconds: 86400,
    })
  })

  it('does not overwrite existing boards', async () => {
    const dir = tmpDir()
    writeBoardConfig(dir, { publicKey: '12D3KooWexistingbso' })

    await runCommand(['new.bso'], dir)

    const config = loadConfig(dir)
    expect(config.boards).toHaveLength(2)
    expect(config.boards.map((b) => b.publicKey).sort()).toEqual(['12D3KooWexistingbso', '12D3KooWnewbso'])
  })

  it('throws when board already exists', async () => {
    const dir = tmpDir()
    writeBoardConfig(dir, { publicKey: '12D3KooWdupbso' })

    await expect(runCommand(['dup.bso'], dir)).rejects.toThrow('already exists')
    expect(mockApplyDefaults).not.toHaveBeenCalled()
  })

  it('refuses to write over a board directory that does not load', async () => {
    const dir = tmpDir()
    const boardDir = join(dir, 'boards', '12D3KooWdupbso')
    mkdirSync(boardDir, { recursive: true })
    writeFileSync(join(boardDir, 'config.json'), '{ "publicKey": "12D3KooWdupbso", "bumpLimit": 5')
    // A directory already in the boards/<publicKey>/ layout, as after any earlier command
    writeFileSync(join(dir, '.layout-version'), '2\n')

    await expect(runCommand(['dup.bso'], dir)).rejects.toThrow(
      /Board "dup\.bso" already has a directory that does not load: .*remove it with "5chan board remove 12D3KooWdupbso"/,
    )
    expect(readFileSync(join(boardDir, 'config.json'), 'utf-8')).toBe('{ "publicKey": "12D3KooWdupbso", "bumpLimit": 5')
    expect(mockApplyDefaults).not.toHaveBeenCalled()
  })

  it('duplicate check runs before interactive prompt', async () => {
    const dir = tmpDir()
    writeBoardConfig(dir, { publicKey: '12D3KooWdupbso' })

    const promptSpy = vi.fn()
    const cmd = new BoardAdd(['dup.bso'], {} as never)
    Object.defineProperty(cmd, 'config', {
      value: {
        configDir: dir,
        runHook: async () => ({ successes: [], failures: [] }),
      },
    })
    cmd.log = () => {}
    ;(cmd as unknown as { isInteractive: () => boolean }).isInteractive = () => true
    ;(cmd as unknown as { promptInteractiveDefaults: typeof promptSpy }).promptInteractiveDefaults = promptSpy

    await expect(cmd.run()).rejects.toThrow('already exists')
    expect(promptSpy).not.toHaveBeenCalled()
    expect(mockGetPreset).not.toHaveBeenCalled()
  })

  it('errors when both apply and skip flags are provided', async () => {
    const dir = tmpDir()
    await expect(
      runCommand(['board.bso', '--apply-defaults', '--skip-apply-defaults'], dir),
    ).rejects.toThrow('Only one of --apply-defaults, --skip-apply-defaults, or --interactive-apply-defaults')
  })

  it('errors when apply and interactive flags are provided', async () => {
    const dir = tmpDir()
    await expect(
      runCommand(['board.bso', '--apply-defaults', '--interactive-apply-defaults'], dir),
    ).rejects.toThrow('Only one of --apply-defaults, --skip-apply-defaults, or --interactive-apply-defaults')
  })

  it('errors when skip and interactive flags are provided', async () => {
    const dir = tmpDir()
    await expect(
      runCommand(['board.bso', '--skip-apply-defaults', '--interactive-apply-defaults'], dir),
    ).rejects.toThrow('Only one of --apply-defaults, --skip-apply-defaults, or --interactive-apply-defaults')
  })

  it('errors when all three flags are provided', async () => {
    const dir = tmpDir()
    await expect(
      runCommand(['board.bso', '--apply-defaults', '--skip-apply-defaults', '--interactive-apply-defaults'], dir),
    ).rejects.toThrow('Only one of --apply-defaults, --skip-apply-defaults, or --interactive-apply-defaults')
  })

  it('errors when --interactive-apply-defaults is used in non-interactive mode', async () => {
    const dir = tmpDir()
    await expect(
      runCommand(['board.bso', '--interactive-apply-defaults'], dir, { interactive: false }),
    ).rejects.toThrow('--interactive-apply-defaults requires an interactive terminal (TTY)')
  })

  it('errors in non-interactive mode when no defaults decision flag is provided', async () => {
    const dir = tmpDir()
    await expect(runCommand(['board.bso'], dir, { interactive: false })).rejects.toThrow(
      'Non-interactive mode requires --apply-defaults or --skip-apply-defaults',
    )
  })

  it('skips applying defaults when --skip-apply-defaults is set', async () => {
    const dir = tmpDir()
    await runCommand(['board.bso', '--skip-apply-defaults'], dir, { interactive: false })
    expect(mockApplyDefaults).not.toHaveBeenCalled()
  })

  it('applies defaults in non-interactive mode when --apply-defaults is set', async () => {
    const dir = tmpDir()
    await runCommand(['board.bso', '--apply-defaults'], dir, { interactive: false })
    expect(mockApplyDefaults).toHaveBeenCalledOnce()
  })

  describe('bump limit in the page sort', () => {
    function presetWithSort(bumpLimit?: number): CommunityDefaultsPreset {
      return {
        boardSettings: {
          settings: {
            pages: { posts: [{ name: '@pkcprotocol/active-page-sort', options: { noBumpKeywords: 'sage', bumpLimit: '300' }, preloaded: true }] },
          },
        },
        boardManagerSettings: bumpLimit === undefined ? {} : { bumpLimit },
      }
    }

    function appliedSortOptions(): Record<string, string> | undefined {
      const applied = mockApplyDefaults.mock.calls[0][2]
      return applied.boardSettings.settings?.pages?.posts?.[0].options
    }

    it('applies the --bump-limit value instead of the preset\'s literal one', async () => {
      const dir = tmpDir()
      mockGetPreset.mockResolvedValue(presetWithSort(300))
      await runCommand(['board.bso', '--apply-defaults', '--bump-limit', '500'], dir, { interactive: false })

      expect(appliedSortOptions()).toEqual({ noBumpKeywords: 'sage', bumpLimit: '500' })
      expect(loadConfig(dir).boards[0].bumpLimit).toBe(500)
    })

    it('applies the preset\'s boardManagerSettings.bumpLimit', async () => {
      const dir = tmpDir()
      mockGetPreset.mockResolvedValue(presetWithSort(250))
      await runCommand(['board.bso', '--apply-defaults'], dir, { interactive: false })

      expect(appliedSortOptions()).toEqual({ noBumpKeywords: 'sage', bumpLimit: '250' })
    })

    it('falls back to the global default bump limit when the preset sets none', async () => {
      const dir = tmpDir()
      saveGlobalConfig(dir, { defaults: { bumpLimit: 400 } })
      mockGetPreset.mockResolvedValue(presetWithSort())
      await runCommand(['board.bso', '--apply-defaults'], dir, { interactive: false })

      expect(appliedSortOptions()).toEqual({ noBumpKeywords: 'sage', bumpLimit: '400' })
    })

    // The board's pages stay sorted by its old settings until it publishes again. The board
    // manager the daemon starts for the new board finds the sort already set, so only a hold in
    // its state.json keeps it from archiving by those pages.
    it('holds the new board\'s capacity archiving when applying the defaults changed its post sorts', async () => {
      const dir = tmpDir()
      mockGetPreset.mockResolvedValue(presetWithSort(300))
      mockApplyDefaults.mockResolvedValue({ applied: true, changedFields: ['settings'], holdArchivingUntilUpdatedAt: 1_800_000_000 })
      await runCommand(['board.bso', '--apply-defaults'], dir, { interactive: false })

      expect(loadState(join(dir, 'boards', keyOf('board.bso'), 'state.json')).holdArchivingUntilUpdatedAt).toBe(1_800_000_000)
      expect(loadConfig(dir).boards).toEqual([{ publicKey: keyOf('board.bso'), bumpLimit: 300 }])
    })

    it('writes no state when applying the defaults left the post sorts as they were', async () => {
      const dir = tmpDir()
      await runCommand(['board.bso', '--apply-defaults'], dir, { interactive: false })

      expect(existsSync(join(dir, 'boards', keyOf('board.bso'), 'state.json'))).toBe(false)
    })
  })

  it('skips defaults when interactive prompt returns skip', async () => {
    const dir = tmpDir()
    await runCommand(['board.bso'], dir, { interactiveResult: 'skip' })
    expect(mockApplyDefaults).not.toHaveBeenCalled()
  })

  it('applies modified preset when interactive prompt returns modified values', async () => {
    const dir = tmpDir()
    const modifiedPreset: CommunityDefaultsPreset = {
      boardSettings: { features: { noUpvotes: false } },
      boardManagerSettings: {
        perPage: 50,
        pages: 5,
        bumpLimit: 100,
        archivePurgeSeconds: 86400,
      },
    }
    await runCommand(['board.bso'], dir, { interactiveResult: modifiedPreset })
    expect(mockApplyDefaults).toHaveBeenCalledWith(
      '12D3KooWboardbso',
      'ws://localhost:9138',
      modifiedPreset,
    )

    const config = loadConfig(dir)
    expect(config.boards[0].perPage).toBe(50)
    expect(config.boards[0].pages).toBe(5)
    expect(config.boards[0].bumpLimit).toBe(100)
    expect(config.boards[0].archivePurgeSeconds).toBe(86400)
  })

  it('loads custom preset file when --defaults-preset is provided', async () => {
    const dir = tmpDir()
    const presetPath = join(dir, 'preset.json')
    writeFileSync(presetPath, JSON.stringify({
      boardSettings: { features: { noUpvotes: true } },
      boardManagerSettings: { perPage: 25 },
    }))

    await runCommand(
      ['board.bso', '--apply-defaults', '--defaults-preset', presetPath],
      dir,
      { interactive: false },
    )

    expect(mockLoadPreset).toHaveBeenCalledWith(presetPath)

    const config = loadConfig(dir)
    expect(config.boards[0].perPage).toBe(25)
  })

  it('fails command and does not add board if applying defaults fails', async () => {
    const dir = tmpDir()
    writeBoardConfig(dir, { publicKey: '12D3KooWexistingbso' })

    mockApplyDefaults.mockRejectedValue(new Error('no moderator rights'))
    await expect(
      runCommand(['new.bso', '--apply-defaults'], dir, { interactive: false }),
    ).rejects.toThrow('no moderator rights')

    const config = loadConfig(dir)
    expect(config.boards).toHaveLength(1)
    expect(config.boards[0].publicKey).toBe('12D3KooWexistingbso')
  })

  it('throws when validation fails', async () => {
    mockValidate.mockRejectedValue(new Error('Community not found'))
    const dir = tmpDir()

    await expect(runCommand(['bad.bso'], dir)).rejects.toThrow('Community not found')
  })

  it('prints confirmation message', async () => {
    const dir = tmpDir()
    const { stdout } = await runCommand(['board.bso'], dir)
    expect(stdout).toContain('Added board "board.bso"')
  })

  it('board config has no preset values when defaults are skipped', async () => {
    const dir = tmpDir()
    await runCommand(['board.bso', '--skip-apply-defaults'], dir, { interactive: false })

    const config = loadConfig(dir)
    expect(config.boards[0]).toEqual({ publicKey: '12D3KooWboardbso' })
  })

  it('cli flag overrides override interactive preset values', async () => {
    const dir = tmpDir()
    await runCommand(
      ['board.bso', '--per-page', '99'],
      dir,
      { interactiveResult: DEFAULT_PRESET },
    )

    const config = loadConfig(dir)
    expect(config.boards[0].perPage).toBe(99)
    expect(config.boards[0].pages).toBe(10)
  })

  it('creates board file in boards/ directory', async () => {
    const dir = tmpDir()
    await runCommand(['my-board.bso', '--skip-apply-defaults'], dir, { interactive: false })

    expect(existsSync(join(dir, 'boards', keyOf('my-board.bso'), 'config.json'))).toBe(true)
  })

  it('throws descriptive error for unknown flag', async () => {
    const dir = tmpDir()

    await expect(runCommand(['new.bso', '--title', 'My Board'], dir)).rejects.toThrow('Unknown option: --title')
  })

  it('mentions bitsocial-cli in unknown flag error', async () => {
    const dir = tmpDir()

    await expect(runCommand(['new.bso', '--title', 'My Board'], dir)).rejects.toThrow('bitsocial-cli')
  })

  it('mentions 5chan settings in unknown flag error', async () => {
    const dir = tmpDir()

    await expect(runCommand(['new.bso', '--title', 'My Board'], dir)).rejects.toThrow('5chan settings')
  })

  describe('boards are stored under the public key', () => {
    it('writes boards/<publicKey>/config.json for a board added by name', async () => {
      const dir = tmpDir()
      await runCommand(['named.bso', '--skip-apply-defaults'], dir, { interactive: false })

      expect(existsSync(join(dir, 'boards', keyOf('named.bso'), 'config.json'))).toBe(true)
      expect(existsSync(join(dir, 'boards', 'named.bso'))).toBe(false)
      expect(loadConfig(dir).boards).toEqual([{ publicKey: keyOf('named.bso') }])
    })

    it('refuses a board already configured, whether it is given by name or by key', async () => {
      const dir = tmpDir()
      writeBoardConfig(dir, { publicKey: keyOf('named.bso') })
      mockValidate.mockImplementation(async (refs) =>
        refs.map(() => ({ name: 'named.bso', publicKey: keyOf('named.bso'), address: 'named.bso', started: true })))

      await expect(runCommand(['named.bso', '--skip-apply-defaults'], dir, { interactive: false }))
        .rejects.toThrow('Board "named.bso" already exists in config')
      await expect(runCommand([keyOf('named.bso'), '--skip-apply-defaults'], dir, { interactive: false }))
        .rejects.toThrow('already exists in config')
    })

    it('refuses a name and a key of the same community in one invocation', async () => {
      const dir = tmpDir()
      mockValidate.mockImplementation(async (refs) =>
        refs.map(() => ({ name: 'named.bso', publicKey: keyOf('named.bso'), address: 'named.bso', started: true })))

      await expect(runCommand(['named.bso', keyOf('named.bso'), '--skip-apply-defaults'], dir, { interactive: false }))
        .rejects.toThrow(`"named.bso" and "${keyOf('named.bso')}" are the same community`)
      expect(loadConfig(dir).boards).toEqual([])
    })

    it('applies the preset to the community by the public key the board is saved under', async () => {
      const dir = tmpDir()
      await runCommand(['named.bso', '--apply-defaults'], dir, { interactive: false })
      expect(mockApplyDefaults.mock.calls[0]?.[0]).toBe(keyOf('named.bso'))
    })
  })

  describe('multiple addresses', () => {
    it('adds multiple boards in one invocation', async () => {
      const dir = tmpDir()
      await runCommand(['a.bso', 'b.bso', 'c.bso'], dir)

      const config = loadConfig(dir)
      expect(config.boards.map((b) => b.publicKey).sort()).toEqual(['12D3KooWabso', '12D3KooWbbso', '12D3KooWcbso'])
    })

    it('validates every supplied address with the same rpc url', async () => {
      const dir = tmpDir()
      await runCommand(
        ['a.bso', 'b.bso', 'c.bso', '--apply-defaults', '--rpc-url', 'ws://x:1'],
        dir,
        { interactive: false },
      )

      expect(mockValidate.mock.calls).toEqual([[['a.bso', 'b.bso', 'c.bso'], 'ws://x:1']])
    })

    it('applies defaults to every supplied address', async () => {
      const dir = tmpDir()
      await runCommand(
        ['a.bso', 'b.bso', '--apply-defaults'],
        dir,
        { interactive: false },
      )

      expect(mockApplyDefaults).toHaveBeenCalledTimes(2)
      expect(mockApplyDefaults.mock.calls.map((c) => c[0])).toEqual([keyOf('a.bso'), keyOf('b.bso')])
    })

    it('writes the same per-flag overrides to every board', async () => {
      const dir = tmpDir()
      await runCommand(
        ['a.bso', 'b.bso', '--per-page', '99', '--skip-apply-defaults'],
        dir,
        { interactive: false },
      )

      const config = loadConfig(dir)
      const a = config.boards.find((b) => b.publicKey === '12D3KooWabso')
      const b = config.boards.find((b) => b.publicKey === '12D3KooWbbso')
      expect(a?.perPage).toBe(99)
      expect(b?.perPage).toBe(99)
    })

    it('errors when the supplied list contains duplicates', async () => {
      const dir = tmpDir()
      await expect(
        runCommand(['a.bso', 'a.bso'], dir, { interactive: false }),
      ).rejects.toThrow('Duplicate address in arguments: "a.bso"')
      expect(mockValidate).not.toHaveBeenCalled()
      expect(mockApplyDefaults).not.toHaveBeenCalled()
    })

    it('errors and writes nothing when any address already exists', async () => {
      const dir = tmpDir()
      writeBoardConfig(dir, { publicKey: '12D3KooWbbso' })

      await expect(
        runCommand(['a.bso', 'b.bso', 'c.bso', '--apply-defaults'], dir, { interactive: false }),
      ).rejects.toThrow('"b.bso" already exists')

      const config = loadConfig(dir)
      expect(config.boards.map((b) => b.publicKey)).toEqual(['12D3KooWbbso'])
      expect(mockApplyDefaults).not.toHaveBeenCalled()
    })

    it('lists every existing conflict in the error message', async () => {
      const dir = tmpDir()
      writeBoardConfig(dir, { publicKey: '12D3KooWabso' })
      writeBoardConfig(dir, { publicKey: '12D3KooWcbso' })

      await expect(
        runCommand(['a.bso', 'b.bso', 'c.bso', '--apply-defaults'], dir, { interactive: false }),
      ).rejects.toThrow(/"a\.bso", "c\.bso" already exist/)
    })

    it('aborts adding remaining boards if applying defaults fails midway', async () => {
      const dir = tmpDir()
      mockApplyDefaults.mockReset()
      mockApplyDefaults
        .mockResolvedValueOnce({ applied: true, changedFields: ['features'] })
        .mockRejectedValueOnce(new Error('rpc broke'))

      await expect(
        runCommand(['a.bso', 'b.bso', 'c.bso', '--apply-defaults'], dir, { interactive: false }),
      ).rejects.toThrow('rpc broke')

      const config = loadConfig(dir)
      // a.bso was saved before the failure; b.bso and c.bso were not
      expect(config.boards.map((b) => b.publicKey)).toEqual(['12D3KooWabso'])
    })

    it('shows a single interactive prompt covering every address', async () => {
      const dir = tmpDir()
      const promptSpy = vi.fn(async (_addresses: string[], preset: CommunityDefaultsPreset) => preset)

      const cmd = new BoardAdd(['a.bso', 'b.bso'], {} as never)
      Object.defineProperty(cmd, 'config', {
        value: {
          configDir: dir,
          runHook: async () => ({ successes: [], failures: [] }),
        },
      })
      cmd.log = () => {}
      ;(cmd as unknown as { isInteractive: () => boolean }).isInteractive = () => true
      ;(cmd as unknown as { promptInteractiveDefaults: typeof promptSpy }).promptInteractiveDefaults = promptSpy

      await cmd.run()

      expect(promptSpy).toHaveBeenCalledTimes(1)
      expect(promptSpy.mock.calls[0][0]).toEqual(['a.bso', 'b.bso'])
    })

    it('errors if no address is supplied', async () => {
      const dir = tmpDir()
      await expect(runCommand([], dir, { interactive: false })).rejects.toThrow()
    })
  })
})
