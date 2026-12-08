// Thin, build-only wrappers around Rise SDK instruction builders for the owner's main account
// (portfolio 0, sub-account 0; ruling 7). Nothing here signs or sends. FULL-CHAIN ITEM: unreviewed, and not
// wired to any transaction path until the deploy builder passes its review (docs/specs/deploy-builder.md).
//
// Deliberately absent: Flight wrapping and any builder fee override (CLAUDE.md "Open risk, Flight builder
// fee"), the SDK's register-and-send helper and every other SDK call that submits to Phoenix's API.
import { type Authority, MarginType, type PhoenixClient } from '@ellipsis-labs/rise';
import type { Address, Instruction } from '@solana/kit';
import { createReadClient } from './reader.ts';

/** The SDK brands wallet addresses as `Authority` and exports no constructor; the brand is type-only. */
const asAuthority = (a: Address): Authority => a as Authority;

/** Ruling 7: one agent per owner, in the owner's main cross account. */
export const MAIN_ACCOUNT = Object.freeze({ portfolioIndex: 0, subaccountIndex: 0 });

/**
 * The client for builders must use the plane's own RPC (some builds read accounts on-chain); unlike reads,
 * there is no public-RPC fallback.
 */
export function createBuilderClient(opts: { readonly apiUrl: string; readonly rpcUrl: string }): PhoenixClient {
  if (!opts.rpcUrl.startsWith('https://')) throw new RangeError('builder client needs the plane RPC (https)');
  return createReadClient({ apiUrl: opts.apiUrl, rpcUrl: opts.rpcUrl });
}

export interface MainAccountBuilders {
  /**
   * Registers the owner's main cross trader account (owner signs; first deploy only). Call it only after the
   * plane's own read has established, failing closed, that the account does not exist: the SDK's internal
   * existence check treats an RPC failure as "does not exist".
   */
  registerMainAccount(owner: Address): Promise<Instruction>;
  /** USDC deposit from the owner's token account (Phoenix's Ember proxy path), amount in micro-USDC. */
  depositUsdc(owner: Address, amountMicro: bigint): Promise<readonly Instruction[]>;
  /** Owner-signed DelegateTrader: sets the main account's position authority. Revoke = delegate to the owner. */
  setPositionAuthority(owner: Address, positionAuthority: Address): Promise<Instruction>;
  /** Owner-signed USDC withdrawal to the owner's token account, amount in micro-USDC. */
  withdrawUsdc(owner: Address, amountMicro: bigint): Promise<readonly Instruction[]>;
}

function positiveMicro(amountMicro: bigint): bigint {
  if (amountMicro <= 0n) throw new RangeError('amount must be positive');
  return amountMicro;
}

export function createMainAccountBuilders(client: PhoenixClient): MainAccountBuilders {
  const { portfolioIndex, subaccountIndex } = MAIN_ACCOUNT;
  return {
    async registerMainAccount(owner) {
      return client.ixs.buildRegisterTrader({
        authority: asAuthority(owner),
        marginType: MarginType.Cross,
        traderPdaIndex: portfolioIndex,
        traderSubaccountIndex: subaccountIndex,
      });
    },
    async depositUsdc(owner, amountMicro) {
      const res = await client.ixs.buildDepositIxs({
        authority: asAuthority(owner),
        amount: positiveMicro(amountMicro),
        traderPdaIndex: portfolioIndex,
        traderSubaccountIndex: subaccountIndex,
      });
      return res.instructions;
    },
    async setPositionAuthority(owner, positionAuthority) {
      return client.ixs.buildDelegateTrader({
        traderWallet: asAuthority(owner),
        traderPdaIndex: portfolioIndex,
        traderSubaccountIndex: subaccountIndex,
        newPositionAuthority: positionAuthority,
      });
    },
    async withdrawUsdc(owner, amountMicro) {
      const res = await client.ixs.buildWithdrawIxs({
        authority: asAuthority(owner),
        amount: positiveMicro(amountMicro),
        traderPdaIndex: portfolioIndex,
        traderSubaccountIndex: subaccountIndex,
      });
      return res.instructions;
    },
  };
}
