// Entry sizing for Neutral Carry. FULL-CHAIN ITEM: unreviewed. Exact bigint arithmetic; the short is rounded
// DOWN to the perp's base lot, and the spot leg is sized to the same quantity so the pair is neutral.
import { formatScaled, parseScaled, ratioToDecimal, USDC_DECIMALS } from '../../lib/decimal.ts';
import { BUFFER_CAP_BPS, BUFFER_FLOOR_BPS } from './config.ts';

const BPS = 10_000n;

export interface SizingInput {
  readonly depositMicro: bigint;
  readonly bufferBps: number;
  /** Mark price, USD per whole token, plain decimal string. */
  readonly markPrice: string;
  readonly baseLotsDecimals: number;
  readonly collateralDecimals: number;
}

export interface SizingPlan {
  readonly depositMicro: bigint;
  readonly bufferBps: number;
  /** micro-USDC per whole token. */
  readonly priceMicro: bigint;
  /** deposit x (1 - b), before lot rounding. */
  readonly targetSpotMicro: bigint;
  /** Short size in perp base lots; the spot leg holds the same quantity. */
  readonly shortLots: bigint;
  /** The same quantity in whole tokens (plain decimal). */
  readonly baseQty: string;
  /** The same quantity in the collateral's atoms. */
  readonly spotAtoms: bigint;
  /** shortLots at the mark price, micro-USDC (rounded down). */
  readonly spotNotionalMicro: bigint;
  /** deposit - spot notional: the USDC kept as buffer at entry. */
  readonly bufferMicro: bigint;
}

export type SizingResult =
  | { readonly ok: true; readonly plan: SizingPlan }
  | { readonly ok: false; readonly reason: 'bad_price' | 'buffer_out_of_range' | 'zero_lots' | 'bad_decimals' };

export function sizeEntry(input: SizingInput): SizingResult {
  const { depositMicro, bufferBps, baseLotsDecimals, collateralDecimals } = input;
  if (!Number.isInteger(bufferBps) || bufferBps < BUFFER_FLOOR_BPS || bufferBps > BUFFER_CAP_BPS) {
    return { ok: false, reason: 'buffer_out_of_range' };
  }
  if (!Number.isInteger(baseLotsDecimals) || !Number.isInteger(collateralDecimals) || baseLotsDecimals < 0 || collateralDecimals < baseLotsDecimals) {
    return { ok: false, reason: 'bad_decimals' };
  }
  const priceMicro = parseScaled(input.markPrice, USDC_DECIMALS);
  if (priceMicro === null || priceMicro <= 0n) return { ok: false, reason: 'bad_price' };
  if (depositMicro <= 0n) return { ok: false, reason: 'zero_lots' };

  const targetSpotMicro = (depositMicro * (BPS - BigInt(bufferBps))) / BPS;
  const lotScale = 10n ** BigInt(baseLotsDecimals);
  const shortLots = (targetSpotMicro * lotScale) / priceMicro;
  if (shortLots <= 0n) return { ok: false, reason: 'zero_lots' };
  const spotNotionalMicro = (shortLots * priceMicro) / lotScale;
  const spotAtoms = shortLots * 10n ** BigInt(collateralDecimals - baseLotsDecimals);
  return {
    ok: true,
    plan: {
      depositMicro,
      bufferBps,
      priceMicro,
      targetSpotMicro,
      shortLots,
      baseQty: formatScaled(shortLots, baseLotsDecimals),
      spotAtoms,
      spotNotionalMicro,
      bufferMicro: depositMicro - spotNotionalMicro,
    },
  };
}

/** The price rise the buffer absorbs before a rebalance is needed: b / (1 - b), two decimals (RULED, decision 8). */
export function bufferCoversRise(bufferBps: number): string {
  if (!Number.isInteger(bufferBps) || bufferBps <= 0 || bufferBps >= 10_000) throw new RangeError('bufferBps out of range');
  return ratioToDecimal(BigInt(bufferBps), BigInt(10_000 - bufferBps), 2);
}

/** Inverse sizing: the largest deposit whose spot leg stays within `maxSpotAtoms` (for nearestValid hints). */
export function maxDepositForSpotAtoms(maxSpotAtoms: bigint, bufferBps: number, priceMicro: bigint, collateralDecimals: number): bigint {
  if (maxSpotAtoms <= 0n || priceMicro <= 0n) return 0n;
  const spotMicro = (maxSpotAtoms * priceMicro) / 10n ** BigInt(collateralDecimals);
  return (spotMicro * BPS) / (BPS - BigInt(bufferBps));
}
