import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { CandleBar } from '../src/venue/phoenix/types.ts';
import { aggregate4h, closedWindow, parseCandle, type PriceBar } from '../src/strategies/regime/candles.ts';
import { classify, targetMode, type Regime, type ModeInputs, type Mode } from '../src/strategies/regime/classifier.ts';
import { BUCKET_MS, HOUR_MS, REGIME_RULES } from '../src/strategies/regime/config.ts';
import { indicators } from '../src/strategies/regime/indicators.ts';

interface Point { k: number; regime: Regime; atr: number | null; adx: number | null }
interface CoinReference {
  rows: number; lastTimestamp: number; sha256: string; buckets: number; firstKey: number; lastKey: number;
  runs: { k: number; regime: Regime }[]; samples: Point[];
}
interface Reference {
  slice: { hourly: PriceBar[]; expected: Point[] };
  modes: (ModeInputs & { target: Mode })[];
  coins: Record<string, CoinReference>;
}
const fixture: Reference = JSON.parse(readFileSync(new URL('./fixtures/regime/backtest-reference.json', import.meta.url), 'utf8'));
const configuredDir = process.env.REGIME_BACKTEST_DATA_DIR;
const dataDir = configuredDir
  ?? fileURLToPath(new URL('../docs/internal/research/backtest/data/', import.meta.url));
const dirStat = statSync(dataDir, { throwIfNoEntry: false });
if (configuredDir !== undefined) assert.ok(dirStat, 'REGIME_BACKTEST_DATA_DIR does not exist: ' + dataDir);
if (dirStat) assert.ok(dirStat.isDirectory(), 'Expected cache directory: ' + dataDir);
const skip = dirStat ? false : 'regime hourly cache absent';

function readerShape(row: PriceBar): CandleBar {
  return { t: new Date(row.t).toISOString(), o: String(row.o), h: String(row.h), l: String(row.l), c: String(row.c), v: null };
}

function fullCore(rows: CandleBar[]) {
  const parsed = rows.map(row => {
    const bar = parseCandle(row);
    assert.ok(bar, 'Invalid reader candle: ' + row.t);
    return bar;
  });
  return classify(indicators(aggregate4h(parsed)));
}

function loadCoin(coin: string, ref: CoinReference) {
  const bytes = readFileSync(path.join(dataDir, 'bn_' + coin + 'USDT_1h.json'));
  assert.equal(createHash('sha256').update(bytes).digest('hex'), ref.sha256, coin + ' cache SHA-256');
  const rows: PriceBar[] = JSON.parse(bytes.toString());
  assert.equal(rows.length, ref.rows, coin + ' row count');
  assert.equal(rows.at(-1)?.t, ref.lastTimestamp, coin + ' last price timestamp');
  return rows;
}

function expand(ref: CoinReference): Regime[] {
  assert.equal(ref.runs[0]?.k, ref.firstKey);
  let run = 0;
  return Array.from({ length: ref.buckets }, (_, i) => {
    if (ref.runs[run + 1]?.k === ref.firstKey + i) run++;
    return ref.runs[run]!.regime;
  });
}

test('embedded hourly slice agrees exactly on each regime, ATR and ADX', () => {
  const points = fullCore(fixture.slice.hourly.map(readerShape));
  assert.deepEqual(points.map(({ k, regime, atr, adx }) => ({ k, regime, atr, adx })), fixture.slice.expected);
  assert.equal(new Set(points.map(p => p.regime)).size, 3);
});

test('mode and cadence match all 144 distinct script cases with the documented unknown guard', () => {
  // Synthetic 7-day APR is 0.06 or 0, so only the 24h panic sets carryExit.
  // The table covers both boolean values. Funding exit causes are tested separately.
  const cases = new Set<string>();
  for (const { target, ...inputs } of fixture.modes) {
    cases.add(JSON.stringify(inputs));
    assert.equal(targetMode(inputs), inputs.regime === 'unknown' ? 'regime_unknown' : target, JSON.stringify(inputs));
  }
  assert.equal(fixture.modes.length, 144);
  assert.equal(cases.size, 144);
});

test('full cache agrees on every regime and each sampled ADX and ATR', { skip }, t => {
  for (const [coin, ref] of Object.entries(fixture.coins)) {
    const points = fullCore(loadCoin(coin, ref).map(readerShape));
    assert.equal(points.length, ref.buckets);
    assert.equal(points[0]?.k, ref.firstKey);
    assert.equal(points.at(-1)?.k, ref.lastKey);
    const expected = expand(ref);
    for (const [i, p] of points.entries()) {
      assert.equal(p.k, ref.firstKey + i);
      assert.equal(p.regime, expected[i], coin + ' bucket ' + p.k);
    }
    for (const sample of ref.samples) {
      const p = points[sample.k - ref.firstKey]!;
      assert.equal(p.atr, sample.atr, coin + ' ATR at ' + sample.k);
      assert.equal(p.adx, sample.adx, coin + ' ADX at ' + sample.k);
    }
    t.diagnostic(coin + ' full ' + points.length + '/' + ref.buckets);
  }
});

test('guarded fixed-window replay matches full-history regime at every eligible endpoint', { skip }, t => {
  const hours = REGIME_RULES.windowBuckets * BUCKET_MS / HOUR_MS;
  for (const [coin, ref] of Object.entries(fixture.coins)) {
    const rows = loadCoin(coin, ref);
    const candles = rows.map(readerShape);
    const first = rows.findIndex(row => row.t % BUCKET_MS === 0);
    const total = Math.floor((rows.length - first - hours) / 4) + 1;
    const expected = expand(ref);
    let matched = 0;
    for (let start = first; start + hours <= rows.length; start += 4) {
      const end = rows[start + hours - 1]!.t + HOUR_MS;
      const window = closedWindow(candles.slice(start, start + hours), end + REGIME_RULES.settleMs);
      assert.ok(window.ok, coin + ' invalid window at ' + end);
      const last = classify(indicators(window.buckets)).at(-1)!;
      assert.equal(last.regime, expected[last.k - ref.firstKey], coin + ' trailing end ' + end);
      matched++;
    }
    assert.equal(matched, total);
    t.diagnostic(coin + ' trailing ' + matched + '/' + total);
  }
});
