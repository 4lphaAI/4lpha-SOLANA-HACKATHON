import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { MARKETS, type Market } from '../../domain/markets.ts';
import type { HourBar } from './simulate.ts';

export interface GridHistory {
  market: Market;
  source: string;
  bars: readonly HourBar[];
  funding: ReadonlyMap<number, number>;
}

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** Decode flat [t,o,h,l,c,...] and [hour,rate,...] records. Validate before publishing a market. */
export function decodeGridHistory(market: Market, value: unknown): GridHistory {
  if (!value || typeof value !== 'object' || !('market' in value) || value.market !== market
      || !('source' in value) || typeof value.source !== 'string' || !value.source.trim()
      || !('bars' in value) || !Array.isArray(value.bars) || !value.bars.length || value.bars.length % 5
      || !('funding' in value) || !Array.isArray(value.funding) || value.funding.length % 2) {
    throw new TypeError(`Invalid grid history for ${market}`);
  }
  const prices: readonly unknown[] = value.bars;
  const rates: readonly unknown[] = value.funding;
  const bars: HourBar[] = [];
  let previous = -Infinity;
  for (let i = 0; i < prices.length; i += 5) {
    const t = prices[i], o = prices[i + 1], h = prices[i + 2], l = prices[i + 3], c = prices[i + 4];
    if (!finite(t) || !Number.isSafeInteger(t) || Math.abs(t) > 8.64e15 || t <= previous
        || !finite(o) || !finite(h) || !finite(l) || !finite(c)
        || l <= 0 || h < Math.max(o, c) || l > Math.min(o, c)) {
      throw new RangeError(`Invalid ${market} candle at index ${i / 5}`);
    }
    bars.push({ t, o, h, l, c });
    previous = t;
  }
  const funding = new Map<number, number>();
  previous = -Infinity;
  for (let i = 0; i < rates.length; i += 2) {
    const hour = rates[i], rate = rates[i + 1];
    if (!finite(hour) || !Number.isSafeInteger(hour) || hour <= previous || !finite(rate)) {
      throw new RangeError(`Invalid ${market} funding at index ${i / 2}`);
    }
    funding.set(hour, rate);
    previous = hour;
  }
  return { market, source: value.source, bars, funding };
}

export function loadGridHistory(dir: string | URL): Map<Market, GridHistory> {
  const folder = typeof dir === 'string' ? dir : fileURLToPath(dir);
  const histories = new Map<Market, GridHistory>();
  for (const market of MARKETS) {
    try {
      const json = gunzipSync(readFileSync(join(folder, market + '.json.gz'))).toString('utf8');
      histories.set(market, decodeGridHistory(market, JSON.parse(json)));
    } catch {
      // One missing or damaged market must not hide valid measurements for the others.
    }
  }
  return histories;
}
