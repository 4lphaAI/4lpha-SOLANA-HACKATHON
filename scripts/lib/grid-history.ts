import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HYPERLIQUID_COIN, type Market } from '../../src/domain/markets.ts';
import { decodeGridHistory } from '../../src/strategies/grid/history.ts';

function rawRows(dir: string, name: string): Record<string, unknown>[] {
  const rows: unknown = JSON.parse(readFileSync(join(dir, name), 'utf8'));
  if (!Array.isArray(rows) || !rows.every(r => r !== null && typeof r === 'object' && !Array.isArray(r))) {
    throw new TypeError(`Invalid raw data in ${name}`);
  }
  return rows;
}

export function readRawGridHistory(dir: string, market: Market) {
  const candles = rawRows(dir, `bn_${market}USDT_1h.json`);
  const rates = rawRows(dir, `hl_${HYPERLIQUID_COIN[market]}_funding.json`);
  const compact = {
    market, source: 'Binance USDT-M futures 1h candles; Hyperliquid hourly funding',
    bars: candles.flatMap(({ t, o, h, l, c }) => [t, o, h, l, c]),
    funding: rates.flatMap(({ t, rate }) => {
      if (typeof t !== 'number' || !Number.isSafeInteger(t)) throw new RangeError('Invalid funding timestamp');
      return [Math.floor(t / 3_600_000), rate];
    }),
  };
  return { compact, history: decodeGridHistory(market, compact) };
}
