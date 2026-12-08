// Pure calculator for Arbitrage economics at a user's size.
// All money is integer micro-USDC (string in output, BigInt internally).
// Rates are fraction strings (e.g. "0.0000118"). Missing values are null with a reason.

export type MaybeValue<T> = { value: T } | { value: null; reason: string };

export type WindowResult = {
  hoursExpected: number;
  hoursPresent: number;
  earnedMicro: MaybeValue<string>;
  hoursPositive: MaybeValue<number>;
};

export type CarryEconomicsOk = {
  ok: true;
  market: string;
  amountMicro: string;
  workingCapitalMicro: string;
  bufferMicro: string;
  bufferBps: number;
  /** b / (1 - b) as a 4-dp decimal string; covers a price rise of this fraction. */
  bufferCoversRise: string;
  shortNotionalMicro: string;
  rateNow: string | null;
  windows: { h24: WindowResult; d7: WindowResult; d30: WindowResult };
  costs: {
    perpRoundTripMicro: string;
    swapRoundTripMicro: string | null;
    builderMicro: string | null;
    totalMicro: string;
  };
  netAfterCosts: { h24: MaybeValue<string>; d7: MaybeValue<string>; d30: MaybeValue<string> };
  breakEven: {
    ratePerHourNeeded: MaybeValue<string>;
    breakEvenDays: MaybeValue<string>;
  };
};

export type CarryEconomics = { ok: false; reason: string } | CarryEconomicsOk;

type FundingPoint = { t: string; rate: string };

// --- internal helpers ---

/** "0.0000118" -> { n: 118n, d: 10_000_000n }. Handles negatives. */
function parseRate(rateStr: string): { n: bigint; d: bigint } {
  const neg = rateStr.startsWith("-");
  const abs = neg ? rateStr.slice(1) : rateStr;
  const [whole = "0", frac = ""] = abs.split(".");
  const d = 10n ** BigInt(frac.length);
  const n = BigInt(whole) * d + BigInt(frac || "0");
  return { n: neg ? -n : n, d };
}

/** micro earned = notionalMicro * rate (BigInt, truncates toward zero). */
function pointEarned(notionalMicro: bigint, rateStr: string): bigint {
  const { n, d } = parseRate(rateStr);
  return (notionalMicro * n) / d;
}

/** Points whose timestamp falls in (latestMs - durationHours*h, latestMs]. */
function windowPoints(all: FundingPoint[], latestMs: number, durationHours: number): FundingPoint[] {
  const startMs = latestMs - durationHours * 3_600_000;
  return all.filter((p) => {
    const ms = new Date(p.t).getTime();
    return ms > startMs && ms <= latestMs;
  });
}

/** bps may be non-integer (e.g. 3.5). Scales by 10 to avoid float: 3.5 bps = 35 / 100_000. */
function bpsToMicro(notionalMicro: bigint, bps: number): bigint {
  return (notionalMicro * BigInt(Math.round(bps * 10))) / 100_000n;
}

function buildWindow(
  all: FundingPoint[],
  notionalMicro: bigint,
  latestMs: number | null,
  durationHours: number,
): WindowResult {
  if (latestMs === null || all.length === 0) {
    return {
      hoursExpected: durationHours,
      hoursPresent: 0,
      earnedMicro: { value: null, reason: "no_data" },
      hoursPositive: { value: null, reason: "no_data" },
    };
  }
  const pts = windowPoints(all, latestMs, durationHours);
  if (pts.length === 0) {
    return {
      hoursExpected: durationHours,
      hoursPresent: 0,
      earnedMicro: { value: null, reason: "no_data_in_window" },
      hoursPositive: { value: null, reason: "no_data_in_window" },
    };
  }
  let earned = 0n;
  let positive = 0;
  for (const p of pts) {
    const e = pointEarned(notionalMicro, p.rate);
    earned += e;
    if (e > 0n) positive++;
  }
  return {
    hoursExpected: durationHours,
    hoursPresent: pts.length,
    earnedMicro: { value: earned.toString() },
    hoursPositive: { value: positive },
  };
}

function netAfter(w: WindowResult, totalCost: bigint): MaybeValue<string> {
  if (w.earnedMicro.value === null) return { value: null, reason: w.earnedMicro.reason };
  return { value: (BigInt(w.earnedMicro.value) - totalCost).toString() };
}

// --- public function ---

export function carryEconomics(input: {
  market: string;
  amountMicro: string;
  bufferBps: number;
  holdDays: number;
  fundingHourly: Array<{ t: string; rate: string }>;
  fees: {
    venueTakerBps: number;
    venueMakerBps: number;
    swapBpsEstimate: number | null;
    builderBps: number | null;
  };
  rateNow: string | null;
  /** Optional: reject when amountMicro is below this threshold. */
  minAmountMicro?: string;
}): CarryEconomics {
  const { market, amountMicro, bufferBps, holdDays, fundingHourly, fees, rateNow, minAmountMicro } = input;

  const amountBig = BigInt(amountMicro);
  if (amountBig <= 0n) return { ok: false, reason: "amount_too_small" };
  if (minAmountMicro !== undefined && amountBig < BigInt(minAmountMicro)) {
    return { ok: false, reason: "amount_below_minimum" };
  }
  if (bufferBps < 0 || bufferBps >= 10_000) return { ok: false, reason: "invalid_buffer_bps" };
  if (holdDays < 0) return { ok: false, reason: "invalid_hold_days" };

  // Capital split
  const bufferMicroBig = (amountBig * BigInt(bufferBps)) / 10_000n;
  const workingCapitalBig = amountBig - bufferMicroBig;
  const shortNotionalBig = workingCapitalBig;

  // bufferCoversRise = b / (1 - b); allowed as float since it is a ratio, not money.
  const bufferCoversRise =
    bufferBps === 0 ? "0.0000" : (bufferBps / (10_000 - bufferBps)).toFixed(4);

  // Windows
  const noData = fundingHourly.length === 0;
  const latestMs = noData
    ? null
    : new Date(fundingHourly[fundingHourly.length - 1]!.t).getTime();

  const h24 = buildWindow(fundingHourly, shortNotionalBig, latestMs, 24);
  const d7 = buildWindow(fundingHourly, shortNotionalBig, latestMs, 168);
  const d30 = buildWindow(fundingHourly, shortNotionalBig, latestMs, 720);

  // Costs (round-trip = 2x for open + close)
  const perpRoundTrip = bpsToMicro(shortNotionalBig, fees.venueTakerBps) * 2n;
  const swapRoundTrip =
    fees.swapBpsEstimate !== null ? bpsToMicro(shortNotionalBig, fees.swapBpsEstimate) * 2n : null;
  const builderCost =
    fees.builderBps !== null ? bpsToMicro(shortNotionalBig, fees.builderBps) * 2n : null;
  const totalCost = perpRoundTrip + (swapRoundTrip ?? 0n) + (builderCost ?? 0n);

  // Break-even: rate per hour needed over holdDays (pure BigInt, 10 dp)
  let ratePerHourNeeded: MaybeValue<string>;
  const holdHours = holdDays * 24;
  if (holdHours === 0 || shortNotionalBig === 0n) {
    ratePerHourNeeded = { value: null, reason: holdHours === 0 ? "holdDays_is_zero" : "shortNotional_is_zero" };
  } else {
    // ratePerHourNeeded = totalCost / (shortNotional * holdHours), 10 dp via BigInt
    const SCALE = 10_000_000_000n;
    const rateScaled = (totalCost * SCALE) / (shortNotionalBig * BigInt(holdHours));
    const intPart = rateScaled / SCALE;
    const fracPart = rateScaled % SCALE;
    ratePerHourNeeded = { value: `${intPart}.${fracPart.toString().padStart(10, "0")}` };
  }

  // Days to recover costs at the 30d average rate (1 dp, BigInt)
  let breakEvenDays: MaybeValue<string>;
  if (d30.earnedMicro.value === null) {
    breakEvenDays = { value: null, reason: d30.earnedMicro.reason };
  } else {
    const earned30 = BigInt(d30.earnedMicro.value);
    if (earned30 <= 0n) {
      breakEvenDays = { value: null, reason: "average_rate_not_positive" };
    } else {
      // days = totalCost * hoursPresent30 / (earned30 * 24)
      // *10 for one decimal, then format
      const days10 = (totalCost * BigInt(d30.hoursPresent) * 10n) / (earned30 * 24n);
      breakEvenDays = { value: `${days10 / 10n}.${days10 % 10n}` };
    }
  }

  return {
    ok: true,
    market,
    amountMicro,
    workingCapitalMicro: workingCapitalBig.toString(),
    bufferMicro: bufferMicroBig.toString(),
    bufferBps,
    bufferCoversRise,
    shortNotionalMicro: shortNotionalBig.toString(),
    rateNow,
    windows: { h24, d7, d30 },
    costs: {
      perpRoundTripMicro: perpRoundTrip.toString(),
      swapRoundTripMicro: swapRoundTrip?.toString() ?? null,
      builderMicro: builderCost?.toString() ?? null,
      totalMicro: totalCost.toString(),
    },
    netAfterCosts: {
      h24: netAfter(h24, totalCost),
      d7: netAfter(d7, totalCost),
      d30: netAfter(d30, totalCost),
    },
    breakEven: { ratePerHourNeeded, breakEvenDays },
  };
}
