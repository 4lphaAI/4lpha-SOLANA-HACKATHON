// The contract between the Futures DCA engine (pure, engine.ts) and the world around it: what the worker observes
// each tick, the signer's decisions it relays, and the one action the engine asks the executor to run
// (docs/specs/futures-dca.md v0.4.1 sections 4 to 6). FULL-CHAIN ITEM. Prices are Phoenix ticks, sizes base lots
// (signed where a position is meant), money micro-USDC, slots Solana slots.
//
// Worker obligations:
// - A source that could not be read is `{ available: false }`, NEVER an empty value: an empty position list means
//   flat (spec 5.1, R51). Only a failed chain read skips the tick entirely.
// - `chain.observedSlot` is at or after the reported attempt's confirmation slot.
// - `attempt` reports the outcome of the action the engine last returned (`ledger.inFlight.actionId`), or 'none'.
// - Persist the returned ledger on EVERY tick, before the executor's journal row for a new action.
// - Settlement writes (`decision.settlement`) are committed atomically by the store before the next tick (spec 3.7).
// - After a terminal phase, keep reading for one ORDER_TTL_SLOTS and alert on any live order or position.

export type Available<T> = { readonly available: true; readonly value: T } | { readonly available: false };

export type TradeSide = 'buy' | 'sell';

/** A resting order of the owner on the book, read at `observedSlot`. */
export interface DcaBookOrder {
  readonly symbol: string;
  readonly orderSeq: bigint;
  readonly side: TradeSide;
  readonly priceTicks: bigint;
  readonly remainingLots: bigint;
  /** null when the order has no expiry. */
  readonly lastValidSlot: bigint | null;
}

export interface DcaLegView {
  readonly active: boolean;
  readonly kind: 'ioc' | 'limit';
  readonly tradeSide: TradeSide;
  readonly direction: 'greater' | 'less';
  readonly triggerTicks: bigint;
  readonly executionTicks: bigint;
  readonly positionSequenceNumber: number;
}

export interface DcaConditionalView {
  readonly index: number;
  readonly sequenceNumber: bigint;
  readonly active: boolean;
  readonly unattached: boolean;
  readonly usePercent: boolean;
  readonly percent: number;
  readonly greater: DcaLegView;
  readonly less: DcaLegView;
}

/** One atomic chain read (spec 5.1). */
export interface DcaChainView {
  readonly observedSlot: bigint;
  /** The position in the agent market: signed lots (negative = short) and its sequence while non-zero. */
  readonly position: { readonly lots: bigint; readonly sequence: number | null };
  /** Non-zero positions in other markets. */
  readonly otherPositions: readonly { readonly symbol: string; readonly lots: bigint }[];
  /** The owner's resting orders in every market. */
  readonly orders: readonly DcaBookOrder[];
  readonly conditionalAccountExists: boolean;
  readonly conditionalCapacity: number;
  readonly conditionalOccupied: number;
  /** Occupied conditional indices in the agent market, inert ones included. */
  readonly conditionals: readonly DcaConditionalView[];
  /** The account's equity from this read; null when it cannot be computed. */
  readonly accountEquityMicro: bigint | null;
  readonly bestBidTicks: bigint | null;
  readonly bestAskTicks: bigint | null;
}

export interface DcaMark {
  readonly markTicks: bigint;
  readonly oracleTicks: bigint;
  readonly asOfMs: number;
}

export type DcaTradeKind = 'trade' | 'conditional' | 'liquidation' | 'adl' | 'other';

/** A trade-history-v2 row of the owner's main account, parsed exactly (spec 5.8). */
export interface DcaTrade {
  /** `slot:slotIndex:instructionIndex:eventIndex`, the deduplication key. */
  readonly key: string;
  readonly signature: string | null;
  readonly slot: bigint;
  readonly slotIndex: number;
  readonly instructionIndex: number;
  readonly eventIndex: number;
  readonly symbol: string;
  readonly side: TradeSide;
  readonly lots: bigint;
  readonly priceTicks: bigint;
  /** null when Phoenix reports none (a conditional execution, liquidation or ADL). */
  readonly orderSeq: bigint | null;
  /** The position after this trade, signed lots. */
  readonly baseLotsAfter: bigint;
  readonly kind: DcaTradeKind;
}

export type DcaCloseReason = 'closed' | 'reversed' | 'liquidated' | 'adl' | 'marketSettled' | 'takeProfit' | 'stopLoss' | 'unknown';

/** A positions-API record (spec 4.1 item 2). */
export interface DcaPositionRecord {
  readonly positionId: string;
  readonly symbol: string;
  readonly status: 'open' | 'closed' | 'unknown';
  readonly side: 'long' | 'short' | 'unknown';
  /** `slot:slotIndex:eventIndex` of the opening trade. */
  readonly openKey: string;
  readonly closeReason: DcaCloseReason | null;
  readonly complete: boolean;
  /** Net PnL (realized + funding - fees), exact micro-USDC; null when unparseable. */
  readonly netPnlMicro: bigint | null;
  /** Keys of this position's trades (`slot:slotIndex:eventIndex`) with the take-profit or stop-loss kind of each. */
  readonly trades: readonly { readonly key: string; readonly tpsl: 'takeProfit' | 'stopLoss' | null }[];
}

/** An order-history-v2 row matched to one of our instructions (spec 4.1 item 3, 5.2 add tags). */
export interface DcaOrderRecord {
  readonly slot: bigint;
  readonly slotIndex: number;
  /** The Phoenix instruction ordinal in its transaction. */
  readonly instructionIndex: number;
  readonly clientOrderId: bigint | null;
  readonly orderSeq: bigint | null;
  readonly status: string;
  readonly placedOrderPresent: boolean;
  /** `fillBeforePlacement.totalNumFills`, null when the aggregate is absent. */
  readonly fillsBeforePlacement: number | null;
  /** Lots filled over the order's life, null when unknown. */
  readonly filledLots: bigint | null;
  /** True when the status is terminal (filled, cancelled, expired, rejected). */
  readonly terminal: boolean;
}

/** The result of the executor's last attempt for this agent, as journaled. */
export type DcaAttemptOutcome =
  | { readonly kind: 'none' }
  | { readonly kind: 'open' }
  | {
      readonly kind: 'confirmed';
      readonly actionId: string;
      readonly signature: string;
      readonly slot: bigint;
      /** The confirmed transaction's index in its block, persisted for the null-signature join (spec 4.1). */
      readonly transactionIndex: number | null;
      /** For a placement: each placed order's identity, from the confirmed transaction. */
      readonly placed?: readonly { readonly clientOrderId: bigint; readonly orderSeq: bigint }[];
    }
  | {
      readonly kind: 'failed';
      readonly actionId: string;
      readonly reason: 'failed_on_chain' | 'expired' | 'refused' | 'abandoned' | 'simulation_failed';
      /** A signer refusal's reason, relayed so a terminal signer decision reaches the engine (B3). */
      readonly refusal?: string;
    };

/** Durable decisions of the signer for this deployment, relayed each tick (spec 6, B3, B6). */
export interface DcaSignerState {
  /** The signer verified a stop for the current bound position and latched it. */
  readonly stopLatched: boolean;
  /** The signer is in its verified backup freeze for the bound position. */
  readonly backupFrozen: boolean;
  /** The signer's predecessor state is terminal: no open will ever be signed again. */
  readonly terminal: boolean;
  /** The signer accepts the next open from this time (its own cooldown origin); null when not cooling down. */
  readonly openNotBeforeMs?: number | null;
}

export interface DcaObservation {
  readonly nowMs: number;
  readonly chain: Available<DcaChainView>;
  readonly mark: Available<DcaMark | null>;
  /** Trades after the ledger's cursor, oldest first; `complete` false when paging could not finish. */
  readonly trades: Available<{
    readonly rows: readonly DcaTrade[];
    readonly complete: boolean;
    readonly cursor: string | null;
    /** Keys of rows in the agent's account that could not be parsed exactly (spec 5.8): kept unresolved, never dropped. */
    readonly unparsed?: readonly string[];
  }>;
  /** Records of the positions the engine asked about (bound, owned residuals, unexplained). */
  readonly positions: Available<readonly DcaPositionRecord[]>;
  /** Order history rows for our open's base instruction and our add orders past their grace. */
  readonly orderHistory: Available<readonly DcaOrderRecord[]>;
  /** Scoped collateral history after the deploy coordinates (spec 3.7), true when it holds a deposit, withdrawal or transfer. */
  readonly externalFlow: Available<boolean>;
  readonly attempt: DcaAttemptOutcome;
  readonly signer: Available<DcaSignerState>;
}

export interface DcaControls {
  readonly killSwitch: boolean;
  readonly flagOn: boolean;
  /** The user asked to pause, resume or stop; the operator clears a latched hold after review. */
  readonly request: 'none' | 'pause' | 'resume' | 'stop' | 'clear_hold';
  /** The worker re-checked the caps for this round's C at the current mark, excluding this agent (W9). */
  readonly capsOk: boolean;
}

export interface BracketSpec {
  readonly takeProfit: { readonly triggerTicks: bigint; readonly executionTicks: bigint };
  readonly stopLoss: { readonly triggerTicks: bigint; readonly executionTicks: bigint };
}

export interface DcaPlaceOrder {
  /** Add slot 1..adds */
  readonly slot: number;
  readonly side: TradeSide;
  readonly priceTicks: bigint;
  readonly lots: bigint;
  /** Tagged (deployment, round, slot, attempt), spec 6. */
  readonly clientOrderId: bigint;
  readonly lastValidSlot: bigint;
}

/** The one action per tick (spec 5.5). `actionId` ties the outcome back to the ledger. */
export type DcaAction =
  | {
      readonly kind: 'dca_open';
      readonly actionId: string;
      readonly roundNo: number;
      readonly side: TradeSide;
      readonly baseLots: bigint;
      readonly limitTicks: bigint;
      readonly anchorTicks: bigint;
      readonly capitalMicro: bigint;
      readonly bracket: BracketSpec;
    }
  | { readonly kind: 'dca_place'; readonly actionId: string; readonly roundNo: number; readonly orders: readonly DcaPlaceOrder[] }
  | { readonly kind: 'rebracket'; readonly actionId: string; readonly cancelIndex: number | null; readonly bracket: BracketSpec }
  | {
      readonly kind: 'dca_stop';
      readonly actionId: string;
      readonly positionSequence: number;
      readonly triggerTicks: bigint;
      readonly executionTicks: bigint;
    }
  | {
      readonly kind: 'dca_exit';
      readonly actionId: string;
      readonly reason: 'take_profit' | 'round_close' | 'dca_close';
      readonly positionSequence: number;
      /** The full absolute chain size of the position (numBaseLots = minBaseLotsToFill). */
      readonly lots: bigint;
      /** The take-profit leg's execution price for `take_profit`; null for the executor's close guard. */
      readonly worstPriceTicks: bigint | null;
    }
  | {
      readonly kind: 'cancel_adds';
      readonly actionId: string;
      readonly mode: 'all' | 'by_id';
      readonly orders: readonly { readonly orderSeq: bigint; readonly side: TradeSide; readonly priceTicks: bigint }[];
      /** The near-expiry refresh (engine 9.7): routine, priced low (spec 6, priority fee). Absent on every protective cancel. */
      readonly refresh?: true;
    }
  | { readonly kind: 'cancel_legs'; readonly actionId: string; readonly indices: readonly { readonly index: number; readonly sequenceNumber: bigint }[] };

export type DcaActionKind = DcaAction['kind'];

/** What the executor hands the signer for a DCA purpose (spec 6): the engine's action, unchanged, and its deployment. */
export interface DcaIntentPayload {
  readonly deploymentId: string;
  readonly agentId: string;
  readonly action: DcaAction;
}

/** The purpose each action is signed under (spec 6). */
export function dcaPurposeOf(kind: DcaActionKind): 'dca_open' | 'dca_place' | 'dca_bracket' | 'dca_stop' | 'dca_exit' | 'dca_cancel' {
  switch (kind) {
    case 'dca_open': return 'dca_open';
    case 'dca_place': return 'dca_place';
    case 'rebracket': return 'dca_bracket';
    case 'dca_stop': return 'dca_stop';
    case 'dca_exit': return 'dca_exit';
    case 'cancel_adds':
    case 'cancel_legs': return 'dca_cancel';
  }
}

/** What the worker should read next tick for the engine (spec 5.1): positions, order rows, nothing else. */
export interface DcaWants {
  /** Positions-API records by id (bound position, owned residuals). */
  readonly positionIds: readonly string[];
  /** Positions whose opening trade must be found: our open's confirmed signature, slot and transaction index. */
  readonly openJoins: readonly { readonly signature: string; readonly slot: bigint; readonly transactionIndex: number | null }[];
  /** Also list every position in the market opened after this slot (unexplained positions, owned residuals). */
  readonly positionsSinceSlot: bigint | null;
  /** Order-history rows for these instructions (our open's base instruction). */
  readonly orderRows: readonly { readonly slot: bigint; readonly slotIndex: number | null; readonly instructionIndex: number }[];
  /** Order-history rows for these add order sequences (past their grace, or for allowance). */
  readonly orderSeqs: readonly bigint[];
}

/** The fixed inputs of one deployment. */
export interface DcaEngineInput {
  readonly deploymentId: string;
  readonly market: string;
  readonly side: 'long' | 'short';
  readonly leverage: number;
  readonly shape: import('./config.ts').DcaShape;
  readonly amountMicro: bigint;
  readonly facts: import('./plan.ts').DcaMarketFacts;
  /** Maintenance margin (micro-USDC) of `lots` at `notionalMicro` from Phoenix's tiers; null when unknown. */
  readonly maintenanceMicro: (lots: bigint, notionalMicro: bigint) => bigint | null;
  /** The deploy session's equity baseline (USDC beyond the allocation); the same one the signer and caps use (F14). */
  readonly baselineMicro?: bigint;
}

export type DcaAgentPhase = 'running' | 'paused' | 'held' | 'stopping' | 'stopped' | 'stopped_out';
export type DcaRoundPhase = 'idle' | 'opening' | 'active' | 'closing';

/** The engine's output for one tick. `L` is the engine's ledger, persisted by the worker as JSON (engine.ts helpers). */
export interface DcaDecision<L> {
  readonly ledger: L;
  readonly action: DcaAction | null;
  /** A settlement the store must commit atomically with this ledger (spec 3.7, B1); null most ticks. */
  readonly settlement: DcaSettlement | null;
  readonly phase: DcaAgentPhase;
  readonly roundPhase: DcaRoundPhase;
  readonly roundNo: number;
  readonly heldReason: string | null;
  readonly stopReason: string | null;
  /** Named waits of this tick, first one is the headline (spec 4.4, 7). */
  readonly waiting: readonly string[];
  /** Lines the worker logs loudly: WATCHDOG, ROUND SETTLED, foreign exposure (spec 7). */
  readonly alerts: readonly string[];
  readonly wants: DcaWants;
}

/** The economic settlement or the unfilled cleanup the store commits atomically (spec 3.7, B1). */
export type DcaSettlement =
  | {
      readonly kind: 'take_profit';
      /** Unique key of an economic settlement. */
      readonly deploymentId: string;
      readonly roundNo: number;
      readonly positionIds: readonly string[];
      readonly netMicro: bigint;
      readonly kBeforeMicro: bigint;
      readonly kAfterMicro: bigint;
      readonly closedAtMs: number;
      readonly netLossHold: boolean;
    }
  | {
      readonly kind: 'open_unfilled';
      /** Keyed by the confirmed open attempt, never by the round number (B1). */
      readonly openSignature: string;
      readonly roundNo: number;
    };
