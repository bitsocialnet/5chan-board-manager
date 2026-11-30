import { readdirSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { startBoardManager } from '../src/board-manager.js'
import type { BoardManagerResult, PKCInstance } from '../src/types.js'
import {
  RPC_URL,
  cleanupTempDir,
  createPkcRpc,
  createTempStateDir,
  createTestCommunity,
  publishThread,
  readStateFile,
  registerName,
  waitForArchivedInState,
  waitForThreadArchived,
  waitForThreadInPages,
} from './helpers.js'

// A board is stored and loaded by its community's public key, never by its name. This runs a
// named board against the real RPC node, and renames it while the board manager is running.
describe('named board', () => {
  let pkc: PKCInstance

  beforeAll(async () => {
    pkc = await createPkcRpc()
  })

  afterAll(async () => {
    await pkc.destroy()
  })

  it.skipIf(!process.env.E2E_NAME_REGISTRY)('archives on a named board loaded by its public key, and keeps archiving after a rename', async () => {
    const { sub } = await createTestCommunity(pkc)
    const publicKey = sub.publicKey!
    const { dir, statePath } = createTempStateDir()
    let boardManager: BoardManagerResult | undefined

    try {
      const firstName = `e2e-first-${Date.now()}.bso`
      registerName(firstName, publicKey)
      await sub.edit({ name: firstName })
      await vi.waitFor(() => expect(pkc.communities.find((entry) => entry.publicKey === publicKey)?.name).toBe(firstName), { timeout: 60_000 })

      const t1 = await publishThread(pkc, publicKey, 'Named 1')
      await waitForThreadInPages(sub, t1.cid)
      const t2 = await publishThread(pkc, publicKey, 'Named 2')
      await waitForThreadInPages(sub, t2.cid)

      // capacity = 1: the older thread is archived
      boardManager = await startBoardManager({
        communityPublicKey: publicKey,
        pkcRpcUrl: RPC_URL,
        boardDir: dir,
        perPage: 1,
        pages: 1,
      })
      await waitForArchivedInState(statePath, t1.cid)
      await waitForThreadArchived(sub, t1.cid)
      const signerBeforeRename = readStateFile(statePath).signers[publicKey]
      expect(signerBeforeRename).toBeDefined()
      const filesBeforeRename = readdirSync(dir).sort()

      const secondName = `e2e-second-${Date.now()}.bso`
      registerName(secondName, publicKey)
      await sub.edit({ name: secondName })
      await vi.waitFor(() => expect(pkc.communities.find((entry) => entry.publicKey === publicKey)?.name).toBe(secondName), { timeout: 60_000 })

      // Threads posted under the previous name are no longer in the renamed community's pages,
      // so capacity is exceeded again only by threads posted after the rename.
      const t3 = await publishThread(pkc, publicKey, 'Named 3')
      await waitForThreadInPages(sub, t3.cid)
      const t4 = await publishThread(pkc, publicKey, 'Named 4')
      await waitForThreadInPages(sub, t4.cid)
      await waitForArchivedInState(statePath, t3.cid)
      await waitForThreadArchived(sub, t3.cid)

      expect(readStateFile(statePath).signers).toEqual({ [publicKey]: signerBeforeRename })
      expect(readdirSync(dir).sort()).toEqual(filesBeforeRename)
    } finally {
      if (boardManager) await boardManager.stop()
      await sub.stop()
      cleanupTempDir(dir)
    }
  })
})
