import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { FSWatcher } from 'chokidar'
import { daemonLogger } from './daemon-logger.js'
import Logger, { type LogEntry } from '@pkcprotocol/pkc-logger'
import { startBoardManagers } from './board-managers.js'
import { loadConfig, saveBoardConfig, saveGlobalConfig } from './config-manager.js'
import type { BoardManagerOptions, BoardManagerResult, MultiBoardConfig } from './types.js'

vi.mock('./board-manager.js', () => ({
  startBoardManager: vi.fn(),
}))

import { startBoardManager } from './board-manager.js'

const mockStartBoardManager = vi.mocked(startBoardManager)

// Watcher-driven tests poll for up to 30s (see waitForReload); when every core
// is saturated (full-suite parallel workers plus other builds on the machine)
// the watcher's poll timers can starve for several seconds, so both the poll
// window and the test timeout need generous headroom. Healthy runs still
// finish in a few hundred ms — the poll returns as soon as the state matches.
vi.setConfig({ testTimeout: 60_000 })

function makeStopFn(): BoardManagerResult['stop'] {
  return vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
}

// Poll until the watcher pipeline (chokidar awaitWriteFinish + debounce +
// handleConfigChange) has produced the expected state, instead of sleeping a
// fixed amount — fs-event latency varies wildly with machine load.
function waitForReload(assertions: () => void): Promise<void> {
  return vi.waitFor(assertions, { timeout: 30_000, interval: 50 })
}

function makeTmpDir(): string {
  return mkdtempSync(join(tmpdir(), 'board-managers-test-'))
}

function writeGlobalConfig(dir: string, config: unknown): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'global.json'), JSON.stringify(config))
}

function writeBoardConfig(dir: string, board: { publicKey: string;[key: string]: unknown }): void {
  const boardDir = join(dir, 'boards', board.publicKey)
  mkdirSync(boardDir, { recursive: true })
  writeFileSync(join(boardDir, 'config.json'), JSON.stringify(board))
}

describe('startBoardManagers', () => {
  const dirs: string[] = []

  function tmpDir(): string {
    const d = makeTmpDir()
    dirs.push(d)
    return d
  }

  beforeEach(() => {
    mockStartBoardManager.mockReset()
  })

  afterEach(async () => {
    for (const d of dirs) {
      rmSync(d, { recursive: true, force: true })
    }
    dirs.length = 0
  })

  it('starts board managers for all boards in initial config', async () => {
    const stopA = makeStopFn()
    const stopB = makeStopFn()
    mockStartBoardManager
      .mockResolvedValueOnce({ stop: stopA })
      .mockResolvedValueOnce({ stop: stopB })

    const dir = tmpDir()
    writeBoardConfig(dir, { publicKey: '12D3KooWabso' })
    writeBoardConfig(dir, { publicKey: '12D3KooWbbso' })
    const config: MultiBoardConfig = {
      boards: [{ publicKey: '12D3KooWabso' }, { publicKey: '12D3KooWbbso' }],
    }

    const manager = await startBoardManagers(dir, config)

    expect(manager.boardManagers.size).toBe(2)
    expect(manager.boardManagers.has('12D3KooWabso')).toBe(true)
    expect(manager.boardManagers.has('12D3KooWbbso')).toBe(true)
    expect(manager.errors.size).toBe(0)

    await manager.stop()
  })

  it('records failed boards in errors map and continues', async () => {
    mockStartBoardManager
      .mockRejectedValueOnce(new Error('connection refused'))
      .mockResolvedValueOnce({ stop: makeStopFn() })

    const dir = tmpDir()
    writeBoardConfig(dir, { publicKey: '12D3KooWabso' })
    writeBoardConfig(dir, { publicKey: '12D3KooWbbso' })
    const config: MultiBoardConfig = {
      boards: [{ publicKey: '12D3KooWabso' }, { publicKey: '12D3KooWbbso' }],
    }

    const manager = await startBoardManagers(dir, config)

    expect(manager.boardManagers.size).toBe(1)
    expect(manager.boardManagers.has('12D3KooWbbso')).toBe(true)
    expect(manager.errors.size).toBe(1)
    expect(manager.errors.get('12D3KooWabso')?.message).toBe('connection refused')

    await manager.stop()
  })

  it('throws AggregateError when all boards fail to start', async () => {
    mockStartBoardManager
      .mockRejectedValueOnce(new Error('connection refused'))
      .mockRejectedValueOnce(new Error('timeout'))

    const dir = tmpDir()
    writeBoardConfig(dir, { publicKey: '12D3KooWabso' })
    writeBoardConfig(dir, { publicKey: '12D3KooWbbso' })
    const config: MultiBoardConfig = {
      boards: [{ publicKey: '12D3KooWabso' }, { publicKey: '12D3KooWbbso' }],
    }

    await expect(startBoardManagers(dir, config)).rejects.toThrow(
      'All 2 board(s) failed to start',
    )
  })

  it('starts with empty config', async () => {
    const dir = tmpDir()
    mkdirSync(join(dir, 'boards'), { recursive: true })
    const config: MultiBoardConfig = { boards: [] }

    const manager = await startBoardManagers(dir, config)

    expect(manager.boardManagers.size).toBe(0)
    expect(manager.errors.size).toBe(0)

    await manager.stop()
  })

  it('starts with empty config when boards directory does not exist', async () => {
    const dir = tmpDir()
    // Do NOT create boards/ directory — startBoardManagers should create it
    const config: MultiBoardConfig = { boards: [] }

    const manager = await startBoardManagers(dir, config)

    expect(manager.boardManagers.size).toBe(0)
    expect(manager.errors.size).toBe(0)
    expect(existsSync(join(dir, 'boards'))).toBe(true)

    await manager.stop()
  })

  it('passes correct options to startBoardManager', async () => {
    mockStartBoardManager.mockResolvedValue({ stop: makeStopFn() })

    const dir = tmpDir()
    writeBoardConfig(dir, { publicKey: '12D3KooWxbso', bumpLimit: 500 })
    const config: MultiBoardConfig = {
      rpcUrl: 'ws://test:9138',
      defaults: { perPage: 20 },
      boards: [{ publicKey: '12D3KooWxbso', bumpLimit: 500 }],
    }

    const manager = await startBoardManagers(dir, config)

    const opts = mockStartBoardManager.mock.calls[0][0] as BoardManagerOptions
    expect(opts.communityPublicKey).toBe('12D3KooWxbso')
    expect(opts.pkcRpcUrl).toBe('ws://test:9138')
    expect(opts.boardDir).toBe(join(dir, 'boards', '12D3KooWxbso'))
    expect(opts.perPage).toBe(20)
    expect(opts.bumpLimit).toBe(500)

    await manager.stop()
  })

  describe('hot-reload', () => {
    it('picks up boards added after starting with zero boards', async () => {
      const stopNew = makeStopFn()
      mockStartBoardManager.mockResolvedValueOnce({ stop: stopNew })

      const dir = tmpDir()
      const config: MultiBoardConfig = { boards: [] }

      const manager = await startBoardManagers(dir, config)
      expect(manager.boardManagers.size).toBe(0)

      // Add a board config file (simulating "5chan board add")
      writeBoardConfig(dir, { publicKey: '12D3KooWnewbso' })

      await waitForReload(() => {
        expect(manager.boardManagers.size).toBe(1)
        expect(manager.boardManagers.has('12D3KooWnewbso')).toBe(true)
      })

      await manager.stop()
    })

    it('starts new board managers when boards are added to config', async () => {
      const stopA = makeStopFn()
      const stopNew = makeStopFn()
      mockStartBoardManager
        .mockResolvedValueOnce({ stop: stopA })
        .mockResolvedValueOnce({ stop: stopNew })

      const dir = tmpDir()
      writeBoardConfig(dir, { publicKey: '12D3KooWabso' })
      const config: MultiBoardConfig = {
        boards: [{ publicKey: '12D3KooWabso' }],
      }

      const manager = await startBoardManagers(dir, config)
      expect(manager.boardManagers.size).toBe(1)

      // Add new board config file
      writeBoardConfig(dir, { publicKey: '12D3KooWnewbso' })

      await waitForReload(() => {
        expect(manager.boardManagers.size).toBe(2)
        expect(manager.boardManagers.has('12D3KooWnewbso')).toBe(true)
      })

      await manager.stop()
    })

    it('restarts an identically configured board whose state lock was removed and replaced', async () => {
      const stop = makeStopFn()
      const first = { stop, ownsState: () => false }
      mockStartBoardManager.mockResolvedValueOnce(first).mockResolvedValueOnce({ stop: makeStopFn() })
      const dir = tmpDir()
      const board = { publicKey: '12D3KooWabso' }
      writeBoardConfig(dir, board)
      const manager = await startBoardManagers(dir, { boards: [board] })
      try {
        writeBoardConfig(dir, board)
        await waitForReload(() => {
          expect(stop).toHaveBeenCalledOnce()
          expect(mockStartBoardManager).toHaveBeenCalledTimes(2)
        })
      } finally {
        await manager.stop()
      }
    })

    it('restarts board managers when board config changes', async () => {
      const stopA = makeStopFn()
      const stopNew = makeStopFn()
      mockStartBoardManager
        .mockResolvedValueOnce({ stop: stopA })
        .mockResolvedValueOnce({ stop: stopNew })

      const dir = tmpDir()
      writeBoardConfig(dir, { publicKey: '12D3KooWabso', bumpLimit: 300 })
      const config: MultiBoardConfig = {
        boards: [{ publicKey: '12D3KooWabso', bumpLimit: 300 }],
      }

      const manager = await startBoardManagers(dir, config)
      expect(manager.boardManagers.size).toBe(1)

      // Update board config file with changed bumpLimit
      writeBoardConfig(dir, { publicKey: '12D3KooWabso', bumpLimit: 500 })

      await waitForReload(() => {
        expect(stopA).toHaveBeenCalledOnce()
        expect(mockStartBoardManager).toHaveBeenCalledTimes(2)
        expect(manager.boardManagers.size).toBe(1)
        expect(manager.boardManagers.has('12D3KooWabso')).toBe(true)
      })

      await manager.stop()
    })

    it('restarts all boards when userAgent changes in global config', async () => {
      const stopA = makeStopFn()
      const stopNew = makeStopFn()
      mockStartBoardManager
        .mockResolvedValueOnce({ stop: stopA })
        .mockResolvedValueOnce({ stop: stopNew })

      const dir = tmpDir()
      writeGlobalConfig(dir, { userAgent: 'old-agent:1.0' })
      writeBoardConfig(dir, { publicKey: '12D3KooWabso' })
      const config: MultiBoardConfig = {
        userAgent: 'old-agent:1.0',
        boards: [{ publicKey: '12D3KooWabso' }],
      }

      const manager = await startBoardManagers(dir, config)
      expect(manager.boardManagers.size).toBe(1)

      // Update global config with changed userAgent
      writeGlobalConfig(dir, { userAgent: 'new-agent:2.0' })

      await waitForReload(() => {
        expect(stopA).toHaveBeenCalledOnce()
        expect(mockStartBoardManager).toHaveBeenCalledTimes(2)
      })

      await manager.stop()
    })

    it('records error when restart of changed board fails', async () => {
      const stopA = makeStopFn()
      mockStartBoardManager
        .mockResolvedValueOnce({ stop: stopA })
        .mockRejectedValueOnce(new Error('restart failed'))

      const dir = tmpDir()
      writeBoardConfig(dir, { publicKey: '12D3KooWabso', bumpLimit: 300 })
      const config: MultiBoardConfig = {
        boards: [{ publicKey: '12D3KooWabso', bumpLimit: 300 }],
      }

      const manager = await startBoardManagers(dir, config)
      expect(manager.boardManagers.size).toBe(1)

      // Update board config file with changed bumpLimit
      writeBoardConfig(dir, { publicKey: '12D3KooWabso', bumpLimit: 500 })

      await waitForReload(() => {
        expect(stopA).toHaveBeenCalledOnce()
        expect(manager.boardManagers.has('12D3KooWabso')).toBe(false)
        expect(manager.errors.size).toBe(1)
        expect(manager.errors.get('12D3KooWabso')?.message).toBe('restart failed')
      })

      await manager.stop()
    })

    it('picks up boards added via saveBoardConfig (real atomic-write path)', async () => {
      // Regression test for the Linux recursive fs.watch race: when `5chan board add`
      // creates `boards/<addr>/` and writes `config.json` back-to-back, the inotify
      // event for the inner file can be lost because the recursive watch on the
      // newly-created subdirectory is registered asynchronously. This test exercises
      // the exact atomic-write path (mkdir → write .tmp → rename) that the CLI uses,
      // so it fails under native fs.watch on affected systems and passes under
      // chokidar (which manages per-subdir watches explicitly).
      const stopNew = makeStopFn()
      mockStartBoardManager.mockResolvedValueOnce({ stop: stopNew })

      const dir = tmpDir()
      const manager = await startBoardManagers(dir, { boards: [] })
      expect(manager.boardManagers.size).toBe(0)

      saveBoardConfig(dir, { publicKey: '12D3KooWnewbso' })

      await waitForReload(() => {
        expect(manager.boardManagers.size).toBe(1)
        expect(manager.boardManagers.has('12D3KooWnewbso')).toBe(true)
      })

      await manager.stop()
    })

    it('stops board managers when boards are removed from config', async () => {
      const stopA = makeStopFn()
      const stopB = makeStopFn()
      mockStartBoardManager
        .mockResolvedValueOnce({ stop: stopA })
        .mockResolvedValueOnce({ stop: stopB })

      const dir = tmpDir()
      writeBoardConfig(dir, { publicKey: '12D3KooWabso' })
      writeBoardConfig(dir, { publicKey: '12D3KooWbbso' })
      const config: MultiBoardConfig = {
        boards: [{ publicKey: '12D3KooWabso' }, { publicKey: '12D3KooWbbso' }],
      }

      const manager = await startBoardManagers(dir, config)
      expect(manager.boardManagers.size).toBe(2)

      // Remove board config directory
      rmSync(join(dir, 'boards', '12D3KooWbbso'), { recursive: true })

      await waitForReload(() => {
        expect(manager.boardManagers.size).toBe(1)
        expect(manager.boardManagers.has('12D3KooWabso')).toBe(true)
        expect(manager.boardManagers.has('12D3KooWbbso')).toBe(false)
        expect(stopB).toHaveBeenCalledOnce()
      })

      await manager.stop()
    })

    it('does not drop a config change that arrives during an active reload', async () => {
      // Regression test: handleConfigChange used to bail out when a reload was
      // already running, silently dropping the change until the next unrelated
      // fs event. The change must instead be queued and applied right after.
      const stopA = makeStopFn()
      const stopB = makeStopFn()
      let releaseFirstStart!: () => void
      const firstStartGate = new Promise<void>((resolve) => {
        releaseFirstStart = resolve
      })
      mockStartBoardManager
        .mockImplementationOnce(async () => {
          await firstStartGate
          return { stop: stopA }
        })
        .mockResolvedValueOnce({ stop: stopB })

      const dir = tmpDir()
      const manager = await startBoardManagers(dir, { boards: [] })

      // First change starts a reload that blocks inside startBoardManager
      writeBoardConfig(dir, { publicKey: '12D3KooWabso' })
      await waitForReload(() => {
        expect(mockStartBoardManager).toHaveBeenCalledTimes(1)
      })

      // Second change arrives while that reload is still in progress; wait long
      // enough for its watcher event + debounce to fire into the reload window
      writeBoardConfig(dir, { publicKey: '12D3KooWbbso' })
      await new Promise((r) => setTimeout(r, 1500))
      expect(mockStartBoardManager).toHaveBeenCalledTimes(1)

      releaseFirstStart()

      await waitForReload(() => {
        expect(manager.boardManagers.size).toBe(2)
        expect(manager.boardManagers.has('12D3KooWabso')).toBe(true)
        expect(manager.boardManagers.has('12D3KooWbbso')).toBe(true)
      })

      await manager.stop()
    })
  })

  describe('stop()', () => {
    it('calls stop on all board managers', async () => {
      const stopA = makeStopFn()
      const stopB = makeStopFn()
      mockStartBoardManager
        .mockResolvedValueOnce({ stop: stopA })
        .mockResolvedValueOnce({ stop: stopB })

      const dir = tmpDir()
      writeBoardConfig(dir, { publicKey: '12D3KooWabso' })
      writeBoardConfig(dir, { publicKey: '12D3KooWbbso' })
      const config: MultiBoardConfig = {
        boards: [{ publicKey: '12D3KooWabso' }, { publicKey: '12D3KooWbbso' }],
      }

      const manager = await startBoardManagers(dir, config)
      await manager.stop()

      expect(stopA).toHaveBeenCalledOnce()
      expect(stopB).toHaveBeenCalledOnce()
    })

    it('is resilient to individual stop failures', async () => {
      const stopA = vi.fn<() => Promise<void>>().mockRejectedValue(new Error('cleanup fail'))
      const stopB = makeStopFn()
      mockStartBoardManager
        .mockResolvedValueOnce({ stop: stopA })
        .mockResolvedValueOnce({ stop: stopB })

      const dir = tmpDir()
      writeBoardConfig(dir, { publicKey: '12D3KooWabso' })
      writeBoardConfig(dir, { publicKey: '12D3KooWbbso' })
      const config: MultiBoardConfig = {
        boards: [{ publicKey: '12D3KooWabso' }, { publicKey: '12D3KooWbbso' }],
      }

      const manager = await startBoardManagers(dir, config)
      // Should not throw even though stopA fails
      await manager.stop()

      expect(stopA).toHaveBeenCalledOnce()
      expect(stopB).toHaveBeenCalledOnce()
    })
  })

  describe('log tags', () => {
    // The supervisor's lines about a board carry the same tags as the board's own lines, so a
    // search for a board's public key also shows why it was stopped or failed to start.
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

    const tagsOf = (text: string) => {
      const matching = entries.filter((entry) => entry.msg.includes(text))
      if (matching.length === 0) throw new Error(`no log line containing "${text}" in:\n${entries.map((e) => e.msg).join('\n')}`)
      return matching.map((entry) => entry.tags)
    }

    it('tags start lines with the public key, the name not being known before a board has started', async () => {
      mockStartBoardManager.mockResolvedValue({ name: 'a.bso', stop: makeStopFn() })
      const dir = tmpDir()
      writeBoardConfig(dir, { publicKey: '12D3KooWabso' })

      const manager = await startBoardManagers(dir, loadConfig(dir))
      await manager.stop()

      expect(tagsOf('starting board manager for 12D3KooWabso')).toEqual([{ publicKey: '12D3KooWabso' }])
    })

    it('tags a start failure with the public key', async () => {
      mockStartBoardManager
        .mockResolvedValueOnce({ stop: makeStopFn() })
        .mockRejectedValueOnce(new Error('RPC unavailable'))
      const dir = tmpDir()
      writeBoardConfig(dir, { publicKey: '12D3KooWabso' })
      writeBoardConfig(dir, { publicKey: '12D3KooWbbso' })

      const manager = await startBoardManagers(dir, loadConfig(dir))
      await manager.stop()

      expect(tagsOf('failed to start board manager for 12D3KooWbbso')).toEqual([{ publicKey: '12D3KooWbbso' }])
    })

    it('tags the stop and restart lines of a changed board with its key and name, also when the restart fails', async () => {
      mockStartBoardManager
        .mockResolvedValueOnce({ name: 'a.bso', stop: vi.fn<() => Promise<void>>().mockRejectedValue(new Error('unsubscribe lost')) })
        .mockRejectedValueOnce(new Error('RPC unavailable'))
      const dir = tmpDir()
      writeBoardConfig(dir, { publicKey: '12D3KooWabso', bumpLimit: 300 })
      const manager = await startBoardManagers(dir, loadConfig(dir))

      writeBoardConfig(dir, { publicKey: '12D3KooWabso', bumpLimit: 400 })
      await waitForReload(() => {
        expect(manager.errors.get('12D3KooWabso')?.message).toBe('RPC unavailable')
      })
      await manager.stop()

      const tagged = { publicKey: '12D3KooWabso', name: 'a.bso' }
      expect(tagsOf('stopping board manager for changed board')).toEqual([tagged])
      expect(tagsOf('failed to stop board manager for')).toEqual([tagged])
      // The board is down by now: the name is the one its manager last reported
      expect(tagsOf('starting board manager for changed board')).toEqual([tagged])
      expect(tagsOf('failed to start board manager for')).toEqual([tagged])
    })

    it('drops the name from the lines of a running board that lost it', async () => {
      const running: { name?: string; stop: () => Promise<void> } = { name: 'a.bso', stop: makeStopFn() }
      mockStartBoardManager
        .mockResolvedValueOnce(running)
        .mockResolvedValue({ stop: makeStopFn() })
      const dir = tmpDir()
      writeBoardConfig(dir, { publicKey: '12D3KooWabso', bumpLimit: 300 })
      writeBoardConfig(dir, { publicKey: '12D3KooWbbso' })
      const manager = await startBoardManagers(dir, loadConfig(dir))

      // A line about the running board, which remembers its name
      rmSync(join(dir, 'boards', '12D3KooWbbso'), { recursive: true })
      saveGlobalConfig(dir, { userAgent: 'first-change' })
      await waitForReload(() => {
        expect(mockStartBoardManager).toHaveBeenCalledTimes(3)
      })
      expect(tagsOf('stopping board manager for changed board')).toEqual([{ publicKey: '12D3KooWabso', name: 'a.bso' }])

      // Its replacement runs without a name: the community's name was removed
      saveGlobalConfig(dir, { userAgent: 'second-change' })
      await waitForReload(() => {
        expect(mockStartBoardManager).toHaveBeenCalledTimes(4)
      })
      await manager.stop()

      expect(tagsOf('stopping board manager for changed board')).toEqual([
        { publicKey: '12D3KooWabso', name: 'a.bso' },
        { publicKey: '12D3KooWabso' },
      ])
    })

    it('tags the lines of a removed board and of shutdown', async () => {
      mockStartBoardManager
        .mockResolvedValueOnce({ name: 'a.bso', stop: makeStopFn() })
        .mockResolvedValueOnce({ stop: vi.fn<() => Promise<void>>().mockRejectedValue(new Error('cleanup fail')) })
      const dir = tmpDir()
      writeBoardConfig(dir, { publicKey: '12D3KooWabso' })
      writeBoardConfig(dir, { publicKey: '12D3KooWbbso' })
      const manager = await startBoardManagers(dir, loadConfig(dir))

      rmSync(join(dir, 'boards', '12D3KooWabso'), { recursive: true })
      await waitForReload(() => {
        expect(manager.boardManagers.has('12D3KooWabso')).toBe(false)
      })
      await manager.stop()

      expect(tagsOf('stopping board manager for removed board')).toEqual([{ publicKey: '12D3KooWabso', name: 'a.bso' }])
      // A board without a name: no name tag, and never an empty one
      expect(tagsOf('error stopping board manager for 12D3KooWbbso')).toEqual([{ publicKey: '12D3KooWbbso' }])
    })

    it('leaves lines that are not about one board untagged', async () => {
      mockStartBoardManager.mockResolvedValue({ name: 'a.bso', stop: makeStopFn() })
      const dir = tmpDir()
      writeBoardConfig(dir, { publicKey: '12D3KooWabso' })
      const manager = await startBoardManagers(dir, loadConfig(dir))

      writeBoardConfig(dir, { publicKey: '12D3KooWbbso' })
      await waitForReload(() => {
        expect(manager.boardManagers.size).toBe(2)
      })
      await manager.stop()

      expect(tagsOf('config reloaded:')).toEqual([{}])
    })
  })

  describe('board directories that fail to load', () => {
    // A board's directory is named after its community's public key and its config names the
    // same key. One that does not load must not take the other boards down.
    it('starts the other boards when one directory names another key', async () => {
      mockStartBoardManager.mockResolvedValue({ stop: makeStopFn() })

      const dir = tmpDir()
      writeBoardConfig(dir, { publicKey: '12D3KooWabso' })
      mkdirSync(join(dir, 'boards', '12D3KooWcopied'), { recursive: true })
      writeFileSync(join(dir, 'boards', '12D3KooWcopied', 'config.json'), JSON.stringify({ publicKey: '12D3KooWabso' }))

      const manager = await startBoardManagers(dir, loadConfig(dir))

      expect([...manager.boardManagers.keys()]).toEqual(['12D3KooWabso'])
      expect(manager.errors.get('12D3KooWcopied')?.message).toContain(
        'directory name "12D3KooWcopied" does not match publicKey "12D3KooWabso"',
      )
      expect(mockStartBoardManager).toHaveBeenCalledTimes(1)

      await manager.stop()
    })

    it('reports a config from before the boards/<publicKey>/ layout instead of converting it', async () => {
      mockStartBoardManager.mockResolvedValue({ stop: makeStopFn() })

      const dir = tmpDir()
      writeBoardConfig(dir, { publicKey: '12D3KooWabso' })
      mkdirSync(join(dir, 'boards', 'legacy.bso'), { recursive: true })
      writeFileSync(join(dir, 'boards', 'legacy.bso', 'config.json'), JSON.stringify({ address: 'legacy.bso' }))

      const manager = await startBoardManagers(dir, loadConfig(dir))

      expect([...manager.boardManagers.keys()]).toEqual(['12D3KooWabso'])
      expect(manager.errors.get('legacy.bso')?.message).toContain('"address" is no longer supported')
      expect(existsSync(join(dir, 'boards', 'legacy.bso', 'config.json'))).toBe(true)

      await manager.stop()
    })

    it('keeps a running board running when its config becomes unreadable, and restarts it once when fixed', async () => {
      const stopA = makeStopFn()
      const stopFixed = makeStopFn()
      mockStartBoardManager
        .mockResolvedValueOnce({ stop: stopA })
        .mockResolvedValueOnce({ stop: stopFixed })

      const dir = tmpDir()
      writeBoardConfig(dir, { publicKey: '12D3KooWabso' })
      const manager = await startBoardManagers(dir, loadConfig(dir))

      writeFileSync(join(dir, 'boards', '12D3KooWabso', 'config.json'), '{ not json')
      // Long enough for the watcher debounce and a periodic reconcile to have seen the bad file
      await new Promise((r) => setTimeout(r, 2500))

      expect(stopA).not.toHaveBeenCalled()
      expect(manager.boardManagers.has('12D3KooWabso')).toBe(true)
      expect(mockStartBoardManager).toHaveBeenCalledTimes(1)

      writeBoardConfig(dir, { publicKey: '12D3KooWabso', bumpLimit: 400 })
      await vi.waitFor(() => {
        expect(mockStartBoardManager).toHaveBeenCalledTimes(2)
      }, { timeout: 30_000 })
      expect((mockStartBoardManager.mock.calls[1][0] as BoardManagerOptions).bumpLimit).toBe(400)
      expect(manager.errors.size).toBe(0)
      // The fixed config is a change to a running board: the manager holding the board's lock is
      // stopped before the new one starts, not left running beside it.
      expect(stopA).toHaveBeenCalledOnce()
      expect(vi.mocked(stopA).mock.invocationCallOrder[0]).toBeLessThan(mockStartBoardManager.mock.invocationCallOrder[1]!)
      expect(stopFixed).not.toHaveBeenCalled()

      await manager.stop()
    })

    it('does not restart a board whose config is fixed back to what it was running with', async () => {
      const stopA = makeStopFn()
      mockStartBoardManager.mockResolvedValue({ stop: stopA })

      const dir = tmpDir()
      writeBoardConfig(dir, { publicKey: '12D3KooWabso', bumpLimit: 300 })
      const manager = await startBoardManagers(dir, loadConfig(dir))

      writeFileSync(join(dir, 'boards', '12D3KooWabso', 'config.json'), '{ not json')
      await new Promise((r) => setTimeout(r, 2500))
      writeBoardConfig(dir, { publicKey: '12D3KooWabso', bumpLimit: 300 })
      await new Promise((r) => setTimeout(r, 2500))

      expect(mockStartBoardManager).toHaveBeenCalledTimes(1)
      expect(stopA).not.toHaveBeenCalled()

      await manager.stop()
    })

    it('starts a board that failed to start once its config, unreadable in between, is fixed', async () => {
      mockStartBoardManager
        .mockResolvedValueOnce({ stop: makeStopFn() })
        .mockRejectedValueOnce(new Error('community not hosted'))
        .mockResolvedValue({ stop: makeStopFn() })

      const dir = tmpDir()
      writeBoardConfig(dir, { publicKey: '12D3KooWabso' })
      writeBoardConfig(dir, { publicKey: '12D3KooWbbso', bumpLimit: 300 })
      const manager = await startBoardManagers(dir, loadConfig(dir))
      expect(manager.errors.get('12D3KooWbbso')?.message).toBe('community not hosted')

      writeFileSync(join(dir, 'boards', '12D3KooWbbso', 'config.json'), '{ not json')
      await waitForReload(() => {
        expect(manager.errors.get('12D3KooWbbso')?.message).toContain('JSON')
      })

      // Fixed back to the settings it failed with: still has to be started
      writeBoardConfig(dir, { publicKey: '12D3KooWbbso', bumpLimit: 300 })
      await waitForReload(() => {
        expect(manager.boardManagers.has('12D3KooWbbso')).toBe(true)
      })
      expect(manager.errors.size).toBe(0)

      await manager.stop()
    })

    it('restarts a board kept running through a change of the global settings once its config is fixed', async () => {
      const stopA = makeStopFn()
      mockStartBoardManager.mockResolvedValue({ stop: stopA })

      const dir = tmpDir()
      writeBoardConfig(dir, { publicKey: '12D3KooWabso', bumpLimit: 300 })
      const manager = await startBoardManagers(dir, loadConfig(dir))

      writeFileSync(join(dir, 'boards', '12D3KooWabso', 'config.json'), '{ not json')
      saveGlobalConfig(dir, { userAgent: 'changed-agent' })
      await new Promise((r) => setTimeout(r, 2500))
      expect(mockStartBoardManager).toHaveBeenCalledTimes(1)
      expect(stopA).not.toHaveBeenCalled()

      // Same board settings as before, but it still runs with the previous user agent
      writeBoardConfig(dir, { publicKey: '12D3KooWabso', bumpLimit: 300 })
      await waitForReload(() => {
        expect(mockStartBoardManager).toHaveBeenCalledTimes(2)
      })
      expect((mockStartBoardManager.mock.calls[1][0] as BoardManagerOptions).userAgent).toBe('changed-agent')
      expect(stopA).toHaveBeenCalledOnce()

      // And only once
      await new Promise((r) => setTimeout(r, 2500))
      expect(mockStartBoardManager).toHaveBeenCalledTimes(2)

      await manager.stop()
    })

    it('stops a running board whose unreadable directory is then deleted', async () => {
      const stopA = makeStopFn()
      mockStartBoardManager.mockResolvedValue({ stop: stopA })

      const dir = tmpDir()
      writeBoardConfig(dir, { publicKey: '12D3KooWabso' })
      const manager = await startBoardManagers(dir, loadConfig(dir))

      writeFileSync(join(dir, 'boards', '12D3KooWabso', 'config.json'), '{ not json')
      await new Promise((r) => setTimeout(r, 2500))
      expect(stopA).not.toHaveBeenCalled()

      rmSync(join(dir, 'boards', '12D3KooWabso'), { recursive: true })
      await waitForReload(() => {
        expect(stopA).toHaveBeenCalledOnce()
      })
      expect(manager.boardManagers.size).toBe(0)

      await manager.stop()
    })
  })

  // A board can fail to start for a reason fixed outside its config, e.g. a remote board whose
  // owner has not yet made the manager's signer a moderator. Nothing in the config changes when
  // the owner does, so the reconcile loop has to retry the board by itself.
  describe('retrying boards that failed to start', () => {
    const realNow = Date.now.bind(Date)
    let clockOffsetMs = 0
    let dateNowSpy: ReturnType<typeof vi.spyOn> | undefined

    beforeEach(() => {
      clockOffsetMs = 0
      dateNowSpy = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + clockOffsetMs)
    })

    afterEach(() => {
      dateNowSpy?.mockRestore()
    })

    // Long enough for at least one 2s reconcile pass
    const reconcilePass = () => new Promise((resolve) => setTimeout(resolve, 2_500))

    async function startWithFailedBoard() {
      mockStartBoardManager
        .mockRejectedValueOnce(new Error('Community is not hosted on this node'))
        .mockResolvedValueOnce({ stop: makeStopFn() })

      const dir = tmpDir()
      writeBoardConfig(dir, { publicKey: '12D3KooWabso' })
      writeBoardConfig(dir, { publicKey: '12D3KooWbbso' })
      const manager = await startBoardManagers(dir, { boards: [{ publicKey: '12D3KooWabso' }, { publicKey: '12D3KooWbbso' }] })
      expect(manager.errors.has('12D3KooWabso')).toBe(true)
      expect(manager.boardManagers.has('12D3KooWbbso')).toBe(true)
      return { manager, dir }
    }

    it('starts a board that failed to start once it can, without a config change', async () => {
      const { manager } = await startWithFailedBoard()
      const stopA = makeStopFn()
      mockStartBoardManager.mockResolvedValueOnce({ stop: stopA })

      clockOffsetMs = 31_000
      await waitForReload(() => {
        expect(manager.boardManagers.has('12D3KooWabso')).toBe(true)
      })
      expect(manager.errors.has('12D3KooWabso')).toBe(false)
      expect(mockStartBoardManager).toHaveBeenCalledTimes(3)
      expect(mockStartBoardManager.mock.calls[2][0].communityPublicKey).toBe('12D3KooWabso')

      await manager.stop()
      expect(stopA).toHaveBeenCalledOnce()
    })

    it('waits before retrying, and backs off while the board keeps failing', async () => {
      const { manager } = await startWithFailedBoard()
      mockStartBoardManager.mockRejectedValueOnce(new Error('still not hosted'))

      // First retry 30s after the failure
      await reconcilePass()
      expect(mockStartBoardManager).toHaveBeenCalledTimes(2)
      clockOffsetMs = 31_000
      await waitForReload(() => {
        expect(mockStartBoardManager).toHaveBeenCalledTimes(3)
        expect(manager.errors.get('12D3KooWabso')?.message).toBe('still not hosted')
      })

      // The next one 60s after that
      clockOffsetMs = 31_000 + 45_000
      await reconcilePass()
      expect(mockStartBoardManager).toHaveBeenCalledTimes(3)
      mockStartBoardManager.mockResolvedValueOnce({ stop: makeStopFn() })
      clockOffsetMs = 31_000 + 61_000
      await waitForReload(() => {
        expect(manager.boardManagers.has('12D3KooWabso')).toBe(true)
      })
      expect(mockStartBoardManager).toHaveBeenCalledTimes(4)

      await manager.stop()
    })

    it('stops a retry that finishes after both watchers have closed', async () => {
      const { manager } = await startWithFailedBoard()
      const stopA = makeStopFn()
      const stopB = manager.boardManagers.get('12D3KooWbbso')!.stop
      let finishStart!: (child: BoardManagerResult) => void
      const pending = new Promise<BoardManagerResult>((resolve) => { finishStart = resolve })
      mockStartBoardManager.mockReturnValueOnce(pending)
      clockOffsetMs = 31_000
      await waitForReload(() => expect(mockStartBoardManager).toHaveBeenCalledTimes(3))

      const close = vi.spyOn(FSWatcher.prototype, 'close')
      try {
        const stopping = manager.stop()
        // Let stop() finish its actual watcher-close barrier before the retry settles.
        expect(close).toHaveBeenCalledTimes(2)
        await Promise.all(close.mock.results.map((result) => result.value))
        const healthyStopCalls = vi.mocked(stopB).mock.calls.length
        finishStart({ stop: stopA })
        await stopping
        expect(healthyStopCalls).toBe(1)
        expect(stopA).toHaveBeenCalledOnce()
        expect(stopB).toHaveBeenCalledOnce()
      } finally {
        close.mockRestore()
      }
    })

    it('skips a retry removed while a different board was still starting', async () => {
      const dir = tmpDir()
      const boards = ['12D3KooWabso', '12D3KooWbbso', '12D3KooWcbso'].map((publicKey) => ({ publicKey }))
      for (const board of boards) writeBoardConfig(dir, board)
      let finishStart!: (child: BoardManagerResult) => void
      const pending = new Promise<BoardManagerResult>((resolve) => { finishStart = resolve })
      mockStartBoardManager
        .mockRejectedValueOnce(new Error('offline A'))
        .mockRejectedValueOnce(new Error('offline B'))
        .mockResolvedValueOnce({ stop: makeStopFn() })
        .mockReturnValueOnce(pending)
        .mockResolvedValueOnce({ stop: makeStopFn() })
      const manager = await startBoardManagers(dir, { boards })
      try {
        clockOffsetMs = 31_000
        await waitForReload(() => expect(mockStartBoardManager).toHaveBeenCalledTimes(4))
        const first = mockStartBoardManager.mock.calls[3]![0].communityPublicKey
        const removed = first === boards[0]!.publicKey ? boards[1]!.publicKey : boards[0]!.publicKey
        rmSync(join(dir, 'boards', removed), { recursive: true })
        finishStart({ stop: makeStopFn() })
        await waitForReload(() => {
          expect(manager.boardManagers.has(first)).toBe(true)
          expect(manager.errors.has(removed)).toBe(false)
        })
        expect(mockStartBoardManager).toHaveBeenCalledTimes(4)
      } finally {
        finishStart({ stop: makeStopFn() })
        await manager.stop()
      }
    })

    it('does not retry a failed board once it is removed from the config', async () => {
      const { manager, dir } = await startWithFailedBoard()

      rmSync(join(dir, 'boards', '12D3KooWabso'), { recursive: true })
      await waitForReload(() => {
        expect(manager.errors.has('12D3KooWabso')).toBe(false)
      })
      clockOffsetMs = 31_000
      await reconcilePass()
      expect(mockStartBoardManager).toHaveBeenCalledTimes(2)

      await manager.stop()
    })
  })
})
