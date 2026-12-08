// Funding entry and exit decision for Neutral Carry. Pure: the caller injects `nowMs` and the hourly history.
// Funding averages are statistics (floats are fine here); no number from this module reaches a transaction.
import type { FundingPoint } from '../../venue/phoenix/types.ts';
import type { FundingRuleSet } from './config.ts';

const HOUR_S = 3600;
const HOURS_PER_YEAR = 24 * 365;

export interface WindowAverage {
  /** Annualised decimal fraction, or null when the window has too few points. */
  readonly apr: number | null;
  readonly points: number;
  readonly hours: number;
}

export interface FundingAverages {
  readonly h24: WindowAverage;
  readonly d3: WindowAverage;
  readonly d7: WindowAverage;
  /** Age of the newest point in hours (Infinity when there is none). */
  readonly stalenessHours: number;
}

export type CarryPhase =
  | { readonly inTrade: false; readonly lastExitAtMs: number | null }
  | {
      readonly inTrade: true;
      readonly enteredAtMs: number;
      /**
       * When the funding history was last usable (fresh, with enough points in the 24 h and 7-day windows).
       * The caller records it from `evaluable` after each evaluation (at entry it equals enteredAtMs). The
       * stale-data exit counts from here, so thin data cannot hold forever and one empty answer does not exit.
       */
      readonly lastEvaluableAtMs: number;
    };

export type FundingDecision =
  | { readonly action: 'enter' }
  | { readonly action: 'stay_out'; readonly reason: 'below_entry' | 'insufficient_data' | 'cooldown' }
  | { readonly action: 'hold'; readonly reason: 'rules_met' | 'min_hold' | 'insufficient_data' }
  | { readonly action: 'exit'; readonly reason: 'below_exit' | 'no_data' }
  | { readonly action: 'exit_now'; readonly reason: 'panic' | 'panic_live' };

export interface FundingEvaluation {
  readonly decision: FundingDecision;
  readonly averages: FundingAverages;
  /** The history was fresh and had enough points in the 24 h and 7-day windows. */
  readonly evaluable: boolean;
}

function windowAverage(points: readonly FundingPoint[], nowS: number, hours: number, minPoints: number): WindowAverage {
  const fromS = nowS - hours * HOUR_S;
  let sum = 0;
  let n = 0;
  for (const p of points) {
    if (p.t > fromS && p.t <= nowS) {
      const r = Number(p.rate1h);
      if (Number.isFinite(r)) {
        sum += r;
        n++;
      }
    }
  }
  return { apr: n >= minPoints && n > 0 ? (sum / n) * HOURS_PER_YEAR : null, points: n, hours };
}

export function fundingAverages(points: readonly FundingPoint[], nowMs: number, rules: FundingRuleSet): FundingAverages {
  const nowS = Math.floor(nowMs / 1000);
  let newest = -Infinity;
  for (const p of points) if (p.t <= nowS && p.t > newest) newest = p.t;
  return {
    h24: windowAverage(points, nowS, 24, rules.minPoints.h24),
    d3: windowAverage(points, nowS, 72, rules.minPoints.d3),
    d7: windowAverage(points, nowS, 168, rules.minPoints.d7),
    stalenessHours: newest === -Infinity ? Infinity : (nowS - newest) / HOUR_S,
  };
}

/**
 * `liveApr` is the venue's current annualised funding (market stats), used only as a panic fallback while
 * the history is stale or thin; null when unknown.
 */
export function decideFunding(
  points: readonly FundingPoint[],
  nowMs: number,
  phase: CarryPhase,
  rules: FundingRuleSet,
  liveApr: number | null = null,
): FundingEvaluation {
  const averages = fundingAverages(points, nowMs, rules);
  const stale = averages.stalenessHours > rules.maxStalenessHours;
  const { h24, d3, d7 } = averages;
  const evaluable = !stale && d7.apr !== null && h24.apr !== null;
  const out = (decision: FundingDecision): FundingEvaluation => ({ decision, averages, evaluable });

  if (!phase.inTrade) {
    if (phase.lastExitAtMs !== null && nowMs - phase.lastExitAtMs < rules.reentryCooldownHours * HOUR_S * 1000) {
      return out({ action: 'stay_out', reason: 'cooldown' });
    }
    const needs3d = rules.enterMinApr3d !== null;
    const needs24h = rules.enterMinApr24h !== null;
    if (stale || d7.apr === null || (needs3d && d3.apr === null) || (needs24h && h24.apr === null)) {
      return out({ action: 'stay_out', reason: 'insufficient_data' });
    }
    const passes =
      d7.apr > rules.enterApr7d &&
      (rules.enterMinApr3d === null || (d3.apr !== null && d3.apr >= rules.enterMinApr3d)) &&
      (rules.enterMinApr24h === null || (h24.apr !== null && h24.apr > rules.enterMinApr24h));
    return out(passes ? { action: 'enter' } : { action: 'stay_out', reason: 'below_entry' });
  }

  // In a trade. The panic rule applies at any time, on the 24-hour average.
  if (h24.apr !== null && !stale && h24.apr < rules.panicBelowApr24h) return out({ action: 'exit_now', reason: 'panic' });

  // Without usable history (stale, thin or empty): panic on the live rate if it is that bad; exit once the
  // history has been unusable for staleExitAfterHours (RULED 2026-12-03, fail closed); otherwise hold.
  if (!evaluable || d7.apr === null) {
    if (liveApr !== null && Number.isFinite(liveApr) && liveApr < rules.panicBelowApr24h) {
      return out({ action: 'exit_now', reason: 'panic_live' });
    }
    const unusableHours = (nowMs - phase.lastEvaluableAtMs) / (HOUR_S * 1000);
    if (rules.staleExitAfterHours !== null && unusableHours > rules.staleExitAfterHours) {
      return out({ action: 'exit', reason: 'no_data' });
    }
    return out({ action: 'hold', reason: 'insufficient_data' });
  }
  const heldHours = (nowMs - phase.enteredAtMs) / (HOUR_S * 1000);
  const below7d = rules.exitBelowApr7d !== null && d7.apr < rules.exitBelowApr7d;
  const below3d = rules.exitBelowApr3d !== null && d3.apr !== null && d3.apr < rules.exitBelowApr3d;
  if (below7d || below3d) {
    return out(heldHours >= rules.minHoldHours ? { action: 'exit', reason: 'below_exit' } : { action: 'hold', reason: 'min_hold' });
  }
  return out({ action: 'hold', reason: 'rules_met' });
}

/** Plain sentences for GET /v1/strategies, generated from the same rule set the engine runs. */
export function describeFundingRules(rules: FundingRuleSet): string[] {
  const pct = (x: number) => `${+(x * 100).toFixed(2)} %`;
  const enter = [`the 7-day average funding is above ${pct(rules.enterApr7d)} a year`];
  if (rules.enterMinApr3d !== null) enter.push(`the 3-day average is at least ${pct(rules.enterMinApr3d)}`);
  if (rules.enterMinApr24h !== null) enter.push(`the 24-hour average is above ${pct(rules.enterMinApr24h)}`);
  const exits: string[] = [];
  if (rules.exitBelowApr7d !== null) exits.push(`the 7-day average falls below ${pct(rules.exitBelowApr7d)} a year`);
  if (rules.exitBelowApr3d !== null) exits.push(`the 3-day average falls below ${pct(rules.exitBelowApr3d)} a year`);
  const days = +(rules.minHoldHours / 24).toFixed(1);
  const out = [
    `Enters when ${enter.join(', and ')}.`,
    `Exits when ${exits.join(' or ')}, after at least ${days} days in the trade.`,
    `Exits at once when the 24-hour average funding falls below ${pct(rules.panicBelowApr24h)} a year.`,
  ];
  if (rules.staleExitAfterHours !== null) out.push(`Exits if Phoenix funding data has been missing for ${rules.staleExitAfterHours} hours.`);
  if (rules.reentryCooldownHours > 0) out.push(`Waits ${rules.reentryCooldownHours} hours after an exit before entering again.`);
  out.push('Holds USDC and earns nothing while the rules say stay out.');
  return out;
}
