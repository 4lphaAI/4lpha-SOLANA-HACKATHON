import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BACKTEST_RULES, DEFAULT_NEUTRAL_CARRY, RESEARCH_RULES } from '../src/strategies/neutral-carry/config.ts';
import { decideFunding, describeFundingRules, fundingAverages } from '../src/strategies/neutral-carry/funding-rules.ts';
import type { FundingPoint } from '../src/venue/phoenix/types.ts';

const NOW = Date.UTC(2026, 11, 3, 12, 0, 0);
const HOUR = 3_600_000;
const apr = (a: number) => String(a / 8760);

/** `hours` hourly points ending at NOW, the rate given by fn(hoursAgo). */
function series(hours: number, fn: (hoursAgo: number) => number): FundingPoint[] {
  const out: FundingPoint[] = [];
  for (let h = hours - 1; h >= 0; h--) out.push({ t: Math.floor((NOW - h * HOUR) / 1000), rate1h: apr(fn(h)) });
  return out;
}
const flat = (a: number, hours = 200) => series(hours, () => a);
const OUT = { inTrade: false, lastExitAtMs: null } as const;

describe('funding averages', () => {
  it('annualises hourly rates x 8760 over trailing time windows', () => {
    const a = fundingAverages(flat(0.1), NOW, BACKTEST_RULES);
    assert.ok(Math.abs((a.d7.apr ?? 0) - 0.1) < 1e-9);
    assert.equal(a.d7.points, 168);
    assert.equal(a.h24.points, 24);
    assert.equal(a.stalenessHours, 0);
  });

  it('marks a window with too few points as null (gaps do not stretch it)', () => {
    const sparse = flat(0.1).filter((_, i) => i % 2 === 0); // ~84 points in 7 days
    assert.equal(fundingAverages(sparse, NOW, BACKTEST_RULES).d7.apr, null);
  });
});

describe('funding decision, default (backtest) rules', () => {
  const R = BACKTEST_RULES;

  it('is the default', () => {
    assert.equal(DEFAULT_NEUTRAL_CARRY.fundingRules.id, 'backtest-2026-12-03');
    assert.equal(R.enterApr7d, 0.05);
    assert.equal(R.exitBelowApr7d, 0);
    assert.equal(R.minHoldHours, 168);
    assert.equal(R.panicBelowApr24h, -0.3);
  });

  it('enters above 5 % a year on the 7-day average, stays out at or below', () => {
    assert.deepEqual(decideFunding(flat(0.051), NOW, OUT, R).decision, { action: 'enter' });
    assert.deepEqual(decideFunding(flat(0.05), NOW, OUT, R).decision, { action: 'stay_out', reason: 'below_entry' });
    assert.deepEqual(decideFunding(flat(-0.2), NOW, OUT, R).decision, { action: 'stay_out', reason: 'below_entry' });
  });

  it('does not enter on thin or stale data', () => {
    assert.deepEqual(decideFunding(flat(0.2, 100), NOW, OUT, R).decision, { action: 'stay_out', reason: 'insufficient_data' });
    const stale = flat(0.2).map((p) => ({ ...p, t: p.t - 4 * 3600 }));
    assert.deepEqual(decideFunding(stale, NOW, OUT, R).decision, { action: 'stay_out', reason: 'insufficient_data' });
    assert.deepEqual(decideFunding([], NOW, OUT, R).decision, { action: 'stay_out', reason: 'insufficient_data' });
  });

  it('holds below the exit line until the minimum hold, then exits', () => {
    const early = { inTrade: true, enteredAtMs: NOW - 100 * HOUR, lastEvaluableAtMs: NOW } as const;
    const late = { inTrade: true, enteredAtMs: NOW - 169 * HOUR, lastEvaluableAtMs: NOW } as const;
    assert.deepEqual(decideFunding(flat(-0.01), NOW, early, R).decision, { action: 'hold', reason: 'min_hold' });
    assert.deepEqual(decideFunding(flat(-0.01), NOW, late, R).decision, { action: 'exit', reason: 'below_exit' });
    assert.deepEqual(decideFunding(flat(0.02), NOW, late, R).decision, { action: 'hold', reason: 'rules_met' });
  });

  it('exits at once when the 24-hour average is below -30 % a year, even inside the minimum hold', () => {
    const pts = series(200, (h) => (h < 24 ? -0.5 : 0.2));
    const justIn = { inTrade: true, enteredAtMs: NOW - 2 * HOUR, lastEvaluableAtMs: NOW } as const;
    assert.deepEqual(decideFunding(pts, NOW, justIn, R).decision, { action: 'exit_now', reason: 'panic' });
  });

  it('in a trade without usable data: holds up to 6 hours, then exits (ruled), and panics on the live rate', () => {
    const since = (h: number) => ({ inTrade: true, enteredAtMs: NOW - 300 * HOUR, lastEvaluableAtMs: NOW - h * HOUR }) as const;
    const staleBy = (h: number) => flat(0.1).map((p) => ({ ...p, t: p.t - h * 3600 }));
    assert.deepEqual(decideFunding(staleBy(4), NOW, since(4), R).decision, { action: 'hold', reason: 'insufficient_data' });
    assert.deepEqual(decideFunding(staleBy(7), NOW, since(7), R).decision, { action: 'exit', reason: 'no_data' });
    assert.deepEqual(decideFunding(staleBy(4), NOW, since(4), R, -0.5).decision, { action: 'exit_now', reason: 'panic_live' });
    assert.deepEqual(decideFunding(staleBy(4), NOW, since(4), R, -0.1).decision, { action: 'hold', reason: 'insufficient_data' });
  });

  it('one empty answer does not exit at once; a long gap does', () => {
    assert.deepEqual(decideFunding([], NOW, { inTrade: true, enteredAtMs: NOW - 300 * HOUR, lastEvaluableAtMs: NOW - HOUR }, R).decision, { action: 'hold', reason: 'insufficient_data' });
    assert.deepEqual(decideFunding([], NOW, { inTrade: true, enteredAtMs: NOW - 300 * HOUR, lastEvaluableAtMs: NOW - 7 * HOUR }, R).decision, { action: 'exit', reason: 'no_data' });
  });

  it('fresh but thin history cannot hold forever', () => {
    const thin = series(168, () => -0.1).filter((_, i) => i % 2 === 1); // 84 points, newest fresh
    const e = decideFunding(thin, NOW, { inTrade: true, enteredAtMs: NOW - 300 * HOUR, lastEvaluableAtMs: NOW - 7 * HOUR }, R);
    assert.equal(e.evaluable, false);
    assert.deepEqual(e.decision, { action: 'exit', reason: 'no_data' });
  });

  it('reports whether the history was usable, so the caller can record it', () => {
    assert.equal(decideFunding(flat(0.1), NOW, OUT, R).evaluable, true);
    assert.equal(decideFunding(flat(0.1, 100), NOW, OUT, R).evaluable, false);
  });
});

describe('funding decision, research rules (alternative)', () => {
  const R = RESEARCH_RULES;

  it('also needs the 3-day and 24-hour conditions to enter', () => {
    assert.deepEqual(decideFunding(flat(0.09), NOW, OUT, R).decision, { action: 'enter' });
    const negDay = series(200, (h) => (h < 24 ? -0.01 : 0.12));
    assert.deepEqual(decideFunding(negDay, NOW, OUT, R).decision, { action: 'stay_out', reason: 'below_entry' });
    assert.deepEqual(decideFunding(flat(0.07), NOW, OUT, R).decision, { action: 'stay_out', reason: 'below_entry' });
  });

  it('waits 48 hours after an exit', () => {
    assert.deepEqual(decideFunding(flat(0.2), NOW, { inTrade: false, lastExitAtMs: NOW - 47 * HOUR }, R).decision, { action: 'stay_out', reason: 'cooldown' });
    assert.deepEqual(decideFunding(flat(0.2), NOW, { inTrade: false, lastExitAtMs: NOW - 49 * HOUR }, R).decision, { action: 'enter' });
  });

  it('exits after the hold when the 3-day average turns negative', () => {
    const pts = series(200, (h) => (h < 72 ? -0.02 : 0.15));
    assert.deepEqual(decideFunding(pts, NOW, { inTrade: true, enteredAtMs: NOW - 200 * HOUR, lastEvaluableAtMs: NOW }, R).decision, { action: 'exit', reason: 'below_exit' });
  });
});

describe('rule text', () => {
  it('is generated from the rule set the engine runs', () => {
    const text = describeFundingRules(BACKTEST_RULES).join(' ');
    assert.match(text, /above 5 % a year/);
    assert.match(text, /below 0 % a year, after at least 7 days/);
    assert.match(text, /below -30 % a year/);
    assert.doesNotMatch(text, /Waits/);
    assert.match(describeFundingRules(RESEARCH_RULES).join(' '), /above 8 % a year.*3-day average is at least 5 %.*Waits 48 hours/);
  });
});
