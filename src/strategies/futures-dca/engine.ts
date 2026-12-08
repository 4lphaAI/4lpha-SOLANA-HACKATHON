// Futures DCA engine: one pure decision per tick (docs/specs/futures-dca.md v0.4.1 sections 4 and 5).
// FULL-CHAIN ITEM. No I/O, no clock, no randomness: everything comes from the input, the ledger, the observation and
// the controls. The engine never sends anything; it returns at most one action, an optional settlement for the store
// to commit atomically, and the next ledger.
//
// The rule this file exists for (spec 4.3): a take profit NEVER ends the agent. `startStopping` is called from exactly
// five causes: verified stop-loss evidence, verified venue-event evidence, E4 (the stop crossed on the verified
// basis, bound position open), E6 (equity floor, bound position open), the user's stop. A round's outcome is decided
// only by evidence (spec 4.1): Phoenix's position record (closeReason, tpsl) or our own confirmed signatures, never
// by an exit price. Unknown evidence is a named wait; "foreign" needs positive evidence or the reconciliation timeout.
import {
  MAX_MARK_AGE_MS,
  MAX_ORACLE_DEVIATION_BPS,
  ORDER_TTL_SLOTS,
  ORDERS_PER_TX,
  PLACE_BACKOFF_MS,
  RECONCILE_GRACE_TICKS,
  REFRESH_BEFORE_SLOTS,
  STALE_CANCEL_TICKS,
  STOP_FAIL_LIMIT,
  TOUCH_MARGIN_BPS,
  TOUCH_MARGIN_MIN_TICKS,
  FILL_LAG_MAX_MS,
  POSITION_MISMATCH_LATCH_MS,
} from '../grid/config.ts';
import { admission, walkFromCost } from './admission.ts';
import { dcaClientOrderId } from './ids.ts';
import {
  CLEANUP_FAIL_LIMIT,
  COOLDOWN_MS,
  EQUITY_TOLERANCE_BPS,
  EQUITY_TOLERANCE_FLOOR_MICRO,
  LIQ_SAFETY,
  MAX_ROUND_CAPITAL_MICRO,
  MIN_ORDER_NOTIONAL_MICRO,
  OPEN_BACKOFF_MS,
  RECONCILE_MAX_MS,
  ROUND_IDLE_ALERT_MS,
  TP_BACKUP_TICKS,
} from './config.ts';
import type {
  BracketSpec,
  DcaAction,
  DcaAgentPhase,
  DcaChainView,
  DcaConditionalView,
  DcaControls,
  DcaDecision,
  DcaEngineInput,
  DcaMark,
  DcaObservation,
  DcaPlaceOrder,
  DcaPositionRecord,
  DcaRoundPhase,
  DcaSettlement,
  DcaTrade,
  DcaWants,
  TradeSide,
} from './io.ts';
import { bracketFor, notionalMicro, planRound, provisionalBracket, type Bracket } from './plan.ts';

// ---------------------------------------------------------------------------------------------- ledger

type SlotState = 'pending' | 'placing' | 'resting' | 'cancelling' | 'done';

export interface DcaAddSlot {
  readonly k: number;
  readonly priceTicks: bigint;
  readonly lots: bigint;
  readonly state: SlotState;
  /** Lots of this slot filled so far (all attempts). */
  readonly filledLots: bigint;
  /** The live order's lots (its signed size), while placing, resting or cancelling. */
  readonly orderLots: bigint;
  readonly clientOrderId: bigint | null;
  readonly orderSeq: bigint | null;
  readonly actionId: string | null;
  readonly expiresAtSlot: bigint | null;
  readonly attempt: number;
  readonly backoffUntilMs: number;
  readonly unboundTicks: number;
  readonly cancelConfirmed: boolean;
  /** Released after an unbound placement's grace: only such a slot may claim a fill by exact price (F24). */
  readonly unboundReleased?: boolean;
  /**
   * A cancel of this resting order failed or was refused: the near-expiry refresh (9.7) is not sent again for it and
   * the order expires on its own (live 2026-12-07: a refused refresh was re-sent every tick until expiry).
   */
  readonly refreshRefused?: boolean;
}

export interface DcaOwnedLeg {
  readonly index: number;
  readonly sequenceNumber: bigint;
  readonly positionSequence: number;
  /** One bracket (two legs) or a one-leg residual stop. */
  readonly shape: 'bracket' | 'stop';
}

export interface DcaOurTx {
  readonly actionId: string;
  readonly kind: DcaAction['kind'];
  readonly reason: string | null;
  readonly signature: string;
  readonly slot: bigint;
  readonly transactionIndex: number | null;
}

export interface DcaRound {
  readonly roundNo: number;
  readonly anchorTicks: bigint;
  readonly worstBaseTicks: bigint;
  readonly capitalMicro: bigint;
  readonly roundStartEquityMicro: bigint;
  readonly baseLots: bigint;
  readonly maxRoundLots: bigint;
  readonly worstLossMicro: bigint;
  readonly equityFloorMicro: bigint;
  readonly openActionId: string;
  /** Whether the open created the conditional account (the base's Phoenix instruction ordinal is then 1). */
  readonly openCreatesAccount: boolean;
  readonly openSlot: bigint | null;
  readonly openSignature: string | null;
  readonly openTxIndex: number | null;
  readonly openFirstConfirmedMs: number | null;
  /** The bound position (spec 4.1 item 2). */
  readonly boundPositionId: string | null;
  readonly boundSequence: number | null;
  readonly boundMaxAbsLots: bigint;
  /** Position-API keys (slot:slotIndex:eventIndex) of our base fills: the signature join for binding (spec 4.1). */
  readonly openTradeKeys: readonly string[];
  /** Position-API keys of trades of our exits, with the exit's reason (F23: the outcome joins them by key). */
  readonly exitTradeKeys?: readonly { readonly key: string; readonly reason: string | null }[];
  /** Opening fills attributed to the bound position: exact tick-lot cost and lots. */
  readonly openingCost: bigint;
  readonly openingLots: bigint;
  /** Last accepted basis (spec 3.4): tick-lot cost and lots at a reconciled boundary. */
  readonly basisCost: bigint | null;
  readonly basisLots: bigint | null;
  readonly basisChecked: boolean;
  readonly slots: readonly DcaAddSlot[];
  /** Position-API trade keys (slot:slotIndex:eventIndex) of owned add fills, to recognise owned residuals. */
  readonly ownedAddKeys: readonly string[];
  readonly residuals: readonly { readonly positionId: string; readonly sequence: number | null }[];
  readonly ourTxs: readonly DcaOurTx[];
  readonly ownedLegs: readonly DcaOwnedLeg[];
  readonly pendingLegCapture: { readonly actionId: string; readonly shape: 'bracket' | 'stop'; readonly triggers: readonly bigint[] } | null;
  /** Closing (spec 4.2). */
  readonly closingCause: 'chain_exit' | 'backup' | 'open_unfilled' | null;
  readonly closingReason: 'pending' | 'take_profit' | 'open_unfilled' | null;
  readonly postCancel: { readonly sequence: number | null; readonly absLots: bigint } | null;
  readonly backupActionId: string | null;
  readonly closedAtMs: number | null;
  readonly cleanupStep: string | null;
  readonly cleanupFails: number;
  readonly tpBeyondTicks: number;
  readonly inertCancelTried: boolean;
}

/** Unknown evidence, kept with its data so it can be rejoined on later ticks and after a restart (spec 4.1, F4). */
export interface DcaUnresolved {
  readonly key: string;
  readonly firstSeenMs: number;
  /** 'leg', 'unknown', 'unparsed' (trades), 'open', 'exit', 'unbound_position'. */
  readonly candidate: string;
  /** A trade row not yet attributed, and the position before it (for the residual rule, F6). */
  readonly row?: DcaTrade;
  readonly prevLots?: bigint;
}

export interface DcaLedger {
  readonly version: 1;
  readonly phase: DcaAgentPhase;
  readonly heldReason: string | null;
  readonly stopReason: string | null;
  readonly roundPhase: DcaRoundPhase;
  /** The round number of the round in progress, or of the next one to open. */
  readonly roundNo: number;
  /** Committed accounted capital K (spec 3.7). */
  readonly kMicro: bigint;
  readonly baselineMicro: bigint | null;
  readonly startSlot: bigint;
  readonly lastProgressMs: number;
  readonly lastWatchdogMs: number;
  readonly cooldownOriginMs: number | null;
  readonly backoffUntilMs: number;
  readonly lastRefusal: string | null;
  readonly round: DcaRound | null;
  readonly seenKeys: readonly string[];
  readonly tradeCursor: string | null;
  /** The position after the last applied trade in the agent market (signed lots). */
  readonly lastTradeLots: bigint;
  /** Trade keys and positions not yet explained, with their first-seen time (spec 4.1). */
  readonly unresolved: readonly DcaUnresolved[];
  /** When the agent entered stopping (the stopping watchdog, F10). */
  readonly stoppingSinceMs: number | null;
  /** First non-definitive rebracket refusal since the last success (F22): latched after the reconciliation timeout. */
  readonly rebracketRefusedSinceMs?: number | null;
  readonly inFlight: { readonly actionId: string; readonly kind: DcaAction['kind']; readonly reason: string | null } | null;
  readonly actionSeq: number;
  readonly lagSinceMs: number | null;
  readonly badPriceTicks: number;
  readonly stopFailCount: number;
  readonly lastCloseConfirmed: boolean;
  readonly stopTriedSinceClose: boolean;
  readonly foreignLeft: boolean;
}

const SEEN_MAX = 4000;

export function initialDcaLedger(input: DcaEngineInput, startSlot: bigint, nowMs: number): DcaLedger {
  if (startSlot <= 0n) throw new RangeError('A positive deploy slot is required');
  return {
    version: 1, phase: 'running', heldReason: null, stopReason: null, roundPhase: 'idle', roundNo: 1,
    kMicro: input.amountMicro, baselineMicro: null, startSlot, lastProgressMs: nowMs, lastWatchdogMs: nowMs,
    cooldownOriginMs: null, backoffUntilMs: 0, lastRefusal: null, round: null, seenKeys: [], tradeCursor: null,
    lastTradeLots: 0n, unresolved: [], stoppingSinceMs: null, inFlight: null, actionSeq: 0, lagSinceMs: null, badPriceTicks: 0,
    stopFailCount: 0, lastCloseConfirmed: false, stopTriedSinceClose: false, foreignLeft: false,
  };
}

/** JSON with bigints as decimal strings tagged `n:` (the worker persists the ledger every tick). */
export function dcaLedgerToJson(ledger: DcaLedger): string {
  return JSON.stringify(ledger, (_k, v: unknown) => (typeof v === 'bigint' ? 'n:' + v.toString() : v));
}

export function dcaLedgerFromJson(json: string): DcaLedger {
  return JSON.parse(json, (_k, v: unknown) => (typeof v === 'string' && /^n:-?\d+$/.test(v) ? BigInt(v.slice(2)) : v)) as DcaLedger;
}

// ---------------------------------------------------------------------------------------------- helpers

type Mut<T> = { -readonly [K in keyof T]: T[K] };
type L = Omit<Mut<DcaLedger>, 'round'> & { round: Mut<DcaRound> | null };

const abs = (x: bigint): bigint => (x < 0n ? -x : x);
const sideOf = (input: DcaEngineInput): TradeSide => (input.side === 'long' ? 'buy' : 'sell');
const reducingSide = (input: DcaEngineInput): TradeSide => (input.side === 'long' ? 'sell' : 'buy');

const isLive = (lastValidSlot: bigint | null, slot: bigint) => lastValidSlot === null || slot <= lastValidSlot;
/** A position-API trade key from a trade-history key: `slot:slotIndex:eventIndex`. */
const positionKeyOf = (t: DcaTrade) => `${t.slot}:${t.slotIndex}:${t.eventIndex}`;

/** Client order id: the signer's own encoding (ids.ts), so the signer's reservations match the engine's orders. */
const addClientOrderId = dcaClientOrderId;

function touchMargin(priceTicks: bigint): bigint {
  const m = (priceTicks * TOUCH_MARGIN_BPS + 9_999n) / 10_000n;
  return m > TOUCH_MARGIN_MIN_TICKS ? m : TOUCH_MARGIN_MIN_TICKS;
}

function equityTolerance(input: DcaEngineInput): bigint {
  const bp = (input.amountMicro * EQUITY_TOLERANCE_BPS) / 10_000n;
  return bp > EQUITY_TOLERANCE_FLOOR_MICRO ? bp : EQUITY_TOLERANCE_FLOOR_MICRO;
}

/** The bracket a bound position wants: exact from the accepted basis, provisional before one is accepted. */
function wantedBracket(input: DcaEngineInput, r: DcaRound): Bracket {
  if (r.basisCost !== null && r.basisLots !== null && r.basisLots > 0n) {
    return bracketFor(input.side, input.shape, { num: r.basisCost, den: r.basisLots });
  }
  return provisionalBracket(input.side, input.shape, r.anchorTicks);
}

const specOf = (b: Bracket): BracketSpec => ({
  takeProfit: { triggerTicks: b.takeProfit.triggerTicks, executionTicks: b.takeProfit.executionTicks },
  stopLoss: { triggerTicks: b.stopLoss.triggerTicks, executionTicks: b.stopLoss.executionTicks },
});

/** Does conditional c protect the bound position with bracket b (spec 3.4)? */
function protects(input: DcaEngineInput, c: DcaConditionalView, b: Bracket, sequence: number): boolean {
  if (!c.active || !c.unattached || !c.usePercent || c.percent !== 100) return false;
  const tp = input.side === 'long' ? c.greater : c.less;
  const sl = input.side === 'long' ? c.less : c.greater;
  const trade = reducingSide(input);
  for (const [leg, want, dir] of [[tp, b.takeProfit, input.side === 'long' ? 'greater' : 'less'], [sl, b.stopLoss, input.side === 'long' ? 'less' : 'greater']] as const) {
    if (!leg.active || leg.kind !== 'ioc' || leg.tradeSide !== trade || leg.direction !== dir || leg.positionSequenceNumber !== sequence ||
        leg.triggerTicks !== want.triggerTicks || leg.executionTicks !== want.executionTicks) return false;
  }
  return true;
}

const hasActiveLeg = (c: DcaConditionalView) => c.active && (c.greater.active || c.less.active);

// ---------------------------------------------------------------------------------------------- decision

export function decideDca(input: DcaEngineInput, ledger: DcaLedger, obs: DcaObservation, controls: DcaControls): DcaDecision<DcaLedger> {
  const l: L = { ...ledger, round: ledger.round ? { ...ledger.round } : null } as L;
  const waiting: string[] = [];
  const alerts: string[] = [];
  let settlement: DcaSettlement | null = null;

  const done = (action: DcaAction | null): DcaDecision<DcaLedger> => {
    if (action) {
      l.inFlight = { actionId: action.actionId, kind: action.kind, reason: action.kind === 'dca_exit' ? action.reason : null };
      l.actionSeq += 1;
    }
    return {
      ledger: l, action, settlement, phase: l.phase, roundPhase: l.roundPhase, roundNo: l.roundNo, heldReason: l.heldReason,
      stopReason: l.stopReason, waiting, alerts, wants: wantsOf(l, obs),
    };
  };
  if (l.phase === 'stopped' || l.phase === 'stopped_out') return done(null);

  const latch = (reason: string) => {
    if (l.phase === 'stopping' || l.phase === 'stopped' || l.phase === 'stopped_out') return;
    if (l.phase !== 'held') {
      l.phase = 'held';
      l.heldReason = reason;
      alerts.push('HELD: ' + reason);
    }
  };
  /** The one function that ends the agent (spec 4.3). Callers: terminal evidence, E4, E6, the user's stop. */
  const startStopping = (reason: 'user_stop' | 'stop_loss' | 'equity_stop' | 'venue_event') => {
    if (l.phase === 'stopping' || l.phase === 'stopped' || l.phase === 'stopped_out') return;
    l.phase = 'stopping';
    l.stopReason = reason;
    alerts.push('STOPPING: ' + reason);
  };
  const id = (kind: string) => `${kind}-${l.actionSeq + 1}`;

  // ---- 1. the last attempt's outcome
  const attemptOpen = obs.attempt.kind === 'open';
  if (attemptOpen) waiting.push('attempt_open');
  if (l.inFlight && !attemptOpen) applyOutcome(l, obs, input, alerts);

  // ---- 2. controls before evaluations (a condition still present re-latches this tick)
  if (controls.request === 'stop') startStopping('user_stop');
  // A held agent can be paused, and Resume then lifts the hold as the console's clear_hold does: the owner's way to
  // go on from the app when no console exists (hosted, operator 2026-12-08). Every open gate still runs after it.
  else if (controls.request === 'pause' && (l.phase === 'running' || l.phase === 'held')) l.phase = 'paused';
  else if (controls.request === 'resume' && l.phase === 'paused') {
    l.phase = 'running';
    if (l.heldReason !== null) {
      l.heldReason = null;
      l.stopFailCount = 0;
      if (l.round) l.round.cleanupFails = 0;
      l.unresolved = [];
    }
  }
  else if (controls.request === 'clear_hold' && l.phase === 'held') {
    l.phase = 'running';
    l.heldReason = null;
    l.stopFailCount = 0;
    if (l.round) l.round.cleanupFails = 0;
    l.unresolved = [];
  }

  // ---- 3. the chain is required for any decision
  if (!obs.chain.available) {
    waiting.push('chain_unavailable');
    return done(null);
  }
  const chain = obs.chain.value;
  const position = chain.position.lots;
  if (input.baselineMicro !== undefined) l.baselineMicro = input.baselineMicro;
  else if (l.baselineMicro === null && chain.accountEquityMicro !== null && l.round === null && position === 0n) {
    l.baselineMicro = chain.accountEquityMicro > input.amountMicro ? chain.accountEquityMicro - input.amountMicro : 0n;
  }
  const agentEquity = chain.accountEquityMicro === null || l.baselineMicro === null ? null : chain.accountEquityMicro - l.baselineMicro;
  const mark = obs.mark.available ? obs.mark.value : null;
  const markFresh = mark !== null && obs.nowMs - mark.asOfMs <= MAX_MARK_AGE_MS && mark.markTicks > 0n;

  // ---- 4. the signer's durable decisions (B3): a terminal signer or a latched stop converge the engine to stopping
  if (obs.signer.available) {
    const sg = obs.signer.value;
    if (sg.terminal && l.round?.boundPositionId) startStopping('stop_loss');
    if (sg.stopLatched && l.round?.boundSequence !== null && l.round?.boundSequence !== undefined && position !== 0n) startStopping('stop_loss');
    // the signer's verified backup freeze refuses adds; converge by running the backup (it returns to active when its
    // IOC confirms with no fill), so a round is never left unable to add without a way out
    if (sg.backupFrozen && l.roundPhase === 'active' && l.round && position !== 0n) enterClosing(l, 'backup', chain);
  }

  // ---- 5. trades: attribution (spec 5.3); evidence only, never a price comparison
  let tradesCaughtUp = false;
  if (obs.trades.available) {
    applyTrades(l, input, obs, obs.trades.value.rows, alerts, latch, startStopping);
    for (const key of obs.trades.value.unparsed ?? []) noteUnresolved(l, 'trade:' + key, obs.nowMs, 'unparsed', latch, 'foreign_fill');
    if (obs.trades.value.cursor !== null) l.tradeCursor = obs.trades.value.cursor;
    tradesCaughtUp = obs.trades.value.complete && l.lastTradeLots === position && (obs.trades.value.unparsed?.length ?? 0) === 0;
  }
  // E7: history caught up?
  if (!tradesCaughtUp) {
    waiting.push('fills_lagging');
    if (l.lagSinceMs === null) l.lagSinceMs = obs.nowMs;
    if (obs.nowMs - l.lagSinceMs > POSITION_MISMATCH_LATCH_MS) latch('position_mismatch');
  } else {
    l.lagSinceMs = null;
  }
  const lagCancel = !tradesCaughtUp && l.lagSinceMs !== null && obs.nowMs - l.lagSinceMs > FILL_LAG_MAX_MS;

  // ---- 6. book identities for add slots (Grid N3), owned-leg capture, expiry
  reconcileBook(l, input, chain, attemptOpen, tradesCaughtUp, latch);

  // ---- 7. round evidence and phase machine (spec 4.1, 4.2)
  if (l.round) roundMachine(l, input, obs, chain, tradesCaughtUp, agentEquity, alerts, waiting, latch, startStopping, (s) => { settlement = s; });

  // ---- 8. evaluations
  // E2 chain safety
  if (chain.otherPositions.some((p) => p.lots !== 0n)) latch('foreign_positions');
  if (chain.orders.some((o) => o.symbol !== input.market && isLive(o.lastValidSlot, chain.observedSlot))) latch('foreign_orders');
  const known = new Set<bigint>();
  for (const s of l.round?.slots ?? []) if (s.orderSeq !== null && (s.state === 'placing' || s.state === 'resting' || s.state === 'cancelling')) known.add(s.orderSeq);
  const unboundPlacing = (l.round?.slots ?? []).some((s) => s.state === 'placing' && s.orderSeq === null && s.unboundTicks < RECONCILE_GRACE_TICKS);
  const liveHere = chain.orders.filter((o) => o.symbol === input.market && isLive(o.lastValidSlot, chain.observedSlot));
  const foreignHere = liveHere.filter((o) => !known.has(o.orderSeq));
  if (foreignHere.length > 0 && !unboundPlacing && !attemptOpen) latch('foreign_orders');
  const owned = new Set((l.round?.ownedLegs ?? []).map((g) => g.index));
  const foreignLegs = chain.conditionals.filter((c) => hasActiveLeg(c) && !owned.has(c.index));
  if (foreignLegs.length > 0 && !l.round?.pendingLegCapture && !attemptOpen) latch('foreign_orders');
  // unexplained position with no round to own it: unknown until the reconciliation timeout
  if (position !== 0n && !l.round) noteUnresolved(l, 'position:' + String(chain.position.sequence), obs.nowMs, 'unbound_position', latch, 'foreign_positions');
  // DI-X exposure bound: the position plus the adds that can still fill, each counted once (Grid N3)
  if (l.round && l.round.boundSequence !== null && chain.position.sequence === l.round.boundSequence) {
    if (abs(position) + openAddLots(l.round, chain, input.market) > l.round.maxRoundLots) latch('exposure_breach');
  }
  resolveUnresolved(l, obs, chain, latch, attemptOpen || l.inFlight !== null);
  checkUnresolvedTimeouts(l, obs.nowMs, latch);
  if (obs.externalFlow.available && obs.externalFlow.value) latch('allocation_changed');

  // E8 prices usable
  let pricesOk = false;
  if (markFresh && mark && mark.oracleTicks > 0n) {
    pricesOk = (abs(mark.markTicks - mark.oracleTicks) * 10_000n) / mark.oracleTicks <= MAX_ORACLE_DEVIATION_BPS;
    if (!pricesOk) waiting.push('price_unusable');
  } else waiting.push('stale_price');
  l.badPriceTicks = pricesOk ? 0 : l.badPriceTicks + 1;
  const priceCancel = l.badPriceTicks >= STALE_CANCEL_TICKS;

  // E4 and E6, only while the bound position is open (round-scoped guards, R3)
  const r = l.round;
  const boundOpen = !!r && r.boundSequence !== null && chain.position.sequence === r.boundSequence && position !== 0n;
  if (r && boundOpen && markFresh && mark) {
    const want = wantedBracket(input, r);
    const crossed = input.side === 'long' ? mark.markTicks <= want.stopLoss.triggerTicks : mark.markTicks >= want.stopLoss.triggerTicks;
    if (crossed) startStopping('stop_loss');
    const beyondTp = input.side === 'long' ? mark.markTicks >= want.takeProfit.triggerTicks : mark.markTicks <= want.takeProfit.triggerTicks;
    r.tpBeyondTicks = beyondTp && r.basisCost !== null ? r.tpBeyondTicks + 1 : 0;
  }
  if (r && boundOpen && agentEquity !== null && agentEquity <= r.equityFloorMicro) startStopping('equity_stop');

  // stopping watchdog (F10): a stopping agent whose position is still open after the reconciliation timeout rings
  if (l.phase === 'stopping') {
    if (l.stoppingSinceMs === null) l.stoppingSinceMs = obs.nowMs;
    if (position !== 0n && obs.nowMs - l.stoppingSinceMs > RECONCILE_MAX_MS && obs.nowMs - l.lastWatchdogMs > ROUND_IDLE_ALERT_MS) {
      l.lastWatchdogMs = obs.nowMs;
      alerts.push(`WATCHDOG: stopping for ${Math.round((obs.nowMs - l.stoppingSinceMs) / 60_000)} min with the position open; waiting: ${waiting.join(', ') || 'none'}; last refusal: ${l.lastRefusal ?? 'none'}`);
    }
  }
  // progress watchdog (S12, R49)
  if ((l.roundPhase !== 'active' || !r) && obs.nowMs - l.lastProgressMs > ROUND_IDLE_ALERT_MS && obs.nowMs - l.lastWatchdogMs > ROUND_IDLE_ALERT_MS && l.phase !== 'stopping') {
    l.lastWatchdogMs = obs.nowMs;
    alerts.push(`WATCHDOG: no round progress for ${Math.round((obs.nowMs - l.lastProgressMs) / 60_000)} min; waiting: ${waiting.join(', ') || l.heldReason || 'none'}; last refusal: ${l.lastRefusal ?? 'none'}`);
  }

  // ---- 9. one action, by priority (spec 5.5)
  if (attemptOpen || l.inFlight) return done(null);

  // 9.1 stopping
  if (l.phase === 'stopping') return done(stoppingAction(l, input, chain, markFresh ? mark : null, id, waiting, alerts));

  // 9.2 closing cleanup, 9.3 backup take profit
  if (r && l.roundPhase === 'closing') {
    const act = closingAction(l, input, chain, markFresh ? mark : null, id, waiting, alerts, latch);
    if (act) return done(act);
  }

  // 9.4 protection (active round, held and paused included)
  if (r && l.roundPhase === 'active' && boundOpen) {
    const want = wantedBracket(input, r);
    const protecting = chain.conditionals.some((c) => r.ownedLegs.some((g) => g.index === c.index && g.sequenceNumber === c.sequenceNumber) &&
      protects(input, c, want, r.boundSequence!));
    if (!protecting) {
      const basisPending = r.basisCost === null && r.openingLots > 0n && !tradesCaughtUp;
      if (!basisPending) {
        const refusedLong = (l.rebracketRefusedSinceMs ?? null) !== null && obs.nowMs - (l.rebracketRefusedSinceMs ?? obs.nowMs) > RECONCILE_MAX_MS;
        if (l.stopFailCount >= STOP_FAIL_LIMIT || refusedLong) {
          latch('bracket_unplaceable');
          if (refusedLong) alerts.push('WATCHDOG: the bracket could not be re-priced for 10 min; last refusal: ' + (l.lastRefusal ?? 'none'));
        } else {
          const stale = r.ownedLegs.find((g) => chain.conditionals.some((c) => c.index === g.index && c.sequenceNumber === g.sequenceNumber));
          r.pendingLegCapture = { actionId: id('rebracket'), shape: 'bracket', triggers: [want.takeProfit.triggerTicks, want.stopLoss.triggerTicks] };
          return done({ kind: 'rebracket', actionId: id('rebracket'), cancelIndex: stale ? stale.index : null, bracket: specOf(want) });
        }
      }
    }
    // 9.5 take-profit backup trigger: freeze first (cancel adds), the IOC follows from closing
    if (r.tpBeyondTicks >= TP_BACKUP_TICKS && r.basisCost !== null) {
      enterClosing(l, 'backup', chain);
      const act = closingAction(l, input, chain, markFresh ? mark : null, id, waiting, alerts, latch);
      return done(act);
    }
  }

  // 9.6 cancel the adds when paused, held, under the kill switch, flag off, long lag or bad prices
  if (r && (l.phase === 'paused' || l.phase === 'held' || controls.killSwitch || !controls.flagOn || lagCancel || priceCancel)) {
    const act = cancelAddsAction(l, input, foreignHere.length > 0, id);
    if (act) return done(act);
  }
  if (l.phase !== 'running') return done(null);

  // 9.7 refresh adds near expiry (two-phase, Grid N2)
  if (r && l.roundPhase === 'active') {
    const expiring = r.slots
      .filter((s) => s.state === 'resting' && s.orderSeq !== null && s.refreshRefused !== true && s.expiresAtSlot !== null &&
        chain.observedSlot <= s.expiresAtSlot && s.expiresAtSlot - chain.observedSlot <= REFRESH_BEFORE_SLOTS)
      .slice(0, ORDERS_PER_TX);
    if (expiring.length > 0) {
      const actionId = id('cancel_adds');
      r.slots = r.slots.map((s) => (expiring.includes(s) ? { ...s, state: 'cancelling', actionId, cancelConfirmed: false } : s));
      return done({ kind: 'cancel_adds', actionId, mode: 'by_id', orders: expiring.map((s) => ({ orderSeq: s.orderSeq!, side: sideOf(input), priceTicks: s.priceTicks })), refresh: true });
    }
  }

  // 9.8 open a round (idle, W0 to W11)
  if (!r && l.roundPhase === 'idle') return done(openAction(l, input, obs, chain, markFresh && pricesOk ? mark : null, controls, tradesCaughtUp, agentEquity, id, waiting, latch));

  // 9.9 place adds
  if (r && l.roundPhase === 'active' && boundOpen && controls.flagOn && !controls.killSwitch && tradesCaughtUp && pricesOk && mark) {
    const act = placeAddsAction(l, input, chain, mark, id, waiting, obs.nowMs);
    if (act) return done(act);
  }
  return done(null);
}

// ---------------------------------------------------------------------------------------------- outcome of the last attempt

function applyOutcome(l: L, obs: DcaObservation, input: DcaEngineInput, alerts: string[]): void {
  const f = l.inFlight!;
  const a = obs.attempt;
  const own = (a.kind === 'confirmed' || a.kind === 'failed') && a.actionId === f.actionId;
  const ok = own && a.kind === 'confirmed';
  const r = l.round;
  // a DCA signer refusal arrives as 'dca:<reason>' (executor); the engine keeps the reason itself (B3, B6)
  if (own && a.kind === 'failed' && a.refusal) l.lastRefusal = a.refusal.startsWith('dca:') ? a.refusal.slice(4) : a.refusal;
  if (!own && a.kind !== 'none') l.lastRefusal = 'outcome_for_another_action';
  if (ok && a.kind === 'confirmed' && r) {
    r.ourTxs = [...r.ourTxs, { actionId: f.actionId, kind: f.kind, reason: f.reason, signature: a.signature, slot: a.slot, transactionIndex: a.transactionIndex }].slice(-64);
  }
  switch (f.kind) {
    case 'dca_open':
      if (!r) break;
      if (ok && a.kind === 'confirmed') {
        r.openSignature = a.signature;
        r.openSlot = a.slot;
        r.openTxIndex = a.transactionIndex;
        r.openFirstConfirmedMs = obs.nowMs;
      } else {
        // failed, expired, refused, abandoned, unsent: back to idle with a backoff; the round number stays (spec 4.2)
        l.round = null;
        l.roundPhase = 'idle';
        l.backoffUntilMs = obs.nowMs + OPEN_BACKOFF_MS;
        if (a.kind === 'failed' && a.refusal === 'too_large' && l.phase === 'running') {
          l.phase = 'held';
          l.heldReason = 'open_too_large';
        }
      }
      break;
    case 'dca_place':
      if (!r) break;
      r.slots = r.slots.map((s) => {
        if (s.state !== 'placing' || s.actionId !== f.actionId) return s;
        if (!ok) return { ...s, state: 'pending', orderLots: 0n, clientOrderId: null, actionId: null, backoffUntilMs: obs.nowMs + PLACE_BACKOFF_MS };
        const hit = a.kind === 'confirmed' ? a.placed?.find((p) => p.clientOrderId === s.clientOrderId) : undefined;
        return hit ? { ...s, orderSeq: hit.orderSeq } : s;
      });
      break;
    case 'cancel_adds':
      if (!r) break;
      r.slots = r.slots.map((s) => (s.state === 'cancelling' && s.actionId === f.actionId
        ? (ok ? { ...s, cancelConfirmed: true } : { ...s, state: 'resting', actionId: null, refreshRefused: true }) : s));
      if (!ok && r.cleanupStep) r.cleanupFails += 1;
      break;
    case 'rebracket':
    case 'dca_stop':
      if (ok) {
        l.stopFailCount = 0;
        l.rebracketRefusedSinceMs = null;
        if (f.kind === 'dca_stop') l.stopTriedSinceClose = true;
      } else {
        const refusal = a.kind === 'failed' ? (a.refusal ?? '') : '';
        const definitive = a.kind === 'failed' && (a.reason === 'failed_on_chain' || a.reason === 'simulation_failed' || refusal.startsWith('sign_') ||
          ['dca:bracket_mismatch', 'dca:message_mismatch', 'dca:price_out_of_bounds', 'dca:size_mismatch'].includes(refusal));
        if (definitive) l.stopFailCount += 1;
        else if (f.kind === 'rebracket' && (l.rebracketRefusedSinceMs ?? null) === null) l.rebracketRefusedSinceMs = obs.nowMs;
        if (r) r.pendingLegCapture = null;
      }
      break;
    case 'cancel_legs':
      if (!ok && r) r.cleanupFails += 1;
      if (ok && r && r.cleanupStep === 'inert_legs') r.inertCancelTried = true;
      if (!ok && r && r.cleanupStep === 'inert_legs') r.inertCancelTried = true; // a refused inert cancel counts as done (S3)
      break;
    case 'dca_exit':
      l.lastCloseConfirmed = ok;
      if (!ok && r && f.reason !== 'take_profit') r.cleanupFails += 1;
      if (r && f.reason === 'take_profit' && r.backupActionId === f.actionId && !ok) {
        // definitively failed or unsent (R54): the closing machine returns to active from the post-cancel snapshot
        r.backupActionId = 'failed:' + f.actionId;
      }
      break;
  }
  void input;
  void alerts;
  l.inFlight = null;
}

// ---------------------------------------------------------------------------------------------- trades

/** Record unknown evidence once; its timeout is checked every tick by `checkUnresolvedTimeouts` (F1). */
function noteUnresolved(l: L, key: string, nowMs: number, candidate: string, _latch: (r: string) => void, _onTimeout: string,
  row?: DcaTrade, prevLots?: bigint): void {
  if (l.unresolved.some((u) => u.key === key)) return;
  l.unresolved = [...l.unresolved, { key, firstSeenMs: nowMs, candidate, ...(row ? { row, prevLots: prevLots ?? 0n } : {}) }].slice(-256);
}

/** The reconciliation timeout of spec 4.1, over every unresolved key, every tick. */
function checkUnresolvedTimeouts(l: L, nowMs: number, latch: (r: string) => void): void {
  for (const u of l.unresolved) {
    if (nowMs - u.firstSeenMs <= RECONCILE_MAX_MS) continue;
    if (u.key.startsWith('trade:')) latch('foreign_fill');
    else if (u.key.startsWith('open:')) latch('open_unresolved');
    else if (u.key.startsWith('exit:')) latch('exit_unresolved');
    else if (u.key.startsWith('position:')) latch('foreign_positions');
  }
}

function joinOurs(r: DcaRound | null, t: DcaTrade): DcaOurTx | null {
  if (!r) return null;
  for (const tx of r.ourTxs) {
    if (t.signature !== null ? t.signature === tx.signature : tx.transactionIndex !== null && t.slot === tx.slot && t.slotIndex === tx.transactionIndex) return tx;
  }
  return null;
}

/**
 * Attribute one trade by evidence (spec 5.3): our open's base fill (signature or coordinates), an add of ours (order
 * sequence, or the single unbound slot at that exact price, Grid's N3), our exit, or a venue event. Returns false when
 * nothing explains it yet. `prevLots` is the position before this trade: an add fill on a non-flat position belongs to
 * the bound position's basis, one on a flat account opens an owned residual (F6).
 */
function attribute(l: L, input: DcaEngineInput, t: DcaTrade, prevLots: bigint, latch: (r: string) => void,
  startStopping: (r: 'stop_loss' | 'venue_event') => void): boolean {
  const r = l.round;
  const opening = t.side === sideOf(input);
  // Venue events are terminal evidence when they reduce the bound position (spec 4.1, R32)
  if ((t.kind === 'liquidation' || t.kind === 'adl') && r && r.boundPositionId !== null) {
    startStopping('venue_event');
    return true;
  }
  const ours = joinOurs(r, t);
  if (r && ours && ours.kind === 'dca_open' && opening) {
    r.openingCost += t.priceTicks * t.lots;
    r.openingLots += t.lots;
    r.openTradeKeys = [...r.openTradeKeys, positionKeyOf(t)].slice(-64);
    return true;
  }
  if (r && opening && t.kind === 'trade') {
    let k = t.orderSeq === null ? -1 : r.slots.findIndex((s) => s.orderSeq === t.orderSeq);
    if (k < 0) {
      const cands = t.orderSeq === null ? [] : r.slots.flatMap((s, i) =>
        ((s.state === 'placing' && s.orderSeq === null) || s.unboundReleased === true) && s.priceTicks === t.priceTicks && s.lots - s.filledLots >= t.lots ? [i] : []);
      if (cands.length === 1) k = cands[0]!;
    }
    if (k >= 0) {
      const s = r.slots[k]!;
      const filled = s.filledLots + t.lots;
      if (filled > s.lots) latch('slot_invariant');
      const whole = filled >= s.lots;
      r.slots = r.slots.map((x, i) => (i === k ? { ...x, filledLots: filled, orderSeq: x.orderSeq ?? t.orderSeq, state: whole ? 'done' : x.state } : x));
      r.ownedAddKeys = [...r.ownedAddKeys, positionKeyOf(t)].slice(-256);
      if (prevLots !== 0n && r.boundSequence !== null) {
        r.openingCost += t.priceTicks * t.lots;
        r.openingLots += t.lots;
      }
      return true;
    }
  }
  if (r && ours && ours.kind === 'dca_exit') {
    // ours by signature: the outcome comes from 4.1; remember the trade's key for the outcome join (F23)
    r.exitTradeKeys = [...(r.exitTradeKeys ?? []), { key: positionKeyOf(t), reason: ours.reason }].slice(-64);
    return true;
  }
  return false;
}

function applyTrades(l: L, input: DcaEngineInput, obs: DcaObservation, rows: readonly DcaTrade[], alerts: string[],
  latch: (r: string) => void, startStopping: (r: 'stop_loss' | 'venue_event') => void): void {
  // 1. rejoin rows seen before their own attempt confirmed, or before their order identity was bound (F4)
  l.unresolved = l.unresolved.filter((u) => !(u.row && attribute(l, input, u.row, u.prevLots ?? 0n, latch, startStopping)));
  // 2. new rows
  const seen = new Set(l.seenKeys);
  for (const t of rows) {
    if (seen.has(t.key)) continue;
    seen.add(t.key);
    l.seenKeys = [...l.seenKeys, t.key].slice(-SEEN_MAX);
    if (t.slot <= l.startSlot) continue;
    if (t.symbol !== input.market) {
      latch('foreign_fill');
      continue;
    }
    const prevLots = l.lastTradeLots;
    l.lastTradeLots = t.baseLotsAfter;
    const r = l.round;
    if (t.side !== sideOf(input) && r && r.boundSequence !== null && l.roundPhase === 'active') {
      // any verified reducing trade of the bound position freezes the round at once (R56 (b))
      enterClosingFromTrade(l);
    }
    if (attribute(l, input, t, prevLots, latch, startStopping)) continue;
    // a conditional execution, or a trade with no candidate yet: unresolved until evidence explains it
    noteUnresolved(l, 'trade:' + t.key, obs.nowMs, t.kind === 'other' ? 'unparsed' : t.kind === 'conditional' ? 'leg' : 'unknown', latch, 'foreign_fill', t, prevLots);
  }
  void alerts;
}

function enterClosingFromTrade(l: L): void {
  if (!l.round || l.roundPhase !== 'active') return;
  l.roundPhase = 'closing';
  l.round.closingCause = 'chain_exit';
  l.round.closingReason = 'pending';
}

function enterClosing(l: L, cause: 'chain_exit' | 'backup', chain: DcaChainView): void {
  if (!l.round) return;
  l.roundPhase = 'closing';
  l.round.closingCause = cause;
  l.round.closingReason = 'pending';
  l.round.postCancel = null;
  l.round.backupActionId = null;
  void chain;
}

// ---------------------------------------------------------------------------------------------- book reconciliation

function reconcileBook(l: L, input: DcaEngineInput, chain: DcaChainView, attemptOpen: boolean, caughtUp: boolean, latch: (r: string) => void): void {
  const r = l.round;
  if (!r) return;
  const settled = !attemptOpen && l.inFlight === null;
  const bySeq = new Map(chain.orders.filter((o) => o.symbol === input.market).map((o) => [o.orderSeq, o]));
  const claimed = new Set<bigint>();
  for (const s of r.slots) if (s.orderSeq !== null) claimed.add(s.orderSeq);
  r.slots = r.slots.map((s) => {
    if (s.state === 'placing') {
      if (!settled) return s;
      let seq = s.orderSeq;
      if (seq === null) {
        const hits = chain.orders.filter((o) => o.symbol === input.market && !claimed.has(o.orderSeq) && o.side === sideOf(input) &&
          o.priceTicks === s.priceTicks && o.remainingLots <= s.orderLots && isLive(o.lastValidSlot, chain.observedSlot));
        if (hits.length !== 1) {
          const unboundTicks = s.unboundTicks + 1;
          if (unboundTicks >= RECONCILE_GRACE_TICKS) {
            const anyLiveOurSide = chain.orders.some((o) => o.symbol === input.market && o.side === sideOf(input) && isLive(o.lastValidSlot, chain.observedSlot) && !claimed.has(o.orderSeq));
            if (!anyLiveOurSide && caughtUp) return { ...releaseSlot(s), unboundReleased: true }; // filled (attributed by price) or gone
            latch('reconcile_unresolved');
          }
          return { ...s, unboundTicks };
        }
        seq = hits[0]!.orderSeq;
        claimed.add(seq);
      }
      const o = bySeq.get(seq);
      return { ...s, state: 'resting', orderSeq: seq, expiresAtSlot: o?.lastValidSlot ?? s.expiresAtSlot };
    }
    if (s.state === 'resting') {
      const o = s.orderSeq === null ? undefined : bySeq.get(s.orderSeq);
      if (o && isLive(o.lastValidSlot, chain.observedSlot)) return { ...s, expiresAtSlot: o.lastValidSlot ?? s.expiresAtSlot };
      if (!caughtUp) return s; // fills up to now must be reconciled first
      // gone or expired with history caught up: the remainder returns to pending (identity released, R50)
      return releaseSlot(s);
    }
    if (s.state === 'cancelling') {
      if (!s.cancelConfirmed) return s;
      const o = s.orderSeq === null ? undefined : bySeq.get(s.orderSeq);
      if (o && isLive(o.lastValidSlot, chain.observedSlot)) return s;
      if (!caughtUp) return s;
      return releaseSlot(s);
    }
    return s;
  });
  // owned-leg capture: the conditional our confirmed bracket or stop created
  if (r.pendingLegCapture && settled) {
    const cap = r.pendingLegCapture;
    const owned = new Set(r.ownedLegs.map((g) => `${g.index}:${g.sequenceNumber}`));
    const found = chain.conditionals.find((c) => hasActiveLeg(c) && !owned.has(`${c.index}:${c.sequenceNumber}`) &&
      cap.triggers.every((t) => c.greater.triggerTicks === t || c.less.triggerTicks === t));
    if (found) {
      const seq = found.greater.active ? found.greater.positionSequenceNumber : found.less.positionSequenceNumber;
      r.ownedLegs = [...r.ownedLegs, { index: found.index, sequenceNumber: found.sequenceNumber, positionSequence: seq, shape: cap.shape }];
      r.pendingLegCapture = null;
    }
  }
  // owned legs no longer in the collection are forgotten
  r.ownedLegs = r.ownedLegs.filter((g) => chain.conditionals.some((c) => c.index === g.index && c.sequenceNumber === g.sequenceNumber));
}

/**
 * Lots the round's adds can still add: a live order with a known sequence counts its remaining lots on the book (zero
 * when gone or expired: a fill the lagging history has not shown is already in the position); an unbound placement
 * counts its full lots, since it may be on the book (Grid's N3).
 */
function openAddLots(r: DcaRound, chain: DcaChainView, market: string): bigint {
  const bySeq = new Map(chain.orders.filter((o) => o.symbol === market).map((o) => [o.orderSeq, o]));
  let open = 0n;
  for (const s of r.slots) {
    if (s.state !== 'placing' && s.state !== 'resting' && s.state !== 'cancelling') continue;
    if (s.orderSeq === null) open += s.orderLots;
    else {
      const o = bySeq.get(s.orderSeq);
      open += o && isLive(o.lastValidSlot, chain.observedSlot) ? o.remainingLots : 0n;
    }
  }
  return open;
}

/**
 * Rejoin unresolved evidence (spec 4.1): a trade key the positions API attributes to a Phoenix leg is explained; a
 * complete record that names a trade which is neither ours, nor a leg, nor an owned add fill is positive foreign
 * evidence; keys whose subject is gone are dropped.
 */
function resolveUnresolved(l: L, obs: DcaObservation, chain: DcaChainView, latch: (r: string) => void, ourAttemptPending: boolean): void {
  const r = l.round;
  const owned = r?.ownedAddKeys ?? [];
  const records = obs.positions.available ? obs.positions.value : [];
  l.unresolved = l.unresolved.filter((u) => {
    if (u.key.startsWith('trade:')) {
      const [slot, slotIndex, , eventIndex] = u.key.slice(6).split(':');
      const pk = `${slot}:${slotIndex}:${eventIndex}`;
      for (const p of records) {
        const t = p.trades.find((x) => x.key === pk);
        if (!t) continue;
        if (t.tpsl !== null || owned.includes(pk)) return false;
        // A Phoenix leg execution (our take profit or stop) is labelled by the positions API after its trade row
        // (mainnet 2026-12-08: the record was complete, the label came later, and the agent held foreign_fill). The
        // closing trade of a record closed by a leg is explained; an unlabelled one waits for its label, and the
        // reconciliation timeout still holds it if the label never comes.
        if (u.candidate === 'leg') {
          return !((p.closeReason === 'takeProfit' || p.closeReason === 'stopLoss') && latestTrade(p.trades)?.key === pk);
        }
        // positive foreign evidence needs a complete record and no attempt of ours still settling (it may be ours, F4)
        if (p.complete && !ourAttemptPending) {
          latch('foreign_fill');
          return false;
        }
      }
      return true;
    }
    if (u.key.startsWith('open:')) return l.roundPhase === 'opening';
    if (u.key.startsWith('exit:')) return l.roundPhase === 'closing' && r?.closingReason === 'pending';
    if (u.key.startsWith('position:')) return chain.position.lots !== 0n && !l.round;
    return true;
  });
}

/** A slot whose order is verified gone: the minimum decides only the replacement (spec 3.6, R50). */
function releaseSlot(s: DcaAddSlot): DcaAddSlot {
  const remaining = s.lots - s.filledLots;
  return { ...s, state: remaining > 0n ? 'pending' : 'done', orderLots: 0n, orderSeq: null, clientOrderId: null, actionId: null, cancelConfirmed: false, unboundTicks: 0,
    refreshRefused: false };
}

// ---------------------------------------------------------------------------------------------- round phase machine

function roundMachine(l: L, input: DcaEngineInput, obs: DcaObservation, chain: DcaChainView, caughtUp: boolean, agentEquity: bigint | null,
  alerts: string[], waiting: string[], latch: (r: string) => void,
  startStopping: (r: 'stop_loss' | 'venue_event') => void, settle: (s: DcaSettlement) => void): void {
  const r = l.round!;
  const records = obs.positions.available ? obs.positions.value : null;
  const position = chain.position;

  // opening: bind the position by its opening trade, or prove a zero fill (spec 4.1, 4.2)
  if (l.roundPhase === 'opening' && r.openSignature !== null) {
    const bound = records?.find((p) => p.symbol === input.market && openedByUs(p, r));
    if (bound) {
      r.boundPositionId = bound.positionId;
      if (position.lots !== 0n && bound.status === 'open') r.boundSequence = position.sequence;
      l.lastProgressMs = obs.nowMs;
      l.roundPhase = 'active';
      if (bound.status === 'closed' || position.lots === 0n) {
        l.roundPhase = 'closing';
        r.closingCause = 'chain_exit';
        r.closingReason = 'pending';
      }
    } else if (obs.orderHistory.available && zeroFillProvenFor(r, obs.orderHistory.value) && position.lots === 0n) {
      l.roundPhase = 'closing';
      r.closingCause = 'open_unfilled';
      r.closingReason = 'open_unfilled';
    } else {
      waiting.push('open_unresolved');
      noteUnresolved(l, 'open:' + r.openSignature, obs.nowMs, 'open', latch, 'open_unresolved');
    }
  }

  // active: track the bound position, accept a basis at a reconciled boundary, freeze on chain-only signals
  if (l.roundPhase === 'active' && r.boundSequence !== null) {
    const same = position.sequence === r.boundSequence && position.lots !== 0n;
    if (same && abs(position.lots) > r.boundMaxAbsLots) r.boundMaxAbsLots = abs(position.lots);
    if (!same || abs(position.lots) < r.boundMaxAbsLots) {
      l.roundPhase = 'closing';
      r.closingCause = 'chain_exit';
      r.closingReason = 'pending';
    } else if (caughtUp && !l.unresolved.some((u) => u.key.startsWith('trade:')) && r.openingLots === abs(position.lots) && r.openingLots > 0n) {
      const first = r.basisCost === null;
      r.basisCost = r.openingCost;
      r.basisLots = r.openingLots;
      if (first && !r.basisChecked) {
        r.basisChecked = true;
        // the verified basis inside the admitted band, and the round re-checked at its actual cost (spec 3.5, R43, B7)
        const lo = (r.anchorTicks * 9_900n + 9_999n) / 10_000n;
        const hi = (r.anchorTicks * 10_100n) / 10_000n;
        if (r.openingCost < lo * r.openingLots || r.openingCost > hi * r.openingLots) latch('entry_outside_band');
        else if (!actualCostAdmitted(input, r)) latch('risk_refused');
      }
    }
  }

  // closing: cancels verified, post-cancel snapshot, backup results (R54), outcome (4.1), settlement (3.7)
  if (l.roundPhase === 'closing') {
    const ownAddsLive = r.slots.some((s) => s.state === 'placing' || s.state === 'resting' || s.state === 'cancelling');
    if (!ownAddsLive && r.postCancel === null && l.inFlight === null) r.postCancel = { sequence: position.sequence, absLots: abs(position.lots) };
    if (r.closingCause === 'backup' && r.backupActionId !== null && r.backupActionId.startsWith('failed:') && r.postCancel) {
      if (position.sequence === r.postCancel.sequence && abs(position.lots) === r.postCancel.absLots && position.lots !== 0n) {
        backToActive(l);
        return;
      }
      r.closingCause = 'chain_exit';
    }
    if (r.closingCause === 'backup' && r.backupActionId !== null && !r.backupActionId.startsWith('failed:')) {
      const confirmed = r.ourTxs.some((t) => t.actionId === r.backupActionId);
      if (confirmed && r.postCancel && position.sequence === r.postCancel.sequence && abs(position.lots) === r.postCancel.absLots && position.lots !== 0n && caughtUp) {
        // confirmed with no fill: back to active (R54)
        backToActive(l);
        return;
      }
    }
    if (r.closingReason === 'pending' && r.boundPositionId) {
      const bound = records?.find((p) => p.positionId === r.boundPositionId) ?? null;
      // Phoenix leg executions not yet labelled by the positions API (unresolved, or new rows this tick)
      const legKeys = new Set([
        ...l.unresolved.flatMap((u) => (u.candidate === 'leg' && u.row ? [positionKeyOf(u.row)] : [])),
        ...(obs.trades.available ? obs.trades.value.rows.filter((t) => t.kind === 'conditional').map(positionKeyOf) : []),
      ]);
      const outcome = outcomeOf(bound, r, obs, l.inFlight?.kind === 'dca_exit' || obs.attempt.kind === 'open', legKeys);
      if (outcome === 'take_profit') {
        r.closingReason = 'take_profit';
        r.closedAtMs = obs.nowMs;
        alerts.push(`ROUND ${r.roundNo}: take profit (${bound?.closeReason ?? 'our backup'})`);
      } else if (outcome === 'stop_loss' || outcome === 'venue_event') {
        startStopping(outcome);
      } else if (outcome === 'foreign') {
        latch('foreign_fill');
      } else {
        waiting.push('exit_unresolved');
        noteUnresolved(l, 'exit:' + r.boundPositionId, obs.nowMs, 'exit', latch, 'exit_unresolved');
      }
    }
    // owned residuals: positions in the market opened by an owned add fill
    if (records) {
      for (const p of records) {
        if (p.symbol !== input.market || p.positionId === r.boundPositionId) continue;
        if (r.ownedAddKeys.includes(p.openKey) && !r.residuals.some((x) => x.positionId === p.positionId)) {
          r.residuals = [...r.residuals, { positionId: p.positionId, sequence: p.status === 'open' ? position.sequence : null }];
        }
        if (r.residuals.some((x) => x.positionId === p.positionId) && p.closeReason === 'stopLoss') startStopping('stop_loss');
      }
    }
    trySettle(l, input, obs, chain, caughtUp, agentEquity, records, alerts, waiting, latch, settle);
  }
}

/**
 * The round re-checked at its verified base cost in tick-lots, never a rounded average (B7): every reachable prefix's
 * loss must stay within the admitted bound and its liquidation margin hold.
 */
function actualCostAdmitted(input: DcaEngineInput, r: DcaRound): boolean {
  let plan;
  try {
    plan = planRound(input.facts, { side: input.side, leverage: input.leverage, shape: input.shape, capitalMicro: r.capitalMicro, anchorTicks: r.anchorTicks });
  } catch {
    return false;
  }
  const actual = { ...plan, baseLots: r.openingLots };
  for (const st of walkFromCost(input.facts, actual, input.shape, r.openingCost)) {
    if (st.lossMicro > r.worstLossMicro) return false;
    const maint = input.maintenanceMicro(st.qtyLots, st.exitNotionalMicro);
    if (maint === null || r.capitalMicro - st.lossMicro < LIQ_SAFETY * maint) return false;
  }
  return true;
}

function backToActive(l: L): void {
  const r = l.round!;
  l.roundPhase = 'active';
  r.closingCause = null;
  r.closingReason = null;
  r.postCancel = null;
  r.backupActionId = null;
  r.tpBeyondTicks = 0;
  r.cleanupStep = null;
  r.cleanupFails = 0;
}

/** The position's opening trade is our open: by transaction coordinates, or by a base trade carrying our signature. */
function openedByUs(p: DcaPositionRecord, r: DcaRound): boolean {
  if (r.openTradeKeys.includes(p.openKey)) return true;
  const [slot, slotIndex] = p.openKey.split(':');
  if (slot === undefined || slotIndex === undefined || r.openSlot === null || r.openTxIndex === null) return false;
  return BigInt(slot) === r.openSlot && Number(slotIndex) === r.openTxIndex;
}

function zeroFillProvenFor(r: DcaRound, rows: readonly import('./io.ts').DcaOrderRecord[]): boolean {
  if (r.openSlot === null || r.openTxIndex === null) return false;
  const ordinal = r.openCreatesAccount ? 1 : 0;
  const matched = rows.filter((x) => x.slot === r.openSlot && x.slotIndex === r.openTxIndex && x.instructionIndex === ordinal);
  if (matched.length !== 1) return false;
  const m = matched[0]!;
  return !m.placedOrderPresent && m.fillsBeforePlacement === 0 && m.terminal && (m.filledLots === null || m.filledLots === 0n);
}

/** The latest trade by (slot, slotIndex, eventIndex): Phoenix lists a position's trades newest first (F2). */
function latestTrade(trades: DcaPositionRecord['trades']): DcaPositionRecord['trades'][number] | undefined {
  const coords = (k: string) => k.split(':').map((x) => BigInt(x));
  let best: DcaPositionRecord['trades'][number] | undefined;
  let bestC: bigint[] = [];
  for (const t of trades) {
    const c = coords(t.key);
    if (c.length !== 3) continue;
    const later = !best || c[0]! > bestC[0]! || (c[0] === bestC[0] && (c[1]! > bestC[1]! || (c[1] === bestC[1] && c[2]! > bestC[2]!)));
    if (later) {
      best = t;
      bestC = c;
    }
  }
  return best;
}

/** The round's outcome from evidence only (spec 4.1). */
function outcomeOf(bound: DcaPositionRecord | null, r: DcaRound, obs: DcaObservation, exitSettling: boolean,
  legKeys: ReadonlySet<string> = new Set()): 'take_profit' | 'stop_loss' | 'venue_event' | 'foreign' | 'unknown' {
  // our backup by signature: its trades carry our signature (the positions API may lag)
  const backup = r.ourTxs.find((t) => t.kind === 'dca_exit' && t.reason === 'take_profit');
  if (!bound) return 'unknown';
  if (bound.status !== 'closed' || !bound.complete) return 'unknown';
  switch (bound.closeReason) {
    case 'takeProfit': return 'take_profit';
    case 'stopLoss': return 'stop_loss';
    case 'liquidated':
    case 'adl':
    case 'marketSettled': return 'venue_event';
    case 'closed': {
      const last = latestTrade(bound.trades);
      if (!last) return 'unknown';
      if (last.tpsl === 'stopLoss') return 'stop_loss';
      if (last.tpsl === 'takeProfit') return 'take_profit';
      // closed by a Phoenix leg execution whose label (closeReason, tpsl) has not reached the positions API yet: wait;
      // the exit's reconciliation timeout holds the agent if it never comes (mainnet 2026-12-08)
      if (legKeys.has(last.key)) return 'unknown';
      if (!backup) return exitSettling ? 'unknown' : 'foreign'; // our exit may still be confirming (F4)
      const [slot, slotIndex] = last.key.split(':');
      const byCoords = backup.transactionIndex !== null && slot !== undefined && slotIndex !== undefined && BigInt(slot) === backup.slot && Number(slotIndex) === backup.transactionIndex;
      if (byCoords) return 'take_profit';
      const keyed = r.exitTradeKeys?.find((x) => x.key === last.key);
      if (keyed) return keyed.reason === 'take_profit' ? 'take_profit' : 'foreign';
      // the closing trade's signature, when the raw row carried one
      const raw = obs.trades.available ? obs.trades.value.rows.find((t) => `${t.slot}:${t.slotIndex}:${t.eventIndex}` === last.key) : undefined;
      if (raw && raw.signature !== null) return raw.signature === backup.signature ? 'take_profit' : 'foreign';
      return 'unknown';
    }
    case 'reversed': return 'foreign';
    default: return 'unknown';
  }
}

function trySettle(l: L, input: DcaEngineInput, obs: DcaObservation, chain: DcaChainView, caughtUp: boolean, agentEquity: bigint | null,
  records: readonly DcaPositionRecord[] | null, alerts: string[], waiting: string[], latch: (r: string) => void, settle: (s: DcaSettlement) => void): void {
  const r = l.round!;
  if (r.closingReason !== 'take_profit' && r.closingReason !== 'open_unfilled') return;
  if (l.phase === 'stopping') return; // terminal evidence in the same tick wins (F12)
  const ownAddsLive = r.slots.some((s) => s.state === 'placing' || s.state === 'resting' || s.state === 'cancelling');
  const ownLegsActive = chain.conditionals.some((c) => hasActiveLeg(c) && r.ownedLegs.some((g) => g.index === c.index && g.sequenceNumber === c.sequenceNumber));
  // one attempt to free owned inert indices first: they hold conditional capacity (S3); a refusal counts as done
  const ownInert = chain.conditionals.some((c) => !hasActiveLeg(c) && r.ownedLegs.some((g) => g.index === c.index && g.sequenceNumber === c.sequenceNumber));
  if (ownAddsLive || chain.position.lots !== 0n || ownLegsActive || (ownInert && !r.inertCancelTried) || l.inFlight !== null || !caughtUp) return;
  if (r.closingReason === 'open_unfilled') {
    settle({ kind: 'open_unfilled', openSignature: r.openSignature ?? 'unsent', roundNo: r.roundNo });
    l.unresolved = l.unresolved.filter((u) => !u.key.startsWith('open:'));
    l.round = null;
    l.roundPhase = 'idle';
    l.backoffUntilMs = obs.nowMs + OPEN_BACKOFF_MS;
    alerts.push(`ROUND SETTLED: round ${r.roundNo} open_unfilled, retry after the backoff`);
    return;
  }
  // take profit: every net complete (bound + owned residuals), then the candidate reconciliation (B5)
  if (!records || !obs.externalFlow.available || !r.boundPositionId) {
    waiting.push(!obs.externalFlow.available ? 'flows_unknown' : 'exit_unresolved');
    return;
  }
  const ids = [r.boundPositionId, ...r.residuals.map((x) => x.positionId)];
  let net = 0n;
  for (const pid of ids) {
    const p = records.find((x) => x.positionId === pid);
    if (!p || p.status !== 'closed' || !p.complete || p.netPnlMicro === null) {
      waiting.push('exit_unresolved');
      return;
    }
    net += p.netPnlMicro;
  }
  if (agentEquity === null) {
    waiting.push('equity_unknown');
    return;
  }
  const expected = l.kMicro + net;
  if (abs(agentEquity - expected) > equityTolerance(input)) {
    latch('allocation_changed');
    return;
  }
  const kAfter = expected;
  settle({ kind: 'take_profit', deploymentId: input.deploymentId, roundNo: r.roundNo, positionIds: ids, netMicro: net, kBeforeMicro: l.kMicro, kAfterMicro: kAfter, closedAtMs: r.closedAtMs ?? obs.nowMs, netLossHold: net < 0n });
  alerts.push(`ROUND SETTLED: round ${r.roundNo} take_profit, net ${net} micro-USDC, next open after ${new Date((r.closedAtMs ?? obs.nowMs) + COOLDOWN_MS).toISOString()}`);
  l.kMicro = kAfter;
  // every net is complete and equity reconciled: nothing of this round is unknown any more (F1)
  l.unresolved = [];
  l.cooldownOriginMs = r.closedAtMs ?? obs.nowMs;
  l.lastProgressMs = obs.nowMs;
  l.roundNo = r.roundNo + 1;
  l.round = null;
  l.roundPhase = 'idle';
  l.stopFailCount = 0;
  if (net < 0n) latch('round_net_loss');
}

// ---------------------------------------------------------------------------------------------- actions

function cancelAddsAction(l: L, input: DcaEngineInput, foreignPresent: boolean, id: (k: string) => string): DcaAction | null {
  const r = l.round;
  if (!r) return null;
  const resting = r.slots.filter((s) => s.state === 'resting' && s.orderSeq !== null);
  if (resting.length === 0) return null;
  const actionId = id('cancel_adds');
  const chosen = foreignPresent ? resting.slice(0, ORDERS_PER_TX) : resting;
  r.slots = r.slots.map((s) => (chosen.includes(s) ? { ...s, state: 'cancelling', actionId, cancelConfirmed: false } : s));
  return {
    kind: 'cancel_adds', actionId, mode: foreignPresent ? 'by_id' : 'all',
    orders: chosen.map((s) => ({ orderSeq: s.orderSeq!, side: sideOf(input), priceTicks: s.priceTicks })),
  };
}

function ownedPositionsToClose(l: L, chain: DcaChainView, includeBound: boolean): { sequence: number; lots: bigint } | null {
  const r = l.round;
  if (chain.position.lots === 0n || chain.position.sequence === null) return null;
  if (!r) return null;
  const seq = chain.position.sequence;
  if (includeBound && seq === r.boundSequence) return { sequence: seq, lots: abs(chain.position.lots) };
  if (r.residuals.some((x) => x.sequence === seq)) return { sequence: seq, lots: abs(chain.position.lots) };
  return null;
}

function stoppingAction(l: L, input: DcaEngineInput, chain: DcaChainView, mark: DcaMark | null, id: (k: string) => string,
  waiting: string[], alerts: string[]): DcaAction | null {
  const r = l.round;
  // (a) cancel owned adds, by id when a foreign order is live
  const liveHere = chain.orders.filter((o) => o.symbol === input.market && isLive(o.lastValidSlot, chain.observedSlot));
  const known = new Set((r?.slots ?? []).flatMap((s) => (s.orderSeq !== null ? [s.orderSeq] : [])));
  const cancel = cancelAddsAction(l, input, liveHere.some((o) => !known.has(o.orderSeq)), id);
  if (cancel) return cancel;
  if (liveHere.some((o) => o.side === sideOf(input))) {
    waiting.push('cancels_settling');
    return null;
  }
  // (b) close owned positions; a close needs a usable mark; at most one residual stop between closes
  const target = ownedPositionsToClose(l, chain, true);
  if (target) {
    if (!mark) {
      waiting.push('close_waits_for_mark');
      return null;
    }
    const want = r ? wantedBracket(input, r) : null;
    // B6: the signer could not verify the stop and nothing protects the position: a bounded repair at the verified basis
    const protectedNow = !!r && chain.conditionals.some((c) => hasActiveLeg(c) && r.ownedLegs.some((g) => g.index === c.index && g.sequenceNumber === c.sequenceNumber) &&
      (c.greater.positionSequenceNumber === target.sequence || c.less.positionSequenceNumber === target.sequence));
    if (want && l.lastRefusal === 'stop_unverified' && !protectedNow && !l.stopTriedSinceClose) {
      l.stopTriedSinceClose = true;
      waiting.push('stop_unverified');
      if (r) r.pendingLegCapture = { actionId: id('dca_stop'), shape: 'stop', triggers: [want.stopLoss.triggerTicks] };
      return { kind: 'dca_stop', actionId: id('dca_stop'), positionSequence: target.sequence, triggerTicks: want.stopLoss.triggerTicks, executionTicks: want.stopLoss.executionTicks };
    }
    if (l.lastRefusal === 'stop_unverified') waiting.push('stop_unverified');
    if (want && l.lastCloseConfirmed && !l.stopTriedSinceClose) {
      const beforeTrigger = input.side === 'long' ? mark.markTicks > want.stopLoss.triggerTicks : mark.markTicks < want.stopLoss.triggerTicks;
      if (beforeTrigger) {
        l.stopTriedSinceClose = true;
        if (r) r.pendingLegCapture = { actionId: id('dca_stop'), shape: 'stop', triggers: [want.stopLoss.triggerTicks] };
        return { kind: 'dca_stop', actionId: id('dca_stop'), positionSequence: target.sequence, triggerTicks: want.stopLoss.triggerTicks, executionTicks: want.stopLoss.executionTicks };
      }
    }
    l.stopTriedSinceClose = false;
    l.lastCloseConfirmed = false;
    return { kind: 'dca_exit', actionId: id('dca_exit'), reason: 'dca_close', positionSequence: target.sequence, lots: target.lots, worstPriceTicks: null };
  }
  // an unexplained position that could still be an owned residual blocks the terminal phase (R57)
  if (chain.position.lots !== 0n) {
    const positivelyForeign = l.heldReason === 'foreign_positions' || l.foreignLeft;
    if (!positivelyForeign) {
      waiting.push('exit_unresolved');
      return null;
    }
    l.foreignLeft = true;
  }
  // (c) cancel owned legs
  const legs = (r?.ownedLegs ?? []).filter((g) => chain.conditionals.some((c) => c.index === g.index && c.sequenceNumber === g.sequenceNumber && hasActiveLeg(c)));
  if (legs.length > 0) return { kind: 'cancel_legs', actionId: id('cancel_legs'), indices: legs.slice(0, 4).map((g) => ({ index: g.index, sequenceNumber: g.sequenceNumber })) };
  l.phase = l.stopReason === 'user_stop' ? 'stopped' : 'stopped_out';
  if (l.foreignLeft) alerts.push('TERMINAL: foreign_position_left');
  alerts.push('TERMINAL: ' + l.phase + ' (' + (l.stopReason ?? '') + ')');
  return null;
}

function closingAction(l: L, input: DcaEngineInput, chain: DcaChainView, mark: DcaMark | null, id: (k: string) => string,
  waiting: string[], alerts: string[], latch: (r: string) => void): DcaAction | null {
  const r = l.round!;
  const fail = (step: string) => {
    if (r.cleanupStep !== step) {
      r.cleanupStep = step;
      r.cleanupFails = 0;
    }
    if (r.cleanupFails >= CLEANUP_FAIL_LIMIT) {
      latch('cleanup_failed:' + step);
      alerts.push('WATCHDOG: cleanup_failed:' + step);
      return true;
    }
    return false;
  };
  // 1. cancel owned adds first, verified on chain
  const liveHere = chain.orders.filter((o) => o.symbol === input.market && isLive(o.lastValidSlot, chain.observedSlot));
  const known = new Set(r.slots.flatMap((s) => (s.orderSeq !== null ? [s.orderSeq] : [])));
  if (r.slots.some((s) => s.state === 'resting')) {
    if (fail('cancel_adds')) return null;
    return cancelAddsAction(l, input, liveHere.some((o) => !known.has(o.orderSeq)), id);
  }
  if (liveHere.some((o) => o.side === sideOf(input))) {
    waiting.push('cancels_settling');
    return null;
  }
  // 3. the backup's reduce-only IOC, only after the cancels are verified (R35)
  if (r.closingCause === 'backup' && r.backupActionId === null && r.postCancel && chain.position.lots !== 0n && chain.position.sequence === r.boundSequence) {
    const want = wantedBracket(input, r);
    const actionId = id('dca_exit');
    r.backupActionId = actionId;
    return { kind: 'dca_exit', actionId, reason: 'take_profit', positionSequence: chain.position.sequence!, lots: abs(chain.position.lots), worstPriceTicks: want.takeProfit.executionTicks };
  }
  // 2. close owned residuals only; the bound position is never closed by the cleanup (R36)
  const residual = ownedPositionsToClose(l, chain, false);
  if (residual) {
    if (!mark) {
      waiting.push('close_waits_for_mark');
      return null;
    }
    if (fail('close')) return null;
    return { kind: 'dca_exit', actionId: id('dca_exit'), reason: 'round_close', positionSequence: residual.sequence, lots: residual.lots, worstPriceTicks: null };
  }
  if (chain.position.lots !== 0n && chain.position.sequence !== r.boundSequence) {
    waiting.push('exit_unresolved'); // a position not yet identified as an owned residual
  }
  // 3. owned legs once no owned position remains; one attempt on inert indices
  if (chain.position.lots === 0n) {
    const active = r.ownedLegs.filter((g) => chain.conditionals.some((c) => c.index === g.index && c.sequenceNumber === g.sequenceNumber && hasActiveLeg(c)));
    if (active.length > 0) {
      if (fail('legs')) return null;
      return { kind: 'cancel_legs', actionId: id('cancel_legs'), indices: active.slice(0, 4).map((g) => ({ index: g.index, sequenceNumber: g.sequenceNumber })) };
    }
    const inert = r.ownedLegs.filter((g) => chain.conditionals.some((c) => c.index === g.index && c.sequenceNumber === g.sequenceNumber && !hasActiveLeg(c)));
    if (inert.length > 0 && !r.inertCancelTried) {
      r.cleanupStep = 'inert_legs';
      return { kind: 'cancel_legs', actionId: id('cancel_legs'), indices: inert.slice(0, 4).map((g) => ({ index: g.index, sequenceNumber: g.sequenceNumber })) };
    }
  }
  return null;
}

function openAction(l: L, input: DcaEngineInput, obs: DcaObservation, chain: DcaChainView, mark: DcaMark | null, controls: DcaControls,
  caughtUp: boolean, agentEquity: bigint | null, id: (k: string) => string, waiting: string[], latch: (r: string) => void): DcaAction | null {
  // W0 to W11, in order; the first failing one is the headline
  const w = (code: string) => {
    waiting.unshift(code);
    return null;
  };
  if (!controls.flagOn) return w('strategy_disabled');
  if (l.phase !== 'running') return w(l.phase === 'held' ? 'held:' + l.heldReason : l.phase);
  if (controls.killSwitch) return w('kill_switch');
  if (obs.signer.available && obs.signer.value.terminal) return w('signer_terminal');
  if (l.cooldownOriginMs !== null && obs.nowMs < l.cooldownOriginMs + COOLDOWN_MS) return w('cooldown');
  // the signer starts its own cooldown when it retires the round (later, its reads lag): wait for it rather than be refused
  const signerNotBefore = obs.signer.available ? obs.signer.value.openNotBeforeMs ?? null : null;
  if (signerNotBefore !== null && obs.nowMs < signerNotBefore) return w('cooldown');
  if (obs.nowMs < l.backoffUntilMs) return w('open_backoff');
  if (!caughtUp) return w('fills_lagging');
  if (!mark) return w('stale_price');
  if (chain.position.lots !== 0n || chain.orders.some((o) => o.symbol === input.market && isLive(o.lastValidSlot, chain.observedSlot)) ||
      chain.conditionals.some((c) => hasActiveLeg(c))) return w('not_flat');
  if (agentEquity === null) return w('equity_unknown');
  if (!obs.externalFlow.available) return w('flows_unknown');
  if (abs(agentEquity - l.kMicro) > equityTolerance(input)) {
    latch('allocation_changed');
    return w('held:allocation_changed');
  }
  if (!controls.capsOk) return w('caps');
  if (chain.conditionalAccountExists && chain.conditionalCapacity - chain.conditionalOccupied < 2) {
    latch('conditional_capacity');
    return w('held:conditional_capacity');
  }
  // the round plan at C (spec 3.1 to 3.6)
  let C = l.kMicro < agentEquity ? l.kMicro : agentEquity;
  if (C > MAX_ROUND_CAPITAL_MICRO) C = MAX_ROUND_CAPITAL_MICRO;
  let plan;
  try {
    plan = planRound(input.facts, { side: input.side, leverage: input.leverage, shape: input.shape, capitalMicro: C, anchorTicks: mark.markTicks });
  } catch {
    latch('risk_refused');
    return w('held:risk_refused');
  }
  const minOk = plan.baseLots > 0n && notionalMicro(input.facts, plan.baseLots, plan.anchorTicks) >= MIN_ORDER_NOTIONAL_MICRO &&
    plan.adds.every((a) => a.lots > 0n && notionalMicro(input.facts, a.lots, a.priceTicks) >= MIN_ORDER_NOTIONAL_MICRO);
  if (!minOk) {
    latch('below_minimum');
    return w('held:below_minimum');
  }
  const adm = admission({ facts: input.facts, plan, shape: input.shape, roundStartEquityMicro: agentEquity, maintenanceMicro: input.maintenanceMicro, liqSafety: LIQ_SAFETY });
  if (adm.issues.length > 0) {
    latch('risk_refused');
    return w('held:risk_refused');
  }
  const actionId = id('dca_open');
  const bracket = provisionalBracket(input.side, input.shape, plan.anchorTicks);
  l.round = {
    roundNo: l.roundNo, anchorTicks: plan.anchorTicks, worstBaseTicks: plan.worstBaseTicks, capitalMicro: C, roundStartEquityMicro: agentEquity,
    baseLots: plan.baseLots, maxRoundLots: plan.maxRoundLots, worstLossMicro: adm.worstLossMicro, equityFloorMicro: adm.equityFloorMicro,
    openActionId: actionId, openCreatesAccount: !chain.conditionalAccountExists, openSlot: null, openSignature: null, openTxIndex: null,
    openFirstConfirmedMs: null, boundPositionId: null, boundSequence: null, boundMaxAbsLots: 0n, openTradeKeys: [], openingCost: 0n, openingLots: 0n,
    basisCost: null, basisLots: null, basisChecked: false,
    slots: plan.adds.map((a) => ({ k: a.k, priceTicks: a.priceTicks, lots: a.lots, state: 'pending' as const, filledLots: 0n, orderLots: 0n,
      clientOrderId: null, orderSeq: null, actionId: null, expiresAtSlot: null, attempt: 0, backoffUntilMs: 0, unboundTicks: 0, cancelConfirmed: false })),
    ownedAddKeys: [], residuals: [], ourTxs: [], ownedLegs: [],
    pendingLegCapture: { actionId, shape: 'bracket', triggers: [bracket.takeProfit.triggerTicks, bracket.stopLoss.triggerTicks] },
    closingCause: null, closingReason: null, postCancel: null, backupActionId: null, closedAtMs: null, cleanupStep: null, cleanupFails: 0,
    tpBeyondTicks: 0, inertCancelTried: false,
  };
  l.roundPhase = 'opening';
  return {
    kind: 'dca_open', actionId, roundNo: l.roundNo, side: sideOf(input), baseLots: plan.baseLots, limitTicks: plan.worstBaseTicks,
    anchorTicks: plan.anchorTicks, capitalMicro: C, bracket: specOf(bracket),
  };
}

function placeAddsAction(l: L, input: DcaEngineInput, chain: DcaChainView, mark: DcaMark, id: (k: string) => string, waiting: string[], nowMs: number): DcaAction | null {
  const r = l.round!;
  if (r.basisCost === null) {
    waiting.push('basis_pending'); // a basis must be accepted (the bound position verified) before adds
    return null;
  }
  if (r.slots.some((s) => s.state === 'placing' && s.orderSeq === null)) return null;
  // no new risk while a trade is unexplained: an owned order may have changed with fills not yet seen (R56)
  if (l.unresolved.some((u) => u.key.startsWith('trade:'))) {
    waiting.push('fills_lagging');
    return null;
  }
  const bid = chain.bestBidTicks ?? mark.markTicks;
  const ask = chain.bestAskTicks ?? mark.markTicks;
  const room = r.maxRoundLots - abs(chain.position.lots) - openAddLots(r, chain, input.market);
  const eligible = r.slots.filter((s) => {
    if (s.state !== 'pending' || s.backoffUntilMs > nowMs) return false;
    const remaining = s.lots - s.filledLots;
    if (remaining <= 0n) return false;
    if (notionalMicro(input.facts, remaining, s.priceTicks) < MIN_ORDER_NOTIONAL_MICRO) return false; // no sub-minimum replacement (R50)
    const m = touchMargin(s.priceTicks);
    return input.side === 'long' ? s.priceTicks + m <= ask : s.priceTicks >= bid + m;
  }).slice(0, ORDERS_PER_TX);
  if (eligible.length === 0) return null;
  let budget = room;
  const chosen: DcaAddSlot[] = [];
  for (const s of eligible) {
    const lots = s.lots - s.filledLots;
    if (lots > budget) continue;
    budget -= lots;
    chosen.push(s);
  }
  if (chosen.length === 0) {
    waiting.push('exposure_full');
    return null;
  }
  const actionId = id('dca_place');
  const lastValidSlot = chain.observedSlot + ORDER_TTL_SLOTS;
  const orders: DcaPlaceOrder[] = [];
  r.slots = r.slots.map((s) => {
    if (!chosen.includes(s)) return s;
    const attempt = s.attempt + 1;
    const clientOrderId = addClientOrderId(input.deploymentId, r.roundNo, s.k, attempt);
    const lots = s.lots - s.filledLots;
    orders.push({ slot: s.k, side: sideOf(input), priceTicks: s.priceTicks, lots, clientOrderId, lastValidSlot });
    return { ...s, state: 'placing', attempt, clientOrderId, orderLots: lots, orderSeq: null, actionId, expiresAtSlot: lastValidSlot, unboundTicks: 0, unboundReleased: false, refreshRefused: false };
  });
  return { kind: 'dca_place', actionId, roundNo: r.roundNo, orders };
}

// ---------------------------------------------------------------------------------------------- reads for next tick

function wantsOf(l: DcaLedger, obs: DcaObservation): DcaWants {
  const r = l.round;
  const positionIds = r ? [r.boundPositionId, ...r.residuals.map((x) => x.positionId)].filter((x): x is string => x !== null) : [];
  const openJoins = r && r.openSignature !== null && r.boundPositionId === null && r.openSlot !== null
    ? [{ signature: r.openSignature, slot: r.openSlot, transactionIndex: r.openTxIndex }] : [];
  const orderRows = r && r.openSignature !== null && r.boundPositionId === null && r.openSlot !== null
    ? [{ slot: r.openSlot, slotIndex: r.openTxIndex, instructionIndex: r.openCreatesAccount ? 1 : 0 }] : [];
  const positionsSinceSlot = r?.openSlot ?? (obs.chain.available && obs.chain.value.position.lots !== 0n ? l.startSlot : null);
  return { positionIds, openJoins, positionsSinceSlot, orderRows, orderSeqs: [] };
}
