// Smart Switch worker state (docs/specs/regime-switch-worker.md section 8) and the agent view's `regime` block. The
// state is persisted after every evaluation; the active grid leg is written before its runtime opens, so a restart
// resumes the same leg ledger.
import { formatScaled } from '../../lib/decimal.ts';
import type { GridNormalizedDraft } from '../grid/validate.ts';
import type { Mode, Regime } from './classifier.ts';
import type { SourceId } from './source.ts';
import type { AgentRecord } from '../../store/types.ts';

export type LegPhase = 'idle' | 'starting' | 'running' | 'exiting';

export interface RegimeLegRecord {
  readonly no: number;
  /** The slot the leg ledger starts at (decimal string). */
  readonly startSlot: string;
  readonly draft: GridNormalizedDraft;
  /** gridPlanJson of the leg plan (big integers as decimal strings). */
  readonly plan: Readonly<Record<string, unknown>>;
  readonly startedAt: string;
  /** Why the leg is ending (set when the worker asks the leg to stop). */
  readonly exitFor?: 'switch' | 'owner_stop' | null;
}

export interface RegimeDecisionRecord {
  readonly at: string;
  readonly regime: Regime | null;
  readonly adx: number | null;
  readonly atr: number | null;
  readonly fundingApr7d: number | null;
  /** What the source wanted (null when no evaluation could run). */
  readonly target: Mode | 'hold' | null;
  readonly reason: string;
  readonly source: SourceId;
}

export interface RegimeWorkerState {
  readonly agentId: string;
  readonly mode: Mode;
  readonly legNo: number;
  readonly legPhase: LegPhase;
  readonly leg: RegimeLegRecord | null;
  readonly lastProcessedBucketEndMs: number | null;
  readonly lastGridStopMs: number | null;
  readonly lastDecision: RegimeDecisionRecord | null;
  readonly lastSwitch: { readonly at: string; readonly from: Mode; readonly to: Mode; readonly price: string | null } | null;
  /** The Arbitrage leg (stage 2): its number, when it was offered and, once the swap landed, when it entered. */
  readonly carryLeg?: { readonly no: number; readonly offeredAt: string; readonly offerBucketEndMs: number; readonly enteredAtMs: number | null; readonly lastEvaluableAtMs: number | null; readonly exitFor?: 'switch' | null } | null;
  /** The last 4h close an Arbitrage offer was made at: one offer per close at most. */
  readonly lastCarryOfferBucketEndMs?: number | null;
  /** 'active' since stage 2; 'not_active' on states written by stage 1. */
  readonly carry: 'active' | 'not_active';
  readonly testMode: boolean;
  readonly nextCheckAt: string | null;
  readonly updatedAt: string;
}

export function initialRegimeState(agentId: string, nowIso: string, testMode: boolean): RegimeWorkerState {
  return { agentId, mode: 'flat', legNo: 0, legPhase: 'idle', leg: null, lastProcessedBucketEndMs: null, lastGridStopMs: null,
    lastDecision: null, lastSwitch: null, carry: 'active', carryLeg: null, lastCarryOfferBucketEndMs: null, testMode, nextCheckAt: null, updatedAt: nowIso };
}

const MODES: readonly string[] = ['flat', 'grid', 'carry'];
const PHASES: readonly string[] = ['idle', 'starting', 'running', 'exiting'];
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const intOrNull = (v: unknown) => v === null || isInt(v);

/** Strict decode: a malformed state refuses the worker (fail closed). */
export function decodeRegimeState(raw: string, agentId: string): RegimeWorkerState {
  const s = JSON.parse(raw) as RegimeWorkerState;
  if (typeof s !== 'object' || s === null || s.agentId !== agentId || !MODES.includes(s.mode) || !PHASES.includes(s.legPhase) ||
      !isInt(s.legNo) || !intOrNull(s.lastProcessedBucketEndMs) || !intOrNull(s.lastGridStopMs) || (s.carry !== 'active' && s.carry !== 'not_active') ||
      typeof s.testMode !== 'boolean' || (s.leg !== null && (typeof s.leg !== 'object' || !isInt(s.leg.no) ||
      !/^[1-9][0-9]{0,19}$/.test(s.leg.startSlot) || typeof s.leg.draft !== 'object' || typeof s.leg.plan !== 'object')) ||
      (s.mode === 'grid') !== (s.leg !== null) || (s.mode === 'carry') !== (s.carryLeg !== null && s.carryLeg !== undefined)) {
    throw new Error('Invalid Smart Switch state');
  }
  return s;
}

export interface RegimeStatusView {
  readonly mode: Mode;
  readonly legPhase: LegPhase;
  readonly regime: Regime | null;
  readonly adx: number | null;
  readonly fundingApr7d: string | null;
  readonly target: Mode | 'hold' | null;
  readonly reason: string | null;
  readonly source: SourceId;
  readonly testMode: boolean;
  readonly decidedAt: string | null;
  readonly nextCheckAt: string | null;
  readonly lastSwitch: RegimeWorkerState['lastSwitch'];
  readonly grid: {
    readonly lowerPrice: string; readonly upperPrice: string; readonly gridCount: number;
    readonly stopLowerPrice: string; readonly stopUpperPrice: string; readonly qtyPerOrder: string | null;
  } | null;
  readonly carry: 'active' | 'not_active';
  /** The Arbitrage leg's swap the owner must sign now, if any (the web opens it by itself). */
  readonly swapNeeded: 'swap_in' | 'swap_out' | null;
}

function qty(plan: Readonly<Record<string, unknown>>): string | null {
  const lots = plan.lotsPerLevel;
  const d = plan.baseLotsDecimals;
  return typeof lots === 'string' && /^[0-9]{1,30}$/.test(lots) && isInt(d) && d <= 12 ? formatScaled(BigInt(lots), d) : null;
}

/** The swap the owner must sign now, from the agent row (the swap record's phase and the row state, as swap prepare checks). */
export function swapNeeded(a: Pick<AgentRecord, 'state' | 'heldReason' | 'carrySwap'> | null): 'swap_in' | 'swap_out' | null {
  const p = a?.carrySwap?.phase;
  if (p === 'awaiting_swap_in' && a?.state === 'held' && a.heldReason === 'swap_in_pending') return 'swap_in';
  if (p === 'awaiting_swap_out' && a?.state === 'stopping') return 'swap_out';
  return null;
}

export function regimeStatusView(s: RegimeWorkerState, a: Pick<AgentRecord, 'state' | 'heldReason' | 'carrySwap'> | null = null): RegimeStatusView {
  const d = s.lastDecision;
  const leg = s.leg;
  // A switch exit is the only time the worker state says exiting with mode carry; label it so the web shows "Switching".
  const legPhase = s.mode === 'carry' && s.carryLeg?.exitFor === 'switch' ? 'exiting' : s.legPhase;
  return {
    swapNeeded: swapNeeded(a),
    mode: s.mode, legPhase, regime: d?.regime ?? null, adx: d?.adx ?? null,
    fundingApr7d: d?.fundingApr7d === null || d?.fundingApr7d === undefined ? null : d.fundingApr7d.toFixed(4),
    target: d?.target ?? null, reason: d?.reason ?? null, source: d?.source ?? 'rules', testMode: s.testMode,
    decidedAt: d?.at ?? null, nextCheckAt: s.nextCheckAt, lastSwitch: s.lastSwitch,
    grid: leg ? { lowerPrice: leg.draft.range.lowerPrice, upperPrice: leg.draft.range.upperPrice, gridCount: leg.draft.range.gridCount,
      stopLowerPrice: leg.draft.stops.lowerPrice, stopUpperPrice: leg.draft.stops.upperPrice, qtyPerOrder: qty(leg.plan) } : null,
    carry: s.carry,
  };
}
