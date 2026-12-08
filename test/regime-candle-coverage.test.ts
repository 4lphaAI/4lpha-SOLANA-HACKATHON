import assert from 'node:assert/strict';
import { test } from 'node:test';
import { coverage } from '../scripts/lib/regime-candle-coverage.ts';
import { HOUR_MS, REGIME_RULES } from '../src/strategies/regime/config.ts';
import type { CandleBar } from '../src/venue/phoenix/types.ts';

const end = Date.UTC(2026, 11, 4, 12);
const settled = end + REGIME_RULES.settleMs;
const iso = (ms: number) => new Date(ms).toISOString();

function candle(open: number): CandleBar {
  return { t: iso(open), o: '100', h: '102', l: '99', c: '101', v: null };
}

function series(hours: number, boundary = end): CandleBar[] {
  return Array.from({ length: hours }, (_, i) => candle(boundary - (hours - i) * HOUR_MS));
}

test('full 1,000-hour run extends beyond the diagnostic window', () => {
  const rows = series(1000);
  const result = coverage('SOL', rows, settled);
  assert.equal(result.market, 'SOL');
  assert.equal(result.latestSettledClose, iso(end));
  assert.equal(result.runHours, 1000);
  assert.equal(result.completeBuckets, 250);
  assert.equal(result.firstOpen, rows[0]!.t);
  assert.equal(result.lastOpen, rows.at(-1)!.t);
  assert.ok(result.covers180 && result.covers240);
  for (const list of [result.missing, result.duplicates, result.unaligned, result.invalid]) {
    assert.deepEqual(list, { count: 0, openTimes: [] });
  }
});

test('at a 4h boundary, coverage changes at 720 and 960 hours and lists retain the uncapped count', () => {
  for (const hours of [719, 720, 959, 960]) {
    const result = coverage('BTC', series(hours), settled);
    assert.equal(result.runHours, hours);
    assert.equal(result.covers180, hours >= 720);
    assert.equal(result.covers240, hours >= 960);
    assert.equal(result.missing.count, 960 - hours);
    assert.equal(result.missing.openTimes.length, Math.min(50, 960 - hours));
  }
});

test('one missing hour breaks the run and is reported at its expected open', () => {
  const rows = series(960);
  const [gap] = rows.splice(400, 1);
  const result = coverage('ETH', rows, settled);
  assert.equal(result.runHours, 559);
  assert.equal(result.firstOpen, rows[400]!.t);
  assert.deepEqual(result.missing, { count: 1, openTimes: [gap!.t] });
});

test('repeated opens break the run and count as one duplicated hour', () => {
  const rows = series(960);
  const repeated = rows[950]!;
  rows.splice(950, 0, repeated, repeated);
  const result = coverage('HYPE', rows, settled);
  assert.equal(result.runHours, 9);
  assert.deepEqual(result.duplicates, { count: 1, openTimes: [repeated.t] });
  assert.equal(result.missing.count, 0);
});

test('an extra unaligned timestamp interrupts an otherwise complete hourly sequence', () => {
  const rows = series(960);
  const extra = candle(end - 4 * HOUR_MS + 60_000);
  rows.splice(957, 0, extra);
  const result = coverage('SOL', rows, settled);
  assert.equal(result.runHours, 3);
  assert.deepEqual(result.unaligned, { count: 1, openTimes: [extra.t] });
  assert.equal(result.missing.count, 0);
});

test('invalid hourly OHLC is present but unusable, using regime parser rules', () => {
  for (const invalidPrice of [{ h: '98' }, { c: '0x64' }]) {
    const rows = series(960);
    rows[900] = { ...rows[900]!, ...invalidPrice };
    const result = coverage('SOL', rows, settled);
    assert.equal(result.runHours, 59);
    assert.deepEqual(result.invalid, { count: 1, openTimes: [rows[900]!.t] });
    assert.equal(result.missing.count, 0);
  }
});

test('clock excludes the unsettled last hour and the in-progress hour even when both are present', () => {
  const rows = series(961);
  rows.push(candle(end));
  const pending = coverage('SOL', rows, settled - 1);
  assert.equal(pending.latestSettledClose, iso(end - HOUR_MS));
  assert.equal(pending.runHours, 960);
  assert.equal(pending.lastOpen, iso(end - 2 * HOUR_MS));
  assert.equal(coverage('SOL', rows, settled).runHours, 961);
});

test('missing latest settled hour gives an empty run rather than falling back', () => {
  const result = coverage('SOL', series(960).slice(0, -1), settled);
  assert.deepEqual([result.runHours, result.firstOpen, result.lastOpen, result.completeBuckets], [0, null, null, 0]);
  assert.deepEqual(result.missing, { count: 1, openTimes: [iso(end - HOUR_MS)] });
});

test('aligned 4h count discards partial buckets at both ends when H is between 4h boundaries', () => {
  const boundary = end + 3 * HOUR_MS;
  const result = coverage('ETH', series(960, boundary), boundary + REGIME_RULES.settleMs);
  assert.equal(result.runHours, 960);
  assert.equal(result.completeBuckets, 239);
  assert.equal(result.covers240, false);
});

test('one hour after a 4h boundary, 721 hours are needed for 180 complete buckets', () => {
  const boundary = end + HOUR_MS;
  for (const [hours, buckets, covered] of [[720, 179, false], [721, 180, true]] as const) {
    const result = coverage('ETH', series(hours, boundary), boundary + REGIME_RULES.settleMs);
    assert.equal(result.runHours, hours);
    assert.equal(result.completeBuckets, buckets);
    assert.equal(result.covers180, covered);
  }
});

test('defects before the 960-hour diagnostic window can shorten a longer run', () => {
  const rows = series(1000);
  rows.splice(9, 1);
  const result = coverage('BTC', rows, settled);
  assert.equal(result.runHours, 990);
  assert.deepEqual(result.missing, { count: 0, openTimes: [] });
});
