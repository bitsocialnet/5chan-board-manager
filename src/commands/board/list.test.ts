import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { saveBoardConfig } from '../../config-manager.js'
import BoardList from './list.js'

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
  return mkdtempSync(join(tmpdir(), 'board-list-test-'))
}

function writeBoardConfig(dir: string, board: { publicKey: string;[key: string]: unknown }): void {
  saveBoardConfig(dir, board as Parameters<typeof saveBoardConfig>[1])
}

async function runCommand(args: string[], configDir: string): Promise<{ stdout: string }> {
  let stdout = ''

  const cmd = new BoardList(args, {} as never)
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

describe('board list command', () => {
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

  it('shows empty state message when no boards configured', async () => {
    const dir = tmpDir()
    const { stdout } = await runCommand([], dir)
    expect(stdout).toContain('No boards configured')
  })

  it('lists boards', async () => {
    const dir = tmpDir()
    writeBoardConfig(dir, { publicKey: '12D3KooWabso' })
    writeBoardConfig(dir, { publicKey: '12D3KooWbbso' })

    const { stdout } = await runCommand([], dir)
    expect(stdout).toContain('12D3KooWabso')
    expect(stdout).toContain('12D3KooWbbso')
  })

  it('outputs one board per line', async () => {
    const dir = tmpDir()
    writeBoardConfig(dir, { publicKey: '12D3KooWabso' })
    writeBoardConfig(dir, { publicKey: '12D3KooWbbso' })
    writeBoardConfig(dir, { publicKey: '12D3KooWcbso' })

    const { stdout } = await runCommand([], dir)
    const lines = stdout.trim().split('\n')
    expect(lines).toHaveLength(3)
  })

  it('outputs only the name and key with no extra text', async () => {
    const dir = tmpDir()
    writeBoardConfig(dir, { publicKey: '12D3KooWabso', bumpLimit: 500, perPage: 30 })

    const { stdout } = await runCommand([], dir)
    expect(stdout).not.toContain('bumpLimit')
    expect(stdout).not.toContain('perPage')
    expect(stdout).not.toContain('Boards')
    expect(stdout).not.toContain('Config:')
    expect(stdout).not.toContain('RPC URL:')
    expect(stdout.trim()).toBe('-\t12D3KooWabso')
  })

  it('shows each board as its name and its public key, the name read from the RPC node', async () => {
    const dir = tmpDir()
    writeBoardConfig(dir, { publicKey: '12D3KooWabso' })
    writeBoardConfig(dir, { publicKey: '12D3KooWunnamed' })
    hostCommunities([{ name: 'a.bso', publicKey: '12D3KooWabso' }, { publicKey: '12D3KooWunnamed' }])

    const { stdout } = await runCommand([], dir)

    expect(stdout.trim().split('\n')).toEqual(['a.bso\t12D3KooWabso', '-\t12D3KooWunnamed'])
  })

  it('fails when bitsocial-cli is not running', async () => {
    const dir = tmpDir()
    writeBoardConfig(dir, { publicKey: '12D3KooWabso' })
    rpcIsDown()

    await expect(runCommand([], dir)).rejects.toThrow('Cannot reach the PKC RPC node, bitsocial-cli must be running')
  })
})
