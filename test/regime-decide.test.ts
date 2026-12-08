import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CandleBar, FundingPoint } from '../src/venue/phoenix/types.ts';
import { decideFunding } from '../src/strategies/neutral-carry/funding-rules.ts';
import { aggregate4h, closedWindow, parseCandle } from '../src/strategies/regime/candles.ts';
import { classify, type Mode, type Regime } from '../src/strategies/regime/classifier.ts';
import { BUCKET_MS, HOUR_MS, REGIME_RULES } from '../src/strategies/regime/config.ts';
import { carryEntryAllowed, decideRegime, gridStartAtr, type RegimeInput } from '../src/strategies/regime/decide.ts';
import { indicators } from '../src/strategies/regime/indicators.ts';

const E = Date.UTC(2026, 11, 2, 12);
const settle = REGIME_RULES.settleMs;
const N = REGIME_RULES.windowBuckets;
const iso = (ms: number) => new Date(ms).toISOString();

function candle(t: number, p = 100): CandleBar {
  return { t: iso(t), o: String(p), c: String(p), h: String(p + 1), l: String(p - 1), v: null };
}

function series(regime: Regime): CandleBar[] {
  let p = 100;
  return Array.from({ length: N }, (_, i) => {
    if (regime === 'trend') p += 1;
    if (regime === 'unknown') p += i % 2 ? -1 : 1.59;
    return Array.from({ length: 4 }, (_, h) => candle(E - (N - i) * BUCKET_MS + h * HOUR_MS, p));
  }).flat();
}

function afterClose(hours: number) {
  return Array.from({ length: hours }, (_, i) => candle(E + i * HOUR_MS, 123 + i));
}

function funding(apr: number, latest24 = apr): FundingPoint[] {
  return Array.from({ length: 168 }, (_, i) => ({
    t: E / 1000 - i * 3600, rate1h: String((i < 24 ? latest24 : apr) / 8760),
  }));
}

function frame(regime: Regime, mode: Mode, overrides: Partial<RegimeInput> = {}): RegimeInput {
  return {
    candles: series(regime), interval: '1h', nowMs: E + settle, hour: { endMs: E },
    lastProcessedBucketEndMs: E - BUCKET_MS, lastGridStopMs: null, engineExit: null,
    phase: mode === 'carry' ? { inTrade: true, enteredAtMs: E - 168 * HOUR_MS, lastEvaluableAtMs: E }
      : { inTrade: false, lastExitAtMs: null },
    mode, funding: funding(0.12), liveApr: null, paused: false, killSwitch: false,
    foreignPositionsOrOrders: false, startInProgress: false, ...overrides,
  };
}

function decision(input: RegimeInput) {
  const result = decideRegime(input);
  assert.equal(result.kind, 'decision', JSON.stringify(result));
  return result;
}

function held(input: RegimeInput) {
  const result = decideRegime(input);
  assert.equal(result.kind, 'no_decision', JSON.stringify(result));
  assert.deepEqual(result.steps, []);
  return result;
}

test('Wilder records partial ATR seeds, includes the seed-completing DX, and handles zero movement', () => {
  const bars = Array.from({ length: 30 }, (_, i) => ({
    k: i, t: i * BUCKET_MS, end: (i + 1) * BUCKET_MS - HOUR_MS,
    h: 104 + i, l: 100 + i, o: 101 + i, c: 101 + i,
  }));
  const points = indicators(bars);
  assert.equal(points[0]?.atr, null);
  let seed = 0;
  for (let i = 1; i <= 14; i++) {
    seed += 4 / 14;
    assert.equal(points[i]?.atr, seed);
  }
  assert.equal(points[15]?.atr, (seed * 13 + 4) / 14);
  assert.equal(points[26]?.adx, null);
  assert.equal(points[27]?.adx, 100);
  const constant = indicators(bars.map(b => ({ ...b, o: 1, h: 1, l: 1, c: 1 })));
  assert.equal(constant[27]?.adx, 0);
  assert.equal(constant[27]?.atr, 0);
});

test('strict thresholds interrupt pending streaks, opposing candidates restart at one', () => {
  const adx = [19, 19, 20, 26, 26, 25, 19, 19, 26, 26, 26, 19, 19, 20, 19, 19, 19];
  const result = classify(adx.map((value, k) => ({ k, atr: 1, adx: value, end: (k + 1) * BUCKET_MS - HOUR_MS })));
  assert.deepEqual(result.map(p => p.regime), [...Array(10).fill('unknown'), ...Array(6).fill('trend'), 'range']);
});

test('all modes hold on a final unknown, including an open grid', () => {
  for (const mode of ['flat', 'carry', 'grid'] as const) {
    const result = held(frame('unknown', mode));
    assert.equal(result.reason, 'regime_unknown');
    assert.equal(result.lastProcessedBucketEndMs, E);
  }
});

test('hourly aggregation takes the first open and last close in each UTC bucket', () => {
  const bars = aggregate4h([
    { t: E, o: 6, h: 8, l: 4, c: 5 },
    { t: E + HOUR_MS, o: 5, h: 9, l: 3, c: 7 },
    { t: E + BUCKET_MS, o: 7, h: 8, l: 1, c: 2 },
  ]);
  assert.equal(bars.length, 2);
  assert.deepEqual(bars[0], { t: E, k: E / BUCKET_MS, end: E + HOUR_MS, o: 6, h: 9, l: 3, c: 7 });
});

test('mandatory settle delay rejects a partial last hour even with all four starts, then rereads the close', () => {
  const rows = Array.from({ length: N * 4 }, (_, i) => candle(E - (N * 4 - i) * HOUR_MS));
  rows.push({ ...candle(E), c: 'invalid' }); // In-progress bucket is discarded before parsing prices.
  const input = frame('range', 'flat', { interval: '1h', candles: rows, nowMs: E + 1000 });
  assert.equal(held(input).reason, 'settling');
  rows[N * 4 - 1] = { ...rows[N * 4 - 1]!, h: '121', c: '120' };
  const accepted = decision({ ...input, nowMs: E + settle });
  assert.equal(accepted.bucketEndMs, E);
  assert.ok(accepted.atr > 2);
  assert.ok(accepted.gridAtr !== null && accepted.gridAtr < accepted.atr);
});

test('contiguous exact window rejects gaps, duplicates, missing closes, invalid times and prices', () => {
  const bars = series('range');
  const input = frame('range', 'flat');
  function check(rows: CandleBar[], reason: string) {
    assert.equal(held({ ...input, candles: rows }).reason, reason);
  }
  check(bars.toSpliced(27, 1), 'candle_gap');
  check(bars.toSpliced(27, 0, bars[27]!), 'candle_gap');
  check(bars.slice(1), 'short_history');
  check(bars.slice(0, -1), 'missing_close');
  check(bars.toSpliced(0, 1, { ...bars[0]!, t: iso(E - N * BUCKET_MS + 1) }), 'unaligned_candle');
  check(bars.toSpliced(0, 1, { ...bars[0]!, t: 'x' }), 'invalid_candle');
  for (const patch of [{ l: '111' }, { o: '0' }, { c: '-1' }, { h: 'Infinity' }, { c: 'NaN' }, { o: '0x10' }])
    check(bars.toSpliced(15, 1, { ...bars[15]!, ...patch }), 'invalid_candle');
  assert.equal(parseCandle({ ...bars[0]!, t: '0' }), null);
  assert.deepEqual(decision({ ...input, candles: [candle(E - (N + 1) * BUCKET_MS, 9000), ...bars] }), decision(input));
  const hourly = Array.from({ length: N * 4 }, (_, i) => candle(E - (N * 4 - i) * HOUR_MS));
  const result = closedWindow(hourly.toSpliced(11, 1), E + settle);
  assert.deepEqual(result, { ok: false, reason: 'candle_gap' });
});

test('late complete close can be processed once, missing data does not consume it, superseded closes expire', () => {
  const input = frame('range', 'grid', { nowMs: E + 3 * HOUR_MS });
  const missing = held({ ...input, candles: input.candles.slice(0, -1) });
  assert.equal(missing.lastProcessedBucketEndMs, E - BUCKET_MS);
  const late = decision(input);
  assert.equal(late.decisionBoundaryMs, E);
  assert.equal(held(frame('range', 'flat', { nowMs: E + BUCKET_MS - 60_000 })).reason, 'stale_boundary');
  assert.deepEqual(late.steps, []);
  assert.equal(held({ ...input, lastProcessedBucketEndMs: late.lastProcessedBucketEndMs }).reason, 'already_processed');
  assert.equal(held({ ...input, nowMs: E + BUCKET_MS + settle }).reason, 'missing_close');
  const newer = { ...input, candles: [...input.candles, ...afterClose(4)], nowMs: E + BUCKET_MS + settle };
  assert.equal(held(newer).reason, 'ineligible_boundary');
  const fresh = decision({ ...newer, hour: { endMs: E + BUCKET_MS } });
  assert.equal(fresh.decisionBoundaryMs, E + BUCKET_MS);
  assert.equal(fresh.lastProcessedBucketEndMs, E + BUCKET_MS);
  assert.deepEqual(fresh.steps, []);
});

test('reset baselines the close without switching, even with an open engine', () => {
  for (const mode of ['grid', 'flat', 'carry'] as const) {
    const input = frame('trend', mode, { lastProcessedBucketEndMs: null });
    const reset = held(input);
    assert.equal(reset.reason, 'reset');
    assert.equal(reset.lastProcessedBucketEndMs, E);
    assert.equal(held({ ...input, lastProcessedBucketEndMs: reset.lastProcessedBucketEndMs }).reason, 'already_processed');
  }
});

test('pinned thresholds, panic entry veto and strict equality', () => {
  const r = REGIME_RULES.funding;
  assert.deepEqual([r.enterApr7d, r.exitBelowApr7d, r.minHoldHours, r.panicBelowApr24h], [0.05, 0, 168, -0.3]);
  const evaluated = decideFunding(funding(0.8), E + settle, { inTrade: false, lastExitAtMs: null }, r);
  const atPanic = { ...evaluated, averages: { ...evaluated.averages, h24: { ...evaluated.averages.h24, apr: -0.3 } } };
  assert.equal(carryEntryAllowed(atPanic, -0.3), true);
  assert.equal(carryEntryAllowed(atPanic, -0.30001), false);
  const result = decision(frame('trend', 'flat', { funding: funding(0.8, -0.4) }));
  assert.equal(result.target, 'flat');
  assert.deepEqual(result.steps, []);
});

test('mid-bucket hourly funding may enter from flat, never self-enters in range or re-evaluates an open grid', () => {
  const hour = { endMs: E + HOUR_MS };
  const input = frame('trend', 'flat', { lastProcessedBucketEndMs: E, hour, nowMs: hour.endMs + settle });
  assert.equal(decision({ ...input, funding: [] }).target, 'flat');
  assert.deepEqual(decision(input).steps, ['confirm_flat', 'enter_carry']);
  assert.deepEqual(decision({ ...input, candles: [...series('range'), ...afterClose(1)] }).steps, ['confirm_flat', 'start_grid']);
  assert.equal(held({ ...input, mode: 'grid' }).reason, 'already_processed');
});

test('funding entry uses observations in the 168h window and respects newest-point staleness', () => {
  const input = frame('trend', 'flat');
  const points = funding(0.12);
  assert.equal(decision({ ...input, funding: points.slice(0, 120) }).target, 'carry');
  assert.equal(decision({ ...input, funding: points.slice(0, 119) }).target, 'flat');
  assert.equal(decision({ ...input, funding: points.slice(4) }).target, 'flat');
});

test('transition plans exit in order through confirmed flat before starting the next engine', () => {
  assert.deepEqual(decision(frame('trend', 'grid')).steps,
    ['cancel_grid_orders', 'close_grid_position', 'remove_grid_stops', 'confirm_flat', 'enter_carry']);
  assert.deepEqual(decision(frame('trend', 'grid', { funding: [] })).steps,
    ['cancel_grid_orders', 'close_grid_position', 'remove_grid_stops', 'confirm_flat']);
  const defer = decision(frame('range', 'carry'));
  assert.deepEqual(defer.steps, ['exit_carry', 'confirm_flat']);
  assert.equal(defer.target, 'grid');
  assert.equal(defer.gridStartDeferred, true);
  assert.equal(defer.gridCentre, null);
  assert.equal(defer.gridAtr, null);
  const young = frame('range', 'carry', { phase: { inTrade: true, enteredAtMs: E, lastEvaluableAtMs: E } });
  assert.equal(decision(young).target, 'carry');
  assert.deepEqual(decision({ ...young, funding: funding(-0.4) }).steps, ['exit_carry', 'confirm_flat']);
  assert.deepEqual(decision(frame('trend', 'carry', { funding: funding(0.02) })).steps, []);
});

test('engine funding exits, stops and unfinished protective exits survive holds without starting a new engine', () => {
  const input = frame('range', 'carry', { candles: [] });
  const reasons = [
    [funding(-0.4), null, E, { action: 'exit_now', reason: 'panic' }],
    [funding(-0.02), null, E, { action: 'exit', reason: 'below_exit' }],
    [[], -0.4, E, { action: 'exit_now', reason: 'panic_live' }],
    [[], null, E - 7 * HOUR_MS, { action: 'exit', reason: 'no_data' }],
  ] as const;
  for (const [history, liveApr, lastEvaluableAtMs, expected] of reasons) {
    assert.deepEqual(held({ ...input, funding: history, liveApr,
      phase: { inTrade: true, enteredAtMs: E - 169 * HOUR_MS, lastEvaluableAtMs } }).protectiveExit, expected);
  }
  for (const engineExit of ['grid_stop', 'carry_exit', 'reconcile_exit'] as const) {
    const result = held(frame('range', engineExit === 'grid_stop' ? 'grid' : 'carry', { engineExit }));
    assert.equal(result.reason, 'exit_in_progress');
    assert.equal(result.protectiveExit, engineExit);
  }
  // A partial flatten may already report flat mode. The engine still owns recovery.
  assert.equal(held(frame('trend', 'flat', { engineExit: 'reconcile_exit' })).reason, 'exit_in_progress');
  for (const mode of ['grid', 'flat', 'carry'] as const) {
    const result = held(frame('range', mode, { engineExit: 'reconcile_exit', foreignPositionsOrOrders: true }));
    assert.equal(result.reason, 'foreign_positions');
    assert.equal(result.protectiveExit, 'reconcile_exit');
  }
});

test('Pause and kill switch strip starts and retain exits, confirmation and protective actions', () => {
  for (const flags of [{ paused: true }, { killSwitch: true }]) {
    const exit = decision(frame('range', 'carry', flags));
    assert.equal(exit.target, 'flat');
    assert.deepEqual(exit.steps, ['exit_carry', 'confirm_flat']);
    assert.deepEqual(decision(frame('trend', 'flat', flags)).steps, ['confirm_flat']);
    const flatRange = decision(frame('range', 'flat', flags));
    assert.deepEqual(flatRange.steps, ['confirm_flat']);
    assert.equal(flatRange.target, 'flat');
    assert.equal(flatRange.gridStartDeferred, false);
    assert.deepEqual(decision(frame('range', 'grid', flags)).steps, []);
    assert.deepEqual(decision(frame('range', 'carry', { ...flags, funding: funding(-0.4) })).protectiveExit,
      { action: 'exit_now', reason: 'panic' });
  }
});

test('grid ATR uses the previous bucket at E and the last closed bucket on later hourly starts', () => {
  const bars = series('range');
  bars[bars.length - 1] = { ...bars.at(-1)!, h: '125' };
  const close = decision(frame('range', 'flat', { candles: bars }));
  assert.ok(close.gridAtr !== null && close.gridAtr < close.atr);
  assert.equal(close.gridCentre, Number(bars.at(-1)!.c));
  for (const i of [1, 2, 3]) {
    const hour = { endMs: E + i * HOUR_MS };
    const tail = afterClose(i);
    const mid = decision(frame('range', 'flat', { hour, nowMs: hour.endMs + settle, candles: [...bars, ...tail] }));
    assert.equal(mid.gridAtr, mid.atr);
    assert.equal(mid.gridCentre, Number(tail.at(-1)!.c));
  }
  assert.equal(gridStartAtr(true, 2, null), 'missing_grid_atr');
  assert.equal(gridStartAtr(false, null, 2), 'missing_grid_atr');
  assert.equal(gridStartAtr(false, 0, 2), 0);
});

test('reconciled grid stop waits for the next hour and uses its close, retries name the same boundary', () => {
  const input = frame('range', 'flat', { nowMs: E + 23 * 60_000, lastGridStopMs: E + 22 * 60_000 });
  assert.equal(held(input).reason, 'await_stop_boundary');
  const hour = { endMs: E + HOUR_MS };
  const next = { ...input, nowMs: hour.endMs + settle, hour, candles: [...input.candles, ...afterClose(1)] };
  const rearm = decision(next);
  assert.equal(rearm.gridCentre, 123);
  assert.equal(rearm.decisionBoundaryMs, hour.endMs);
  assert.deepEqual(rearm.steps, ['confirm_flat', 'start_grid']);
  assert.deepEqual(decision(next), rearm);
  assert.equal(held({ ...next, lastGridStopMs: hour.endMs }).reason, 'await_stop_boundary');
});

test('hourly grid centre requires a settled, contiguous, validated run up to the decision hour', () => {
  const hour = { endMs: E + 3 * HOUR_MS };
  const history = series('range');
  const tail = afterClose(3);
  const input = frame('range', 'flat', { hour, nowMs: hour.endMs + settle, candles: [...history, ...tail] });
  assert.equal(held({ ...input, nowMs: hour.endMs + 1000 }).reason, 'settling');
  assert.equal(held({ ...input, candles: history }).reason, 'missing_close');
  assert.equal(held({ ...input, candles: [...history, ...tail.slice(1)] }).reason, 'candle_gap');
  assert.equal(held({ ...input, candles: [...history, tail[0]!, tail[0]!, ...tail.slice(1)] }).reason, 'candle_gap');
  assert.equal(held({ ...input, candles: [...history, ...tail.slice(0, -1), { ...tail[2]!, c: '777' }] }).reason, 'invalid_candle');
  const settled = decision(input);
  assert.equal(settled.gridCentre, 125);
  assert.equal(settled.gridStartDeferred, false);
});

test('carry entry requires evaluable funding and clears both average and live panic checks', () => {
  const all = funding(0.12);
  const thin24 = [...all.slice(0, 11), ...all.slice(24)];
  const input = frame('trend', 'flat');
  const evaluation = decideFunding(thin24, input.nowMs, input.phase, REGIME_RULES.funding);
  assert.equal(evaluation.decision.action, 'enter');
  assert.equal(evaluation.evaluable, false);
  assert.equal(evaluation.averages.h24.apr, null);
  for (const [history, liveApr] of [[thin24, null], [thin24, -0.4], [all, -0.4]] as const) {
    const wait = decision({ ...input, funding: history, liveApr });
    assert.equal(wait.target, 'flat');
    assert.deepEqual(wait.steps, []);
  }
  assert.equal(decision({ ...input, liveApr: -0.3 }).target, 'carry');
});

test('late carry-to-grid hold uses the bucket boundary even if the hold has elapsed by delivery', () => {
  const phase: RegimeInput['phase'] = { inTrade: true, enteredAtMs: E - 167 * HOUR_MS, lastEvaluableAtMs: E };
  const input = frame('range', 'carry', { phase, nowMs: E + HOUR_MS + settle, hour: { endMs: E + HOUR_MS } });
  const wait = decision(input);
  assert.equal(wait.target, 'carry');
  assert.deepEqual(wait.steps, []);
  const due = decision({ ...input, phase: { ...phase, enteredAtMs: E - 168 * HOUR_MS } });
  assert.equal(due.gridStartDeferred, true);
  assert.deepEqual(due.steps, ['exit_carry', 'confirm_flat']);
});

test('deferred Grid waits through partial exit recovery, then rechecks the range and uses a new hourly centre', () => {
  const exit = decision(frame('range', 'carry'));
  const flat = frame('range', 'flat', { lastProcessedBucketEndMs: exit.lastProcessedBucketEndMs,
    hour: { endMs: E + HOUR_MS }, nowMs: E + HOUR_MS + settle, candles: [...series('range'), ...afterClose(1)] });
  const recovery = held({ ...flat, engineExit: 'reconcile_exit' });
  assert.equal(recovery.protectiveExit, 'reconcile_exit');
  assert.equal(recovery.lastProcessedBucketEndMs, exit.lastProcessedBucketEndMs);
  const reconciled = decision(flat);
  assert.deepEqual(reconciled.steps, ['confirm_flat', 'start_grid']);
  assert.equal(reconciled.gridCentre, 123);
  assert.deepEqual(decision({ ...flat, candles: series('trend'), funding: [] }).steps, []);
});

test('an unconfirmed start blocks later plans while protective exits pass through', () => {
  const original = decision(frame('range', 'flat'));
  assert.ok(original.steps.includes('start_grid'));
  for (const hours of [1, 2]) {
    const endMs = E + hours * HOUR_MS;
    const input = frame('range', 'flat', { nowMs: endMs + settle, hour: { endMs },
      lastProcessedBucketEndMs: original.lastProcessedBucketEndMs, startInProgress: true });
    const pending = held(input);
    assert.equal(pending.reason, 'start_in_progress');
    assert.equal(pending.lastProcessedBucketEndMs, E);
  }
  const panic = held(frame('trend', 'carry', { funding: funding(-0.4), startInProgress: true }));
  assert.equal(panic.reason, 'start_in_progress');
  assert.deepEqual(panic.protectiveExit, { action: 'exit_now', reason: 'panic' });
});

test('invalid clocks, persisted ends, stop times and ineligible hourly boundaries preserve the cursor', () => {
  const input = frame('range', 'flat');
  const cases: [Partial<RegimeInput>, string][] = [
    [{ nowMs: NaN }, 'invalid_clock'], [{ lastGridStopMs: NaN }, 'invalid_state'],
    [{ lastProcessedBucketEndMs: E - 1 }, 'invalid_state'], [{ lastProcessedBucketEndMs: E + BUCKET_MS }, 'invalid_state'],
    [{ hour: { endMs: E - HOUR_MS } }, 'ineligible_boundary'], [{ hour: { endMs: E + HOUR_MS } }, 'ineligible_boundary'],
  ];
  for (const [overrides, reason] of cases) {
    const bad = { ...input, ...overrides };
    const result = held(bad);
    assert.equal(result.reason, reason);
    assert.equal(result.lastProcessedBucketEndMs, bad.lastProcessedBucketEndMs);
  }
});
