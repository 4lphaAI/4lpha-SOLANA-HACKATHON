// The owner's main-account read and the admission predicate (docs/specs/deploy-builder.md v0.7 sections 2.1 and 2.2).
// One chain read of the trader and its conditional orders account at a chosen commitment and minimum slot, the
// Phoenix snapshot with its identity and freshness checked, and the finalized boundary signature. Fails closed.
import { type Authority, decodeTrader, getPhoenixConditionalOrdersAddress, getPhoenixProgramAddress, getPhoenixTraderSubaccountAddress } from '@ellipsis-labs/rise';
import type { PhoenixClient } from '@ellipsis-labs/rise';
import { address, createSolanaRpc } from '@solana/kit';
import { parseScaled } from '../../../lib/decimal.ts';
import type { Commitment } from '../../../chain/deploy/rpc.ts';

/** The SDK's TRADER_CAPABILITY_CAN_DEPOSIT (src/api/invite/referralActivationTx.ts), not exported by the package. */
export const TRADER_CAPABILITY_CAN_DEPOSIT = 1 << 4;

export interface ChainAccount {
  readonly slot: bigint;
  readonly traderAddress: string;
  readonly exists: boolean;
  readonly authority: string | null;
  readonly positionAuthority: string | null;
  readonly capabilityFlags: number;
  readonly swapsDisabled: boolean | null;
  /** Signed quote collateral, micro-USDC (1 quote lot = 1 micro-USDC, G2). */
  readonly quoteMicro: bigint;
  readonly nonZeroPositions: number;
  readonly nonZeroSpot: number;
  /** Spot collateral balances in atoms by asset index (owner-signed swaps); absent entries are zero. */
  readonly spotAtoms?: Readonly<Record<string, bigint>>;
  readonly conditionalOrders: number;
  readonly lastUpdateSlot: bigint;
  /** The cross-margin locked grant on chain, or null. */
  readonly lockedGrant: { readonly locked: bigint; readonly consumed: bigint } | null;
}

export interface AccountSnapshot {
  readonly slot: bigint;
  readonly orders: number;
  readonly triggers: number;
  readonly splines: number;
  /** lockedQuoteLots - consumedQuoteLots of sub-account 0 (positive means a remaining grant). */
  readonly lockedRemaining: bigint;
  /** Micro-USDC, or null when margin is missing or not safely convertible. */
  readonly withdrawableMicro: bigint | null;
  /** The slot from which a withdrawal is out of cooldown, or null when no cooldown is reported. */
  readonly cooldownEndsSlot: bigint | null;
}

export interface AccountReader {
  chain(owner: string, opts: { readonly commitment: Commitment; readonly minContextSlot?: bigint }): Promise<ChainAccount>;
  /** Identity (authority, portfolio 0, one sub-account 0) and freshness (slot at or after `minSlot`) checked; throws otherwise. */
  snapshot(owner: string, minSlot: bigint): Promise<AccountSnapshot>;
  /** The newest finalized signature touching the trader account, or null when there is none. */
  boundary(traderAddress: string): Promise<{ readonly signature: string; readonly slot: bigint } | null>;
}

const TIMEOUT_MS = 12_000;

/** `ui` parsed exactly as a 6-decimal amount; null when the shape is not exactly that. */
export function tokenAmountMicro(t: { readonly decimals: number; readonly ui: string } | undefined | null): bigint | null {
  if (!t || t.decimals !== 6 || typeof t.ui !== 'string' || !/^\d{1,24}(?:\.\d{1,6})?$/.test(t.ui)) return null;
  return parseScaled(t.ui, 6);
}

export function createAccountReader(rpcUrl: string, client: PhoenixClient): AccountReader {
  if (!rpcUrl.startsWith('https://')) throw new RangeError('the plane RPC must use https');
  const rpc = createSolanaRpc(rpcUrl);
  const phoenix = String(getPhoenixProgramAddress());
  return {
    async chain(owner, opts) {
      const traderAddress = String(await getPhoenixTraderSubaccountAddress({ authority: owner as Authority, traderPdaIndex: 0, subaccountIndex: 0 }));
      const condAddress = String(await getPhoenixConditionalOrdersAddress({ traderAccount: traderAddress as Parameters<typeof getPhoenixConditionalOrdersAddress>[0]['traderAccount'] }));
      const res = await rpc.getMultipleAccounts([address(traderAddress), address(condAddress)], {
        encoding: 'base64', commitment: opts.commitment, ...(opts.minContextSlot !== undefined ? { minContextSlot: opts.minContextSlot } : {}),
      }).send({ abortSignal: AbortSignal.timeout(TIMEOUT_MS) });
      const slot = BigInt(res.context.slot);
      if (opts.minContextSlot !== undefined && slot < opts.minContextSlot) throw new Error('minimum context slot not reached');
      const [traderAcct, condAcct] = res.value;
      const empty: ChainAccount = { slot, traderAddress, exists: false, authority: null, positionAuthority: null, capabilityFlags: 0,
        swapsDisabled: null, quoteMicro: 0n, nonZeroPositions: 0, nonZeroSpot: 0, conditionalOrders: 0, lastUpdateSlot: 0n, lockedGrant: null };
      if (!traderAcct) return empty;
      if (String(traderAcct.owner) !== phoenix || traderAcct.executable) throw new Error('unexpected trader program');
      if (condAcct && (String(condAcct.owner) !== phoenix || condAcct.executable)) throw new Error('unexpected conditional orders program');
      return decodeChainAccount(slot, traderAddress, new Uint8Array(Buffer.from(String(traderAcct.data[0]), 'base64')));
    },
    async snapshot(owner, minSlot) {
      const r = await client.api.traders().getTraderStateSnapshot(owner, { traderPdaIndex: 0 });
      const main = r.snapshot.subaccounts.filter((s) => s.subaccountIndex === 0);
      if (r.authority !== owner || r.traderPdaIndex !== 0 || main.length !== 1 || BigInt(r.slot) < minSlot) throw new Error('inconsistent trader snapshot');
      const sub = main[0]!;
      const lock = sub.lockedDeposit;
      const lockedRemaining = lock ? BigInt(lock.lockedQuoteLots) - BigInt(lock.consumedQuoteLots) : 0n;
      const cd = sub.cooldownStatus;
      return {
        slot: BigInt(r.slot),
        orders: sub.orders.length,
        triggers: sub.triggers.length,
        splines: sub.splines.length,
        lockedRemaining,
        withdrawableMicro: sub.margin ? tokenAmountMicro(sub.margin.withdrawableQuoteCollateral) : null,
        cooldownEndsSlot: cd ? BigInt(cd.lastDepositSlot) + BigInt(cd.cooldownPeriodInSlots) : null,
      };
    },
    async boundary(traderAddress) {
      const list = await rpc.getSignaturesForAddress(address(traderAddress), { commitment: 'finalized', limit: 1 })
        .send({ abortSignal: AbortSignal.timeout(TIMEOUT_MS) });
      const first = list[0];
      return first ? { signature: String(first.signature), slot: BigInt(first.slot) } : null;
    },
  };
}

/** The trader account bytes as the deploy path reads them (pure; tested on recorded mainnet bytes). */
export function decodeChainAccount(slot: bigint, traderAddress: string, data: Uint8Array): ChainAccount {
  const t = decodeTrader(data);
  if (String(t.key) !== traderAddress || t.traderPdaIndex !== 0 || t.traderSubaccountIndex !== 0) throw new Error('unexpected trader');
  let nonZeroPositions = 0;
  for (const e of t.positions?.entries ?? []) if (e?.value?.baseLotPosition !== undefined && BigInt(e.value.baseLotPosition) !== 0n) nonZeroPositions++;
  const nonZeroSpot = (t.spotCollaterals ?? []).filter((s) => BigInt(s.balance) !== 0n).length;
  const lock = t.lockedDeposit;
  return {
    slot, traderAddress, exists: true,
    authority: String(t.authority),
    positionAuthority: String(t.positionAuthority),
    capabilityFlags: Number(t.state.flags),
    swapsDisabled: Boolean(t.disablePositionAuthoritySwap),
    quoteMicro: BigInt(t.state.quoteLotCollateral),
    nonZeroPositions,
    nonZeroSpot,
    spotAtoms: Object.fromEntries((t.spotCollaterals ?? []).map((s) => [String(s.assetIndex), BigInt(s.balance)])),
    conditionalOrders: (t.occupiedConditionalOrderIndices ?? []).length,
    lastUpdateSlot: BigInt(t.sequenceNumber.lastUpdateSlot),
    lockedGrant: lock && !lock.isIsolated ? { locked: BigInt(lock.lockedQuoteLots), consumed: BigInt(lock.consumedQuoteLots) } : null,
  };
}

export type AdmissionFailure =
  | 'trader_not_activated'
  | 'authority_mismatch'
  | 'account_delegated'
  | 'main_account_not_empty'
  | 'locked_grant'
  | 'swap_preference'
  | 'allocation_missing';

/**
 * Deploy spec v0.7 section 2.2: one predicate, two forms. Prepare expects the owner as position authority and no debt;
 * hand-off expects the agent key, the swap target and the allocation present. Returns null when it holds.
 */
export function admission(chain: ChainAccount, snap: AccountSnapshot, a: {
  readonly owner: string;
  readonly form: 'prepare' | 'handoff';
  readonly expectedPositionAuthority: string;
  readonly swapsEnabledTarget?: boolean;
  readonly amountMicro?: bigint;
}): AdmissionFailure | null {
  if (!chain.exists || (chain.capabilityFlags & TRADER_CAPABILITY_CAN_DEPOSIT) === 0) return 'trader_not_activated';
  if (chain.authority !== a.owner) return 'authority_mismatch';
  if (chain.positionAuthority !== a.expectedPositionAuthority) return 'account_delegated';
  if (chain.nonZeroPositions || chain.nonZeroSpot || chain.conditionalOrders || snap.orders || snap.triggers || snap.splines) return 'main_account_not_empty';
  if (snap.lockedRemaining > 0n || (chain.lockedGrant !== null && chain.lockedGrant.locked > chain.lockedGrant.consumed)) return 'locked_grant';
  if (a.form === 'prepare') {
    if (chain.quoteMicro < 0n) return 'main_account_not_empty';
    return null;
  }
  if (a.swapsEnabledTarget === undefined || chain.swapsDisabled !== !a.swapsEnabledTarget) return 'swap_preference';
  if (a.amountMicro === undefined || chain.quoteMicro < a.amountMicro) return 'allocation_missing';
  return null;
}
