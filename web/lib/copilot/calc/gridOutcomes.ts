// Grid outcome distribution scaled to a user's deposit amount.
// Returns { available: false } when the P-12 backtest distribution is not yet available.
// (P-12 is the Grid rerun with product stops; it is not in the repo yet.)
// Once P-12 ships, Luna wires the distribution data through the tool call context.

import type { ToolActivity } from "@/lib/types";

export const GRID_OUTCOMES_ACTIVITY: ToolActivity = {
  action: "backtest",
  domains: ["strategy", "risk"],
  visibility: "primary",
  label: { running: "Loading Grid outcome distribution", done: "Loaded Grid outcome distribution" },
};

/**
 * Backtest distribution for one range preset.
 * Returns are expressed in bps of the deposited amount so they scale linearly.
 * Negative bps = a loss.
 */
export type GridDistribution = {
  windows: number;
  winRatePct: number;
  medianReturnBps: number;
  worst10PctReturnBps: number;
  worstReturnBps: number;
};

export type GridOutcomesUnavailable = { available: false };

export type GridOutcomesData = {
  available: true;
  rangePreset: string;
  amountMicro: string;
  winRatePct: number;
  medianMicro: string;
  worst10PctMicro: string;
  worstMicro: string;
};

export type GridOutcomesResult = GridOutcomesUnavailable | GridOutcomesData;

/** Scales a bps return to micro-USDC: amount * bps / 10_000 (BigInt, may be negative). */
function scaleBps(amountMicro: bigint, bps: number): string {
  const scaled = (amountMicro * BigInt(Math.round(bps))) / 10_000n;
  return scaled.toString();
}

export function gridOutcomes(
  rangePreset: string,
  amountMicro: string,
  distribution?: GridDistribution | null,
): GridOutcomesResult {
  if (!distribution) return { available: false };

  const amount = BigInt(amountMicro);

  return {
    available: true,
    rangePreset,
    amountMicro,
    winRatePct: distribution.winRatePct,
    medianMicro: scaleBps(amount, distribution.medianReturnBps),
    worst10PctMicro: scaleBps(amount, distribution.worst10PctReturnBps),
    worstMicro: scaleBps(amount, distribution.worstReturnBps),
  };
}
