// Pure calculator for the Phoenix collateral buffer and auto-conversion distance.
// Auto-conversion trigger: USDC debt > 50% of discounted collateral value.
// (CLAUDE.md: "it sells collateral when USDC debt exceeds 50% of the discounted spot value")
// All money as BigInt strings (micro-USDC). No floats for amounts.

import type { ToolActivity } from "@/lib/types";
import { formatMicro } from "@/lib/money";

export const BUFFER_CHECK_ACTIVITY: ToolActivity = {
  action: "analyze",
  domains: ["portfolio", "risk"],
  visibility: "primary",
  label: { running: "Checking buffer health", done: "Checked buffer health" },
};

// Status thresholds (debt as % of discounted collateral value):
// safe  < 30%  (3000 bps)
// watch 30-45% (3000-4500 bps)
// act   >= 45% (4500 bps) - within 5% of the 50% auto-conversion threshold
const SAFE_MAX_BPS = 3000n;
const WATCH_MAX_BPS = 4500n;

export type BufferCheckOk = {
  ok: true;
  collateralUsdMicro: string;
  discountBps: number;
  usdcDebtMicro: string;
  discountedValueMicro: string;
  autoConversionThresholdMicro: string;
  /** threshold - debt; negative means the threshold has already been crossed. */
  distanceToAutoConversionMicro: string;
  /** (debt / discountedValue) * 10_000; capped at 10_000 when discountedValue is 0 and debt > 0. */
  debtRatioBps: number;
  status: "safe" | "watch" | "act";
};

export type BufferCheckResult = { ok: false; reason: string } | BufferCheckOk;

export function bufferCheck(
  collateralUsdMicro: string,
  discountBps: number,
  usdcDebtMicro: string,
): BufferCheckResult {
  if (discountBps < 0 || discountBps >= 10_000) return { ok: false, reason: "invalid_discount_bps" };

  const collateral = BigInt(collateralUsdMicro);
  const debt = BigInt(usdcDebtMicro);

  if (collateral < 0n) return { ok: false, reason: "negative_collateral" };
  if (debt < 0n) return { ok: false, reason: "negative_debt" };

  // discountedValue = collateral * (10_000 - discountBps) / 10_000
  const discountedValue = (collateral * BigInt(10_000 - discountBps)) / 10_000n;

  // autoConversionThreshold = discountedValue / 2
  const threshold = discountedValue / 2n;

  const distance = threshold - debt;

  let debtRatioBps: bigint;
  if (discountedValue === 0n) {
    debtRatioBps = debt === 0n ? 0n : 10_000n;
  } else {
    debtRatioBps = (debt * 10_000n) / discountedValue;
  }

  let status: "safe" | "watch" | "act";
  if (debtRatioBps < SAFE_MAX_BPS) status = "safe";
  else if (debtRatioBps < WATCH_MAX_BPS) status = "watch";
  else status = "act";

  return {
    ok: true,
    collateralUsdMicro,
    discountBps,
    usdcDebtMicro,
    discountedValueMicro: discountedValue.toString(),
    autoConversionThresholdMicro: threshold.toString(),
    distanceToAutoConversionMicro: distance.toString(),
    debtRatioBps: Number(debtRatioBps),
    status,
  };
}

export type BufferBlockData = {
  asOf: string;
  collateralFormatted: string;
  discountPct: string;
  discountedValueFormatted: string;
  debtFormatted: string;
  thresholdFormatted: string;
  distanceFormatted: string;
  debtPct: string;
  status: "safe" | "watch" | "act";
};

export function buildBufferBlock(result: BufferCheckOk, asOf?: string): BufferBlockData {
  const now = asOf ?? new Date().toISOString();
  const discountPct = `${result.discountBps / 100}%`;
  const debtPct = `${(result.debtRatioBps / 100).toFixed(1)}%`;

  const distanceBig = BigInt(result.distanceToAutoConversionMicro);
  const distanceLabel =
    distanceBig >= 0n
      ? `${formatMicro(distanceBig.toString())} USDC headroom`
      : `${formatMicro((-distanceBig).toString())} USDC over threshold`;

  return {
    asOf: now,
    collateralFormatted: `${formatMicro(result.collateralUsdMicro)} USDC`,
    discountPct,
    discountedValueFormatted: `${formatMicro(result.discountedValueMicro)} USDC`,
    debtFormatted: `${formatMicro(result.usdcDebtMicro)} USDC`,
    thresholdFormatted: `${formatMicro(result.autoConversionThresholdMicro)} USDC`,
    distanceFormatted: distanceLabel,
    debtPct,
    status: result.status,
  };
}
