import { connectToPkcRpc } from './pkc-rpc.js'
import { findHostedCommunity, hostedCommunityAddresses, type HostedCommunity } from './communities.js'
import type { MultiBoardConfig, PKCInstance } from './types.js'

/**
 * Connect to the RPC node, which every `5chan board` command needs: it is where a board's name
 * comes from. The URL is left out of the error, since its path can hold the auth key.
 */
export async function connectToRpcOrExplain(rpcUrl: string): Promise<PKCInstance> {
  try {
    return await connectToPkcRpc(rpcUrl)
  } catch (err) {
    throw new Error(`Cannot reach the PKC RPC node, bitsocial-cli must be running: ${(err as Error).message}`)
  }
}

export async function withPkcRpc<T>(rpcUrl: string, task: (pkc: PKCInstance) => T | Promise<T>): Promise<T> {
  const pkc = await connectToRpcOrExplain(rpcUrl)
  try {
    return await task(pkc)
  } finally {
    // Teardown can wait on, or fail with, a node that went away: neither may replace the result
    void pkc.destroy().catch(() => {})
  }
}

/**
 * The communities the RPC node hosts under the given names or public keys, in the same order.
 * Throws a descriptive error for one it does not host.
 */
export async function resolveHostedCommunities(nameOrPublicKeys: string[], rpcUrl: string): Promise<HostedCommunity[]> {
  return withPkcRpc(rpcUrl, (pkc) => nameOrPublicKeys.map((ref) => {
    const hosted = findHostedCommunity(pkc, ref)
    if (!hosted) {
      const available = pkc.communities.length > 0
        ? `Available communities: ${hostedCommunityAddresses(pkc).join(', ')}`
        : 'No communities available on this node'
      throw new Error(`Community "${ref}" not found on the RPC node. ${available}`)
    }
    return hosted
  }))
}

/**
 * The public key of the configured board a name or public key refers to. A board whose
 * community the node does not host (it moderates someone else's) is found by its key only.
 */
export function resolveConfiguredBoard(pkc: PKCInstance, config: MultiBoardConfig, nameOrPublicKey: string): string {
  const configured = new Set(config.boards.map((board) => board.publicKey))
  const hosted = findHostedCommunity(pkc, nameOrPublicKey)
  if (hosted && configured.has(hosted.publicKey)) return hosted.publicKey
  if (configured.has(nameOrPublicKey)) return nameOrPublicKey
  throw new Error(`Board "${nameOrPublicKey}" not found in config`)
}
