// Futures DCA attempt outcomes (docs/specs/futures-dca.md sections 4.2 and 5, R54): the executor's immediate result,
// or the journaled attempt after a restart, as the engine's DcaAttemptOutcome. FULL-CHAIN ITEM.
// A confirmation carries its signature, slot and transaction index (the null-signature trade join, spec 4.1) and, for
// a placement, the placed identities. A signer refusal is relayed with its reason, so a terminal signer decision
// reaches the engine as a reason rather than a bare retry (B3).
import type { DcaAction, DcaAttemptOutcome } from '../strategies/futures-dca/io.ts';
import type { TxAttempt } from '../store/execution.ts';
import type { StepOutcome } from './executor.ts';

/** The executor's immediate result for `action`. Refusals and failed simulations have no prepared row. */
export function dcaStepOutcome(action: DcaAction, result: StepOutcome): DcaAttemptOutcome {
  const actionId = action.actionId;
  switch (result.status) {
    case 'confirmed':
      return {
        kind: 'confirmed', actionId, signature: result.signature, slot: result.slot,
        transactionIndex: result.transactionIndex ?? null,
        ...(result.placed ? { placed: result.placed } : {}),
      };
    case 'reconcile_pending':
      return { kind: 'open' };
    case 'refused':
      // Another process holds the agent's open attempt: the outcome is not known yet.
      if (result.reason === 'busy') return { kind: 'open' };
      return { kind: 'failed', actionId, reason: 'refused', refusal: result.reason };
    case 'skipped':
      // The DCA planner never skips; kept total so a future change cannot read as a confirmation.
      return { kind: 'failed', actionId, reason: 'abandoned', refusal: result.reason };
    case 'failed_on_chain':
      // Any on-chain failure, OrderIocMinimumNotMet included: nothing changed on chain.
      return { kind: 'failed', actionId, reason: 'failed_on_chain' };
    case 'expired':
      return { kind: 'failed', actionId, reason: 'expired' };
    case 'simulation_failed':
      return { kind: 'failed', actionId, reason: 'simulation_failed' };
  }
}

/**
 * A journaled attempt after a restart (or a reconciliation). `null`: the executor has no record of the action.
 * A confirmed row without its signature or slot cannot be reported as either landed or not, so it throws: the worker
 * treats it as a failed read (spec 5.1) and never as a failure that would allow a second send.
 */
export function dcaJournalOutcome(a: TxAttempt | null): DcaAttemptOutcome {
  if (!a) return { kind: 'none' };
  switch (a.status) {
    case 'prepared':
    case 'sending':
    case 'unknown':
      return { kind: 'open' };
    case 'confirmed': {
      if (!a.signature || a.slot === null) throw new Error('confirmed attempt without signature or slot');
      return {
        kind: 'confirmed', actionId: a.intentId, signature: a.signature, slot: BigInt(a.slot),
        transactionIndex: a.transactionIndex ?? null,
        ...(a.placed ? { placed: a.placed.map((p) => ({ clientOrderId: BigInt(p.clientOrderId), orderSeq: BigInt(p.orderSeq) })) } : {}),
      };
    }
    case 'refused':
      return { kind: 'failed', actionId: a.intentId, reason: 'refused', ...(a.error ? { refusal: a.error } : {}) };
    case 'failed_on_chain':
      return { kind: 'failed', actionId: a.intentId, reason: 'failed_on_chain' };
    case 'expired':
      return { kind: 'failed', actionId: a.intentId, reason: 'expired' };
    case 'abandoned':
      return { kind: 'failed', actionId: a.intentId, reason: 'abandoned', ...(a.error ? { refusal: a.error } : {}) };
  }
}
