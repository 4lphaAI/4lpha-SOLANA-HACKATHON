// Smart Switch decision source (docs/specs/regime-switch-worker.md section 6): the switch where an LLM can later be the
// brain. A source only names a target and a short reason; every guard of decideRegime runs first, code checks the
// target, and the steps come from planSteps. No source ever produces a number.
import type { Mode } from './classifier.ts';
import { planSteps, type PlanStep, type RegimeDecision } from './decide.ts';

export type SourceId = 'rules' | 'forced' | 'llm';
export type Proposal = { readonly target: Mode | 'hold'; readonly reason: string };

export interface SourceContext {
  readonly mode: Mode;
  readonly decision: RegimeDecision;
  /** Carry entry allowed by the funding rules now (carryEntryAllowed). */
  readonly carryOk: boolean;
  /** In carry for at least the minimum hold. */
  readonly carryHeld: boolean;
  /** A funding exit is due for carry. */
  readonly carryExitDue: boolean;
  /** A grid start would have an ATR and passes the stop boundary rule. */
  readonly gridStartOk: boolean;
  readonly paused: boolean;
  readonly killSwitch: boolean;
}

export interface DecisionSource {
  readonly id: SourceId;
  propose(ctx: SourceContext): Promise<Proposal>;
}

export class DecisionSourceUnavailable extends Error {
  override readonly name = 'DecisionSourceUnavailable';
}

/** The backtested rules: the target decideRegime chose. */
export const rulesSource: DecisionSource = {
  id: 'rules',
  async propose(ctx) {
    return ctx.decision.kind === 'decision' ? { target: ctx.decision.target, reason: 'rules' } : { target: 'hold', reason: ctx.decision.reason };
  },
};

/** Test mode (operator CLI only): always the given target, still under every guard. */
export function forcedSource(target: Mode): DecisionSource {
  return { id: 'forced', async propose() { return { target, reason: 'test mode' }; } };
}

/**
 * REGIME_DECISION_SOURCE: `rules` (default) or `llm`. The LLM source does not exist yet, so asking for it refuses to
 * start the worker (fail closed) instead of falling back silently.
 */
export function sourceFromEnv(value: string | undefined, forced: Mode | null): DecisionSource {
  if (forced) return forcedSource(forced);
  const v = (value ?? 'rules').trim().toLowerCase();
  if (v === '' || v === 'rules') return rulesSource;
  if (v === 'llm') throw new DecisionSourceUnavailable('REGIME_DECISION_SOURCE=llm: no LLM provider is configured yet');
  throw new DecisionSourceUnavailable('REGIME_DECISION_SOURCE must be rules or llm');
}

/** Guard reasons a forced target may pass (they are bookkeeping, not safety). */
const FORCED_PASS: readonly string[] = ['reset', 'already_processed', 'regime_unknown'];

export interface Resolved {
  /** Null: hold (no steps). */
  readonly target: Mode | null;
  readonly steps: readonly PlanStep[];
  readonly reason: string;
}

const hold = (reason: string): Resolved => ({ target: null, steps: [], reason });

/** Applies the guards and the code checks to a proposal and returns the steps to run. */
export function resolveProposal(source: SourceId, ctx: SourceContext, p: Proposal): Resolved {
  const d = ctx.decision;
  if (d.kind === 'no_decision' && !(source === 'forced' && FORCED_PASS.includes(d.reason))) return hold(d.reason);
  if (p.target === 'hold') return hold(p.reason);
  if (source === 'rules') {
    if (d.kind !== 'decision') return hold(d.reason);
    return { target: d.target, steps: d.steps, reason: p.reason };
  }
  let target: Mode = p.target;
  const { mode } = ctx;
  if (target === mode) return { target, steps: [], reason: p.reason };
  if (target === 'carry' && !ctx.carryOk) return hold('funding below the entry rule');
  // The minimum hold is a backtest rule, not a safety guard: the operator's test mode (CLI only) may leave carry early, so a
  // live test can reach the switch exit. Every other guard still applies.
  if (mode === 'carry' && !ctx.carryHeld && !ctx.carryExitDue && source !== 'forced') return hold('minimum carry hold');
  if (target === 'grid' && mode === 'flat' && !ctx.gridStartOk) return hold('grid cannot start yet');
  let steps = planSteps(mode, target);
  if ((ctx.paused || ctx.killSwitch) && target !== 'flat') {
    steps = steps.filter((s) => s !== 'start_grid' && s !== 'enter_carry');
    target = 'flat';
  }
  return { target, steps, reason: p.reason };
}
