// The contract between the Grid engine (pure, src/strategies/grid/engine.ts) and the world around it
// (docs/specs/grid.md sections 5 and 8): what the worker observes each tick, and the one action the engine asks
// the executor to run. FULL-CHAIN ITEM. Prices are Phoenix ticks, sizes base lots, slots Solana slots.
//
// Worker obligations (audit of the engine, 2026-12-04):
// - On ANY failed read (chain, history, prices), skip the tick: an empty `positions` means flat, so a partial read
//   must never reach the engine.
// - `observedSlot` is at or after the slot of the reported attempt's confirmation (a just-placed order must be on
//   the book the engine sees).
// - `attempt` reports the outcome of the action the engine last returned (`ledger.inFlight.actionId`), or 'none'.
// - Persist the returned ledger on EVERY tick (fills and the cursor advance without an action). Write the ledger and decision
//   before the executor's journal row, which carries a checkpoint copy.
// - Create the ledger with `initialLedger(plan, startSlot)`, `startSlot` = the slot of the deploy transaction.
// - After a terminal phase (`stopped`, `stopped_out`), keep reading for one ORDER_TTL_SLOTS and alert on any live
//   order or position: a placement whose outcome was lost may still land (re-check NEW-2).
import type { SlotSide } from './plan.ts';

/** A resting order of the owner on the book, read at `observedSlot`. Order sequence numbers are unsigned 64-bit. */
export interface ObservedOrder {
  readonly symbol: string;
  readonly orderSeq: bigint;
  readonly side: SlotSide;
  readonly priceTicks: bigint;
  readonly remainingLots: bigint;
  /** null when the order has no expiry. */
  readonly lastValidSlot: bigint | null;
}

export interface ObservedPosition {
  readonly symbol: string;
  /** Signed base lots (negative = short). */
  readonly lots: bigint;
}

export interface ObservedStop {
  readonly symbol: string;
  /** The side the stop executes: 'sell' closes a long, 'buy' closes a short. */
  readonly side: SlotSide;
  readonly triggerTicks: bigint;
}

/** A fill from Phoenix trade history v2 for the owner's main account. */
export interface ObservedFill {
  readonly fillId: string;
  readonly symbol: string;
  /** null when Phoenix reports none (a stop, liquidation or ADL fill). */
  readonly orderSeq: bigint | null;
  readonly side: SlotSide;
  readonly priceTicks: bigint;
  readonly lots: bigint;
  /** The position in base lots after this fill (signed), as Phoenix reports it. */
  readonly baseLotsAfter: bigint;
  /** 'trade' for an order fill; anything else (liquidation, adl, stop) is handled explicitly by the engine. */
  readonly tradeType: 'trade' | 'stop' | 'liquidation' | 'adl' | 'other';
  readonly slot: bigint;
}

/** Phoenix order history status for an order the engine could not resolve from the book and fills. */
export interface ObservedOrderStatus {
  readonly orderSeq: bigint;
  readonly status: 'open' | 'filled' | 'cancelled' | 'expired' | 'unknown';
  readonly filledLots: bigint;
}

/** The result of the executor's last attempt for this agent, as journaled. */
export type AttemptOutcome =
  | { readonly kind: 'none' }
  | { readonly kind: 'open' }
  | {
      readonly kind: 'confirmed';
      readonly actionId: string;
      /** For a placement: each placed order's identity, read from the confirmed transaction. */
      readonly placed?: readonly { readonly clientOrderId: bigint; readonly orderSeq: bigint }[];
    }
  | { readonly kind: 'failed'; readonly actionId: string; readonly reason: 'failed_on_chain' | 'expired' | 'refused' | 'abandoned' | 'simulation_failed' };

export interface GridObservation {
  readonly nowMs: number;
  /** The Solana slot of the chain read (position, orders, stops). */
  readonly observedSlot: bigint;
  /** Mark and oracle in ticks with the mark's age; null when unavailable. */
  readonly mark: { readonly markTicks: bigint; readonly oracleTicks: bigint; readonly asOfMs: number } | null;
  /** Best bid and ask in ticks; null when the book side is empty or unread. */
  readonly bestBidTicks: bigint | null;
  readonly bestAskTicks: bigint | null;
  /** The owner's resting orders in every market. */
  readonly orders: readonly ObservedOrder[];
  /** The owner's positions in every market (zero positions may be omitted). */
  readonly positions: readonly ObservedPosition[];
  /** Position stops in the agent's market. */
  readonly stops: readonly ObservedStop[];
  /** Fills after the ledger's cursor, oldest first; `historyComplete` is false when paging could not finish. */
  readonly fills: readonly ObservedFill[];
  readonly historyComplete: boolean;
  /** The newest fill cursor seen, to store in the ledger. */
  readonly fillCursor: string | null;
  /** Order history for orders the engine asked about (ledger slots past their grace). */
  readonly orderStatuses: readonly ObservedOrderStatus[];
  readonly attempt: AttemptOutcome;
  /**
   * The agent's equity in micro-USDC from one chain read: the account's equity minus the non-agent baseline the
   * worker recorded at deploy (USDC the owner had in the account beyond the allocation), so leftover USDC does not
   * move the equity stop. null when unknown.
   */
  readonly agentEquityMicro: bigint | null;
}

export interface GridControls {
  readonly killSwitch: boolean;
  /** The user asked to pause, resume or stop since the last tick; the operator clears a latched hold after review. */
  readonly request: 'none' | 'pause' | 'resume' | 'stop' | 'clear_hold';
  /** The worker re-checked the caps at the current mark before the first placement (spec 5.3, N8). */
  readonly capsOk: boolean;
}

export interface PlaceOrder {
  readonly slot: number;
  readonly side: SlotSide;
  readonly priceTicks: bigint;
  readonly lots: bigint;
  readonly clientOrderId: bigint;
  readonly lastValidSlot: bigint;
}

/** The one action per tick, highest priority first (spec 5.3). `actionId` ties the outcome back to the ledger. */
export type GridAction =
  | { readonly kind: 'grid_stop'; readonly actionId: string }
  | { readonly kind: 'cancel_stops'; readonly actionId: string }
  | { readonly kind: 'place_stop'; readonly actionId: string; readonly side: SlotSide; readonly triggerTicks: bigint; readonly executionTicks: bigint }
  | { readonly kind: 'cancel_orders'; readonly actionId: string }
  | { readonly kind: 'cancel_by_id'; readonly actionId: string; readonly orders: readonly { readonly orderSeq: bigint; readonly side: SlotSide; readonly priceTicks: bigint }[] }
  | { readonly kind: 'place'; readonly actionId: string; readonly orders: readonly PlaceOrder[] };
