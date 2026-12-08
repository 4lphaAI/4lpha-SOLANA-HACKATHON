import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { isMarket, type Market } from '../src/domain/markets.ts';
import { loadGridHistory } from '../src/strategies/grid/history.ts';
import type { HourBar } from '../src/strategies/grid/simulate.ts';
import { DCA_SHAPES, type DcaShape, type DcaSide } from '../src/strategies/futures-dca/config.ts';
import { dcaDistribution, makeLadder, replayWindow, weeklyWindows, type DcaSimSetup } from '../src/strategies/futures-dca/simulate.ts';
import codex from './fixtures/futures-dca-codex-replay.json' with { type: 'json' };

const HOUR = 3_600_000;
const historyDir = new URL('../data/grid-history/', import.meta.url);
const histories = loadGridHistory(historyDir);
const utc = (d: string) => Date.parse(d + 'T00:00:00Z');

function shapeOf(preset: string): { shape: DcaShape; side: DcaSide } {
  const m = /^r2-(.+)-(long|short)$/.exec(preset);
  if (!m) throw new Error('unknown preset ' + preset);
  const id = m[1]!.replace(/^manual-/, 'ladder-');
  const shape = DCA_SHAPES.find((s) => s.id === id);
  if (!shape) throw new Error('unknown shape ' + id);
  return { shape, side: m[2] as DcaSide };
}

function near(actual: number, expected: number, what: string) {
  // Codex's fixture is rounded to 8 decimals.
  assert.ok(Math.abs(actual - expected) <= 1e-8, `${what}: ${actual} differs from ${expected}`);
}

test('the stored history is the exact data Codex replayed (hashes)', () => {
  for (const [market, hash] of Object.entries(codex.hashes)) {
    const digest = createHash('sha256').update(readFileSync(new URL(market + '.json.gz', historyDir))).digest('hex');
    assert.equal(digest, hash, market);
  }
});

test('the named shapes carry Codex params exactly', () => {
  for (const row of codex.rows) {
    const { shape, side } = shapeOf(row.preset);
    const p = row.params;
    assert.equal(side, p.side);
    assert.equal(shape.stepBps, Math.round(p.step * 100));
    assert.equal(shape.takeProfitBps, Math.round(p.tp * 100));
    assert.equal(shape.stopLossBps, Math.round(p.sl * 100));
    assert.equal(shape.stepScalePct, Math.round(p.sm * 100));
    assert.equal(shape.adds, p.n);
    assert.equal(shape.baseWeight, p.base);
    assert.equal(shape.addWeight, p.dca);
    assert.equal(p.am, 1);
    assert.equal(row.leverage, p.lev);
  }
});

test('the replay reproduces Codex distributions window by window (training, validation, test)', () => {
  for (const row of codex.rows) {
    assert.ok(isMarket(row.market));
    const market: Market = row.market;
    const history = histories.get(market);
    assert.ok(history, market);
    const { shape, side } = shapeOf(row.preset);
    const setup: DcaSimSetup = { market, side, leverage: row.leverage, shape };
    const label = `${market} ${row.preset} ${row.leverage}x`;
    const periods = {
      training: weeklyWindows(history, utc(codex.periods.training[0]!), utc(codex.periods.training[1]!)),
      validation: weeklyWindows(history, utc(codex.periods.validation[0]!), utc(codex.periods.validation[1]!)),
      test: weeklyWindows(history, utc(codex.periods.test[0]!), utc(codex.periods.test[1]!)),
    };
    for (const name of ['training', 'validation', 'test'] as const) {
      const expected = row[name];
      const actual = dcaDistribution(periods[name], history.funding, setup);
      if (expected === null) {
        assert.equal(actual, null, `${label} ${name} has no windows in Codex`);
        continue;
      }
      assert.ok(actual, `${label} ${name}`);
      assert.equal(actual.windows, expected.windows, `${label} ${name} windows`);
      assert.equal(actual.omitted, expected.omitted, `${label} ${name} omitted`);
      for (const k of ['meanReturn', 'median', 'p10', 'worst', 'best', 'positiveShare', 'stoppedShare'] as const) {
        near(actual[k], expected[k], `${label} ${name} ${k}`);
      }
      assert.equal(actual.riskEvents, expected.riskEvents, `${label} ${name} riskEvents`);
      const capital = shape.baseWeight + shape.adds * shape.addWeight;
      near(actual.minOrderShare * capital, expected.minOrderUsdc, `${label} ${name} minOrderUsdc`);
    }
    const t = row.test;
    const set = periods.test;
    assert.deepEqual(set.windows.map((w) => new Date(w[0]!.t).toISOString().slice(0, 10)), t.windowStarts, `${label} window starts`);
    const dist = dcaDistribution(set, history.funding, setup);
    assert.ok(dist);
    dist.returns.forEach((r, i) => near(r, t.returns[i]!, `${label} window ${t.windowStarts[i]}`));
  }
});

// ---------------------------------------------------------------- hand-made windows (rules, not data)

const flat = (hours: number, price: number): HourBar[] =>
  Array.from({ length: hours }, (_, h) => ({ t: h * HOUR, o: price, h: price, l: price, c: price }));
const zeroFunding = (bars: readonly HourBar[]) => new Map(bars.map((b) => [b.t / HOUR, 0]));
const longSetup = (shape: Partial<DcaShape> = {}): DcaSimSetup => ({
  market: 'SOL', side: 'long', leverage: 1,
  shape: { stepBps: 100, stepScalePct: 100, adds: 2, baseWeight: 20, addWeight: 15, takeProfitBps: 100, stopLossBps: 1000, ...shape },
});

test('ladder offsets compound by the step scale and margins follow the weights (volume scale 1)', () => {
  const l = makeLadder({ stepBps: 150, stepScalePct: 120, adds: 3, baseWeight: 30, addWeight: 20, takeProfitBps: 150, stopLossBps: 1500 });
  assert.deepEqual(l.offsets.map((o) => Number(o.toFixed(10))), [0, 0.015, 0.033, 0.0546]);
  assert.deepEqual(l.margin.map((m) => Number(m.toFixed(10))), [30 / 90, 20 / 90, 20 / 90, 20 / 90].map((m) => Number(m.toFixed(10))));
});

test('a take profit re-enters at the next hourly open; a stop loss stays flat to the end', () => {
  // Hour 0 opens at 100; hour 1 trades up through the take profit; hour 2 opens a new round.
  const bars: HourBar[] = [
    { t: 0, o: 100, h: 100, l: 100, c: 100 },
    { t: HOUR, o: 100, h: 102, l: 100, c: 101 },
    { t: 2 * HOUR, o: 101, h: 101, l: 101, c: 101 },
  ];
  const r = replayWindow(bars, zeroFunding(bars), longSetup());
  assert.equal(r.takes, 1);
  assert.equal(r.end, null);
  // A crash through every add and the stop: the window ends flat with end = 'stop' and no new round.
  const crash: HourBar[] = [
    { t: 0, o: 100, h: 100, l: 100, c: 100 },
    { t: HOUR, o: 100, h: 100, l: 80, c: 80 },
    ...flat(5, 120).map((b, i) => ({ ...b, t: (i + 2) * HOUR })),
  ];
  const s = replayWindow(crash, zeroFunding(crash), longSetup());
  assert.equal(s.end, 'stop');
  assert.equal(s.takes, 0);
  assert.equal(s.totalAdds, 2);
  assert.ok(s.ret < 0);
});

test('a short mirrors the long: adds above, take profit below', () => {
  const bars: HourBar[] = [
    { t: 0, o: 100, h: 100, l: 100, c: 100 },
    { t: HOUR, o: 100, h: 101.5, l: 100, c: 101.5 },
    { t: 2 * HOUR, o: 101.5, h: 101.5, l: 99, c: 99 },
  ];
  const r = replayWindow(bars, zeroFunding(bars), { ...longSetup(), side: 'short' });
  assert.equal(r.totalAdds, 1);
  assert.equal(r.takes, 1);
});
