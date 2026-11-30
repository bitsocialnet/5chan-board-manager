import type { PKCInstance } from './types.js'

export type HostedCommunity = PKCInstance['communities'][number]

/**
 * A community's public key is base58 text, so it has none of the characters a name needs
 * (a name is a domain, with at least one dot).
 */
const PUBLIC_KEY_PATTERN = /^[1-9A-HJ-NP-Za-km-z]+$/

export function looksLikePublicKey(value: string): boolean {
  return PUBLIC_KEY_PATTERN.test(value)
}

/**
 * The community the RPC node hosts under this public key. Since pkc-js 0.0.129
 * (pkcprotocol/pkc-js#460) `pkc.communities` lists `{ name?, publicKey, address, started }`
 * entries, where `address` is the name when the community has one and its public key otherwise.
 */
export function hostedCommunityByPublicKey(pkc: PKCInstance, publicKey: string): HostedCommunity | undefined {
  return pkc.communities.find((entry) => entry.publicKey === publicKey)
}

/** The hosted community a name or a public key refers to, as typed on the command line. */
export function findHostedCommunity(pkc: PKCInstance, nameOrPublicKey: string): HostedCommunity | undefined {
  return pkc.communities.find((entry) =>
    entry.publicKey === nameOrPublicKey || entry.address === nameOrPublicKey || entry.name === nameOrPublicKey)
}

/** Whether the RPC node hosts the community with this public key. */
export function isHostedCommunity(pkc: PKCInstance, publicKey: string): boolean {
  return hostedCommunityByPublicKey(pkc, publicKey) !== undefined
}

/** Addresses of the communities the RPC node hosts, for error messages. */
export function hostedCommunityAddresses(pkc: PKCInstance): string[] {
  return pkc.communities.map((entry) => entry.address)
}
