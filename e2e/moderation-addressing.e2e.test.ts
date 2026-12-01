import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Community, PKCInstance, Signer } from '../src/types.js'
import {
  createPkcRpc,
  createTestCommunity,
  publishThread,
  registerName,
  waitForThreadArchived,
  waitForThreadInPages,
} from './helpers.js'

type ModerationTarget = { communityAddress: string } | { communityPublicKey: string } | { communityPublicKey: string; communityName: string }

/** Publish an archive moderation and wait for the community's verdict, as the board manager's publish does not. */
async function archive(pkc: PKCInstance, target: ModerationTarget, commentCid: string, signer: Signer, timeoutMs = 60_000): Promise<void> {
  const moderation = await pkc.createCommentModeration({
    ...target,
    commentCid,
    commentModeration: { archived: true, reason: 'e2e' },
    signer,
  })
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no challenge verification within ${timeoutMs}ms for a moderation addressed with ${JSON.stringify(target)}`)), timeoutMs)
    moderation.on('challengeverification', (verification: { challengeSuccess: boolean; reason?: string }) => {
      clearTimeout(timer)
      if (verification.challengeSuccess) resolve()
      else reject(new Error(`moderation refused: ${verification.reason}`))
    })
    moderation.on('error', (error: Error) => { clearTimeout(timer); reject(error) })
    moderation.publish().catch((error: Error) => { clearTimeout(timer); reject(error) })
  })
}

// How a moderation may name the community it is for. The board manager uses the public key, the
// board's identity. All three forms have to keep working on a named community: if one stops, it
// is a pkc-js regression to report, not something to work around here.
describe.skipIf(!process.env.E2E_NAME_REGISTRY)('addressing a moderation on a named community', () => {
  let pkc: PKCInstance
  let sub: Community
  let publicKey: string
  let name: string
  let moderator: Signer

  beforeAll(async () => {
    pkc = await createPkcRpc()
    ;({ sub } = await createTestCommunity(pkc))
    publicKey = sub.publicKey!
    name = `e2e-addressing-${Date.now()}.bso`
    registerName(name, publicKey)
    await sub.edit({ name })
    await vi.waitFor(() => expect(pkc.communities.find((entry) => entry.publicKey === publicKey)?.name).toBe(name), { timeout: 60_000 })
    moderator = await pkc.createSigner()
    await sub.edit({ roles: { ...sub.roles, [moderator.address]: { role: 'moderator' } } })
  })

  afterAll(async () => {
    await sub.stop()
    await pkc.destroy()
  })

  async function newThread(title: string): Promise<string> {
    const { cid } = await publishThread(pkc, publicKey, title)
    await waitForThreadInPages(sub, cid)
    return cid
  }

  it('by public key', async () => {
    const cid = await newThread('By key')
    await archive(pkc, { communityPublicKey: publicKey }, cid, moderator)
    await waitForThreadArchived(sub, cid)
  })

  it('by public key and name', async () => {
    const cid = await newThread('By key and name')
    await archive(pkc, { communityPublicKey: publicKey, communityName: name }, cid, moderator)
    await waitForThreadArchived(sub, cid)
  })

  it('by name, as communityAddress', async () => {
    const cid = await newThread('By name')
    await archive(pkc, { communityAddress: name }, cid, moderator)
    await waitForThreadArchived(sub, cid)
  })
})
