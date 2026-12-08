// The shape every agent wallet must have (signer spec section 5; deploy spec v0.7 section 7), shared by the signer and
// the HTTP process's provisioner. Pure: no Privy call, no key.
import { address } from '@solana/kit';
import type { PrivyWalletInfo } from './privy-client.ts';

export interface WalletPolicy {
  readonly policyId: string;
  readonly ownerQuorumId: string;
  readonly signerQuorumId: string;
}

function sameStrings(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/**
 * The wallet's address when it is a Solana wallet owned by the owner quorum, with exactly the policy and exactly one
 * additional signer (the signer quorum with the policy override), and its address differs from every `forbidden`
 * address; null otherwise.
 */
export function checkedWalletAddress(w: PrivyWalletInfo, policy: WalletPolicy, forbidden: readonly string[]): string | null {
  const signer = w.additionalSigners[0];
  const wellFormed =
    w.chainType === 'solana' &&
    w.ownerId === policy.ownerQuorumId &&
    sameStrings(w.policyIds, [policy.policyId]) &&
    w.additionalSigners.length === 1 &&
    signer !== undefined &&
    signer.signerId === policy.signerQuorumId &&
    sameStrings(signer.overridePolicyIds, [policy.policyId]);
  if (!wellFormed) return null;
  let walletAddress: string;
  try {
    walletAddress = String(address(w.address));
  } catch {
    return null;
  }
  return forbidden.includes(walletAddress) ? null : walletAddress;
}
