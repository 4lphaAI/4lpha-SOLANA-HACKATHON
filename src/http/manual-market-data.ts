import { Hono } from 'hono';
import { isMarket } from '../domain/markets.ts';
import type { MarketDataService } from '../services/market-data.ts';
import { CANDLE_MS, type CandleInterval } from '../venue/phoenix/types.ts';
import { AppError, ok } from './envelope.ts';

function market(symbol: string) {
  if (!isMarket(symbol)) throw new AppError('not_found', 'Unknown market.');
  return symbol;
}

function count(raw: string | undefined, fallback: number, name: string) {
  if (raw === undefined) return fallback;
  if (!/^[1-9]\d{0,2}$/.test(raw) || Number(raw) > 100) {
    throw new AppError('validation_failed', name + ' must be an integer from 1 to 100.');
  }
  return Number(raw);
}

function utcTime(value: string | undefined, fallback: number) {
  if (value === undefined) return fallback;
  const ms = Date.parse(value);
  // Reject both ambiguous dates and impossible calendar days that Date.parse silently normalizes.
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value) || !Number.isFinite(ms) ||
      new Date(ms).toISOString().slice(0, 19) !== value.slice(0, 19)) {
    throw new AppError('validation_failed', 'Use an ISO 8601 UTC timestamp.');
  }
  return ms;
}

export function manualMarketRoutes(data: MarketDataService, now: () => number) {
  const app = new Hono();
  app.get('/:symbol/candles', async (c) => {
    const symbol = market(c.req.param('symbol'));
    const raw = c.req.query('interval') ?? '1m';
    if (!Object.hasOwn(CANDLE_MS, raw)) throw new AppError('validation_failed', 'Unsupported candle interval.');
    const interval = raw as CandleInterval;
    const step = CANDLE_MS[interval];
    // Polling clients share a 5s snapshot while the current candle is open.
    const to = utcTime(c.req.query('to'), Math.floor(now() / 5000) * 5000 + 1);
    const from = utcTime(c.req.query('from'), to - 200 * step);
    if (from >= to || to - from > 1000 * step) throw new AppError('validation_failed', 'Choose a positive window of at most 1000 intervals.');
    const bars = await data.candles(symbol, interval, from, to);
    const meta = bars.some((b) => b.v === null) ? { missing: { 'bars.v': 'Phoenix omitted base volume for some candles.' } } : undefined;
    return c.json(ok({ symbol, interval, source: 'phoenix', bars }, meta));
  });
  app.get('/:symbol/orderbook', async (c) => {
    const book = await data.orderbook(market(c.req.param('symbol')), count(c.req.query('depth'), 20, 'depth'));
    return c.json(ok(book, book.spreadBps === null ? { missing: { spreadBps: 'Both sides of the book are needed for a spread.' } } : undefined));
  });
  app.get('/:symbol/trades', async (c) => {
    const items = await data.recentTrades(market(c.req.param('symbol')), count(c.req.query('limit'), 50, 'limit'));
    return c.json(ok({ items }, items.length ? { missing: { 'items.side': 'Phoenix market fills omit the aggressor side.' } } : undefined));
  });
  return app;
}
