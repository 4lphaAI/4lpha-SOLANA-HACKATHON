// Grid engine: one pure decision per tick (docs/specs/grid.md v0.3 section 5). FULL-CHAIN ITEM: under audit.
// No I/O, no clock, no randomness: everything comes from the plan, the ledger, the observation and the controls.
// The engine never sends anything; it returns at most one action and the next ledger, which the worker persists
// (every tick, with the executor's journal row before a send).
//
// Each tick: apply the last attempt's outcome; apply the controls; reconcile fills, then the book; run the
// evaluations E2 to E9 (every phase except stopped and stopped_out, whatever else holds); pick ONE action by
// priority: grid_stop > backstop stop > cancel orders > refresh > placement.
import {
  EQUITY_STOP_DEN,
  EQUITY_STOP_NUM,
  FILL_LAG_MAX_MS,
  MAX_MARK_AGE_MS,
  MAX_ORACLE_DEVIATION_BPS,
  GRID_ORDER_TTL_SLOTS as ORDER_TTL_SLOTS,
  ORDERS_PER_TX,
  PLACE_BACKOFF_MS,
  POSITION_MISMATCH_LATCH_MS,
  RECONCILE_GRACE_TICKS,
  GRID_REFRESH_BEFORE_SLOTS as REFRESH_BEFORE_SLOTS,
  STALE_CANCEL_TICKS,
  STOP_FAIL_LIMIT,
  STOP_SLIPPAGE_BPS,
  TOUCH_MARGIN_BPS,
  TOUCH_MARGIN_MIN_TICKS,
} from './config.ts';
import type { GridAction, GridControls, GridObservation, ObservedOrder, PlaceOrder } from './io.ts';
import type { GridPlan, SlotSide } from './plan.ts';

// ---------------------------------------------------------------------------------------------- ledger

interface Level {
  readonly side: SlotSide;
  /** Lots of the whole level (lotsPerLevel, or a remainder after a cancel or expiry). */
  readonly levelLots: bigint;
  /** Lots of this level filled so far. */
  readonly levelFilled: bigint;
}

export type SlotState =
  | { readonly s: 'idle' }
  | (Level & { readonly s: 'pending'; readonly backoffUntilMs: number })
  | (Level & {
      readonly s: 'placing';
      readonly clientOrderId: bigint;
      readonly actionId: string;
      readonly orderSeq: bigint | null;
      /** The order's lastValidSlot as sent. */
      readonly expiresAtSlot: bigint;
      /** Settled ticks without a bound identity (audit 2). */
      readonly unboundTicks: number;
    })
  | (Level & { readonly s: 'resting'; readonly orderSeq: bigint; readonly expiresAtSlot: bigint; readonly missingTicks: number })
  | (Level & {
      readonly s: 'cancelling';
      readonly orderSeq: bigint;
      readonly actionId: string;
      readonly confirmed: boolean;
      readonly expiresAtSlot: bigint;
      /** Ticks the order stayed on the book after a confirmed cancel (audit 9). */
      readonly cancelTicks: number;
    });

export type GridPhase = 'running' | 'paused' | 'held' | 'stopping' | 'stopped_out' | 'stopped';
export type StopReason = 'user_stop' | 'range_stop' | 'equity_stop' | 'venue_event';
export type LatchedHold =
  | 'foreign_positions'
  | 'foreign_orders'
  | 'foreign_fill'
  | 'exposure_breach'
  | 'position_mismatch'
  | 'slot_invariant'
  | 'stop_unplaceable'
  | 'needs_review'
  | 'reconcile_unresolved';
export type SelfClearingHold = 'attempt_open' | 'fills_lagging' | 'stale_price' | 'price_unusable' | 'exposure_full';

export interface GridLedger {
  readonly phase: GridPhase;
  readonly heldReason: LatchedHold | null;
  readonly stopReason: StopReason | null;
  readonly slots: readonly SlotState[];
  /** Re-arms waiting for a slot that was placing or cancelling (spec re-arm table, N4). */
  readonly deferredRearms: readonly { readonly target: number; readonly side: SlotSide }[];
  readonly filledBuyLots: bigint;
  readonly filledSellLots: bigint;
  readonly seenFillIds: readonly string[];
  readonly fillCursor: string | null;
  /** Fills at or before this slot belong to the owner's history before the deploy and are ignored (audit 5). */
  readonly startSlot: bigint;
  /** True once the first placement was sent: the approved plan is then fixed. */
  readonly started: boolean;
  readonly badPriceTicks: number;
  readonly lagSinceMs: number | null;
  readonly stopFailCount: number;
  /** Stopping: the last grid_stop confirmed, and whether a stop placement was tried since (audit 1). */
  readonly lastGridStopConfirmed: boolean;
  readonly stopTriedSinceGridStop: boolean;
  readonly inFlight: { readonly actionId: string; readonly kind: GridAction['kind'] } | null;
  readonly nextClientOrderId: bigint;
  readonly actionSeq: number;
}

export interface GridEngineInput {
  /** The agent's market symbol (SOL, BTC, ETH, HYPE). */
  readonly market: string;
  /** The approved, fixed plan. */
  readonly plan: GridPlan;
  readonly amountMicro: bigint;
}

export interface GridDecision {
  readonly ledger: GridLedger;
  readonly action: GridAction | null;
  readonly phase: GridPhase;
  readonly heldReason: LatchedHold | null;
  /** Self-clearing reasons that held placement back this tick. */
  readonly waiting: readonly SelfClearingHold[];
}

const SEEN_FILLS_MAX = 2000;

/** The ledger at deploy: every non-empty line pending on its start side. `startSlot`: the slot of the deploy. */
export function initialLedger(plan: GridPlan, startSlot: bigint): GridLedger {
  return {
    phase: 'running',
    heldReason: null,
    stopReason: null,
    slots: plan.slots.map((sl): SlotState =>
      sl.startSide === null ? { s: 'idle' } : { s: 'pending', side: sl.startSide, levelLots: plan.lotsPerLevel, levelFilled: 0n, backoffUntilMs: 0 },
    ),
    deferredRearms: [],
    filledBuyLots: 0n,
    filledSellLots: 0n,
    seenFillIds: [],
    fillCursor: null,
    startSlot,
    started: false,
    badPriceTicks: 0,
    lagSinceMs: null,
    stopFailCount: 0,
    lastGridStopConfirmed: false,
    stopTriedSinceGridStop: false,
    inFlight: null,
    nextClientOrderId: 1n,
    actionSeq: 0,
  };
}

// ---------------------------------------------------------------------------------------------- helpers

type Mut = { -readonly [K in keyof GridLedger]: GridLedger[K] } & { slots: SlotState[]; deferredRearms: { target: number; side: SlotSide }[] };
type OrderSlot = Extract<SlotState, { s: 'placing' | 'resting' | 'cancelling' }>;

const absBig = (x: bigint) => (x < 0n ? -x : x);
const isOrderSlot = (s: SlotState): s is OrderSlot => s.s === 'placing' || s.s === 'resting' || s.s === 'cancelling';
const pending = (side: SlotSide, levelLots: bigint, backoffUntilMs = 0): SlotState => ({ s: 'pending', side, levelLots, levelFilled: 0n, backoffUntilMs });
const leftOf = (s: Level) => s.levelLots - s.levelFilled;
const isLive = (o: ObservedOrder, slot: bigint) => o.lastValidSlot === null || slot <= o.lastValidSlot;

function latch(l: Mut, reason: LatchedHold): void {
  if (l.phase === 'stopping' || l.phase === 'stopped' || l.phase === 'stopped_out') return;
  if (l.phase !== 'held') {
    l.phase = 'held';
    l.heldReason = reason;
  }
}

function startStopping(l: Mut, reason: StopReason): void {
  if (l.phase === 'stopping' || l.phase === 'stopped' || l.phase === 'stopped_out') return;
  l.phase = 'stopping';
  l.stopReason = reason;
}

/** Re-arm table (N4). Returns false when the target holds a resting order (slot_invariant, fail closed). */
function rearm(l: Mut, plan: GridPlan, target: number, side: SlotSide): boolean {
  if (target < 0 || target > plan.gridCount) return true; // beyond the range: nothing to re-arm
  const t = l.slots[target]!;
  if (t.s === 'idle') {
    l.slots[target] = pending(side, plan.lotsPerLevel);
  } else if (t.s === 'pending') {
    l.slots[target] = t.side !== side ? pending(side, plan.lotsPerLevel) : { ...t, levelLots: t.levelLots > plan.lotsPerLevel ? plan.lotsPerLevel : t.levelLots };
  } else if (t.s === 'placing' || t.s === 'cancelling') {
    l.deferredRearms.push({ target, side });
  } else {
    return false;
  }
  return true;
}

function touchMargin(priceTicks: bigint): bigint {
  const m = (priceTicks * TOUCH_MARGIN_BPS + 9_999n) / 10_000n;
  return m > TOUCH_MARGIN_MIN_TICKS ? m : TOUCH_MARGIN_MIN_TICKS;
}

function nearestLine(plan: GridPlan, markTicks: bigint): number {
  let best = 0;
  let bestD: bigint | null = null;
  for (const sl of plan.slots) {
    const d = absBig(sl.priceTicks - markTicks);
    if (bestD === null || d < bestD) {
      bestD = d;
      best = sl.k;
    }
  }
  return best;
}

/** The backstop stop a position needs: a long sells at the lower stop, a short buys at the upper stop. */
export function requiredStop(plan: GridPlan, position: bigint): { side: SlotSide; triggerTicks: bigint; executionTicks: bigint } | null {
  if (position > 0n) return { side: 'sell', triggerTicks: plan.stopLowerTicks, executionTicks: (plan.stopLowerTicks * (10_000n - STOP_SLIPPAGE_BPS)) / 10_000n };
  if (position < 0n) return { side: 'buy', triggerTicks: plan.stopUpperTicks, executionTicks: (plan.stopUpperTicks * (10_000n + STOP_SLIPPAGE_BPS) + 9_999n) / 10_000n };
  return null;
}

/**
 * Open grid lots per side, each slot counted once (N3). The chain is the truth for what can still fill: an order
 * with a known sequence number counts its remaining lots on the book, or zero when it is gone or expired (a fill
 * the lagging history has not shown yet is already in the chain position). A placement whose identity is not
 * bound yet counts its full lots, since it may be on the book.
 */
export function openLots(slots: readonly SlotState[], bySeq: ReadonlyMap<bigint, ObservedOrder>, observedSlot: bigint): { buy: bigint; sell: bigint } {
  let buy = 0n;
  let sell = 0n;
  for (const s of slots) {
    if (!isOrderSlot(s)) continue;
    let left: bigint;
    if (s.orderSeq === null) {
      left = leftOf(s);
    } else {
      const seen = bySeq.get(s.orderSeq);
      left = seen && isLive(seen, observedSlot) ? seen.remainingLots : 0n;
    }
    if (s.side === 'buy') buy += left;
    else sell += left;
  }
  return { buy, sell };
}

// ---------------------------------------------------------------------------------------------- decision

export function decideGrid(input: GridEngineInput, ledger: GridLedger, obs: GridObservation, controls: GridControls): GridDecision {
  const { plan, market } = input;
  const l: Mut = { ...ledger, slots: [...ledger.slots], deferredRearms: [...ledger.deferredRearms] };
  const waiting: SelfClearingHold[] = [];
  const done = (action: GridAction | null): GridDecision => {
    if (action) {
      l.inFlight = { actionId: action.actionId, kind: action.kind };
      l.actionSeq += 1;
    }
    return { ledger: l, action, phase: l.phase, heldReason: l.heldReason, waiting };
  };
  if (l.phase === 'stopped' || l.phase === 'stopped_out') return done(null);

  // ---- 1. the last attempt's outcome.
  // The contract (io.ts): the outcome is for inFlight.actionId, or 'none'. 'none' while in flight means the executor
  // has no record: placements stay `placing` unbound and resolve from the book or latch after the grace; cancels go
  // back to resting. An outcome for ANOTHER action breaks the contract: same handling plus a latched
  // reconcile_unresolved, so stops (allowed in every hold) are never blocked (audit 3).
  const attemptOpen = obs.attempt.kind === 'open';
  if (attemptOpen) waiting.push('attempt_open');
  let contractBreach = false;
  if (l.inFlight && !attemptOpen) {
    const a = obs.attempt;
    const own = (a.kind === 'confirmed' || a.kind === 'failed') && a.actionId === l.inFlight.actionId;
    const ok = own && a.kind === 'confirmed';
    const failed = own && a.kind === 'failed';
    if (!own && a.kind !== 'none') contractBreach = true; // latched after the controls (re-check NEW-1)
    const id = l.inFlight.actionId;
    const placed = ok && a.kind === 'confirmed' ? a.placed ?? [] : [];
    l.slots = l.slots.map((s): SlotState => {
      if (s.s === 'placing' && s.actionId === id) {
        if (failed) return { s: 'pending', side: s.side, levelLots: s.levelLots, levelFilled: s.levelFilled, backoffUntilMs: obs.nowMs + PLACE_BACKOFF_MS };
        const hit = placed.find((p) => p.clientOrderId === s.clientOrderId);
        return hit ? { ...s, orderSeq: hit.orderSeq } : s; // else identity from the book (N3), or latch after the grace
      }
      if (s.s === 'cancelling' && s.actionId === id) {
        if (!ok) return { s: 'resting', side: s.side, levelLots: s.levelLots, levelFilled: s.levelFilled, orderSeq: s.orderSeq, expiresAtSlot: s.expiresAtSlot, missingTicks: 0 };
        return { ...s, confirmed: true };
      }
      return s;
    });
    if (l.inFlight.kind === 'place_stop') l.stopFailCount = ok ? 0 : l.stopFailCount + 1;
    if (l.inFlight.kind === 'grid_stop') l.lastGridStopConfirmed = ok;
    l.inFlight = null;
  }

  // ---- 2. controls, before any evaluation, so a condition still present re-latches in this same tick (audit 4)
  if (controls.request === 'stop') startStopping(l, 'user_stop');
  else if (controls.request === 'pause' && l.phase === 'running') l.phase = 'paused';
  else if (controls.request === 'resume' && l.phase === 'paused') l.phase = 'running';
  else if (controls.request === 'clear_hold' && l.phase === 'held') {
    l.phase = 'running';
    l.heldReason = null;
    l.stopFailCount = 0;
  }
  if (contractBreach) latch(l, 'reconcile_unresolved');

  const position = obs.positions.find((p) => p.symbol === market)?.lots ?? 0n;
  const liveOrders = obs.orders.filter((o) => isLive(o, obs.observedSlot));
  const marketOrders = obs.orders.filter((o) => o.symbol === market);
  const liveMarketOrders = liveOrders.filter((o) => o.symbol === market);
  const bySeq = new Map<bigint, ObservedOrder>(marketOrders.map((o) => [o.orderSeq, o]));

  // ---- 3. fills (E3, E5, E7); the owner's fills before the deploy are ignored (audit 5)
  const seen = new Set(l.seenFillIds);
  for (const f of obs.fills) {
    if (seen.has(f.fillId)) continue;
    seen.add(f.fillId);
    l.seenFillIds = [...l.seenFillIds, f.fillId];
    if (f.slot <= l.startSlot) continue;
    if (f.symbol !== market) {
      latch(l, 'foreign_fill');
      continue;
    }
    if (f.side === 'buy') l.filledBuyLots += f.lots;
    else l.filledSellLots += f.lots;
    if (f.tradeType === 'liquidation' || f.tradeType === 'adl' || f.tradeType === 'other') {
      startStopping(l, 'venue_event');
      continue;
    }
    if (f.tradeType === 'stop') {
      startStopping(l, 'range_stop'); // the backstop fired (N9a)
      continue;
    }
    if (f.orderSeq === null) {
      latch(l, 'foreign_fill');
      continue;
    }
    let k = l.slots.findIndex((s) => isOrderSlot(s) && s.orderSeq === f.orderSeq);
    if (k < 0) {
      const cands = l.slots.flatMap((s, i) => (s.s === 'placing' && s.orderSeq === null && s.side === f.side && plan.slots[i]!.priceTicks === f.priceTicks ? [i] : []));
      if (cands.length === 1) {
        k = cands[0]!;
        l.slots[k] = { ...(l.slots[k] as Extract<SlotState, { s: 'placing' }>), orderSeq: f.orderSeq };
      }
    }
    if (k < 0) {
      latch(l, 'foreign_fill');
      continue;
    }
    const s = l.slots[k] as OrderSlot;
    const levelFilled = s.levelFilled + f.lots;
    if (s.side !== f.side || levelFilled > s.levelLots) {
      latch(l, 'slot_invariant');
      continue;
    }
    if (levelFilled === s.levelLots) {
      l.slots[k] = { s: 'idle' };
      if (!rearm(l, plan, s.side === 'buy' ? k + 1 : k - 1, s.side === 'buy' ? 'sell' : 'buy')) latch(l, 'slot_invariant');
    } else if (s.s === 'placing') {
      l.slots[k] = { s: 'resting', side: s.side, levelLots: s.levelLots, levelFilled, orderSeq: f.orderSeq, expiresAtSlot: s.expiresAtSlot, missingTicks: 0 };
    } else {
      l.slots[k] = { ...s, levelFilled };
    }
  }
  l.seenFillIds = l.seenFillIds.slice(-SEEN_FILLS_MAX);
  if (obs.fillCursor !== null) l.fillCursor = obs.fillCursor;

  // ---- 4. history caught up? (E8)
  const ledgerNet = l.filledBuyLots - l.filledSellLots;
  const newest = [...obs.fills].reverse().find((f) => f.slot > l.startSlot) ?? null;
  let caughtUp: boolean;
  if (!obs.historyComplete) caughtUp = false;
  else if (newest && newest.symbol === market) caughtUp = newest.baseLotsAfter === position;
  else caughtUp = ledgerNet === position;
  if (caughtUp) {
    if (ledgerNet !== position) latch(l, 'position_mismatch');
    l.lagSinceMs = null;
  } else {
    waiting.push('fills_lagging');
    if (l.lagSinceMs === null) l.lagSinceMs = obs.nowMs;
    if (obs.nowMs - l.lagSinceMs > POSITION_MISMATCH_LATCH_MS && ledgerNet !== position) latch(l, 'position_mismatch');
  }
  const lagCancel = !caughtUp && l.lagSinceMs !== null && obs.nowMs - l.lagSinceMs > FILL_LAG_MAX_MS;

  // ---- 5. the book: identities (N3), missing orders, expiry (N6), cancels (N2, audit 9)
  const settledNow = !attemptOpen && l.inFlight === null;
  const claimed = new Set<bigint>();
  for (const s of l.slots) if (isOrderSlot(s) && s.orderSeq !== null) claimed.add(s.orderSeq);
  const statusBySeq = new Map(obs.orderStatuses.map((st) => [st.orderSeq, st]));
  l.slots = l.slots.map((s, k): SlotState => {
    const price = plan.slots[k]!.priceTicks;
    if (s.s === 'placing') {
      if (!settledNow) return s;
      let seq = s.orderSeq;
      // past its expiry, with history caught up, an unbound placement can no longer rest or fill (re-check 2)
      if (seq === null && obs.observedSlot > s.expiresAtSlot && caughtUp) return pending(s.side, leftOf(s));
      if (seq === null) {
        const hits = liveMarketOrders.filter((o) => !claimed.has(o.orderSeq) && o.side === s.side && o.priceTicks === price && o.remainingLots <= leftOf(s));
        if (hits.length !== 1) {
          const unboundTicks = s.unboundTicks + 1;
          if (unboundTicks >= RECONCILE_GRACE_TICKS) latch(l, 'reconcile_unresolved'); // audit 2: never silent
          return { ...s, unboundTicks };
        }
        seq = hits[0]!.orderSeq;
        claimed.add(seq);
      }
      const o = bySeq.get(seq);
      return { s: 'resting', side: s.side, levelLots: s.levelLots, levelFilled: s.levelFilled, orderSeq: seq, expiresAtSlot: o?.lastValidSlot ?? s.expiresAtSlot, missingTicks: o ? 0 : 1 };
    }
    if (s.s === 'resting') {
      const o = bySeq.get(s.orderSeq);
      const expiresAtSlot = o?.lastValidSlot ?? s.expiresAtSlot; // the book's expiry wins (audit 7)
      if (o && obs.observedSlot <= expiresAtSlot) return { ...s, expiresAtSlot, missingTicks: 0 };
      if (!caughtUp) return { ...s, expiresAtSlot }; // fills up to now must be reconciled first
      if (obs.observedSlot > expiresAtSlot) return pending(s.side, leftOf(s));
      const missingTicks = s.missingTicks + 1;
      if (missingTicks < RECONCILE_GRACE_TICKS) return { ...s, missingTicks };
      const st = statusBySeq.get(s.orderSeq);
      if (st && (st.status === 'cancelled' || st.status === 'expired')) return pending(s.side, leftOf(s));
      if (missingTicks >= 2 * RECONCILE_GRACE_TICKS) latch(l, 'reconcile_unresolved');
      return { ...s, missingTicks };
    }
    if (s.s === 'cancelling') {
      if (!s.confirmed) return s;
      const o = bySeq.get(s.orderSeq);
      if (o && isLive(o, obs.observedSlot)) {
        // a confirmed cancel whose order is still live: after the grace it is cancelled again (audit 9)
        const cancelTicks = s.cancelTicks + 1;
        if (cancelTicks >= RECONCILE_GRACE_TICKS) return { s: 'resting', side: s.side, levelLots: s.levelLots, levelFilled: s.levelFilled, orderSeq: s.orderSeq, expiresAtSlot: s.expiresAtSlot, missingTicks: 0 };
        return { ...s, cancelTicks };
      }
      if (!caughtUp) return s;
      return pending(s.side, leftOf(s));
    }
    return s;
  });
  const still: { target: number; side: SlotSide }[] = [];
  for (const d of l.deferredRearms) {
    const t = l.slots[d.target]!;
    if (t.s === 'placing' || t.s === 'cancelling') still.push(d);
    else if (t.s === 'resting') latch(l, 'slot_invariant');
    else if (t.s === 'idle' || (t.s === 'pending' && t.side !== d.side)) l.slots[d.target] = pending(d.side, plan.lotsPerLevel);
  }
  l.deferredRearms = still;

  // ---- 6. evaluations
  // E2 chain safety (live orders only: expired carcasses are not orders, audit 8)
  if (obs.positions.some((p) => p.symbol !== market && p.lots !== 0n)) latch(l, 'foreign_positions');
  if (liveOrders.some((o) => o.symbol !== market)) latch(l, 'foreign_orders');
  const known = new Set<bigint>();
  for (const s of l.slots) if (isOrderSlot(s) && s.orderSeq !== null) known.add(s.orderSeq);
  // while a placement is unsettled or unbound within its grace, its order may be on the book under no known id
  const unsettled = !settledNow || l.slots.some((s) => s.s === 'placing' && s.orderSeq === null && s.unboundTicks < RECONCILE_GRACE_TICKS);
  const foreignHere = liveMarketOrders.filter((o) => !known.has(o.orderSeq));
  if (foreignHere.length > 0 && !unsettled) latch(l, 'foreign_orders');
  const open = openLots(l.slots, bySeq, obs.observedSlot);
  if (position + open.buy > plan.maxLongLots || -position + open.sell > plan.maxShortLots) latch(l, 'exposure_breach');

  // E4 range stop on a fresh mark; the oracle deviation does not suppress it
  const markFresh = obs.mark !== null && obs.nowMs - obs.mark.asOfMs <= MAX_MARK_AGE_MS;
  if (markFresh && obs.mark && (obs.mark.markTicks <= plan.stopLowerTicks || obs.mark.markTicks >= plan.stopUpperTicks)) startStopping(l, 'range_stop');

  // E6 equity stop, from one chain read (the agent's equity as defined in io.ts)
  const equityFloor = input.amountMicro - (plan.worstLossMicro * EQUITY_STOP_NUM) / EQUITY_STOP_DEN;
  if (obs.agentEquityMicro !== null && obs.agentEquityMicro <= equityFloor) startStopping(l, 'equity_stop');

  // E9 prices usable for placement
  let pricesOk = false;
  if (markFresh && obs.mark && obs.mark.oracleTicks > 0n) {
    pricesOk = (absBig(obs.mark.markTicks - obs.mark.oracleTicks) * 10_000n) / obs.mark.oracleTicks <= MAX_ORACLE_DEVIATION_BPS;
    if (!pricesOk) waiting.push('price_unusable');
  } else {
    waiting.push('stale_price');
  }
  l.badPriceTicks = pricesOk ? 0 : l.badPriceTicks + 1;
  const priceCancel = l.badPriceTicks >= STALE_CANCEL_TICKS;

  // ---- 7. one action, by priority
  if (!settledNow) return done(null);
  const id = (kind: GridAction['kind']) => `${kind}-${l.actionSeq + 1}`;
  const stopsHere = obs.stops.filter((s) => s.symbol === market);
  const want = requiredStop(plan, position);
  const hasWanted = want !== null && stopsHere.some((s) => s.side === want.side && s.triggerTicks === want.triggerTicks);

  // 7a. stopping: grid_stop (cancel all + reduce-only close in one transaction), then cancel the stops.
  // A stop is re-placed for a remainder at most once between two grid_stops, only after a confirmed grid_stop,
  // and only while a fresh mark has not reached the trigger; the close is never blocked by it (audit 1).
  if (l.phase === 'stopping') {
    if (position !== 0n || liveMarketOrders.length > 0) {
      const markBeforeTrigger =
        want !== null && markFresh && obs.mark !== null && (want.side === 'sell' ? obs.mark.markTicks > want.triggerTicks : obs.mark.markTicks < want.triggerTicks);
      if (position !== 0n && want && !hasWanted && l.lastGridStopConfirmed && !l.stopTriedSinceGridStop && markBeforeTrigger) {
        l.stopTriedSinceGridStop = true;
        return done({ kind: 'place_stop', actionId: id('place_stop'), ...want });
      }
      l.stopTriedSinceGridStop = false;
      l.lastGridStopConfirmed = false;
      l.slots = l.slots.map((): SlotState => ({ s: 'idle' }));
      l.deferredRearms = [];
      return done({ kind: 'grid_stop', actionId: id('grid_stop') });
    }
    if (stopsHere.length > 0) return done({ kind: 'cancel_stops', actionId: id('cancel_stops') });
    // terminal: a venue event (liquidation, ADL) also ends the agent; the user deploys again after review
    l.phase = l.stopReason === 'user_stop' ? 'stopped' : 'stopped_out';
    return done(null);
  }

  // 7b. backstop stop, in every other phase (held and paused included), before any placement
  if (position === 0n ? stopsHere.length > 0 : !hasWanted && stopsHere.length > 0) {
    return done({ kind: 'cancel_stops', actionId: id('cancel_stops') });
  }
  if (want && !hasWanted) {
    if (l.stopFailCount < STOP_FAIL_LIMIT) return done({ kind: 'place_stop', actionId: id('place_stop'), ...want });
    latch(l, 'stop_unplaceable');
  }

  // 7c. cancel resting grid orders: paused, kill switch, any latched hold, long fill lag, bad prices.
  // With a foreign order in the market, only the grid's own orders are cancelled (by id): the owner's stay.
  if (l.phase === 'paused' || l.phase === 'held' || controls.killSwitch || lagCancel || priceCancel) {
    const resting = l.slots.flatMap((s, k) => (s.s === 'resting' ? [k] : []));
    if (resting.length === 0) return done(null);
    const byId = foreignHere.length > 0;
    const chosen = byId ? resting.slice(0, ORDERS_PER_TX) : resting;
    const actionId = id(byId ? 'cancel_by_id' : 'cancel_orders');
    const orders = chosen.map((k) => {
      const r = l.slots[k] as Extract<SlotState, { s: 'resting' }>;
      l.slots[k] = { s: 'cancelling', side: r.side, levelLots: r.levelLots, levelFilled: r.levelFilled, orderSeq: r.orderSeq, actionId, confirmed: false, expiresAtSlot: r.expiresAtSlot, cancelTicks: 0 };
      return { orderSeq: r.orderSeq, side: r.side, priceTicks: plan.slots[k]!.priceTicks };
    });
    return done(byId ? { kind: 'cancel_by_id', actionId, orders } : { kind: 'cancel_orders', actionId });
  }
  if (l.phase !== 'running') return done(null);

  // 7d. two-phase refresh (N2): cancel orders near expiry by id; their remainders are placed later
  // only live orders: an expired one waits for the expiry transition (step 5), cancelling it would be pointless
  const expiring = l.slots
    .flatMap((s, k) => (s.s === 'resting' && obs.observedSlot <= s.expiresAtSlot && s.expiresAtSlot - obs.observedSlot <= REFRESH_BEFORE_SLOTS ? [k] : []))
    .slice(0, ORDERS_PER_TX);
  if (expiring.length > 0) {
    const actionId = id('cancel_by_id');
    const orders = expiring.map((k) => {
      const r = l.slots[k] as Extract<SlotState, { s: 'resting' }>;
      l.slots[k] = { s: 'cancelling', side: r.side, levelLots: r.levelLots, levelFilled: r.levelFilled, orderSeq: r.orderSeq, actionId, confirmed: false, expiresAtSlot: r.expiresAtSlot, cancelTicks: 0 };
      return { orderSeq: r.orderSeq, side: r.side, priceTicks: plan.slots[k]!.priceTicks };
    });
    return done({ kind: 'cancel_by_id', actionId, orders });
  }

  // 7e. placement: history caught up, prices usable, a position (if any) with its stop
  if (!caughtUp || !pricesOk || !obs.mark || (position !== 0n && !hasWanted)) return done(null);
  if (!l.started) {
    // N8: no silent re-plan. The approved lines and sides stand; a moved mark or failing caps: the user re-checks.
    const k = nearestLine(plan, obs.mark.markTicks);
    if (k !== plan.emptySlot || obs.mark.markTicks <= plan.lowerTicks || obs.mark.markTicks >= plan.upperTicks || !controls.capsOk) {
      latch(l, 'needs_review');
      return done(null);
    }
  }
  const batch = placementBatch(l, plan, obs, position, open);
  if (batch === 'full') {
    waiting.push('exposure_full');
    return done(null);
  }
  if (!batch) return done(null);
  const actionId = id('place');
  const lastValidSlot = obs.observedSlot + ORDER_TTL_SLOTS;
  const orders: PlaceOrder[] = batch.map((k) => {
    const s = l.slots[k] as Extract<SlotState, { s: 'pending' }>;
    const clientOrderId = l.nextClientOrderId;
    l.nextClientOrderId += 1n;
    l.slots[k] = { s: 'placing', side: s.side, levelLots: s.levelLots, levelFilled: s.levelFilled, clientOrderId, actionId, orderSeq: null, expiresAtSlot: lastValidSlot, unboundTicks: 0 };
    return { slot: k, side: s.side, priceTicks: plan.slots[k]!.priceTicks, lots: leftOf(s), clientOrderId, lastValidSlot };
  });
  l.started = true;
  return done({ kind: 'place', actionId, orders });
}

/**
 * The orders to place this tick (spec 5.3 action 5): eligible pending slots (backoff over, touch margin kept),
 * each keeping the exposure bound cumulatively; candidates that do not fit are skipped (audit 10). The first fitting
 * one goes alone when it is within two steps of the mark (the most likely to cross); otherwise a batch of its side.
 * 'full' when eligible slots exist but none fits the bound.
 */
function placementBatch(l: Mut, plan: GridPlan, obs: GridObservation, position: bigint, open: { buy: bigint; sell: bigint }): number[] | 'full' | null {
  const mark = obs.mark!.markTicks;
  const bid = obs.bestBidTicks ?? mark;
  const ask = obs.bestAskTicks ?? mark;
  const eligible = l.slots
    .flatMap((s, k) => {
      if (s.s !== 'pending' || s.backoffUntilMs > obs.nowMs) return [];
      const price = plan.slots[k]!.priceTicks;
      const m = touchMargin(price);
      const ok = s.side === 'buy' ? price + m <= ask : price >= bid + m;
      return ok ? [{ k, side: s.side, lots: leftOf(s), dist: absBig(price - mark) }] : [];
    })
    .sort((a, b) => (a.dist < b.dist ? -1 : a.dist > b.dist ? 1 : 0));
  if (eligible.length === 0) return null;
  let addBuy = 0n;
  let addSell = 0n;
  const fits = (c: { side: SlotSide; lots: bigint }, take: boolean): boolean => {
    const ok = c.side === 'buy' ? position + open.buy + addBuy + c.lots <= plan.maxLongLots : -position + open.sell + addSell + c.lots <= plan.maxShortLots;
    if (ok && take) {
      if (c.side === 'buy') addBuy += c.lots;
      else addSell += c.lots;
    }
    return ok;
  };
  const first = eligible.find((c) => fits(c, false));
  if (!first) return 'full';
  if (first.dist <= 2n * plan.stepTicks) {
    fits(first, true);
    return [first.k];
  }
  const batch: number[] = [];
  for (const c of eligible) {
    if (batch.length >= ORDERS_PER_TX) break;
    if (c.side === first.side && fits(c, true)) batch.push(c.k);
  }
  return batch.length > 0 ? batch : null;
}
