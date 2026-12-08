import type { AttemptOutcome, GridAction } from '../strategies/grid/io.ts';
import type { TxAttempt } from '../store/execution.ts';
import type { StepOutcome } from './executor.ts';

/** Immediate refusals and failed simulations have no prepared row. */
export function gridStepOutcome(action: GridAction, result: StepOutcome): AttemptOutcome {
  const actionId = action.actionId;
  switch (result.status) {
    case 'confirmed': return { kind: 'confirmed', actionId, ...(result.placed ? { placed: result.placed } : {}) };
    case 'skipped': return { kind: 'confirmed', actionId };
    case 'reconcile_pending': return { kind: 'open' };
    case 'refused': return result.reason === 'busy' ? { kind: 'open' } : { kind: 'failed', actionId, reason: 'refused' };
    default: return { kind: 'failed', actionId, reason: result.status };
  }
}
export function gridJournalOutcome(a: TxAttempt | null): AttemptOutcome {
  if (!a) return { kind: 'none' };
  switch (a.status) {
    case 'prepared': case 'sending': case 'unknown': return { kind: 'open' };
    case 'confirmed': return { kind: 'confirmed', actionId: a.intentId, ...(a.placed ? {
      placed: a.placed.map(p => ({ clientOrderId: BigInt(p.clientOrderId), orderSeq: BigInt(p.orderSeq) })),
    } : {}) };
    default: return { kind: 'failed', actionId: a.intentId, reason: a.status };
  }
}
