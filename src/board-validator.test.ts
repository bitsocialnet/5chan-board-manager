import { describe, it, expect, vi, beforeEach } from 'vitest'
import { resolveConfiguredBoard, resolveHostedCommunities, withPkcRpc } from './board-validator.js'
import type { PKCInstance } from './types.js'

vi.mock('./pkc-rpc.js', () => ({
  connectToPkcRpc: vi.fn(),
}))

import { connectToPkcRpc } from './pkc-rpc.js'

const mockConnect = vi.mocked(connectToPkcRpc)

type CommunitiesEntry = PKCInstance['communities'][number]

/** A hosted community as pkc-js >= 0.0.129 lists it (pkcprotocol/pkc-js#460). */
function entry(address: string, publicKey = `${address}-key`): CommunitiesEntry {
  return address.includes('.')
    ? { name: address, publicKey, address, started: true }
    : { publicKey, address: publicKey, started: true }
}

function mockPKCInstance(communities: string[], destroy: () => Promise<void>): PKCInstance {
  return { communities: communities.map((address) => entry(address)), destroy } as unknown as PKCInstance
}

describe('resolveHostedCommunities', () => {
  const mockDestroy = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)

  beforeEach(() => {
    mockConnect.mockReset()
    mockDestroy.mockClear()
  })

  it('returns the hosted community for each name, in order', async () => {
    mockConnect.mockResolvedValue(mockPKCInstance(['board.bso', 'other.bso'], mockDestroy))

    const hosted = await resolveHostedCommunities(['other.bso', 'board.bso'], 'ws://localhost:9138')

    expect(hosted.map((community) => community.publicKey)).toEqual(['other.bso-key', 'board.bso-key'])
    expect(mockDestroy).toHaveBeenCalledOnce()
  })

  it('finds a named community by its public key too, as the same community', async () => {
    mockConnect.mockResolvedValue(mockPKCInstance(['board.bso'], mockDestroy))

    const [byName, byKey] = await resolveHostedCommunities(['board.bso', 'board.bso-key'], 'ws://localhost:9138')

    expect(byKey).toBe(byName)
  })

  it('finds an unnamed community by its public key', async () => {
    mockConnect.mockResolvedValue(mockPKCInstance(['12D3KooWkey'], mockDestroy))

    const [hosted] = await resolveHostedCommunities(['12D3KooWkey-key'], 'ws://localhost:9138')

    expect(hosted).toMatchObject({ publicKey: '12D3KooWkey-key', address: '12D3KooWkey-key' })
    expect(hosted).not.toHaveProperty('name')
  })

  it('throws when a community is not hosted, listing the ones that are', async () => {
    mockConnect.mockResolvedValue(mockPKCInstance(['a.bso', 'b.bso'], mockDestroy))

    await expect(resolveHostedCommunities(['a.bso', 'missing.bso'], 'ws://localhost:9138'))
      .rejects.toThrow('Community "missing.bso" not found on the RPC node. Available communities: a.bso, b.bso')
    expect(mockDestroy).toHaveBeenCalledOnce()
  })

  it('keeps the RPC URL, whose path can hold the auth key, out of the error', async () => {
    mockConnect.mockResolvedValue(mockPKCInstance(['a.bso'], mockDestroy))

    const error = await resolveHostedCommunities(['missing.bso'], 'ws://localhost:9138/secret-auth-key').catch((err: Error) => err)

    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).not.toContain('secret-auth-key')
  })

  it('returns the result when closing the RPC connection fails', async () => {
    const failingDestroy = vi.fn<() => Promise<void>>().mockRejectedValue(new Error('RPC went away'))
    mockConnect.mockResolvedValue(mockPKCInstance(['a.bso'], failingDestroy))

    const [hosted] = await resolveHostedCommunities(['a.bso'], 'ws://localhost:9138')

    expect(hosted.address).toBe('a.bso')
    expect(failingDestroy).toHaveBeenCalledOnce()
  })

  it('does not wait for an RPC connection that never finishes closing', async () => {
    const hangingDestroy = vi.fn(() => new Promise<void>(() => {}))
    mockConnect.mockResolvedValue(mockPKCInstance(['a.bso'], hangingDestroy))

    const [hosted] = await resolveHostedCommunities(['a.bso'], 'ws://localhost:9138')

    expect(hosted.address).toBe('a.bso')
  })

  it('shows "no communities available" when list is empty', async () => {
    mockConnect.mockResolvedValue(mockPKCInstance([], mockDestroy))

    await expect(resolveHostedCommunities(['missing.bso'], 'ws://localhost:9138'))
      .rejects.toThrow('No communities available on this node')
  })

  it('does not match an entry on a field other than its name, address or key', async () => {
    mockConnect.mockResolvedValue(mockPKCInstance(['board.bso'], mockDestroy))

    await expect(resolveHostedCommunities(['true'], 'ws://localhost:9138')).rejects.toThrow('Available communities: board.bso')
  })

  it('passes the RPC URL to connectToPkcRpc', async () => {
    mockConnect.mockResolvedValue(mockPKCInstance(['board.bso'], mockDestroy))

    await resolveHostedCommunities(['board.bso'], 'ws://test:9138')

    expect(mockConnect).toHaveBeenCalledWith('ws://test:9138')
  })
})

describe('withPkcRpc', () => {
  it('says bitsocial-cli must be running when the node cannot be reached, without the URL', async () => {
    mockConnect.mockReset()
    mockConnect.mockRejectedValue(new Error('RPC startup timed out after 30 seconds'))

    const failure = await withPkcRpc('ws://localhost:9138/secret-auth-key', () => 'unreached').catch((err: Error) => err)

    expect(failure).toBeInstanceOf(Error)
    expect((failure as Error).message).toBe('Cannot reach the PKC RPC node, bitsocial-cli must be running: RPC startup timed out after 30 seconds')
    expect((failure as Error).message).not.toContain('secret-auth-key')
  })
})

describe('resolveConfiguredBoard', () => {
  const pkc = mockPKCInstance(['board.bso', 'unconfigured.bso'], async () => {})
  const config = { boards: [{ publicKey: 'board.bso-key' }, { publicKey: '12D3KooWremote' }] }

  it('finds a configured board by name and by public key', () => {
    expect(resolveConfiguredBoard(pkc, config, 'board.bso')).toBe('board.bso-key')
    expect(resolveConfiguredBoard(pkc, config, 'board.bso-key')).toBe('board.bso-key')
  })

  it('finds a board whose community the node does not host by its key', () => {
    expect(resolveConfiguredBoard(pkc, config, '12D3KooWremote')).toBe('12D3KooWremote')
  })

  it('refuses a hosted community that is not a configured board', () => {
    expect(() => resolveConfiguredBoard(pkc, config, 'unconfigured.bso')).toThrow('Board "unconfigured.bso" not found in config')
  })

  it('refuses something that is neither', () => {
    expect(() => resolveConfiguredBoard(pkc, config, 'nothing.bso')).toThrow('Board "nothing.bso" not found in config')
  })
})
