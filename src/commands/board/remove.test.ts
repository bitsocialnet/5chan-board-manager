import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { mkdtempSync, rmSync, mkdirSync, existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { saveBoardConfig, loadConfig } from '../../config-manager.js'
import BoardRemove from './remove.js'

vi.mock('../../pkc-rpc.js', () => ({
  connectToPkcRpc: vi.fn(),
}))

import { connectToPkcRpc } from '../../pkc-rpc.js'
import type { PKCInstance } from '../../types.js'

const mockConnect = vi.mocked(connectToPkcRpc)

/** What the RPC node hosts: the only place a board's name comes from. */
function hostCommunities(entries: Array<{ name?: string; publicKey: string }>): void {
  mockConnect.mockReset()
  mockConnect.mockResolvedValue({
    communities: entries.map((entry) => ({ ...entry, address: entry.name ?? entry.publicKey, started: true })),
    destroy: vi.fn().mockResolvedValue(undefined),
  } as unknown as PKCInstance)
}

function rpcIsDown(): void {
  mockConnect.mockReset()
  mockConnect.mockRejectedValue(new Error('RPC startup timed out after 30 seconds'))
}

function makeTmpDir(): string {
  return mkdtempSync(join(tmpdir(), 'board-remove-test-'))
}

function writeBoardConfig(dir: string, board: { publicKey: string;[key: string]: unknown }): void {
  const boardsDir = join(dir, 'boards')
  mkdirSync(boardsDir, { recursive: true })
  saveBoardConfig(dir, board as Parameters<typeof saveBoardConfig>[1])
}

async function runCommand(args: string[], configDir: string): Promise<{ stdout: string }> {
  let stdout = ''

  const cmd = new BoardRemove(args, {} as never)
  Object.defineProperty(cmd, 'config', {
    value: {
      configDir,
      runHook: async () => ({ successes: [], failures: [] }),
    },
  })
  cmd.log = (...logArgs: string[]) => {
    stdout += logArgs.join(' ') + '\n'
  }

  await cmd.run()

  return { stdout }
}

describe('board remove command', () => {
  const dirs: string[] = []

  function tmpDir(): string {
    const d = makeTmpDir()
    dirs.push(d)
    return d
  }

  beforeEach(() => {
    hostCommunities([])
  })

  afterEach(() => {
    for (const d of dirs) {
      rmSync(d, { recursive: true, force: true })
    }
    dirs.length = 0
  })

  it('removes a board from the config', async () => {
    const dir = tmpDir()
    writeBoardConfig(dir, { publicKey: '12D3KooWabso' })
    writeBoardConfig(dir, { publicKey: '12D3KooWbbso' })

    await runCommand(['12D3KooWabso'], dir)

    expect(existsSync(join(dir, 'boards', '12D3KooWabso'))).toBe(false)
    expect(existsSync(join(dir, 'boards', '12D3KooWbbso', 'config.json'))).toBe(true)
  })

  it('throws when board not found', async () => {
    const dir = tmpDir()
    writeBoardConfig(dir, { publicKey: '12D3KooWabso' })

    await expect(runCommand(['12D3KooWmissingbso'], dir)).rejects.toThrow('not found')
  })

  it('prints confirmation message', async () => {
    const dir = tmpDir()
    writeBoardConfig(dir, { publicKey: '12D3KooWboardbso' })

    const { stdout } = await runCommand(['12D3KooWboardbso'], dir)
    expect(stdout).toContain('Removed board "12D3KooWboardbso"')
  })

  it('does not affect other board files', async () => {
    const dir = tmpDir()
    writeBoardConfig(dir, { publicKey: '12D3KooWabso' })
    writeBoardConfig(dir, { publicKey: '12D3KooWbbso' })

    await runCommand(['12D3KooWabso'], dir)

    const config = loadConfig(dir)
    expect(config.boards).toHaveLength(1)
    expect(config.boards[0].publicKey).toBe('12D3KooWbbso')
  })

  it('removes a board given by its community name', async () => {
    const dir = tmpDir()
    writeBoardConfig(dir, { publicKey: '12D3KooWabso' })
    writeBoardConfig(dir, { publicKey: '12D3KooWbbso' })
    hostCommunities([{ name: 'a.bso', publicKey: '12D3KooWabso' }, { name: 'b.bso', publicKey: '12D3KooWbbso' }])

    const { stdout } = await runCommand(['a.bso'], dir)

    expect(stdout).toContain('Removed board "a.bso"')
    expect(loadConfig(dir).boards).toEqual([{ publicKey: '12D3KooWbbso' }])
    expect(existsSync(join(dir, 'boards', '12D3KooWabso'))).toBe(false)
  })

  it('refuses a hosted community that is not a configured board', async () => {
    const dir = tmpDir()
    writeBoardConfig(dir, { publicKey: '12D3KooWabso' })
    hostCommunities([{ name: 'a.bso', publicKey: '12D3KooWabso' }, { name: 'other.bso', publicKey: '12D3KooWother' }])

    await expect(runCommand(['other.bso'], dir)).rejects.toThrow('Board "other.bso" not found in config')
    expect(loadConfig(dir).boards).toHaveLength(1)
  })

  it('fails without removing anything when bitsocial-cli is not running', async () => {
    const dir = tmpDir()
    writeBoardConfig(dir, { publicKey: '12D3KooWabso' })
    rpcIsDown()

    await expect(runCommand(['12D3KooWabso'], dir)).rejects.toThrow('Cannot reach the PKC RPC node, bitsocial-cli must be running')
    expect(loadConfig(dir).boards).toHaveLength(1)
  })

  it('removes a board directory that does not load, by its directory name, without asking the RPC node', async () => {
    const dir = tmpDir()
    writeBoardConfig(dir, { publicKey: '12D3KooWabso' })
    mkdirSync(join(dir, 'boards', 'legacy.bso'), { recursive: true })
    writeFileSync(join(dir, 'boards', 'legacy.bso', 'config.json'), JSON.stringify({ address: 'legacy.bso' }))
    mkdirSync(join(dir, 'boards', '12D3KooWbroken'), { recursive: true })
    writeFileSync(join(dir, 'boards', '12D3KooWbroken', 'config.json'), '{ not json')
    // A directory already in the boards/<publicKey>/ layout: these are left for the operator
    writeFileSync(join(dir, '.layout-version'), '2\n')
    rpcIsDown()

    await runCommand(['legacy.bso'], dir)
    await runCommand(['12D3KooWbroken'], dir)

    expect(existsSync(join(dir, 'boards', 'legacy.bso'))).toBe(false)
    expect(existsSync(join(dir, 'boards', '12D3KooWbroken'))).toBe(false)
    expect(loadConfig(dir)).toEqual({ boards: [{ publicKey: '12D3KooWabso' }] })
  })
})
