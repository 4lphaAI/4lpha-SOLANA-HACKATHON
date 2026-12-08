// The HTTP process's agent-wallet provisioner (docs/specs/deploy-builder.md v0.7 section 7). It can create and read
// Privy wallets and nothing else: no authorization key, no fee payer key, no signing. Every wallet it returns, new or
// stored, is re-read from Privy and checked against the configured policy and quorums.
import { address } from '@solana/kit';
import type { ExecutionStore } from '../../store/execution.ts';
import { PrivyCallError, type PrivyWalletApi } from './privy-client.ts';
import type { AgentWallet } from './types.ts';
import { checkedWalletAddress, type WalletPolicy } from './wallet-check.ts';

export class ProvisionRefusedError extends Error {
  override readonly name = 'ProvisionRefusedError';
  readonly reason: 'wallet_misconfigured' | 'privy_unavailable';
  constructor(reason: 'wallet_misconfigured' | 'privy_unavailable') {
    super(reason);
    this.reason = reason;
  }
}

export interface AgentWalletProvisioner {
  ensureAgentWallet(owner: string): Promise<AgentWallet>;
}

export interface ProvisionerDeps extends WalletPolicy {
  readonly privy: PrivyWalletApi;
  readonly executionStore: ExecutionStore;
  readonly feePayerAddress: string;
}

export function createAgentWalletProvisioner(deps: ProvisionerDeps): AgentWalletProvisioner {
  const { privy, executionStore, feePayerAddress } = deps;
  const policy: WalletPolicy = { policyId: deps.policyId, ownerQuorumId: deps.ownerQuorumId, signerQuorumId: deps.signerQuorumId };

  async function call<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      throw new ProvisionRefusedError(err instanceof PrivyCallError && err.status !== null && err.status < 500 ? 'wallet_misconfigured' : 'privy_unavailable');
    }
  }

  /** A stored mapping must still name a wallet of this configuration with the same id and address. */
  async function verifyStored(owner: string, stored: AgentWallet): Promise<AgentWallet> {
    const live = await call(() => privy.getWallet(stored.walletId));
    const checked = checkedWalletAddress(live, policy, [owner, feePayerAddress]);
    if (checked === null || live.id !== stored.walletId || checked !== stored.address || stored.owner !== owner) {
      throw new ProvisionRefusedError('wallet_misconfigured');
    }
    return stored;
  }

  return {
    async ensureAgentWallet(ownerInput) {
      const owner = String(address(ownerInput));
      const existing = await executionStore.getAgentWallet(owner);
      if (existing) return verifyStored(owner, existing);
      const created = await call(() => privy.createSolanaWallet({
        ownerId: policy.ownerQuorumId,
        policyId: policy.policyId,
        signerId: policy.signerQuorumId,
        idempotencyKey: `4lpha-agent-wallet:${owner}`,
      }));
      const checked = checkedWalletAddress(created, policy, [owner, feePayerAddress]);
      if (checked === null) throw new ProvisionRefusedError('wallet_misconfigured');
      const saved = await executionStore.insertAgentWallet({ owner, walletId: created.id, address: checked });
      // A racing insert returns the first row: it must be this wallet.
      if (saved.walletId !== created.id || saved.address !== checked) throw new ProvisionRefusedError('wallet_misconfigured');
      return saved;
    },
  };
}
