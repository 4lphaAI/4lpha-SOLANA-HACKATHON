// Owner-signed swaps (docs/specs/owner-swaps.md v0.3): the pinned collateral assets, the fair value from the chain
// mark, the floor on min out, and the compute-budget caps. Pure: no SDK, no RPC. Everything is integer arithmetic.
import type { Market } from '../../../domain/markets.ts';
import { parseScaled } from '../../../lib/decimal.ts';

/** Phoenix's swap instruction layouts (Rise SDK swapPlan.ts): SOL is native, the others are SPL tokens. */
export type SwapLayout = 'native' | 'spot_with_usdc';

export interface SwapAsset {
  readonly market: Market;
  readonly symbol: string;
  readonly assetIndex: number;
  readonly decimals: number;
  /** null for native SOL. */
  readonly mint: string | null;
  readonly layout: SwapLayout;
}

/** From the live registry GET /v1/collateral/assets on 2026-12-06; the registry must still agree at prepare. */
export const SWAP_ASSETS: Readonly<Record<Market, SwapAsset>> = Object.freeze({
  SOL: { market: 'SOL', symbol: 'SOL', assetIndex: 4294901760, decimals: 9, mint: null, layout: 'native' },
  BTC: { market: 'BTC', symbol: 'cbBTC', assetIndex: 4294836323, decimals: 8, mint: 'cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij', layout: 'spot_with_usdc' },
  ETH: { market: 'ETH', symbol: 'wETH', assetIndex: 4294852707, decimals: 8, mint: '7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs', layout: 'spot_with_usdc' },
  HYPE: { market: 'HYPE', symbol: 'wHYPE', assetIndex: 4294869091, decimals: 9, mint: '98sMhvDwXj1RQi5c5Mndm3vPe9cBqPrbLaufMXFNMh5g', layout: 'spot_with_usdc' },
});

export interface RegistryAsset {
  readonly symbol?: unknown;
  readonly assetIndex?: unknown;
  readonly decimals?: unknown;
  readonly spot?: { readonly mint?: unknown; readonly perpMarketSymbol?: unknown; readonly isActive?: unknown } | null;
}

/** True when the live registry still lists the market's pinned asset, active, with the same index, decimals and mint. */
export function registryAgrees(market: Market, registry: readonly RegistryAsset[]): boolean {
  const pin = SWAP_ASSETS[market];
  const live = registry.filter((a) => a.spot?.perpMarketSymbol === market && a.spot?.isActive === true);
  if (live.length !== 1) return false;
  const a = live[0]!;
  return a.symbol === pin.symbol && a.assetIndex === pin.assetIndex && a.decimals === pin.decimals && (a.spot?.mint ?? null) === pin.mint;
}

/** Slippage requested from Phoenix (section 3.3). */
export const OWNER_SWAP_SLIPPAGE_BPS = 50;
/** Ruling 8: min out at least 200 bps below fair value (50 slippage + 150 for the mark to spot route gap). */
export const OWNER_SWAP_FLOOR_BPS = 200;
/** The API mark must agree with the chain mark within this (a sanity check; the chain is the anchor). */
export const MARK_AGREEMENT_BPS = 100;
/** The chain mark may be set at most this many slots before the read. */
export const MAX_MARK_AGE_SLOTS = 150n;
/** Upper bound on a receipt: fair out x 10300 / 10000 (section 3.5). */
export const RECEIPT_UPPER_BPS = 10_300n;
/** Swap-specific compute caps (section 3.4 check 5; G5 measured a 1,205,000 unit limit). */
export const OWNER_SWAP_MAX_UNIT_LIMIT = 1_400_000;
/** Limit x price, in lamports (proposed). */
export const OWNER_SWAP_MAX_PRIORITY_LAMPORTS = 1_000_000n;

const BPS = 10_000n;
const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

export class SwapPriceError extends Error {
  override readonly name = 'SwapPriceError';
  readonly reason: 'mark_stale' | 'mark_invalid' | 'mark_disagrees' | 'amount' | 'floor' | 'slippage' | 'budget';
  constructor(reason: SwapPriceError['reason'], detail: string) {
    super(`${reason}: ${detail}`);
    this.reason = reason;
  }
}

/** The perp market's mark as read on chain (perp asset map) at `readSlot`. */
export interface ChainMark {
  readonly ticks: bigint;
  readonly markSlot: bigint;
  readonly readSlot: bigint;
  /** Quote lots (micro-USDC) per base lot per tick. */
  readonly tickSize: bigint;
  readonly baseLotDecimals: number;
}

/** Micro-USD per whole unit of the asset: ticks x tick size x 10^baseLotDecimals. Throws on a stale or bad mark. */
export function microUsdPerUnit(m: ChainMark): bigint {
  if (m.ticks <= 0n || m.tickSize <= 0n || !Number.isInteger(m.baseLotDecimals) || Math.abs(m.baseLotDecimals) > 18) {
    throw new SwapPriceError('mark_invalid', 'nonpositive or malformed mark');
  }
  if (m.markSlot > m.readSlot || m.readSlot - m.markSlot > MAX_MARK_AGE_SLOTS) throw new SwapPriceError('mark_stale', 'mark set too long before the read');
  const perLot = m.ticks * m.tickSize;
  const d = m.baseLotDecimals;
  const v = d >= 0 ? perLot * 10n ** BigInt(d) : perLot / 10n ** BigInt(-d);
  if (v <= 0n) throw new SwapPriceError('mark_invalid', 'mark rounds to zero');
  return v;
}

/** The API mark (a decimal string in USD) must agree with the chain value (the anchor) within MARK_AGREEMENT_BPS of it. */
export function checkMarkAgreement(chainMicroPerUnit: bigint, apiMarkUsd: string): void {
  const api = parseScaled(apiMarkUsd, 6);
  if (api === null || api <= 0n) throw new SwapPriceError('mark_invalid', 'API mark unreadable');
  const diff = chainMicroPerUnit > api ? chainMicroPerUnit - api : api - chainMicroPerUnit;
  if (diff * BPS > BigInt(MARK_AGREEMENT_BPS) * chainMicroPerUnit) throw new SwapPriceError('mark_disagrees', 'API and chain marks differ by more than 100 bps');
}

export type SwapDirection = 'buy' | 'sell';

/**
 * Fair output at the chain mark, rounded down: buy (USDC micro in, asset atoms out) or sell (asset atoms in,
 * USDC micro out).
 */
export function fairOut(direction: SwapDirection, amountIn: bigint, perUnitMicro: bigint, decimals: number): bigint {
  if (amountIn <= 0n) throw new SwapPriceError('amount', 'amount in must be positive');
  const scale = 10n ** BigInt(decimals);
  return direction === 'buy' ? (amountIn * scale) / perUnitMicro : (amountIn * perUnitMicro) / scale;
}

/** Ruling 8: ceil(fair x (10000 - 200) / 10000). */
export function minOutFloor(fair: bigint): bigint {
  return ceilDiv(fair * (BPS - BigInt(OWNER_SWAP_FLOOR_BPS)), BPS);
}

/**
 * Section 3.4 check 4: min out at least the floor, and, when Phoenix states an expected out, at least
 * floor(expected x 9950 / 10000) - 1 (the requested slippage). Returns the floor used.
 */
export function checkMinOut(minOut: bigint, fair: bigint, expectedOut: bigint | null): bigint {
  if (minOut <= 0n) throw new SwapPriceError('floor', 'min out must be positive');
  const floor = minOutFloor(fair);
  if (minOut < floor) throw new SwapPriceError('floor', 'min out is below the floor');
  if (expectedOut !== null) {
    if (expectedOut <= 0n) throw new SwapPriceError('slippage', 'expected out must be positive');
    if (minOut < (expectedOut * (BPS - BigInt(OWNER_SWAP_SLIPPAGE_BPS))) / BPS - 1n) throw new SwapPriceError('slippage', 'min out is looser than the requested slippage');
  }
  return floor;
}

/** A receipt is credited only within [min out, fair x 10300 / 10000] (section 3.5). */
export function receiptWithinBounds(received: bigint, minOut: bigint, fair: bigint): boolean {
  return received >= minOut && received <= (fair * RECEIPT_UPPER_BPS) / BPS;
}

/** The ComputeBudget instructions of a swap, decoded from their data. */
export interface BudgetInstruction {
  readonly data: Uint8Array;
}

/**
 * Section 3.4 check 5 (budget part): exactly one unit limit at most OWNER_SWAP_MAX_UNIT_LIMIT, at most one unit
 * price at most the requested one, limit x price at most OWNER_SWAP_MAX_PRIORITY_LAMPORTS, nothing else.
 */
export function checkSwapBudget(ixs: readonly BudgetInstruction[], requestedPriceMicroLamports: bigint): { unitLimit: number; unitPrice: bigint | null } {
  let unitLimit: number | null = null;
  let unitPrice: bigint | null = null;
  for (const ix of ixs) {
    const d = ix.data;
    const view = new DataView(d.buffer, d.byteOffset, d.byteLength);
    if (d[0] === 2 && d.length === 5) {
      if (unitLimit !== null) throw new SwapPriceError('budget', 'more than one unit limit');
      unitLimit = view.getUint32(1, true);
    } else if (d[0] === 3 && d.length === 9) {
      if (unitPrice !== null) throw new SwapPriceError('budget', 'more than one unit price');
      unitPrice = view.getBigUint64(1, true);
    } else {
      throw new SwapPriceError('budget', 'an unexpected compute budget instruction');
    }
  }
  if (unitLimit === null || unitLimit <= 0 || unitLimit > OWNER_SWAP_MAX_UNIT_LIMIT) throw new SwapPriceError('budget', 'unit limit missing or above the cap');
  if (unitPrice !== null && unitPrice > requestedPriceMicroLamports) throw new SwapPriceError('budget', 'unit price above the request');
  if ((BigInt(unitLimit) * (unitPrice ?? 0n)) / 1_000_000n > OWNER_SWAP_MAX_PRIORITY_LAMPORTS) throw new SwapPriceError('budget', 'priority fee above the cap');
  return { unitLimit, unitPrice };
}
