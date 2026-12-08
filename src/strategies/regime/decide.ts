import type { CandleBar, FundingPoint } from '../../venue/phoenix/types.ts';
import { decideFunding, type CarryPhase, type FundingDecision, type FundingEvaluation } from '../neutral-carry/funding-rules.ts';
import { closedWindow, hourlyGridCentre, type CandleReason } from './candles.ts';
import { classify, targetMode, type Mode, type Regime } from './classifier.ts';
import { BUCKET_MS, HOUR_MS, REGIME_RULES } from './config.ts';
import { indicators } from './indicators.ts';

export interface RegimeInput {
  nowMs: number;
  candles: readonly CandleBar[];
  interval: '1h';
  mode: Mode;
  phase: CarryPhase;
  funding: readonly FundingPoint[];
  liveApr: number | null;
  /** The hourly close that prompted this evaluation, even on late delivery. */
  hour: { endMs: number };
  /** Null on initialisation, explicit reset or change of market. */
  lastProcessedBucketEndMs: number | null;
  lastGridStopMs: number | null;
  paused: boolean;
  killSwitch: boolean;
  foreignPositionsOrOrders: boolean;
  /** A start has been journalled but has not yet been confirmed or reconciled. */
  startInProgress: boolean;
  /** An engine's active stop, non-funding exit or unfinished flatten. */
  engineExit: 'grid_stop' | 'carry_exit' | 'reconcile_exit' | null;
}

type FundingExit = Extract<FundingDecision, { action: 'exit' | 'exit_now' }>;
type ProtectiveExit = FundingExit | NonNullable<RegimeInput['engineExit']> | null;
type PlanStep = 'cancel_grid_orders' | 'close_grid_position' | 'remove_grid_stops' | 'exit_carry'
  | 'confirm_flat' | 'enter_carry' | 'start_grid';

export type NoDecisionReason = CandleReason | 'foreign_positions' | 'exit_in_progress' | 'invalid_state'
  | 'regime_unknown' | 'missing_indicator' | 'reset' | 'already_processed' | 'ineligible_boundary'
  | 'await_stop_boundary' | 'missing_grid_atr' | 'start_in_progress' | 'stale_boundary';

interface Common {
  /** Survives every regime guard. A protective carry exit satisfies exit_carry in the plan: run one exit. */
  protectiveExit: ProtectiveExit;
  /** Persist after every evaluation, atomically with a plan journal entry when present.
   * Only reset and regime_unknown can advance this value on a no-decision result. */
  lastProcessedBucketEndMs: number | null;
}

export type RegimeDecision = Common & (
  | { kind: 'no_decision'; reason: NoDecisionReason; steps: readonly [] }
  | { kind: 'decision'; regime: Exclude<Regime, 'unknown'>; adx: number; atr: number; bucketEndMs: number;
      /** Intended mode. With gridStartDeferred true, steps end at confirm_flat and target stays grid.
       * The worker derives the resulting mode from reconciled steps and gridStartDeferred. */
      target: Mode; steps: readonly PlanStep[]; gridAtr: number | null; gridCentre: number | null;
      gridStartDeferred: boolean;
      /** Stable within agent and market. Reconcile retries against the same plan. */
      decisionBoundaryMs: number }
);

export function carryEntryAllowed(funding: FundingEvaluation, liveApr: number | null): boolean {
  if (!funding.evaluable || funding.decision.action !== 'enter') return false;
  const apr24h = funding.averages.h24.apr;
  const panic = REGIME_RULES.funding.panicBelowApr24h;
  return apr24h !== null && (!REGIME_RULES.blockEntryDuringPanic
    || (apr24h >= panic && (liveApr === null || (Number.isFinite(liveApr) && liveApr >= panic))));
}

export function gridStartAtr(atBucketClose: boolean, last: number | null, previous: number | null) {
  const atr = atBucketClose ? previous : last;
  return atr !== null && Number.isFinite(atr) && atr >= 0 ? atr : 'missing_grid_atr';
}

// The worker finishes and reconciles each step before advancing. Exit recovery
// belongs to the exiting engine. It must drive the account to confirmed flat.
export type { PlanStep };
/** The ordered steps from the actual mode to a target (exported for the worker's decision source). */
export function planSteps(mode: Mode, target: Mode): PlanStep[] {
  return plan(mode, target);
}

function plan(mode: Mode, target: Mode): PlanStep[] {
  if (mode === target) return [];
  const steps: PlanStep[] = [];
  if (mode === 'grid') steps.push('cancel_grid_orders', 'close_grid_position', 'remove_grid_stops');
  if (mode === 'carry') steps.push('exit_carry');
  steps.push('confirm_flat');
  if (target === 'grid' && mode === 'flat') steps.push('start_grid');
  if (target === 'carry') steps.push('enter_carry');
  return steps;
}

export function decideRegime(input: RegimeInput): RegimeDecision {
  const { nowMs, phase, mode, hour, lastProcessedBucketEndMs } = input;
  const rules = REGIME_RULES.funding;
  const funding = decideFunding(input.funding, nowMs, phase, rules, input.liveApr);
  const f = funding.decision;
  const fundingExit = f.action === 'exit_now' || f.action === 'exit' ? f : null;
  const protectiveExit = input.engineExit ?? fundingExit;
  const hold = (reason: NoDecisionReason, processed = lastProcessedBucketEndMs): RegimeDecision => ({
    kind: 'no_decision', reason, steps: [], protectiveExit, lastProcessedBucketEndMs: processed,
  });

  if (input.foreignPositionsOrOrders) return hold('foreign_positions');
  if (input.startInProgress) return hold('start_in_progress');
  if (input.engineExit !== null) return hold('exit_in_progress');
  if (phase.inTrade !== (mode === 'carry')) return hold('invalid_state');
  const window = closedWindow(input.candles, nowMs);
  if (!window.ok) return hold(window.reason);
  const { endMs } = window;
  if (lastProcessedBucketEndMs !== null && (!Number.isSafeInteger(lastProcessedBucketEndMs)
      || lastProcessedBucketEndMs < 0 || lastProcessedBucketEndMs % BUCKET_MS !== 0 || lastProcessedBucketEndMs > endMs)) return hold('invalid_state');
  if (input.lastGridStopMs !== null && (!Number.isSafeInteger(input.lastGridStopMs)
      || input.lastGridStopMs < 0 || input.lastGridStopMs > nowMs)) return hold('invalid_state');
  const latestHour = Math.floor(nowMs / HOUR_MS) * HOUR_MS;
  if (hour.endMs !== endMs && hour.endMs !== latestHour) return hold('ineligible_boundary');
  if (nowMs - hour.endMs < REGIME_RULES.settleMs) return hold('settling');
  const points = classify(indicators(window.buckets));
  const last = points.at(-1)!;
  if (last.adx === null || last.atr === null || !Number.isFinite(last.adx) || !Number.isFinite(last.atr))
    return hold('missing_indicator');
  // The fixed, settled window deterministically replays to unknown on a retry of E.
  if (last.regime === 'unknown') return hold('regime_unknown', endMs);
  if (lastProcessedBucketEndMs === null) return hold('reset', endMs);
  if (lastProcessedBucketEndMs === endMs && (mode !== 'flat' || hour.endMs === endMs))
    return hold('already_processed');

  // Accept E while it is the newest close. Flat can also act at the current
  // hourly boundary. A late open-engine evaluation still acts on E.
  const boundary = mode === 'flat' ? hour.endMs : endMs;
  const atClose = boundary === endMs;
  const target = targetMode({
    mode, regime: last.regime, isBarEnd: atClose, carryExit: fundingExit !== null,
    held: phase.inTrade && boundary - phase.enteredAtMs >= rules.minHoldHours * HOUR_MS,
    carryOk: carryEntryAllowed(funding, input.liveApr),
  });
  if (target === 'regime_unknown') return hold(target);
  const steps = plan(mode, target);
  const suppressStart = (input.paused || input.killSwitch) && target !== mode && target !== 'flat';
  const startGrid = steps.includes('start_grid') && !suppressStart;
  const gridAtr = startGrid ? gridStartAtr(atClose, last.atr, points.at(-2)?.atr ?? null) : null;
  if (gridAtr === 'missing_grid_atr') return hold(gridAtr);
  let gridCentre: number | null = null;
  if (startGrid) {
    if (boundary !== latestHour) return hold('stale_boundary');
    if (input.lastGridStopMs !== null && !(boundary > input.lastGridStopMs)) return hold('await_stop_boundary');
    const centre = hourlyGridCentre(input.candles, endMs, boundary);
    if (!centre.ok) return hold(centre.reason);
    gridCentre = centre.close;
  }
  return {
    kind: 'decision', lastProcessedBucketEndMs: endMs, bucketEndMs: endMs, decisionBoundaryMs: boundary,
    regime: last.regime, adx: last.adx, atr: last.atr, gridAtr, gridCentre,
    gridStartDeferred: mode === 'carry' && target === 'grid' && !suppressStart,
    target: suppressStart ? 'flat' : target,
    steps: suppressStart ? steps.filter(s => s !== 'enter_carry' && s !== 'start_grid') : steps, protectiveExit,
  };
}
