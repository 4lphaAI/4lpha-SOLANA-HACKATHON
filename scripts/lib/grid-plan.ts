import { isMarket } from '../../src/domain/markets.ts';
import { formatScaled, parseScaled, parseUInt } from '../../src/lib/decimal.ts';
import { MAX_AMOUNT_MICRO, MIN_AMOUNT_MICRO } from '../../src/strategies/neutral-carry/config.ts';
import { findGridPreset, GRID_LEVERAGE_OPTIONS, MAX_GRID_COUNT, MIN_GRID_COUNT } from '../../src/strategies/grid/config.ts';
import { planGridCustom, ticksToUsd, type GridMarketFacts } from '../../src/strategies/grid/plan.ts';
import type { GridNormalizedDraft } from '../../src/strategies/grid/validate.ts';

export class WorkerRefusal extends Error {}

function fields(v: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v) || Object.keys(v).some(k => !keys.includes(k))) {
    throw new WorkerRefusal('Expected the normalized Grid draft from validation');
  }
  return v as Record<string, unknown>;
}
function price(v: unknown): string {
  if (typeof v !== 'string' || !/^\d{1,24}(?:\.\d{1,6})?$/.test(v)) throw new WorkerRefusal('Invalid normalized price');
  return v;
}

export function approvedDraft(raw: unknown): GridNormalizedDraft {
  const d = fields(raw, ['strategyId', 'market', 'preset', 'amountMicro', 'range', 'params', 'stops']);
  const r = fields(d.range, ['lowerPrice', 'upperPrice', 'gridCount']);
  const s = fields(d.stops, ['lowerPrice', 'upperPrice']);
  const p = fields(d.params, ['leverage']);
  const amount = parseUInt(d.amountMicro);
  const preset = findGridPreset(d.preset);
  if (d.strategyId !== 'grid' || !isMarket(d.market) || (d.preset !== null && !preset) ||
      amount === null || amount < MIN_AMOUNT_MICRO || amount > MAX_AMOUNT_MICRO ||
      typeof p.leverage !== 'number' || !GRID_LEVERAGE_OPTIONS.includes(p.leverage) ||
      typeof r.gridCount !== 'number' || !Number.isInteger(r.gridCount) || r.gridCount < MIN_GRID_COUNT || r.gridCount > MAX_GRID_COUNT) {
    throw new WorkerRefusal('Invalid normalized Grid parameters');
  }
  return { strategyId: 'grid', market: d.market, preset: preset?.id ?? null, amountMicro: String(amount),
    range: { lowerPrice: price(r.lowerPrice), upperPrice: price(r.upperPrice), gridCount: r.gridCount },
    stops: { lowerPrice: price(s.lowerPrice), upperPrice: price(s.upperPrice) }, params: { leverage: p.leverage } };
}

export function rebuildPlan(d: GridNormalizedDraft, facts: GridMarketFacts, markPrice: string) {
  const result = planGridCustom({ ...facts, ...d.range, ...d.params, markPrice, amountMicro: BigInt(d.amountMicro),
    stopLowerPrice: d.stops.lowerPrice, stopUpperPrice: d.stops.upperPrice });
  if (!result.ok) throw new WorkerRefusal('Approved grid cannot be rebuilt: ' + result.reason);
  const p = result.plan;
  for (const [ticks, usd] of [[p.lowerTicks, d.range.lowerPrice], [p.upperTicks, d.range.upperPrice],
    [p.stopLowerTicks, d.stops.lowerPrice], [p.stopUpperTicks, d.stops.upperPrice]] as const) {
    if (ticksToUsd(p, ticks) !== formatScaled(parseScaled(usd, 6)!, 6)) throw new WorkerRefusal('Rebuilding would change an approved price');
  }
  return p;
}
