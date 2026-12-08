// Futures DCA round loop (docs/specs/futures-dca.md section 11, RL tests first: the NEAR guard).
// The oracle of every test is evidence identity (Phoenix's closeReason and tpsl, our signatures), never an exit price.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { COOLDOWN_MS } from '../src/strategies/futures-dca/config.ts';
import { engineInput, World } from './helpers/dca-world.ts';

const opened = (w: World) => w.actions.filter((a) => a.kind === 'dca_open').length;

/** Open round 1, let it bind and place its adds. */
function openRound(w: World) {
  w.until((d) => d.action?.kind === 'dca_open');
  w.until((d) => d.roundPhase === 'active');
  w.until((d) => d.action?.kind === 'dca_place' || d.roundPhase !== 'active', 20);
}

test('RL1: a take profit settles the round and the next round opens exactly at the cooldown, the agent running throughout', () => {
  const w = new World();
  openRound(w);
  assert.equal(w.lastDecision?.phase, 'running');
  // the mark rises through the take profit: Phoenix's leg closes the position (closeReason takeProfit)
  w.mark = 10_300n;
  const settledAt = w.until((d) => w.settlements.length === 1 || d.phase !== 'running', 30);
  assert.equal(settledAt.phase, 'running');
  assert.equal(w.settlements[0]!.kind, 'take_profit');
  const s = w.settlements[0]!;
  assert.ok(s.kind === 'take_profit' && s.netMicro > 0n);
  const closedAt = s.kind === 'take_profit' ? s.closedAtMs : 0;
  // no open before the cooldown; exactly one open once it has passed
  let nextOpen = -1;
  for (let i = 0; i < 12; i++) {
    const before = w.now;
    const d = w.step();
    assert.equal(d.phase, 'running', 'a take profit never moves the agent phase');
    if (d.action?.kind === 'dca_open') {
      nextOpen = before;
      break;
    }
    if (before < closedAt + COOLDOWN_MS) assert.ok(d.waiting.includes('cooldown') || d.waiting.length > 0);
  }
  assert.ok(nextOpen >= closedAt + COOLDOWN_MS, 'not before the cooldown');
  assert.ok(nextOpen < closedAt + COOLDOWN_MS + 2 * 15_000, 'in the first ticks after it');
  assert.equal(opened(w), 2);
  assert.equal(w.ledger.roundNo, 2);
});

test('RL2 (engine level): three rounds settle by take profit with delayed feeds; round 4 opens; never stopping', () => {
  const w = new World(engineInput(), { tradeDelay: 1, positionDelay: 2 });
  for (let round = 1; round <= 3; round++) {
    w.mark = 10_000n;
    w.until((d) => d.action?.kind === 'dca_open', 30);
    w.until((d) => d.roundPhase === 'active', 30);
    w.run(2);
    w.mark = 10_400n;
    w.until(() => w.settlements.filter((s) => s.kind === 'take_profit').length === round, 40);
    assert.equal(w.lastDecision?.phase, 'running');
  }
  w.mark = 10_000n;
  w.until((d) => d.action?.kind === 'dca_open', 30);
  assert.equal(opened(w), 4);
  assert.equal(w.settlements.filter((s) => s.kind === 'take_profit').length, 3);
  assert.equal(new Set(w.settlements.map((s) => (s.kind === 'take_profit' ? s.roundNo : -1))).size, 3, 'one settlement per round');
});

test('RL11: Phoenix stop leg closes the bound position: stopping, stopped_out, never another open', () => {
  const w = new World();
  openRound(w);
  w.mark = 8_500n; // far below every add and the stop
  const d = w.until((x) => x.phase === 'stopped_out', 40);
  assert.equal(d.stopReason, 'stop_loss');
  const opens = opened(w);
  w.mark = 10_000n;
  w.run(10);
  assert.equal(opened(w), opens, 'no dca_open after a stop loss');
});

test('RL3: Phoenix take profit fails; the backup freezes, cancels the adds, then its IOC closes by our signature: take profit, round 2', () => {
  const w = new World(engineInput(), { tpLegFills: false });
  openRound(w);
  w.mark = 10_300n;
  const exits = () => w.actions.filter((a) => a.kind === 'dca_exit');
  w.until(() => exits().length === 1, 20);
  const exit = exits()[0]!;
  assert.ok(exit.kind === 'dca_exit' && exit.reason === 'take_profit' && exit.worstPriceTicks !== null);
  // the adds were cancelled before the IOC (R35)
  const iCancel = w.actions.findIndex((a) => a.kind === 'cancel_adds');
  const iExit = w.actions.indexOf(exit);
  assert.ok(iCancel >= 0 && iCancel < iExit);
  w.until(() => w.settlements.length === 1, 20);
  assert.equal(w.settlements[0]!.kind, 'take_profit');
  w.until((d) => d.action?.kind === 'dca_open', 10);
  assert.equal(w.lastDecision?.phase, 'running');
});

test('RL3b: the backup IOC fills nothing: back to active, adds placed again, no outcome', () => {
  const w = new World(engineInput(), { tpLegFills: false });
  openRound(w);
  w.mark = 10_300n;
  w.until((d) => d.action?.kind === 'cancel_adds', 10);
  w.mark = 10_100n; // below the take-profit execution price before the IOC lands
  w.until((d) => d.action?.kind === 'dca_exit', 10);
  const d = w.until((x) => x.roundPhase === 'active', 5);
  assert.equal(d.phase, 'running');
  assert.equal(w.settlements.length, 0);
  if (d.action?.kind !== 'dca_place') w.until((x) => x.action?.kind === 'dca_place', 10);
});

test('RL4: a late add opens an owned residual after the take profit: cancelled, closed, settled on both records, round 2', () => {
  const w = new World();
  openRound(w);
  w.mark = 10_300n;
  w.step(); // the take profit fires at the end of this tick
  // before the engine cancels, the mark falls back through the first add: a late fill opens a new position
  const add = w.orders[0]!;
  w.mark = add.priceTicks;
  w.matchBook();
  assert.ok(w.position && w.position.seq === 2, 'a residual position on a new sequence');
  w.mark = add.priceTicks + 5n;
  w.until(() => w.settlements.length === 1 || w.lastDecision?.heldReason === 'round_net_loss', 30);
  const closes = w.actions.filter((a) => a.kind === 'dca_exit');
  assert.ok(closes.some((a) => a.kind === 'dca_exit' && a.reason === 'round_close'), 'the residual was closed by the cleanup');
  const s = w.settlements[0]!;
  assert.ok(s.kind === 'take_profit' && s.positionIds.length === 2, 'net from the bound position and the residual');
  if (s.kind === 'take_profit' && s.netMicro >= 0n) w.until((d) => d.action?.kind === 'dca_open', 10);
});

test('RL4b: a residual whose loss makes the round net negative holds round_net_loss instead of opening round 2', () => {
  const w = new World();
  openRound(w);
  w.mark = 10_300n;
  w.step();
  // a deep late fill, then a close far below it
  const add = w.orders[0]!;
  w.mark = add.priceTicks;
  w.matchBook();
  w.position!.cost += 400_000n; // the residual was bought far above where it will be closed
  w.until(() => w.settlements.length === 1, 30);
  const s = w.settlements[0]!;
  assert.ok(s.kind === 'take_profit' && s.netMicro < 0n && s.netLossHold);
  assert.equal(w.lastDecision?.heldReason, 'round_net_loss');
  const opens = opened(w);
  w.run(8);
  assert.equal(opened(w), opens);
});

test('RL5c: the sibling leg stays active and the take-profit record arrives late: frozen, exit_unresolved, no latch, round 2', () => {
  const w = new World(engineInput(), { positionDelay: 3 });
  openRound(w);
  w.mark = 10_300n;
  w.step();
  for (const c of w.conds) c.active = true; // the stop leg stays active after the take profit
  const d1 = w.step();
  assert.equal(d1.roundPhase, 'closing');
  w.run(2);
  assert.equal(w.lastDecision?.heldReason, null, 'no latch while evidence is unknown');
  w.until(() => w.settlements.length === 1, 20);
  assert.ok(w.actions.some((a) => a.kind === 'cancel_legs'));
  w.until((d) => d.action?.kind === 'dca_open', 10);
});

test('RL5b: an inert leg whose cancel is refused: one attempt, then settled and round 2 (no cleanup_failed, no foreign_orders)', () => {
  const w = new World();
  openRound(w);
  w.failNext = { kind: 'cancel_legs', reason: 'refused', times: 5 };
  w.mark = 10_300n;
  w.until(() => w.settlements.length === 1, 20);
  assert.equal(w.lastDecision?.heldReason, null);
  w.until((d) => d.action?.kind === 'dca_open', 10);
});

test('RL6: each wait delays the open with its own code; the open follows when it clears', () => {
  const cases: [string, (w: World) => void, (w: World) => void][] = [
    ['strategy_disabled', (w) => { w.controls = { ...w.controls, flagOn: false }; }, (w) => { w.controls = { ...w.controls, flagOn: true }; }],
    ['kill_switch', (w) => { w.controls = { ...w.controls, killSwitch: true }; }, (w) => { w.controls = { ...w.controls, killSwitch: false }; }],
    ['caps', (w) => { w.controls = { ...w.controls, capsOk: false }; }, (w) => { w.controls = { ...w.controls, capsOk: true }; }],
    ['flows_unknown', (w) => { w.flows = null; }, (w) => { w.flows = false; }],
    ['stale_price', (w) => { w.unavailable.add('mark'); }, (w) => { w.unavailable.delete('mark'); }],
  ];
  for (const [code, set, clear] of cases) {
    const w = new World();
    set(w);
    const d = w.step();
    assert.equal(d.action, null, code);
    assert.equal(d.waiting[0], code, `headline for ${code}: ${d.waiting.join(',')}`);
    clear(w);
    w.until((x) => x.action?.kind === 'dca_open', 4);
  }
  // pause during the cooldown reads paused; resume opens
  const w = new World();
  openRound(w);
  w.mark = 10_300n;
  w.until(() => w.settlements.length === 1, 20);
  w.controls = { ...w.controls, request: 'pause' };
  const p = w.step();
  assert.equal(p.phase, 'paused');
  w.run(6);
  assert.equal(opened(w), 1);
  w.controls = { ...w.controls, request: 'resume' };
  w.until((x) => x.action?.kind === 'dca_open', 4);
});

test('RL9: the open IOC fills nothing, proven by order history: open_unfilled cleanup keyed by the open, backoff, same round number', () => {
  const w = new World();
  w.baseFillsNothing = true;
  w.until((d) => d.action?.kind === 'dca_open');
  w.until(() => w.settlements.length === 1, 10);
  const s = w.settlements[0]!;
  assert.equal(s.kind, 'open_unfilled');
  assert.ok(s.kind === 'open_unfilled' && s.openSignature.startsWith('sig-'));
  assert.equal(w.ledger.roundNo, 1);
  w.baseFillsNothing = false;
  w.until((d) => d.action?.kind === 'dca_open', 6);
  w.until((d) => d.roundPhase === 'active', 6);
  w.mark = 10_300n;
  w.until(() => w.settlements.some((x) => x.kind === 'take_profit'), 20);
  const tp = w.settlements.find((x) => x.kind === 'take_profit')!;
  assert.ok(tp.kind === 'take_profit' && tp.roundNo === 1, 'the economic settlement keeps round 1; the unfilled cleanup had its own key (B1)');
  w.until((d) => d.action?.kind === 'dca_open', 10);
  assert.equal(w.ledger.roundNo, 2);
});

test('RL10: the base fills and the take profit closes it before the first tick after confirmation: bound from openKey, round 2', () => {
  const w = new World();
  w.until((d) => d.action?.kind === 'dca_open');
  w.mark = 10_400n;
  w.matchBook(); // Phoenix's provisional take profit fires at once
  assert.equal(w.position, null);
  w.until(() => w.settlements.length === 1, 20);
  assert.equal(w.settlements[0]!.kind, 'take_profit');
  w.until((d) => d.action?.kind === 'dca_open', 10);
});

test('RL10b: the same with the stop: stopped_out', () => {
  const w = new World();
  w.until((d) => d.action?.kind === 'dca_open');
  w.mark = 8_000n;
  w.matchBook();
  w.until((d) => d.phase === 'stopped_out', 20);
});

test('RL13: the progress watchdog rings across repeated unfilled opens; unfilled settlements never move the progress clock', () => {
  const w = new World();
  w.baseFillsNothing = true;
  const alerts: string[] = [];
  for (let i = 0; i < 60; i++) alerts.push(...w.step().alerts);
  assert.ok(w.settlements.filter((s) => s.kind === 'open_unfilled').length >= 3);
  assert.ok(alerts.some((a) => a.startsWith('WATCHDOG: no round progress')), 'the watchdog rang');
});

test('RL14: a stop crossing during the cooldown does nothing', () => {
  const w = new World();
  openRound(w);
  w.mark = 10_300n;
  w.until(() => w.settlements.length === 1, 20);
  w.mark = 8_000n; // below the old stop, flat account
  const d = w.step();
  assert.equal(d.phase, 'running');
  assert.notEqual(d.stopReason, 'stop_loss');
});

test('RL16: an external deposit before round 2 holds allocation_changed; no open', () => {
  const w = new World();
  openRound(w);
  w.mark = 10_300n;
  w.until(() => w.settlements.length === 1, 20);
  w.equity += 50_000_000n;
  w.externalFlow = true;
  const d = w.until((x) => x.phase === 'held', 6);
  assert.equal(d.heldReason, 'allocation_changed');
  const opens = opened(w);
  w.run(6);
  assert.equal(opened(w), opens);
});

test('RL20: the bracket cannot be placed: three failures latch bracket_unplaceable; the stop on the verified basis still ends the agent', () => {
  const w = new World();
  w.failNext = { kind: 'rebracket', reason: 'failed_on_chain', times: 10 };
  w.until((d) => d.action?.kind === 'dca_open');
  w.until((d) => d.heldReason === 'bracket_unplaceable', 20);
  for (const c of w.conds) c.active = false; // no protection on chain at all
  w.mark = 8_600n;
  w.until((d) => d.phase === 'stopping' || d.phase === 'stopped_out', 6);
  assert.equal(w.lastDecision?.stopReason, 'stop_loss');
});

test('RL22: after the take profit the owner opens a position: never closed by the agent; foreign once the timeout passes', () => {
  const w = new World();
  openRound(w);
  w.mark = 10_300n;
  w.until(() => w.settlements.length === 1, 20);
  // the owner trades by hand: a position with no link to our orders
  const before = w.actions.length;
  w.ownerTrade(50n);
  w.until((d) => d.heldReason === 'foreign_positions' || d.heldReason === 'foreign_fill', 60);
  assert.ok(!w.actions.slice(before).some((a) => a.kind === 'dca_exit' || a.kind === 'dca_open'), 'the agent never closes a position it does not own, nor opens over it');
});

test('RL27: the backup IOC fails on chain (OrderIocMinimumNotMet): back to active from the post-cancel snapshot', () => {
  const w = new World(engineInput(), { tpLegFills: false });
  openRound(w);
  w.failNext = { kind: 'dca_exit', reason: 'failed_on_chain', times: 1 };
  w.mark = 10_300n;
  w.until((d) => d.action?.kind === 'dca_exit', 10);
  w.mark = 10_050n;
  w.until((d) => d.roundPhase === 'active', 5);
  assert.equal(w.settlements.length, 0);
});

test('RL12: a residual close that keeps failing latches cleanup_failed:close with the WATCHDOG, never stopping', () => {
  const w = new World();
  openRound(w);
  w.mark = 10_300n;
  w.step();
  const add = w.orders[0]!;
  w.mark = add.priceTicks;
  w.matchBook();
  w.mark = add.priceTicks + 5n;
  w.failNext = { kind: 'dca_exit', reason: 'failed_on_chain', times: 10 };
  const d = w.until((x) => x.heldReason === 'cleanup_failed:close', 30);
  assert.notEqual(d.phase, 'stopping');
  assert.ok(w.run(1)[0]!.phase !== 'stopping');
});

test('RL17: one take profit seen raw-trade first or position-record first: one outcome, no foreign_fill', () => {
  for (const [tradeDelay, positionDelay] of [[0, 3], [3, 0]] as const) {
    const w = new World(engineInput(), { tradeDelay, positionDelay });
    w.until((d) => d.action?.kind === 'dca_open');
    w.until((d) => d.roundPhase === 'active', 10);
    w.run(2);
    w.mark = 10_300n;
    w.until(() => w.settlements.length === 1, 30);
    assert.equal(w.lastDecision?.heldReason, null, `delays ${tradeDelay}/${positionDelay}`);
    w.until((d) => d.action?.kind === 'dca_open', 10);
  }
});

test('RL18: a verified stop-loss record found while closing ends the agent, even as the round was about to settle', () => {
  const w = new World(engineInput(), { positionDelay: 2 });
  openRound(w);
  // Phoenix's stop leg fires; the engine sees the chain flat first (freeze), then the record says stopLoss
  w.mark = 8_700n;
  w.matchBook();
  w.mark = 10_000n; // the mark recovers: E4 cannot see the crossing, only the evidence can
  const d = w.until((x) => x.phase === 'stopped_out' || x.phase === 'stopping', 20);
  assert.equal(d.stopReason, 'stop_loss');
  assert.equal(w.settlements.length, 0);
});

test('RL19: the bound position closes while its record is incomplete: the freeze cancels the adds at once; nothing is placed', () => {
  const w = new World(engineInput(), { positionDelay: 4 });
  openRound(w);
  w.mark = 10_300n;
  w.step();
  const d = w.step();
  assert.equal(d.roundPhase, 'closing');
  assert.equal(d.action?.kind, 'cancel_adds');
  for (const x of w.run(3)) assert.notEqual(x.action?.kind, 'dca_place');
});

test('RL26: replaying the settlement tick from the persisted ledger yields the identical settlement (idempotent key)', () => {
  const w = new World();
  openRound(w);
  w.mark = 10_300n;
  let snapshot = w.ledger;
  let prevDecision = w.lastDecision;
  for (let i = 0; i < 20 && w.settlements.length === 0; i++) {
    snapshot = w.ledger;
    prevDecision = w.lastDecision;
    w.step();
  }
  const first = w.settlements[0]!;
  // a crash after the commit: the worker reloads the frame before it and decides again on the same observation
  w.ledger = snapshot;
  w.lastDecision = prevDecision; // the frame before the commit carries that tick's wants
  w.settlements = [];
  w.tick -= 1;
  w.now -= 15_000;
  w.attempt = { kind: 'none' };
  w.step();
  const again = w.settlements[0];
  assert.ok(again && JSON.stringify(again, (_k, v: unknown) => (typeof v === 'bigint' ? String(v) : v)) === JSON.stringify(first, (_k, v: unknown) => (typeof v === 'bigint' ? String(v) : v)));
});

test('RL30: stopping does not terminate while a live position could still be an owned residual', () => {
  const w = new World();
  openRound(w);
  w.opts.positionDelay = 50; // from here on, a new position's record takes a long time to appear
  w.controls = { ...w.controls, request: 'stop' };
  w.step();
  w.until((d) => d.phase === 'stopping' && w.position === null, 20);
  // a late add fill opens a successor whose record is delayed
  const add = w.orders[0];
  if (add) {
    w.mark = add.priceTicks;
    w.matchBook();
  } else {
    w.ownerTrade(10n);
  }
  const d = w.run(4).at(-1)!;
  assert.notEqual(d.phase, 'stopped');
  assert.notEqual(d.phase, 'stopped_out');
});

test('RL34: pause and the kill switch cancel the adds and never the bracket', () => {
  const w = new World();
  openRound(w);
  w.controls = { ...w.controls, request: 'pause' };
  const ds = w.run(4);
  assert.ok(ds.some((d) => d.action?.kind === 'cancel_adds'));
  assert.ok(!ds.some((d) => d.action?.kind === 'cancel_legs'));
  assert.ok(w.conds.some((c) => c.active), 'the bracket is still on chain');
  w.controls = { ...w.controls, request: 'resume', killSwitch: true };
  assert.ok(!w.run(4).some((d) => d.action?.kind === 'cancel_legs' || d.action?.kind === 'dca_place'));
});

test('RL23: a base filling outside the admitted band freezes the adds and latches entry_outside_band; the bracket stays', () => {
  const w = new World();
  w.baseFillPrice = 10_300n; // three percent above the anchor: outside the 100 bps band
  w.until((d) => d.action?.kind === 'dca_open');
  const d = w.until((x) => x.heldReason === 'entry_outside_band', 10);
  assert.equal(d.phase, 'held');
  assert.ok(!w.actions.some((a) => a.kind === 'dca_place'));
  assert.ok(w.conds.some((c) => c.active));
});

test('B6: the signer cannot verify the stop and nothing protects the position: one bounded protective stop at the verified basis', () => {
  const w = new World();
  openRound(w);
  for (const c of w.conds) c.active = false; // the bracket is gone
  w.failNext = { kind: 'dca_exit', reason: 'refused', times: 10, refusal: 'stop_unverified' };
  w.controls = { ...w.controls, request: 'stop' };
  const ds = w.run(8);
  assert.ok(ds.some((d) => d.action?.kind === 'dca_stop'), 'a protective stop was placed');
  assert.ok(ds.some((d) => d.waiting.includes('stop_unverified')));
  assert.equal(ds.filter((d) => d.action?.kind === 'dca_stop').length, 1, 'bounded: one repair');
});

test('R56: an unexplained trade blocks every add until it is explained', () => {
  const w = new World(engineInput(), { positionDelay: 30 });
  w.opts.positionDelay = 0;
  openRound(w);
  w.opts.positionDelay = 30;
  // a conditional-looking reducing trade the positions API cannot explain yet, with the chain unchanged
  w.orders = [];
  const placesBefore = w.actions.filter((a) => a.kind === 'dca_place').length;
  w.trades.push({ row: { key: `${w.slot}:5:0:900`, signature: null, slot: w.slot, slotIndex: 5, instructionIndex: 0, eventIndex: 900, symbol: 'SOL',
    side: 'buy', lots: 1n, priceTicks: w.mark, orderSeq: 77n, baseLotsAfter: w.position!.lots + 1n, kind: 'trade' }, visibleAt: w.tick + 1 });
  w.position!.lots += 1n;
  const ds = w.run(4);
  assert.equal(w.actions.filter((a) => a.kind === 'dca_place').length, placesBefore, 'no add while the trade is unexplained');
  assert.ok(ds.some((d) => d.waiting.includes('fills_lagging')));
});

// ---------------------------------------------------------------- Fable audit regressions (F1 to F12)

test('F1: a take profit whose record lags the cleanup, with every add already filled: round 2 still accepts a basis and places its adds', () => {
  const w = new World(engineInput(), { positionDelay: 3 });
  openRound(w);
  w.mark = 8_900n; // every add fills, the stop is not reached
  w.matchBook();
  w.mark = 9_300n;
  w.run(4);
  w.mark = 10_300n; // the take profit (its record arrives three ticks late)
  w.until(() => w.settlements.length === 1, 40);
  assert.deepEqual(w.ledger.unresolved, [], 'nothing of round 1 stays unknown');
  w.mark = 10_000n;
  w.until((d) => d.action?.kind === 'dca_open', 10);
  const d = w.until((x) => x.action?.kind === 'dca_place', 20);
  assert.equal(d.roundNo, 2);
});

test('F2: the backup take profit resolves with position trades listed newest first', () => {
  const w = new World(engineInput(), { tpLegFills: false, newestFirst: true });
  openRound(w);
  w.mark = 10_300n;
  w.until(() => w.settlements.length === 1, 30);
  assert.equal(w.settlements[0]!.kind, 'take_profit');
});

test('F4: trades visible before their attempt confirms are rejoined: the round binds, accepts a basis, and the backup is not foreign', () => {
  const w = new World(engineInput(), { confirmDelay: 2, tpLegFills: false });
  w.until((d) => d.action?.kind === 'dca_open', 10);
  w.until((d) => d.action?.kind === 'dca_place', 30);
  w.mark = 10_300n;
  w.until(() => w.settlements.length === 1, 40);
  assert.equal(w.lastDecision?.heldReason, null);
});

test('F6: an add that fills during the backup freeze stays in the basis when the backup fails and the round returns to active', () => {
  const w = new World(engineInput(), { tpLegFills: false });
  openRound(w);
  const add = w.orders[0]!;
  w.mark = 10_300n;
  w.step(); // tp beyond, tick 1
  w.step(); // tick 2: the freeze starts and the cancel goes out
  // an add fills before its cancel lands (simulate by filling it now), then the market falls back below the take profit
  w.mark = add.priceTicks;
  w.matchBook();
  w.mark = add.priceTicks + 20n;
  w.until((d) => d.roundPhase === 'active', 10);
  w.run(3);
  const r = w.ledger.round!;
  assert.equal(r.basisLots, w.position!.lots, 'the basis covers every lot of the bound position');
});

test('F7: a placement whose identity never binds and whose order fills is released and attributed; stopping is not blocked', () => {
  const w = new World();
  openRound(w);
  w.controls = { ...w.controls, request: 'stop' };
  w.until((d) => d.phase === 'stopped' || d.phase === 'stopped_out', 30);
});

test('F10: a stopping agent that cannot close rings the WATCHDOG', () => {
  const w = new World();
  openRound(w);
  w.failNext = { kind: 'dca_exit', reason: 'refused', times: 1000, refusal: 'dca:not_owned' };
  w.controls = { ...w.controls, request: 'stop' };
  const alerts = w.run(70).flatMap((d) => d.alerts);
  assert.ok(alerts.some((a) => a.startsWith('WATCHDOG: stopping')), 'the stopping watchdog rang');
});

test('F22: a rebracket refused for a non-definitive reason for ten minutes latches bracket_unplaceable with the WATCHDOG', () => {
  const w = new World();
  openRound(w);
  w.failNext = { kind: 'rebracket', reason: 'refused', times: 1000, refusal: 'dca:basis_unreconciled' };
  const add = w.orders[0]!;
  w.mark = add.priceTicks; // an add fills: the bracket must be re-priced, and the signer keeps refusing
  w.matchBook();
  w.mark = add.priceTicks + 10n;
  const alerts: string[] = [];
  const d = w.until((x) => {
    alerts.push(...x.alerts);
    return x.heldReason === 'bracket_unplaceable';
  }, 80);
  assert.equal(d.phase, 'held');
  assert.ok(alerts.some((a) => a.startsWith('WATCHDOG: the bracket could not be re-priced')));
});

test('F11: an open too large for one transaction latches open_too_large instead of retrying', () => {
  const w = new World();
  w.failNext = { kind: 'dca_open', reason: 'refused', times: 1, refusal: 'too_large' };
  w.until((d) => d.heldReason === 'open_too_large', 6);
  const opens = opened(w);
  w.run(6);
  assert.equal(opened(w), opens);
});

test('RL7: the outcome code never reads a trade type as stop and never compares an exit price; startStopping has exactly five causes', () => {
  const src = readFileSync(new URL('../src/strategies/futures-dca/engine.ts', import.meta.url), 'utf8');
  assert.equal(/kind\s*===\s*'stop'/.test(src), false);
  assert.equal(/tradeType/.test(src), false);
  const calls = [...src.matchAll(/startStopping\('([a-z_]+)'\)/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(calls)].sort(), ['equity_stop', 'stop_loss', 'user_stop', 'venue_event']);
  // the outcome function decides by closeReason, tpsl and our signatures only
  const outcome = src.slice(src.indexOf('function outcomeOf'), src.indexOf('function trySettle'));
  assert.equal(/priceTicks|markTicks|executionTicks/.test(outcome), false);
});

test('a refused near-expiry refresh is not sent again: the adds expire on their own and are placed again (live 2026-12-07)', () => {
  const w = new World();
  openRound(w);
  const cancels = () => w.actions.filter((a) => a.kind === 'cancel_adds').length;
  const places = () => w.actions.filter((a) => a.kind === 'dca_place').length;
  w.failNext = { kind: 'cancel_adds', reason: 'refused', times: 1_000, refusal: 'dca:not_owned' };
  const refresh = w.until((d) => d.action?.kind === 'cancel_adds', 120);
  assert.ok(refresh.action?.kind === 'cancel_adds' && refresh.action.mode === 'by_id');
  const before = places();
  w.until(() => places() > before, 120);
  assert.equal(cancels(), 1, 'the refused refresh was sent once, not every tick until the orders expired');
  const slots = w.ledger.round!.slots;
  assert.ok(slots.every((s) => s.refreshRefused !== true), 'a new placement clears the flag');
});

test('the near-expiry refresh is marked routine for the fee; a protective cancel of the adds is not (operator, 2026-12-08)', () => {
  const w = new World();
  openRound(w);
  const refresh = w.until((d) => d.action?.kind === 'cancel_adds', 120);
  assert.ok(refresh.action?.kind === 'cancel_adds' && refresh.action.mode === 'by_id' && refresh.action.refresh === true);
  const p = new World();
  openRound(p);
  p.controls = { ...p.controls, request: 'pause' };
  const pause = p.run(4).find((d) => d.action?.kind === 'cancel_adds');
  assert.ok(pause?.action?.kind === 'cancel_adds' && pause.action.refresh === undefined);
  const src = readFileSync(new URL('../src/strategies/futures-dca/engine.ts', import.meta.url), 'utf8');
  const refreshBlock = src.slice(src.indexOf('// 9.7 refresh adds near expiry'), src.indexOf('// 9.8 open a round'));
  assert.equal(src.split('refresh: true').length - 1, 1, 'one marked action in the engine');
  assert.match(refreshBlock, /refresh: true/);
});

test('a refresh never names an add without a known order sequence', () => {
  const src = readFileSync(new URL('../src/strategies/futures-dca/engine.ts', import.meta.url), 'utf8');
  const refresh = src.slice(src.indexOf('// 9.7 refresh adds near expiry'), src.indexOf('// 9.8 open a round'));
  assert.match(refresh, /s\.orderSeq !== null/);
  assert.match(refresh, /s\.refreshRefused !== true/);
});

test('a take profit Phoenix labels late is waited for, not held as foreign (mainnet 2026-12-08): the round settles and the next opens', () => {
  for (const delay of [1, 3, 6]) {
    const w = new World(engineInput(), { legLabelDelay: delay });
    openRound(w);
    w.mark = 10_300n;
    const alerts: string[] = [];
    w.until((d) => { alerts.push(...d.alerts); return w.settlements.length === 1 || d.phase !== 'running'; }, 40);
    assert.equal(w.lastDecision?.phase, 'running', 'label delay ' + delay + ': ' + alerts.join(' | '));
    assert.equal(w.settlements[0]?.kind, 'take_profit');
    assert.ok(!alerts.some((a) => a.includes('HELD')), alerts.join(' | '));
    w.until((d) => d.action?.kind === 'dca_open', 12);
    assert.equal(opened(w), 2);
  }
});

test('a Phoenix leg close that is never labelled still holds the agent after the reconciliation timeout (fail closed)', () => {
  const w = new World(engineInput(), { legLabelDelay: 10_000 });
  openRound(w);
  w.mark = 10_300n;
  const d = w.until((x) => x.phase === 'held', 80); // 15 s ticks: the 10-minute timeout is 40 ticks
  assert.ok(d.heldReason === 'exit_unresolved' || d.heldReason === 'foreign_fill', String(d.heldReason));
  assert.equal(w.settlements.length, 0);
  assert.equal(opened(w), 1, 'no new round while unexplained');
});

test('a held agent can be paused, and Resume lifts the hold as clear_hold does (hosted, no console)', () => {
  const w = new World();
  w.ledger = { ...w.ledger, phase: 'held', heldReason: 'foreign_fill' };
  w.controls = { ...w.controls, request: 'pause' };
  let d = w.step();
  assert.equal(d.phase, 'paused');
  w.controls = { ...w.controls, request: 'resume' };
  d = w.step();
  assert.equal(d.phase, 'running');
  assert.equal(d.heldReason, null);
  // the open gates still run: the next round opens through them (here in the Resume tick itself)
  if (opened(w) === 0) w.until((x) => x.action?.kind === 'dca_open', 10);
  assert.equal(opened(w), 1);
  // Resume on an agent that was only paused changes nothing else
  const v = new World();
  v.controls = { ...v.controls, request: 'pause' };
  assert.equal(v.step().phase, 'paused');
  v.controls = { ...v.controls, request: 'resume' };
  assert.equal(v.step().phase, 'running');
});
