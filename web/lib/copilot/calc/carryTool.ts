// Tool handler for carry_economics. Pure function - no I/O.
// Luna imports this in engine.ts (see .agents/handoff/a2.md for exact wiring).

import type { ToolActivity, Strategy, SourceRef } from "@/lib/types";
import { formatMicro, parseUsdcToMicro } from "@/lib/money";
import { parseAmountToMicro } from "@/lib/copilot/order/parse";
import { carryEconomics } from "./carry";
import { buildVerdictBlock, type VerdictBlockData } from "../verdict";

export const CARRY_ECONOMICS_ACTIVITY: ToolActivity = {
  action: "analyze",
  domains: ["strategy", "market", "risk"],
  visibility: "primary",
  label: {
    running: "Calculating carry economics",
    done: "Calculated carry economics",
  },
};

// Jupiter swap estimate. Phoenix routes collateral swaps through Jupiter.
const SWAP_BPS_ESTIMATE = 10;

export type CarryToolContext = {
  strategies: Strategy[];
  fundingPoints: Array<{ t: string; rate: string }>;
  rateNow: string | null;
  /** From session.answers.market */
  sessionMarket?: string;
  /** From session.answers.amountMicro */
  sessionAmountMicro?: string;
  /** From session.answers.preset */
  sessionPreset?: string;
};

export type CarryToolResult = {
  output: string;
  verdictBlock: VerdictBlockData | null;
  sources: SourceRef[];
};

export function runCarryEconomicsTool(
  rawArgs: Record<string, unknown>,
  ctx: CarryToolContext,
): CarryToolResult {
  const fail = (msg: string): CarryToolResult => ({
    output: JSON.stringify({ error: msg }),
    verdictBlock: null,
    sources: [],
  });

  const strategy = ctx.strategies.find((s) => s.id === "neutral-carry");
  if (!strategy) return fail("Arbitrage is not available.");

  // Market
  const marketRaw = typeof rawArgs.market === "string" ? rawArgs.market.toUpperCase().trim() : undefined;
  const market = marketRaw || ctx.sessionMarket || strategy.defaultMarket;
  if (!strategy.markets.includes(market)) {
    return fail(`No Arbitrage market for ${market}. Markets: ${strategy.markets.join(", ")}.`);
  }

  // Amount (from args, or fall back to session)
  let amountMicro: string | null = null;
  const amountRaw = rawArgs.amount;
  if (typeof amountRaw === "string" && amountRaw.trim()) {
    amountMicro = parseAmountToMicro(amountRaw) ?? null;
  } else if (typeof amountRaw === "number" && Number.isFinite(amountRaw)) {
    amountMicro = parseUsdcToMicro(String(amountRaw)) ?? null;
  }
  amountMicro ??= ctx.sessionAmountMicro ?? null;
  if (!amountMicro) {
    return fail("Amount is required. Call ask_user with slot amount first.");
  }

  // Preset -> bufferBps
  const presetIdRaw = typeof rawArgs.preset === "string" ? rawArgs.preset.toLowerCase().trim() : undefined;
  const presetId = presetIdRaw || ctx.sessionPreset || strategy.defaultPreset;
  const preset =
    strategy.presets.find((p) => p.id === presetId) ??
    strategy.presets.find((p) => p.id === strategy.defaultPreset);
  if (!preset) return fail("No matching preset found.");

  const bufferBps =
    typeof preset.params.bufferBps === "number" ? preset.params.bufferBps : 2000;

  // holdDays: from args, default 30
  const holdDaysRaw = rawArgs.holdDays;
  const holdDays =
    typeof holdDaysRaw === "number" && Number.isFinite(holdDaysRaw) && holdDaysRaw > 0
      ? holdDaysRaw
      : 30;

  const economics = carryEconomics({
    market,
    amountMicro,
    bufferBps,
    holdDays,
    fundingHourly: ctx.fundingPoints,
    fees: {
      venueTakerBps: strategy.fees.venueTakerBps,
      venueMakerBps: strategy.fees.venueMakerBps,
      swapBpsEstimate: SWAP_BPS_ESTIMATE,
      builderBps: strategy.fees.builderBps,
    },
    rateNow: ctx.rateNow,
    minAmountMicro: strategy.minAmountMicro,
  });

  if (!economics.ok) {
    return fail(`${economics.reason}. Adjust amount or preset.`);
  }

  const verdictBlock = buildVerdictBlock(economics, holdDays, preset.id);

  const lastPoint = ctx.fundingPoints.at(-1);
  const sources: SourceRef[] = ctx.fundingPoints.length > 0
    ? [{ provider: "phoenix", label: "Phoenix hourly funding", ...(lastPoint ? { asOf: lastPoint.t } : {}) }]
    : [];

  const output = JSON.stringify({
    state: verdictBlock.state,
    market,
    amountUsdc: formatMicro(amountMicro),
    holdDays,
    preset: preset.label,
    breakEvenDays: economics.breakEven.breakEvenDays.value,
    net30dUsdc: economics.netAfterCosts.d30.value !== null
      ? formatMicro(economics.netAfterCosts.d30.value)
      : null,
    note: "Verdict card shown to user. Write one sentence matching the state, explain briefly. No figures outside the card.",
    sources,
  });

  return { output, verdictBlock, sources };
}
