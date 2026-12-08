import type { GridAction, PlaceOrder } from '../strategies/grid/io.ts';
import type { GridLedger } from '../strategies/grid/engine.ts';
import type { GridPlan } from '../strategies/grid/plan.ts';
import type { ExecutionStore, TxAttempt } from './execution.ts';

export function orderCommitment(o: PlaceOrder): string {
  return [o.slot, o.side, o.priceTicks, o.lots, o.clientOrderId, o.lastValidSlot].join('/');
}

/** The worker supplies the fixed approved plan and its post-decision ledger. One insert is the commit point. */
export async function prepareGridDecision(store: ExecutionStore, attempt: TxAttempt, action: GridAction, plan: GridPlan, ledger: GridLedger): Promise<void> {
  if (attempt.status !== 'prepared' || attempt.intentId !== action.actionId || attempt.step !== action.kind ||
      ledger.inFlight?.actionId !== action.actionId || ledger.inFlight.kind !== action.kind) throw new Error('Grid decision mismatch');
  const knownOrders = ledger.slots.flatMap((s, k) => s.s === 'resting' || s.s === 'cancelling' ? [{
    orderSeq: String(s.orderSeq), priceTicks: String(plan.slots[k]?.priceTicks), side: s.side, maxLots: String(s.levelLots - s.levelFilled),
  }] : []);
  if (action.kind === 'place') {
    const placing = ledger.slots.filter(s => s.s === 'placing');
    if (placing.length !== action.orders.length || new Set(action.orders.map(o => o.slot)).size !== placing.length ||
        action.orders.some(o => {
          const s = ledger.slots[o.slot];
          return s?.s !== 'placing' || s.actionId !== action.actionId || s.clientOrderId !== o.clientOrderId ||
            s.expiresAtSlot !== o.lastValidSlot || s.side !== o.side || s.levelLots - s.levelFilled !== o.lots || plan.slots[o.slot]?.priceTicks !== o.priceTicks;
        })) throw new Error('placement differs from ledger');
  }
  const gridCheckpoint = JSON.stringify({ plan, ledger, action, knownOrders,
    orderCommitments: action.kind === 'place' ? action.orders.map(orderCommitment) : [] }, (_key, v: unknown) => typeof v === 'bigint' ? v.toString() : v);
  await store.insertAttempt({ ...attempt, gridCheckpoint });
}
