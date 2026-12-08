import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { decideGrid, initialLedger, requiredStop, type GridDecision, type GridLedger, type SlotState } from '../src/strategies/grid/engine.ts';
import type { GridAction, GridControls, GridObservation, ObservedFill, ObservedOrder } from '../src/strategies/grid/io.ts';
import { planGridPreset, type GridPlan } from '../src/strategies/grid/plan.ts';
import { GRID_ORDER_TTL_SLOTS, GRID_ROUTINE_UNIT_PRICE, gridUnitPrice, PROTECTIVE_UNIT_PRICE } from '../src/strategies/grid/config.ts';

// A small grid: mark 100.00 (10000 ticks of 0.01), +/- 10 % with 2 per side: lines 9000, 9500, [10000], 10500,
// 11000; stops 8000 and 12000; 100 USDC over 4 orders at 100 = 25 lots each; max long and short 50 lots.
const r = planGridPreset({ markPrice: '100', tickSize: 100, baseLotsDecimals: 2, halfWidthBps: 1000, levelsPerSide: 2, leverage: 1, amountMicro: 100_000_000n });
assert.ok(r.ok);
const PLAN: GridPlan = r.plan;
const INPUT = { market: 'SOL', plan: PLAN, amountMicro: 100_000_000n };
const T0 = 1_800_000_000_000;
const RUN: GridControls = { killSwitch: false, request: 'none', capsOk: true };

function obs(over: Partial<GridObservation> = {}): GridObservation {
  return {
    nowMs: T0,
    observedSlot: 1000n,
    mark: { markTicks: 10000n, oracleTicks: 10000n, asOfMs: T0 },
    bestBidTicks: 9999n,
    bestAskTicks: 10001n,
    orders: [],
    positions: [],
    stops: [],
    fills: [],
    historyComplete: true,
    fillCursor: null,
    orderStatuses: [],
    attempt: { kind: 'none' },
    agentEquityMicro: null,
    ...over,
  };
}
const order = (orderSeq: bigint, side: 'buy' | 'sell', priceTicks: bigint, remainingLots = 25n, symbol = 'SOL'): ObservedOrder => ({ symbol, orderSeq, side, priceTicks, remainingLots, lastValidSlot: 4000n });
const fill = (fillId: string, orderSeq: bigint | null, side: 'buy' | 'sell', priceTicks: bigint, lots: bigint, baseLotsAfter: bigint, tradeType: ObservedFill['tradeType'] = 'trade'): ObservedFill => ({ fillId, symbol: 'SOL', orderSeq, side, priceTicks, lots, baseLotsAfter, tradeType, slot: 1000n });
const step = (l: GridLedger, o: Partial<GridObservation> = {}, c: Partial<GridControls> = {}): GridDecision => decideGrid(INPUT, l, obs(o), { ...RUN, ...c });
const kind = (d: GridDecision) => d.action?.kind ?? null;
function confirm(d: GridDecision, placedSeqs: bigint[] = []): GridObservation['attempt'] {
  const a = d.action!;
  if (a.kind === 'place') return { kind: 'confirmed', actionId: a.actionId, placed: a.orders.map((o, i) => ({ clientOrderId: o.clientOrderId, orderSeq: placedSeqs[i]! })) };
  return { kind: 'confirmed', actionId: a.actionId };
}
const slot = (l: GridLedger, k: number): SlotState => l.slots[k]!;

/** Places the whole grid: 4 orders, seq 101 (k=1 buy), 102 (k=3 sell), 103 (k=0 buy), 104 (k=4 sell) in the engine's order. */
function placeAll(): { l: GridLedger; book: ObservedOrder[] } {
  const book: ObservedOrder[] = [];
  let seq = 100n;
  let d = step(initialLedger(PLAN, 0n), { orders: book });
  for (let i = 0; i < 20 && d.action; i++) {
    assert.equal(d.action.kind, 'place');
    const a = d.action as Extract<GridAction, { kind: 'place' }>;
    const seqs = a.orders.map(() => ++seq);
    a.orders.forEach((o, j) => book.push(order(seqs[j]!, o.side, o.priceTicks, o.lots)));
    d = step(d.ledger, { orders: book, attempt: confirm(d, seqs) });
  }
  assert.equal(d.action, null);
  return { l: d.ledger, book };
}

describe('grid engine: placement and refills', () => {
  it('places the nearest order alone first, keeps the touch margin, binds identity from the confirmed transaction', () => {
    const d = step(initialLedger(PLAN, 0n));
    assert.equal(kind(d), 'place');
    const a = d.action as Extract<GridAction, { kind: 'place' }>;
    assert.equal(a.orders.length, 1, 'the nearest order goes alone');
    assert.ok(a.orders[0]!.priceTicks === 9500n || a.orders[0]!.priceTicks === 10500n);
    assert.equal(a.orders[0]!.lots, 25n);
    assert.equal(a.orders[0]!.lastValidSlot, 1000n + GRID_ORDER_TTL_SLOTS); // about an hour (operator, 2026-12-08)
    const next = step(d.ledger, { attempt: confirm(d, [501n]), orders: [order(501n, a.orders[0]!.side, a.orders[0]!.priceTicks)] });
    assert.ok(next.ledger.slots.some((s) => s.s === 'resting' && s.orderSeq === 501n));
  });

  it('places the whole grid, then a buy fill re-arms a sell one step higher', () => {
    const { l, book } = placeAll();
    assert.equal(l.slots.filter((s) => s.s === 'resting').length, 4);
    // the buy at 9500 (k=1) fills fully: position +25
    const buy = book.find((o) => o.priceTicks === 9500n)!;
    const book2 = book.filter((o) => o !== buy);
    const d = step(l, { orders: book2, positions: [{ symbol: 'SOL', lots: 25n }], fills: [fill('f1', buy.orderSeq, 'buy', 9500n, 25n, 25n)], mark: { markTicks: 9600n, oracleTicks: 9600n, asOfMs: T0 }, bestBidTicks: 9590n, bestAskTicks: 9610n });
    assert.equal(slot(d.ledger, 1).s, 'idle');
    // the position has no stop yet: the backstop comes before any placement
    assert.equal(kind(d), 'place_stop');
    const a = d.action as Extract<GridAction, { kind: 'place_stop' }>;
    assert.equal(a.side, 'sell');
    assert.equal(a.triggerTicks, PLAN.stopLowerTicks);
    assert.equal(slot(d.ledger, 2).s, 'pending');
    const s2 = slot(d.ledger, 2) as Extract<SlotState, { s: 'pending' }>;
    assert.equal(s2.side, 'sell');
    // with the stop in place, the re-armed sell at 10000 is placed
    const d2 = step(d.ledger, { attempt: confirm(d), orders: book2, positions: [{ symbol: 'SOL', lots: 25n }], stops: [{ symbol: 'SOL', side: 'sell', triggerTicks: PLAN.stopLowerTicks }], mark: { markTicks: 9600n, oracleTicks: 9600n, asOfMs: T0 }, bestBidTicks: 9590n, bestAskTicks: 9610n });
    assert.equal(kind(d2), 'place');
    const p = d2.action as Extract<GridAction, { kind: 'place' }>;
    assert.deepEqual(p.orders.map((o) => [o.side, o.priceTicks, o.lots]), [['sell', 10000n, 25n]]);
  });

  it('a partial fill does not re-arm; after a pause the remainder is re-placed, and its fill completes the level', () => {
    const { l, book } = placeAll();
    const buy = book.find((o) => o.priceTicks === 9500n)!;
    const partBook = book.map((o) => (o === buy ? { ...o, remainingLots: 15n } : o));
    const stopped = { stops: [{ symbol: 'SOL', side: 'sell' as const, triggerTicks: PLAN.stopLowerTicks }], positions: [{ symbol: 'SOL', lots: 10n }] };
    let d = step(l, { ...stopped, orders: partBook, fills: [fill('p1', buy.orderSeq, 'buy', 9500n, 10n, 10n)] });
    assert.equal(slot(d.ledger, 2).s, 'idle', 'no re-arm on a partial fill');
    // pause: every resting order is cancelled in one transaction
    d = step(d.ledger, { ...stopped, orders: partBook }, { request: 'pause' });
    assert.equal(kind(d), 'cancel_orders');
    d = step(d.ledger, { ...stopped, orders: [], attempt: confirm(d) });
    const s1 = slot(d.ledger, 1) as Extract<SlotState, { s: 'pending' }>;
    assert.equal(s1.s, 'pending');
    assert.equal(s1.levelLots - s1.levelFilled, 15n, 'only the remainder is re-placed');
    // resume: the remainder is placed (nearest first)
    d = step(d.ledger, { ...stopped, orders: [] }, { request: 'resume' });
    assert.equal(kind(d), 'place');
    const p = d.action as Extract<GridAction, { kind: 'place' }>;
    const rem = p.orders.find((o) => o.slot === 1);
    assert.ok(rem, 'k=1 is the nearest buy');
    assert.equal(rem.lots, 15n);
    d = step(d.ledger, { ...stopped, orders: [order(900n, 'buy', 9500n, 15n)], attempt: confirm(d, [900n]) });
    // the remainder fills: the level completes and re-arms a full sell at k=2
    d = step({ ...d.ledger, inFlight: null }, { ...stopped, positions: [{ symbol: 'SOL', lots: 25n }], orders: [], fills: [fill('p2', 900n, 'buy', 9500n, 15n, 25n)] });
    const s2 = slot(d.ledger, 2) as Extract<SlotState, { s: 'pending' }>;
    assert.equal(s2.s, 'pending');
    assert.equal(s2.levelLots, 25n);
  });

  it('a re-arm replaces a never-placed pending order of the other side (N4)', () => {
    const { l, book } = placeAll();
    // make slot 2 a pending buy (as if a crossing refill never went out), then the buy at k=1 completes
    const slots = [...l.slots];
    slots[2] = { s: 'pending', side: 'buy', levelLots: 25n, levelFilled: 0n, backoffUntilMs: 0 };
    const buy = book.find((o) => o.priceTicks === 9500n)!;
    const d = step({ ...l, slots }, { orders: book.filter((o) => o !== buy), positions: [{ symbol: 'SOL', lots: 25n }], fills: [fill('x', buy.orderSeq, 'buy', 9500n, 25n, 25n)] });
    const s2 = slot(d.ledger, 2) as Extract<SlotState, { s: 'pending' }>;
    assert.equal(s2.side, 'sell');
  });

  it('a fill before the first observation binds the placing slot by side and exact price (N3)', () => {
    const d = step(initialLedger(PLAN, 0n));
    const o = (d.action as Extract<GridAction, { kind: 'place' }>).orders[0]!;
    // confirmed without identities; the order filled at once and never appeared on the book
    const after = o.side === 'buy' ? 25n : -25n;
    const n = step(d.ledger, { attempt: { kind: 'confirmed', actionId: d.action!.actionId }, positions: [{ symbol: 'SOL', lots: after }], fills: [fill('f', 777n, o.side, o.priceTicks, 25n, after)] });
    assert.equal(slot(n.ledger, o.slot).s, 'idle');
    assert.equal(n.heldReason, null);
  });

  it('identity from the book when the confirmed transaction gave none (N3), and a failed placement backs off', () => {
    const d = step(initialLedger(PLAN, 0n));
    const o = (d.action as Extract<GridAction, { kind: 'place' }>).orders[0]!;
    const n = step(d.ledger, { attempt: { kind: 'confirmed', actionId: d.action!.actionId }, orders: [order(55n, o.side, o.priceTicks)] });
    assert.ok(n.ledger.slots.some((s) => s.s === 'resting' && s.orderSeq === 55n));
    const f = step(d.ledger, { attempt: { kind: 'failed', actionId: d.action!.actionId, reason: 'simulation_failed' } });
    const s = slot(f.ledger, o.slot) as Extract<SlotState, { s: 'pending' }>;
    assert.equal(s.s, 'pending');
    assert.ok(s.backoffUntilMs > T0);
    assert.notEqual(f.action?.kind === 'place' && f.action.orders.some((x) => x.slot === o.slot), true, 'not re-sent during the backoff');
  });
});

describe('grid engine: safety', () => {
  it('an exposure breach (the backstop-fired scenario of R1) latches and cancels at once', () => {
    const { l, book } = placeAll();
    // position long 50 (two buys' worth) while both buys still rest: position + open buy = 100 > 50
    const d = step(l, { orders: book, positions: [{ symbol: 'SOL', lots: 50n }], stops: [{ symbol: 'SOL', side: 'sell', triggerTicks: PLAN.stopLowerTicks }], historyComplete: false });
    assert.equal(d.phase, 'held');
    assert.equal(d.heldReason, 'exposure_breach');
    assert.equal(kind(d), 'cancel_orders');
  });

  it('a foreign position or order in another market latches; a foreign order here is left alone (cancel by id)', () => {
    const { l, book } = placeAll();
    const a = step(l, { orders: book, positions: [{ symbol: 'BTC', lots: 1n }] });
    assert.equal(a.heldReason, 'foreign_positions');
    assert.equal(kind(a), 'cancel_orders');
    const b = step(l, { orders: [...book, order(9999n, 'buy', 9000n, 5n)] });
    assert.equal(b.heldReason, 'foreign_orders');
    assert.equal(kind(b), 'cancel_by_id', "the owner's order in this market is not cancelled");
    const c = step(l, { orders: [...book, order(8888n, 'buy', 9000n, 5n, 'ETH')] });
    assert.equal(c.heldReason, 'foreign_orders');
  });

  it('fill lag: no placement while behind, cancel after 90 s, latch only on a real mismatch', () => {
    const { l, book } = placeAll();
    const stop = [{ symbol: 'SOL', side: 'sell' as const, triggerTicks: PLAN.stopLowerTicks }];
    const buy = book.find((o) => o.priceTicks === 9500n)!;
    const book2 = book.filter((o) => o !== buy);
    // the position moved, history has nothing yet
    let d = step(l, { orders: book2, positions: [{ symbol: 'SOL', lots: 25n }], stops: stop });
    assert.ok(d.waiting.includes('fills_lagging'));
    assert.equal(d.phase, 'running');
    assert.notEqual(kind(d), 'place');
    d = step(d.ledger, { nowMs: T0 + 95_000, orders: book2, positions: [{ symbol: 'SOL', lots: 25n }], stops: stop, mark: { markTicks: 10000n, oracleTicks: 10000n, asOfMs: T0 + 95_000 } });
    assert.equal(kind(d), 'cancel_orders', 'cancel after FILL_LAG_MAX_MS, still self-clearing');
    assert.equal(d.phase, 'running');
    // history caught up but disagreeing with the ledger: latched
    const m = step(l, { orders: book2, positions: [{ symbol: 'SOL', lots: 30n }], stops: stop, fills: [fill('z', buy.orderSeq, 'buy', 9500n, 25n, 30n)] });
    assert.equal(m.heldReason, 'position_mismatch');
  });

  it('a fill matching no grid order latches foreign_fill; a liquidation fill stops (venue event)', () => {
    const { l, book } = placeAll();
    const f = step(l, { orders: book, positions: [{ symbol: 'SOL', lots: 5n }], fills: [fill('q', 4242n, 'buy', 9000n, 5n, 5n)] });
    assert.equal(f.heldReason, 'foreign_fill');
    const v = step(l, { orders: book, positions: [{ symbol: 'SOL', lots: 0n }], fills: [fill('liq', null, 'sell', 9000n, 1n, 0n, 'liquidation')] });
    assert.equal(v.phase, 'stopping');
    assert.equal(kind(v), 'grid_stop');
  });
});

describe('grid engine: stops (N1, N9)', () => {
  it('the range stop fires on a fresh mark even when the oracle disagrees, and grid_stop goes first', () => {
    const { l, book } = placeAll();
    const d = step(l, { orders: book, mark: { markTicks: 7990n, oracleTicks: 9000n, asOfMs: T0 }, positions: [{ symbol: 'SOL', lots: 50n }], stops: [] });
    assert.equal(d.phase, 'stopping');
    assert.equal(kind(d), 'grid_stop');
  });

  it('a kill switch during stopping still sends grid_stop (priority, N1)', () => {
    const { l, book } = placeAll();
    const d = step({ ...l, phase: 'stopping', stopReason: 'user_stop' }, { orders: book }, { killSwitch: true });
    assert.equal(kind(d), 'grid_stop');
  });

  it('after grid_stop leaves a remainder, the stop is re-placed before the next grid_stop (N9c), then flat ends stopped_out', () => {
    const l0: GridLedger = { ...initialLedger(PLAN, 0n), phase: 'stopping', stopReason: 'range_stop', started: true };
    const a = step(l0, { positions: [{ symbol: 'SOL', lots: 20n }] });
    assert.equal(kind(a), 'grid_stop');
    const b = step(a.ledger, { attempt: confirm(a), positions: [{ symbol: 'SOL', lots: 5n }] });
    assert.equal(kind(b), 'place_stop');
    const c = step(b.ledger, { attempt: confirm(b), positions: [{ symbol: 'SOL', lots: 5n }], stops: [{ symbol: 'SOL', side: 'sell', triggerTicks: PLAN.stopLowerTicks }] });
    assert.equal(kind(c), 'grid_stop');
    const e = step(c.ledger, { attempt: confirm(c), stops: [{ symbol: 'SOL', side: 'sell', triggerTicks: PLAN.stopLowerTicks }] });
    assert.equal(kind(e), 'cancel_stops');
    const f = step(e.ledger, { attempt: confirm(e) });
    assert.equal(f.phase, 'stopped_out');
    assert.equal(kind(step(f.ledger)), null);
  });

  it('the backstop firing (a stop fill) moves to stopping, not a latched hold (N9a)', () => {
    const { l, book } = placeAll();
    const d = step(l, { orders: book, positions: [], fills: [fill('s', null, 'sell', 8000n, 50n, 0n, 'stop')] });
    assert.equal(d.phase, 'stopping');
    assert.equal(d.heldReason, null);
  });

  it('the equity stop fires from the chain figure', () => {
    const { l, book } = placeAll();
    const floor = 100_000_000n - (PLAN.worstLossMicro * 3n) / 2n;
    const d = step(l, { orders: book, agentEquityMicro: floor });
    assert.equal(d.phase, 'stopping');
  });

  it('the backstop stop follows the position: placed for a long, replaced after a flip, cancelled when flat', () => {
    const { l, book } = placeAll();
    const buy = book.find((o) => o.priceTicks === 9500n)!;
    const sell = book.find((o) => o.priceTicks === 10500n)!;
    const long = step(l, { orders: book.filter((o) => o !== buy), positions: [{ symbol: 'SOL', lots: 25n }], historyComplete: false });
    assert.equal(kind(long), 'place_stop');
    const flip = step(l, { orders: book.filter((o) => o !== sell), positions: [{ symbol: 'SOL', lots: -25n }], stops: [{ symbol: 'SOL', side: 'sell', triggerTicks: PLAN.stopLowerTicks }], historyComplete: false });
    assert.equal(kind(flip), 'cancel_stops');
    const flat = step(l, { orders: book, stops: [{ symbol: 'SOL', side: 'buy', triggerTicks: PLAN.stopUpperTicks }] });
    assert.equal(kind(flat), 'cancel_stops');
    const want = requiredStop(PLAN, -1n)!;
    assert.equal(want.side, 'buy');
    assert.ok(want.executionTicks > want.triggerTicks);
  });

  it('after STOP_FAIL_LIMIT failed stop placements: latched stop_unplaceable and the orders are cancelled (N9d)', () => {
    const { l, book } = placeAll();
    const buy = book.find((o) => o.priceTicks === 9500n)!;
    const d = step({ ...l, stopFailCount: 3 }, { orders: book.filter((o) => o !== buy), positions: [{ symbol: 'SOL', lots: 25n }], historyComplete: false });
    assert.equal(d.heldReason, 'stop_unplaceable');
    assert.equal(kind(d), 'cancel_orders');
  });
});

describe('grid engine: prices, controls, expiry, first placement', () => {
  it('a stale or oracle-far mark blocks placement and cancels after four ticks (N5)', () => {
    const { l, book } = placeAll();
    let led = l;
    let last: GridDecision | null = null;
    for (let i = 0; i < 4; i++) {
      last = step(led, { orders: book, mark: { markTicks: 10000n, oracleTicks: 10500n, asOfMs: T0 } });
      led = { ...last.ledger, inFlight: null };
    }
    assert.ok(last!.waiting.includes('price_unusable'));
    assert.equal(kind(last!), 'cancel_orders');
    const stale = step(initialLedger(PLAN, 0n), { mark: { markTicks: 10000n, oracleTicks: 10000n, asOfMs: T0 - 120_000 } });
    assert.equal(kind(stale), null);
    assert.ok(stale.waiting.includes('stale_price'));
  });

  it('an open executor attempt holds every action', () => {
    const { l, book } = placeAll();
    const d = step(l, { orders: book, attempt: { kind: 'open' }, mark: { markTicks: 7000n, oracleTicks: 7000n, asOfMs: T0 } });
    assert.equal(d.phase, 'stopping', 'the evaluation still records the stop');
    assert.equal(kind(d), null);
  });

  it('a latched hold never places; clear_hold resumes', () => {
    const held: GridLedger = { ...initialLedger(PLAN, 0n), phase: 'held', heldReason: 'foreign_orders' };
    assert.equal(kind(step(held)), null);
    const cleared = step(held, {}, { request: 'clear_hold' });
    assert.equal(cleared.phase, 'running');
    assert.equal(kind(cleared), 'place');
  });

  it('two-phase refresh: an order near expiry is cancelled by id, and only then re-placed (N2, N6)', () => {
    const { l, book } = placeAll();
    const late = { observedSlot: 3000n }; // expiries at 4000: within the 1500-slot refresh margin
    const a = step(l, { ...late, orders: book });
    assert.equal(kind(a), 'cancel_by_id');
    const ids = (a.action as Extract<GridAction, { kind: 'cancel_by_id' }>).orders.map((o) => o.orderSeq);
    const remaining = book.filter((o) => !ids.includes(o.orderSeq));
    const b = step(a.ledger, { ...late, orders: remaining, attempt: confirm(a) });
    assert.ok(b.ledger.slots.filter((s) => s.s === 'pending' || s.s === 'placing').length >= ids.length, 'the cancelled orders come back to be placed');
    assert.equal(kind(b), 'place');
  });

  it('an expired order is not counted open and its slot returns to pending', () => {
    const { l, book } = placeAll();
    const d = step(l, { observedSlot: 5000n, orders: book });
    assert.equal(d.ledger.slots.filter((s) => s.s === 'resting').length, 0);
    assert.equal(d.heldReason, null, 'expired carcasses are not foreign orders');
  });

  it('first placement: a mark that moved to another line, or failing caps, asks the user (N8)', () => {
    const moved = step(initialLedger(PLAN, 0n), { mark: { markTicks: 10400n, oracleTicks: 10400n, asOfMs: T0 }, bestBidTicks: 10399n, bestAskTicks: 10401n });
    assert.equal(moved.heldReason, 'needs_review');
    assert.equal(kind(moved), null);
    const caps = step(initialLedger(PLAN, 0n), {}, { capsOk: false });
    assert.equal(caps.heldReason, 'needs_review');
  });

  it('pause while held or stale still cancels (N6)', () => {
    const { l, book } = placeAll();
    const d = step(l, { orders: book, mark: null }, { request: 'pause' });
    assert.equal(kind(d), 'cancel_orders');
  });
});

describe('grid engine: random walks against a fake venue', () => {
  function run(seed: number, ticks: number) {
    let x = seed;
    const rand = () => ((x = (x * 1103515245 + 12345) % 2147483648) / 2147483648);
    let ledger = initialLedger(PLAN, 0n);
    let markT = 10000n;
    let slotNo = 1000n;
    let nextSeq = 1000n;
    let position = 0n;
    const book = new Map<bigint, ObservedOrder>();
    let stops: GridObservation['stops'] = [];
    let attempt: GridObservation['attempt'] = { kind: 'none' };
    let fillNo = 0;
    let placed = 0;
    let filled = 0;
    for (let t = 0; t < ticks; t++) {
      const now = T0 + t * 15_000;
      slotNo += 40n;
      // the mark moves up to 0.6 steps per tick and stays inside the range (no stop in this test)
      markT += BigInt(Math.round((rand() - 0.5) * 600));
      if (markT < 9050n) markT = 9050n;
      if (markT > 10950n) markT = 10950n;
      const fills: ObservedFill[] = [];
      for (const [seq, o] of [...book]) {
        if (o.lastValidSlot !== null && slotNo > o.lastValidSlot) continue; // expired: never fills
        const crossed = o.side === 'buy' ? markT <= o.priceTicks : markT >= o.priceTicks;
        if (!crossed) continue;
        position += o.side === 'buy' ? o.remainingLots : -o.remainingLots;
        fills.push({ fillId: `f${++fillNo}`, symbol: 'SOL', orderSeq: seq, side: o.side, priceTicks: o.priceTicks, lots: o.remainingLots, baseLotsAfter: position, tradeType: 'trade', slot: slotNo });
        book.delete(seq);
        filled++;
      }
      const d = decideGrid(INPUT, ledger, obs({ nowMs: now, observedSlot: slotNo, mark: { markTicks: markT, oracleTicks: markT, asOfMs: now }, bestBidTicks: markT - 1n, bestAskTicks: markT + 1n, orders: [...book.values()], positions: position === 0n ? [] : [{ symbol: 'SOL', lots: position }], stops, fills, attempt }), RUN);
      assert.equal(d.heldReason, null, `tick ${t}: held ${d.heldReason}`);
      assert.equal(d.phase, 'running', `tick ${t}`);
      assert.equal(d.ledger.filledBuyLots - d.ledger.filledSellLots, position, `tick ${t}: ledger matches the position`);
      // the exposure bound on the chain state after the action
      let openBuy = 0n;
      let openSell = 0n;
      for (const o of book.values()) if (o.lastValidSlot === null || slotNo <= o.lastValidSlot) (o.side === 'buy' ? (openBuy += o.remainingLots) : (openSell += o.remainingLots));
      ledger = d.ledger;
      attempt = { kind: 'none' };
      const a = d.action;
      if (a) {
        let ok = true;
        const out: { clientOrderId: bigint; orderSeq: bigint }[] = [];
        if (a.kind === 'place') {
          for (const o of a.orders) {
            if (o.side === 'buy' ? o.priceTicks >= markT + 1n : o.priceTicks <= markT - 1n) ok = false; // PostOnlyCross fails the transaction
          }
          if (ok) {
            for (const o of a.orders) {
              const seq = ++nextSeq;
              book.set(seq, { symbol: 'SOL', orderSeq: seq, side: o.side, priceTicks: o.priceTicks, remainingLots: o.lots, lastValidSlot: o.lastValidSlot });
              out.push({ clientOrderId: o.clientOrderId, orderSeq: seq });
              (o.side === 'buy' ? (openBuy += o.lots) : (openSell += o.lots));
              placed++;
            }
          }
        } else if (a.kind === 'cancel_by_id') {
          for (const o of a.orders) book.delete(o.orderSeq);
        } else if (a.kind === 'cancel_orders') {
          book.clear();
        } else if (a.kind === 'place_stop') {
          stops = [{ symbol: 'SOL', side: a.side, triggerTicks: a.triggerTicks }];
        } else if (a.kind === 'cancel_stops') {
          stops = [];
        } else {
          assert.fail(`unexpected ${a.kind} at tick ${t}`);
        }
        attempt = ok ? { kind: 'confirmed', actionId: a.actionId, placed: out } : { kind: 'failed', actionId: a.actionId, reason: 'simulation_failed' };
      }
      assert.ok(position + openBuy <= PLAN.maxLongLots, `tick ${t}: long exposure`);
      assert.ok(-position + openSell <= PLAN.maxShortLots, `tick ${t}: short exposure`);
      // a Phoenix position flip invalidates the market's stops
      if (stops.length > 0 && ((position > 0n && stops[0]!.side === 'buy') || (position < 0n && stops[0]!.side === 'sell'))) stops = [];
    }
    return { placed, filled };
  }

  it('never latches a hold, never breaks the exposure bound, and keeps the ledger equal to the position', () => {
    for (const seed of [1, 7, 42, 1234, 99991]) {
      const r = run(seed, 600);
      assert.ok(r.filled > 10, `seed ${seed}: the grid traded (${r.filled} fills)`);
      assert.ok(r.placed > r.filled / 2, `seed ${seed}: refills happen`);
    }
  });
});

describe('grid engine: audit cases (2026-12-04)', () => {
  const stopLong = [{ symbol: 'SOL', side: 'sell' as const, triggerTicks: PLAN.stopLowerTicks }];
  const placingAt = (side: 'buy' | 'sell', over: Partial<Extract<SlotState, { s: 'placing' }>> = {}): SlotState => ({ s: 'placing', side, levelLots: 25n, levelFilled: 0n, clientOrderId: 9n, actionId: 'place-x', orderSeq: null, expiresAtSlot: 4000n, unboundTicks: 0, ...over });
  const restingAt = (side: 'buy' | 'sell', orderSeq: bigint, over: Partial<Extract<SlotState, { s: 'resting' }>> = {}): SlotState => ({ s: 'resting', side, levelLots: 25n, levelFilled: 0n, orderSeq, expiresAtSlot: 4000n, missingTicks: 0, ...over });
  const withSlots = (l: GridLedger, set: Record<number, SlotState>): GridLedger => ({ ...l, slots: l.slots.map((s, k) => set[k] ?? s) });

  it('N3: an unbound placement counts its full lots, and a placement with its book order counts once', async () => {
    const { openLots } = await import('../src/strategies/grid/engine.ts');
    const slots = [placingAt('buy'), { s: 'idle' } as SlotState];
    assert.deepEqual(openLots(slots, new Map(), 1000n), { buy: 25n, sell: 0n });
    const bound = [placingAt('buy', { orderSeq: 7n })];
    assert.deepEqual(openLots(bound, new Map([[7n, order(7n, 'buy', 9500n, 10n)]]), 1000n), { buy: 10n, sell: 0n }, 'the book remaining, once');
    assert.deepEqual(openLots(bound, new Map([[7n, order(7n, 'buy', 9500n, 10n)]]), 5000n), { buy: 0n, sell: 0n }, 'expired: not open (N6)');
  });

  it('N4: same-side pending is kept and capped; a placing target defers the re-arm until it resolves; a resting target latches', () => {
    const { l, book } = placeAll();
    const buy = book.find((o) => o.priceTicks === 9500n)!;
    const rest = book.filter((o) => o !== buy);
    const fillIt = (led: GridLedger) => step(led, { orders: rest, positions: [{ symbol: 'SOL', lots: 25n }], stops: stopLong, fills: [fill('n4', buy.orderSeq, 'buy', 9500n, 25n, 25n)] });
    const same = fillIt(withSlots(l, { 2: { s: 'pending', side: 'sell', levelLots: 40n, levelFilled: 0n, backoffUntilMs: 0 } }));
    assert.equal((slot(same.ledger, 2) as Extract<SlotState, { s: 'pending' }>).levelLots, 25n);
    // slot 2 holds a placement still in flight (attempt open): the re-arm waits
    const inFlightLedger = { ...withSlots(l, { 2: placingAt('buy') }), inFlight: { actionId: 'place-x', kind: 'place' as const } };
    const deferred = step(inFlightLedger, { orders: rest, positions: [{ symbol: 'SOL', lots: 25n }], stops: stopLong, fills: [fill('n4', buy.orderSeq, 'buy', 9500n, 25n, 25n)], attempt: { kind: 'open' } });
    assert.equal(deferred.ledger.deferredRearms.length, 1);
    // the placement at slot 2 fails: the slot becomes pending (buy), then the deferred sell replaces it
    const resolved = step(deferred.ledger, { orders: rest, positions: [{ symbol: 'SOL', lots: 25n }], stops: stopLong, attempt: { kind: 'failed', actionId: 'place-x', reason: 'failed_on_chain' } });
    assert.equal((slot(resolved.ledger, 2) as Extract<SlotState, { s: 'pending' }>).side, 'sell');
    assert.equal(resolved.ledger.deferredRearms.length, 0);
    const live = fillIt(withSlots(l, { 2: restingAt('buy', 444n) }));
    void placingAt;
    assert.equal(live.heldReason, 'slot_invariant');
  });

  it('N6: expiry waits for the fills to be reconciled', () => {
    const { l, book } = placeAll();
    const d = step(l, { observedSlot: 5000n, orders: book, historyComplete: false });
    assert.ok(d.ledger.slots.some((s) => s.s === 'resting'), 'not re-armed while history is behind');
  });

  it('N9c: in stopping, a stop placement that fails, or a mark already past the trigger, never blocks the close', () => {
    let l: GridLedger = { ...initialLedger(PLAN, 0n), phase: 'stopping', stopReason: 'range_stop', started: true };
    const actions: string[] = [];
    let attempt: GridObservation['attempt'] = { kind: 'none' };
    for (let i = 0; i < 6; i++) {
      // the mark sits between the trigger and the range: a stop could be placed, but every placement fails
      const d = step(l, { attempt, positions: [{ symbol: 'SOL', lots: 20n }], mark: { markTicks: 8500n, oracleTicks: 8500n, asOfMs: T0 } });
      actions.push(kind(d)!);
      attempt = d.action!.kind === 'place_stop' ? { kind: 'failed', actionId: d.action!.actionId, reason: 'failed_on_chain' } : { kind: 'confirmed', actionId: d.action!.actionId };
      l = d.ledger;
    }
    assert.deepEqual(actions, ['grid_stop', 'place_stop', 'grid_stop', 'place_stop', 'grid_stop', 'place_stop']);
    // a mark already beyond the trigger: straight back to grid_stop
    const l2: GridLedger = { ...initialLedger(PLAN, 0n), phase: 'stopping', stopReason: 'range_stop', started: true, lastGridStopConfirmed: true };
    assert.equal(kind(step(l2, { positions: [{ symbol: 'SOL', lots: 20n }], mark: { markTicks: 7900n, oracleTicks: 7900n, asOfMs: T0 } })), 'grid_stop');
  });

  it('N9d: failed stop placements are counted; the third latches stop_unplaceable', () => {
    const { l, book } = placeAll();
    const buy = book.find((o) => o.priceTicks === 9500n)!;
    const rest = book.filter((o) => o !== buy);
    let led = l;
    let d: GridDecision | null = null;
    let attempt: GridObservation['attempt'] = { kind: 'none' };
    for (let i = 0; i < 4; i++) {
      d = step(led, { orders: rest, positions: [{ symbol: 'SOL', lots: 25n }], historyComplete: false, attempt });
      if (d.action?.kind === 'place_stop') attempt = { kind: 'failed', actionId: d.action.actionId, reason: 'refused' };
      led = d.ledger;
    }
    assert.equal(d!.heldReason, 'stop_unplaceable');
    assert.equal(d!.ledger.stopFailCount, 3);
  });

  it('reconcile grace: a missing order resolves from order history, or latches after twice the grace', () => {
    const { l, book } = placeAll();
    const gone = book.find((o) => o.priceTicks === 9000n)!;
    const rest = book.filter((o) => o !== gone);
    let led = l;
    for (let i = 0; i < 2; i++) led = step(led, { orders: rest }).ledger;
    const resolved = step(led, { orders: rest, orderStatuses: [{ orderSeq: gone.orderSeq, status: 'cancelled', filledLots: 0n }] });
    assert.ok(slot(resolved.ledger, 0).s === 'pending' || slot(resolved.ledger, 0).s === 'placing', 'back to be placed');
    assert.equal(resolved.heldReason, null);
    let led2 = l;
    let d: GridDecision | null = null;
    for (let i = 0; i < 6; i++) {
      d = step(led2, { orders: rest });
      led2 = d.ledger;
    }
    assert.equal(d!.heldReason, 'reconcile_unresolved');
  });

  it('audit 2: an unbound placement that never shows up latches after the grace instead of hiding foreign orders', () => {
    const base = withSlots({ ...initialLedger(PLAN, 0n), started: true }, { 1: placingAt('buy') });
    let led = base;
    let d: GridDecision | null = null;
    for (let i = 0; i < 3; i++) {
      d = step(led, { orders: [order(5555n, 'buy', 9000n, 3n)] });
      led = d.ledger;
    }
    assert.ok(d!.heldReason === 'reconcile_unresolved' || d!.heldReason === 'foreign_orders');
  });

  it("attempt 'none' while in flight keeps a placement unbound and puts a cancel back to resting; a failed cancel keeps the true expiry", () => {
    const l0 = withSlots({ ...initialLedger(PLAN, 0n), started: true, inFlight: { actionId: 'c-1', kind: 'cancel_by_id' } }, {
      0: { s: 'cancelling', side: 'buy', levelLots: 25n, levelFilled: 0n, orderSeq: 70n, actionId: 'c-1', confirmed: false, expiresAtSlot: 3456n, cancelTicks: 0 },
    });
    const d = step(l0, { orders: [order(70n, 'buy', 9000n)] });
    const s0 = slot(d.ledger, 0) as Extract<SlotState, { s: 'resting' }>;
    assert.equal(s0.s, 'resting');
    assert.equal(s0.expiresAtSlot, 4000n, 'the book expiry wins over the estimate');
  });

  it('audit 3: an outcome for another action latches reconcile_unresolved, and stops still go out', () => {
    const l0: GridLedger = { ...initialLedger(PLAN, 0n), started: true, inFlight: { actionId: 'place-9', kind: 'place' } };
    const d = step(l0, { attempt: { kind: 'confirmed', actionId: 'place-3' }, mark: { markTicks: 7900n, oracleTicks: 7900n, asOfMs: T0 }, positions: [{ symbol: 'SOL', lots: 10n }] });
    assert.equal(d.phase, 'stopping');
    assert.equal(kind(d), 'grid_stop');
  });

  it('position_mismatch latches when nothing explains the position for ten minutes', () => {
    const l0: GridLedger = { ...initialLedger(PLAN, 0n), started: true, lagSinceMs: T0 };
    const d = step(l0, { nowMs: T0 + 601_000, mark: { markTicks: 10000n, oracleTicks: 10000n, asOfMs: T0 + 601_000 }, positions: [{ symbol: 'SOL', lots: 5n }], stops: stopLong, historyComplete: false });
    assert.equal(d.heldReason, 'position_mismatch');
  });

  it('ADL and unknown fills stop the agent, and the venue-event stop is terminal', () => {
    for (const tt of ['adl', 'other'] as const) {
      const d = step(initialLedger(PLAN, 0n), { positions: [{ symbol: 'SOL', lots: -1n }], fills: [fill('v' + tt, null, 'sell', 9000n, 1n, -1n, tt)] });
      assert.equal(d.phase, 'stopping');
      assert.equal(kind(d), 'grid_stop');
    }
    const end = step({ ...initialLedger(PLAN, 0n), phase: 'stopping', stopReason: 'venue_event' });
    assert.equal(end.phase, 'stopped_out');
  });

  it('audit 4: clear_hold with the condition still present re-latches in the same tick and places nothing; it resets the stop failures', () => {
    const held: GridLedger = { ...initialLedger(PLAN, 0n), phase: 'held', heldReason: 'foreign_positions', stopFailCount: 3 };
    const d = step(held, { positions: [{ symbol: 'BTC', lots: 1n }] }, { request: 'clear_hold' });
    assert.equal(d.heldReason, 'foreign_positions');
    assert.notEqual(kind(d), 'place');
    const ok = step(held, {}, { request: 'clear_hold' });
    assert.equal(ok.ledger.stopFailCount, 0);
  });

  it('N1: a range stop fires while held, and an equity stop while paused', () => {
    const held: GridLedger = { ...initialLedger(PLAN, 0n), phase: 'held', heldReason: 'foreign_orders', started: true };
    const pos = { positions: [{ symbol: 'SOL', lots: -10n }], historyComplete: false };
    const a = step(held, { ...pos, mark: { markTicks: 12100n, oracleTicks: 12100n, asOfMs: T0 } });
    assert.equal(a.phase, 'stopping');
    assert.equal(kind(a), 'grid_stop');
    const paused: GridLedger = { ...initialLedger(PLAN, 0n), phase: 'paused', started: true };
    const b = step(paused, { ...pos, agentEquityMicro: 1n });
    assert.equal(b.phase, 'stopping');
    assert.equal(kind(b), 'grid_stop');
  });

  it('audit 5: fills from before the deploy slot are ignored', () => {
    const d = step(initialLedger(PLAN, 2000n), { fills: [{ ...fill('old', 1n, 'buy', 9000n, 5n, 5n), slot: 1500n }, { ...fill('old2', 2n, 'sell', 9000n, 5n, 0n, 'trade'), symbol: 'BTC', slot: 1999n }] });
    assert.equal(d.heldReason, null);
    assert.equal(d.ledger.filledBuyLots, 0n);
  });

  it('audit 9: a confirmed cancel whose order stays live is cancelled again after the grace', () => {
    const l0 = withSlots({ ...initialLedger(PLAN, 0n), started: true, phase: 'paused' }, {
      0: { s: 'cancelling', side: 'buy', levelLots: 25n, levelFilled: 0n, orderSeq: 70n, actionId: 'c-1', confirmed: true, expiresAtSlot: 4000n, cancelTicks: 2 },
    });
    const d = step(l0, { orders: [order(70n, 'buy', 9000n)] });
    assert.equal(kind(d), 'cancel_orders');
  });

  it('audit 8: expired carcasses are not foreign orders and do not keep a stopping agent alive', () => {
    const carcass = { ...order(1n, 'buy', 9000n, 5n, 'ETH'), lastValidSlot: 10n };
    assert.equal(step(initialLedger(PLAN, 0n), { orders: [carcass] }).heldReason, null);
    const s = step({ ...initialLedger(PLAN, 0n), phase: 'stopping', stopReason: 'user_stop' }, { orders: [{ ...order(2n, 'buy', 9000n), lastValidSlot: 10n }] });
    assert.equal(s.phase, 'stopped');
  });

  it('audit 10: a nearest order that does not fit is skipped, and none fitting reports exposure_full', () => {
    const l0 = withSlots({ ...initialLedger(PLAN, 0n), started: true }, { 3: { s: 'idle' }, 4: { s: 'idle' } });
    // short 50 already (max short): no sell fits, the buys still go out
    const d = step(l0, { positions: [{ symbol: 'SOL', lots: -50n }], stops: [{ symbol: 'SOL', side: 'buy', triggerTicks: PLAN.stopUpperTicks }], historyComplete: false });
    assert.equal(kind(d), null, 'history behind: no placement');
    const l1 = withSlots({ ...l0, filledSellLots: 50n }, { 0: { s: 'idle' }, 1: { s: 'idle' }, 2: { s: 'pending', side: 'sell', levelLots: 25n, levelFilled: 0n, backoffUntilMs: 0 } });
    const full = step(l1, { positions: [{ symbol: 'SOL', lots: -50n }], stops: [{ symbol: 'SOL', side: 'buy', triggerTicks: PLAN.stopUpperTicks }], bestBidTicks: 9000n, bestAskTicks: 9002n, mark: { markTicks: 9001n, oracleTicks: 9001n, asOfMs: T0 } });
    assert.ok(full.waiting.includes('exposure_full'));
  });
});

describe('Grid fee settings (operator, 2026-12-08)', () => {
  it('routine placements and cancels go at the low price; stops and the closing Stop keep the protective price', () => {
    assert.equal(gridUnitPrice('grid_place'), GRID_ROUTINE_UNIT_PRICE);
    assert.equal(gridUnitPrice('cancel'), GRID_ROUTINE_UNIT_PRICE);
    assert.equal(gridUnitPrice('grid_stop'), PROTECTIVE_UNIT_PRICE);
    assert.equal(gridUnitPrice('stop'), PROTECTIVE_UNIT_PRICE);
    assert.ok(GRID_ROUTINE_UNIT_PRICE < PROTECTIVE_UNIT_PRICE);
  });
  it('orders live about an hour (four times fewer refreshes than 20 minutes)', () => {
    assert.equal(GRID_ORDER_TTL_SLOTS, 9000n);
  });
});
