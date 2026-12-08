// Builds sigma.verdict@1 block data from carryEconomics output.
// State is chosen by code rules; the LLM never picks it.
// All money formatted by formatMicro; no floats for amounts.

import type { CarryEconomicsOk } from "./calc/carry";
import { formatMicro } from "@/lib/money";

export type VerdictState = "worth_it_by_rule" | "not_now" | "unknown";

export type VerdictRow = {
  label: string;
  value: string;
  tone?: "profit" | "loss";
};

export type VerdictBlockData = {
  state: VerdictState;
  market: string;
  asOf: string;
  holdDays: number;
  preset: string;
  table: VerdictRow[];
  costs: VerdictRow[];
  risks: VerdictRow[];
  changeCondition: string;
  nextStep: string;
};

/** Chosen by code from settled history; never by the model. */
export function chooseVerdictState(economics: CarryEconomicsOk, holdDays: number): VerdictState {
  const d30 = economics.windows.d30;

  // No data at all
  if (d30.earnedMicro.value === null) return "unknown";

  const earned30 = BigInt(d30.earnedMicro.value);

  // Average funding negative or zero
  if (earned30 <= 0n) return "not_now";

  // Break-even period could not be computed
  const bed = economics.breakEven.breakEvenDays;
  if (bed.value === null) {
    const reason = (bed as { value: null; reason: string }).reason;
    return reason === "average_rate_not_positive" ? "not_now" : "unknown";
  }

  const net30 = economics.netAfterCosts.d30;
  if (net30.value === null) return "unknown";

  const breakEvenDays = parseFloat(bed.value);

  if (BigInt(net30.value) > 0n && breakEvenDays < holdDays) return "worth_it_by_rule";
  return "not_now";
}

function maybeFormatMicro(value: string | null): string {
  return value !== null ? `${formatMicro(value)} USDC` : "unknown";
}

export function buildVerdictBlock(
  economics: CarryEconomicsOk,
  holdDays: number,
  preset: string,
  asOf?: string,
): VerdictBlockData {
  const state = chooseVerdictState(economics, holdDays);
  const now = asOf ?? new Date().toISOString();

  const d30 = economics.windows.d30;
  const net30 = economics.netAfterCosts.d30;
  const bed = economics.breakEven.breakEvenDays;

  // bufferCoversRise = b/(1-b) fraction string -> percent string
  const riseRaw = parseFloat(economics.bufferCoversRise);
  const bufferRise = `+${(riseRaw * 100).toFixed(1)}%`;

  const breakEvenStr = bed.value !== null ? `${bed.value} days` : "unknown";

  const table: VerdictRow[] = [
    { label: "Working capital", value: `${formatMicro(economics.workingCapitalMicro)} USDC` },
    {
      label: `Buffer (${economics.bufferBps / 100}% / covers ${bufferRise})`,
      value: `${formatMicro(economics.bufferMicro)} USDC`,
    },
    {
      label: "Funding at this size, last 30 days (Phoenix, settled)",
      value: maybeFormatMicro(d30.earnedMicro.value),
      ...(d30.earnedMicro.value !== null
        ? { tone: BigInt(d30.earnedMicro.value) >= 0n ? ("profit" as const) : ("loss" as const) }
        : {}),
    },
    {
      label: "Net after costs (30d)",
      value: maybeFormatMicro(net30.value),
      ...(net30.value !== null
        ? { tone: BigInt(net30.value) >= 0n ? ("profit" as const) : ("loss" as const) }
        : {}),
    },
    { label: "Break-even period", value: breakEvenStr },
  ];

  const costs: VerdictRow[] = [
    { label: "Perp round-trip", value: `${formatMicro(economics.costs.perpRoundTripMicro)} USDC` },
    {
      label: "Swap round-trip",
      value: economics.costs.swapRoundTripMicro !== null
        ? `${formatMicro(economics.costs.swapRoundTripMicro)} USDC`
        : "n/a",
    },
    {
      label: "Builder fee",
      value: economics.costs.builderMicro !== null
        ? `${formatMicro(economics.costs.builderMicro)} USDC`
        : "n/a",
    },
    { label: "Total (open + close)", value: `${formatMicro(economics.costs.totalMicro)} USDC` },
  ];

  const h24Positive = economics.windows.h24.hoursPositive;
  const h24PosStr = h24Positive.value !== null ? `${h24Positive.value} of 24 h` : "unknown";
  const d30Coverage = `${d30.hoursPresent} of ${d30.hoursExpected} h`;

  const risks: VerdictRow[] = [
    { label: "Buffer covers price rise up to", value: bufferRise },
    { label: "Hours positive (last 24 h)", value: h24PosStr },
    { label: "Data coverage (30d)", value: d30Coverage },
  ];

  let changeCondition: string;
  let nextStep: string;

  if (state === "worth_it_by_rule") {
    const rateNeeded = economics.breakEven.ratePerHourNeeded;
    const rateStr = rateNeeded.value !== null ? `${rateNeeded.value} per hour` : "the break-even rate";
    changeCondition = `Verdict changes if the 30-day average funding falls below ${rateStr}, or if the break-even period extends beyond ${holdDays} days.`;
    nextStep = "Review the entry conditions and deploy when ready.";
  } else if (state === "not_now") {
    changeCondition = `Verdict changes when 30-day average funding turns consistently positive and costs recover within ${holdDays} days (currently ${breakEvenStr}).`;
    nextStep = "Watch the funding history and re-check when market conditions improve.";
  } else {
    changeCondition = "More hourly funding data is needed to run this calculation.";
    nextStep = "Re-check once more funding history is available.";
  }

  return {
    state,
    market: economics.market,
    asOf: now,
    holdDays,
    preset,
    table,
    costs,
    risks,
    changeCondition,
    nextStep,
  };
}
