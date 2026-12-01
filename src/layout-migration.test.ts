import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

vi.mock('./pkc-rpc.js', () => ({
  connectToPkcRpc: vi.fn(),
}))

import { connectToPkcRpc } from './pkc-rpc.js'
import { loadConfig } from './config-manager.js'
import { acquireLock, loadState } from './state.js'
import { layoutMarkerPath, migrateBoardLayoutIfNeeded } from './layout-migration.js'
import type { PKCInstance } from './types.js'

const mockConnect = vi.mocked(connectToPkcRpc)
const RPC_URL = 'ws://localhost:9138'

const BIZ_KEY = '12D3KooWBizKey'
const UNNAMED_KEY = '12D3KooWUnnamedKey'

interface FakeNode {
  hosted?: Array<{ name?: string; publicKey: string }>
  /** Communities the node does not host but can resolve by name. */
  remote?: Record<string, string>
}

function rpcNode({ hosted = [], remote = {} }: FakeNode): void {
  mockConnect.mockResolvedValue({
    communities: hosted.map((entry) => ({ ...entry, address: entry.name ?? entry.publicKey, started: true })),
    getCommunity: vi.fn(async ({ address }: { address: string }) => {
      if (remote[address] === undefined) throw new Error(`could not resolve ${address}`)
      return { address, publicKey: remote[address] }
    }),
    destroy: vi.fn().mockResolvedValue(undefined),
  } as unknown as PKCInstance)
}

function writeLegacyBoard(configDir: string, address: string, settings: Record<string, unknown> = {}, state?: unknown): string {
  const dir = join(configDir, 'boards', address)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ address, ...settings }, null, 2) + '\n')
  if (state !== undefined) writeFileSync(join(dir, 'state.json'), JSON.stringify(state, null, 2) + '\n')
  return dir
}

/** Every file under a directory with its content, to prove a failed run changed nothing. */
function snapshot(dir: string, prefix = ''): Record<string, string> {
  const files: Record<string, string> = {}
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const relative = join(prefix, entry.name)
    if (entry.isDirectory()) Object.assign(files, snapshot(join(dir, entry.name), relative))
    else files[relative] = readFileSync(join(dir, entry.name), 'utf-8')
  }
  return files
}

describe('migrateBoardLayoutIfNeeded', () => {
  let configDir: string

  beforeEach(() => {
    configDir = mkdtempSync(join(tmpdir(), 'layout-migration-test-'))
    mockConnect.mockReset()
    mockConnect.mockRejectedValue(new Error('unexpected RPC connection'))
  })

  afterEach(() => {
    rmSync(configDir, { recursive: true, force: true })
  })

  it('moves a board stored under its name to its public key, keeping its signer and archived threads', async () => {
    const state = {
      signers: { 'biz.bso': { privateKey: 'biz-signer-private-key' } },
      archivedThreads: { QmThread1: { archivedTimestamp: 1700000000 }, QmThread2: { archivedTimestamp: 1700000500 } },
    }
    writeLegacyBoard(configDir, 'biz.bso', { perPage: 20, bumpLimit: 500, moderationReasons: { purgeDeleted: 'gone' } }, state)
    rpcNode({ hosted: [{ name: 'biz.bso', publicKey: BIZ_KEY }] })

    const migrated = await migrateBoardLayoutIfNeeded(configDir, RPC_URL)

    expect(migrated).toEqual([{ from: 'biz.bso', publicKey: BIZ_KEY }])
    expect(readdirSync(join(configDir, 'boards'))).toEqual([BIZ_KEY])
    expect(loadConfig(configDir)).toEqual({
      boards: [{ publicKey: BIZ_KEY, perPage: 20, bumpLimit: 500, moderationReasons: { purgeDeleted: 'gone' } }],
    })
    // The signer is the one the community granted the moderator role to: losing it, or leaving it
    // under the old name where the board manager no longer looks, would lock the board out.
    expect(loadState(join(configDir, 'boards', BIZ_KEY, 'state.json'))).toEqual({
      signers: { [BIZ_KEY]: { privateKey: 'biz-signer-private-key' } },
      archivedThreads: state.archivedThreads,
    })
    expect(readFileSync(layoutMarkerPath(configDir), 'utf-8')).toBe('2\n')
  })

  it('leaves a board stored under its public key in place and only drops "address"', async () => {
    const dir = writeLegacyBoard(configDir, UNNAMED_KEY, { pages: 3 }, {
      signers: { [UNNAMED_KEY]: { privateKey: 'unnamed-signer' } },
      archivedThreads: {},
    })
    const stateBefore = readFileSync(join(dir, 'state.json'), 'utf-8')
    rpcNode({ hosted: [{ publicKey: UNNAMED_KEY }] })

    const migrated = await migrateBoardLayoutIfNeeded(configDir, RPC_URL)

    expect(migrated).toEqual([])
    expect(loadConfig(configDir).boards).toEqual([{ publicKey: UNNAMED_KEY, pages: 3 }])
    expect(readFileSync(join(dir, 'state.json'), 'utf-8')).toBe(stateBefore)
  })

  it('does not keep a publicKey a legacy config already had, which may name another key', async () => {
    writeLegacyBoard(configDir, 'biz.bso', { publicKey: '12D3KooWStaleKey', bumpLimit: 500 })
    rpcNode({ hosted: [{ name: 'biz.bso', publicKey: BIZ_KEY }] })

    await migrateBoardLayoutIfNeeded(configDir, RPC_URL)

    const config = loadConfig(configDir)
    expect(config.invalidBoards ?? []).toEqual([])
    expect(config.boards).toEqual([{ publicKey: BIZ_KEY, bumpLimit: 500 }])
  })

  it('moves a board that has no state file yet', async () => {
    writeLegacyBoard(configDir, 'biz.bso')
    rpcNode({ hosted: [{ name: 'biz.bso', publicKey: BIZ_KEY }] })

    await migrateBoardLayoutIfNeeded(configDir, RPC_URL)

    expect(loadConfig(configDir).boards).toEqual([{ publicKey: BIZ_KEY }])
    expect(existsSync(join(configDir, 'boards', BIZ_KEY, 'state.json'))).toBe(false)
  })

  it('changes nothing and writes no marker when the RPC node is unreachable, then completes on a later run', async () => {
    writeLegacyBoard(configDir, UNNAMED_KEY, {}, { signers: { [UNNAMED_KEY]: { privateKey: 'a' } }, archivedThreads: {} })
    writeLegacyBoard(configDir, 'biz.bso', { perPage: 20 }, { signers: { 'biz.bso': { privateKey: 'b' } }, archivedThreads: {} })
    const before = snapshot(configDir)
    mockConnect.mockRejectedValue(new Error('RPC startup timed out after 30 seconds'))

    await expect(migrateBoardLayoutIfNeeded(configDir, RPC_URL)).rejects.toThrow(
      'nothing was changed: Cannot reach the PKC RPC node, bitsocial-cli must be running',
    )
    expect(snapshot(configDir)).toEqual(before)
    expect(existsSync(layoutMarkerPath(configDir))).toBe(false)

    rpcNode({ hosted: [{ name: 'biz.bso', publicKey: BIZ_KEY }, { publicKey: UNNAMED_KEY }] })
    await migrateBoardLayoutIfNeeded(configDir, RPC_URL)

    expect(loadConfig(configDir).boards).toEqual([{ publicKey: BIZ_KEY, perPage: 20 }, { publicKey: UNNAMED_KEY }])
    expect(loadState(join(configDir, 'boards', BIZ_KEY, 'state.json')).signers).toEqual({ [BIZ_KEY]: { privateKey: 'b' } })
    expect(existsSync(layoutMarkerPath(configDir))).toBe(true)
  })

  it('changes nothing when one board cannot be resolved, even if the others can', async () => {
    writeLegacyBoard(configDir, 'biz.bso')
    writeLegacyBoard(configDir, 'gone.bso')
    const before = snapshot(configDir)
    rpcNode({ hosted: [{ name: 'biz.bso', publicKey: BIZ_KEY }] })

    await expect(migrateBoardLayoutIfNeeded(configDir, RPC_URL)).rejects.toThrow(
      'nothing was changed: cannot find the public key of board "gone.bso"',
    )
    expect(snapshot(configDir)).toEqual(before)
    expect(existsSync(layoutMarkerPath(configDir))).toBe(false)
  })

  it('says how to fix an unresolvable board without deleting its moderator key', async () => {
    writeLegacyBoard(configDir, 'gone.bso')
    rpcNode({})

    const error = await migrateBoardLayoutIfNeeded(configDir, RPC_URL).catch((err: Error) => err)

    expect((error as Error).message).toContain('move boards/gone.bso/ out of the config directory rather than deleting it')
    expect((error as Error).message).not.toContain('Remove boards/gone.bso/')
  })

  it('moves a board whose state file does not parse, leaving that file as it is', async () => {
    const dir = writeLegacyBoard(configDir, 'biz.bso', { bumpLimit: 500 })
    writeFileSync(join(dir, 'state.json'), '')
    rpcNode({ hosted: [{ name: 'biz.bso', publicKey: BIZ_KEY }] })

    expect(await migrateBoardLayoutIfNeeded(configDir, RPC_URL)).toEqual([{ from: 'biz.bso', publicKey: BIZ_KEY }])

    expect(loadConfig(configDir).boards).toEqual([{ publicKey: BIZ_KEY, bumpLimit: 500 }])
    expect(readFileSync(join(configDir, 'boards', BIZ_KEY, 'state.json'), 'utf-8')).toBe('')
    expect(existsSync(layoutMarkerPath(configDir))).toBe(true)
  })

  it('changes nothing while another process is converting the directory, then finds it done', async () => {
    writeLegacyBoard(configDir, 'biz.bso')
    const before = snapshot(configDir)
    rpcNode({ hosted: [{ name: 'biz.bso', publicKey: BIZ_KEY }] })
    const otherProcess = await acquireLock(join(configDir, '.layout-migration'))

    await expect(migrateBoardLayoutIfNeeded(configDir, RPC_URL)).rejects.toThrow(
      'Another 5chan process is moving the config directory',
    )
    expect(snapshot(configDir)).toEqual(before)
    expect(mockConnect).not.toHaveBeenCalled()

    await otherProcess.release()
    expect(await migrateBoardLayoutIfNeeded(configDir, RPC_URL)).toEqual([{ from: 'biz.bso', publicKey: BIZ_KEY }])
    expect(readdirSync(configDir).sort()).toEqual(['.layout-version', 'boards'])
  })

  it('resolves the name of a board on a community the node does not host', async () => {
    writeLegacyBoard(configDir, 'remote.bso', {}, { signers: { 'remote.bso': { privateKey: 'r' } }, archivedThreads: {} })
    rpcNode({ remote: { 'remote.bso': '12D3KooWRemoteKey' } })

    await migrateBoardLayoutIfNeeded(configDir, RPC_URL)

    expect(loadConfig(configDir).boards).toEqual([{ publicKey: '12D3KooWRemoteKey' }])
    expect(loadState(join(configDir, 'boards', '12D3KooWRemoteKey', 'state.json')).signers).toEqual({
      '12D3KooWRemoteKey': { privateKey: 'r' },
    })
  })

  it('changes nothing when two directories are the same community', async () => {
    writeLegacyBoard(configDir, 'biz.bso')
    writeLegacyBoard(configDir, BIZ_KEY)
    const before = snapshot(configDir)
    rpcNode({ hosted: [{ name: 'biz.bso', publicKey: BIZ_KEY }] })

    await expect(migrateBoardLayoutIfNeeded(configDir, RPC_URL)).rejects.toThrow('are the same community')
    expect(snapshot(configDir)).toEqual(before)
    expect(existsSync(layoutMarkerPath(configDir))).toBe(false)
  })

  it('runs once: with the marker present a legacy directory is left alone, without asking the RPC node', async () => {
    mkdirSync(configDir, { recursive: true })
    writeFileSync(layoutMarkerPath(configDir), '2\n')
    writeLegacyBoard(configDir, 'biz.bso', { perPage: 20 })
    const before = snapshot(configDir)

    expect(await migrateBoardLayoutIfNeeded(configDir, RPC_URL)).toEqual([])

    expect(mockConnect).not.toHaveBeenCalled()
    expect(snapshot(configDir)).toEqual(before)
    const config = loadConfig(configDir)
    expect(config.boards).toEqual([])
    expect(config.invalidBoards?.[0]?.error.message).toContain('"address" is no longer supported')
  })

  it('marks a fresh install without asking the RPC node', async () => {
    expect(await migrateBoardLayoutIfNeeded(configDir, RPC_URL)).toEqual([])

    expect(mockConnect).not.toHaveBeenCalled()
    expect(readFileSync(layoutMarkerPath(configDir), 'utf-8')).toBe('2\n')
  })

  it('does not create a config directory that does not exist', async () => {
    const missing = join(configDir, 'not-created')

    expect(await migrateBoardLayoutIfNeeded(missing, RPC_URL)).toEqual([])

    expect(existsSync(missing)).toBe(false)
  })

  it('marks a directory already in the new layout without asking the RPC node', async () => {
    mkdirSync(join(configDir, 'boards', BIZ_KEY), { recursive: true })
    writeFileSync(join(configDir, 'boards', BIZ_KEY, 'config.json'), JSON.stringify({ publicKey: BIZ_KEY }))

    expect(await migrateBoardLayoutIfNeeded(configDir, RPC_URL)).toEqual([])

    expect(mockConnect).not.toHaveBeenCalled()
    expect(existsSync(layoutMarkerPath(configDir))).toBe(true)
    expect(loadConfig(configDir).boards).toEqual([{ publicKey: BIZ_KEY }])
  })

  it('finishes a run that was interrupted between rewriting a config and renaming its directory', async () => {
    // What a crash leaves behind: state and config already rewritten, directory not yet renamed
    const dir = join(configDir, 'boards', 'biz.bso')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ publicKey: BIZ_KEY, perPage: 20 }))
    writeFileSync(join(dir, 'state.json'), JSON.stringify({ signers: { [BIZ_KEY]: { privateKey: 'b' } }, archivedThreads: {} }))
    writeLegacyBoard(configDir, UNNAMED_KEY)
    rpcNode({ hosted: [{ name: 'biz.bso', publicKey: BIZ_KEY }, { publicKey: UNNAMED_KEY }] })

    await migrateBoardLayoutIfNeeded(configDir, RPC_URL)

    expect(loadConfig(configDir).boards).toEqual([{ publicKey: BIZ_KEY, perPage: 20 }, { publicKey: UNNAMED_KEY }])
    expect(loadState(join(configDir, 'boards', BIZ_KEY, 'state.json')).signers).toEqual({ [BIZ_KEY]: { privateKey: 'b' } })
  })

  it('changes nothing when a board config is not valid JSON', async () => {
    writeLegacyBoard(configDir, 'biz.bso')
    mkdirSync(join(configDir, 'boards', 'broken.bso'), { recursive: true })
    writeFileSync(join(configDir, 'boards', 'broken.bso', 'config.json'), '{ not json')
    const before = snapshot(configDir)
    rpcNode({ hosted: [{ name: 'biz.bso', publicKey: BIZ_KEY }] })

    await expect(migrateBoardLayoutIfNeeded(configDir, RPC_URL)).rejects.toThrow('nothing was changed: cannot read board config')
    expect(snapshot(configDir)).toEqual(before)
  })

  // The key becomes the directory name, so one that is not a key must never reach rename()
  it('changes nothing when a hand-written config names something that is not a public key', async () => {
    writeLegacyBoard(configDir, 'biz.bso')
    mkdirSync(join(configDir, 'boards', 'typo'), { recursive: true })
    writeFileSync(join(configDir, 'boards', 'typo', 'config.json'), JSON.stringify({ publicKey: '../../escaped' }))
    const before = snapshot(configDir)
    rpcNode({ hosted: [{ name: 'biz.bso', publicKey: BIZ_KEY }] })

    await expect(migrateBoardLayoutIfNeeded(configDir, RPC_URL)).rejects.toThrow(
      'nothing was changed: "../../escaped" (boards/typo/) is not a community public key',
    )
    expect(snapshot(configDir)).toEqual(before)
    expect(existsSync(layoutMarkerPath(configDir))).toBe(false)
    expect(existsSync(join(configDir, '..', 'escaped'))).toBe(false)
  })

  it('changes nothing when a name resolves to something that is not a public key', async () => {
    writeLegacyBoard(configDir, 'remote.bso')
    const before = snapshot(configDir)
    rpcNode({ remote: { 'remote.bso': '../escaped' } })

    await expect(migrateBoardLayoutIfNeeded(configDir, RPC_URL)).rejects.toThrow('is not a community public key')
    expect(snapshot(configDir)).toEqual(before)
  })
})
