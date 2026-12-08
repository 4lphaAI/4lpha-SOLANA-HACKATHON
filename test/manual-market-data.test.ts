import assert from 'node:assert/strict';
import { it, type TestContext } from 'node:test';
import { loadConfig } from '../src/config/env.ts';
import { createApp } from '../src/http/app.ts';
import { TtlCache } from '../src/lib/ttl-cache.ts';
import { createMarketDataService } from '../src/services/market-data.ts';
import { createMemoryStore } from '../src/store/memory.ts';
import { createRisePhoenixReader } from '../src/venue/phoenix/reader.ts';
import type { VenueOrderbook } from '../src/venue/phoenix/types.ts';
import { FIXTURE_API_URL, installReplay } from './helpers/replay.ts';

const start = Date.parse('2026-12-03T00:00:00Z');
const end = start + 4 * 60_000;
const range = 'from=2026-12-03T00:00:00Z&to=2026-12-03T00:04:00Z';

type Book = VenueOrderbook & { asOf: string; spreadBps: number | null };
async function payload<T>(response: Response) {
  return await response.json() as { data: T; meta: { missing: Record<string, string> } };
}

async function errorCode(response: Response) {
  return (await response.json() as { error: { code: string } }).error.code;
}

function fixture(t: TestContext, respond?: (url: URL) => unknown) {
  let clock = end;
  const urls: URL[] = [];
  const replay = installReplay((url) => {
    urls.push(url);
    assert.equal(url.origin, FIXTURE_API_URL);
    return respond ? Response.json(respond(url)) : undefined;
  });
  t.after(() => replay.restore());
  const phoenix = createRisePhoenixReader({ apiUrl: FIXTURE_API_URL });
  const app = createApp({
    ownerAccount: null,
    config: loadConfig({}), marketData: createMarketDataService(phoenix, { fundingHistory: async () => [] }, new TtlCache(() => clock)),
    store: createMemoryStore(), wallets: null, now: () => clock, log() {},
  });
  return { get: (path: string) => app.request('/v1/markets/' + path), urls, tick(ms: number) { clock += ms; } };
}

function bar(time: number, volume: number | null = 2) {
  return { time, open: 65, high: 67, low: 64, close: 66, volume, volumeQuote: 132,
    markOpen: 70, markHigh: 72, markLow: 69, markClose: 71, isFinal: false };
}

it('serves Phoenix-only chart bars in chronological order across cursor pages and caches the result', async (t) => {
  const f = fixture(t, (url) => {
    assert.equal(url.pathname, '/v1/candles_v2/SOL');
    const cursor = url.searchParams.get('cursor');
    const page = { symbol: 'SOL', timeframe: '1m', from: start, to: end };
    if (cursor) {
      assert.deepEqual([...url.searchParams], [['cursor', 'page2']]);
      return { ...page, bars: [bar(start), bar(end)], page: { hasMore: false } };
    }
    assert.equal(url.searchParams.get('includePartial'), 'true');
    assert.equal(url.searchParams.get('from'), String(start));
    assert.equal(url.searchParams.get('to'), String(end));
    assert.equal(url.searchParams.get('timeframe'), '1m');
    return { ...page, bars: [bar(start + 120_000, null), { ...bar(start + 60_000), externalSource: 'other' }, bar(start)],
      page: { hasMore: true, nextCursor: 'page2' } };
  });
  const read = () => f.get('SOL/candles?' + range);
  const res = await read();
  assert.equal(res.status, 200);
  const body = await payload<unknown>(res);
  const first = { t: new Date(start).toISOString(), o: '65', h: '67', l: '64', c: '66', v: '2' };
  assert.deepEqual(body.data, { symbol: 'SOL', interval: '1m', source: 'phoenix', bars: [
    first, { ...first, t: new Date(start + 120_000).toISOString(), v: null },
  ] });
  assert.ok(body.meta.missing['bars.v']);
  assert.equal((await read()).status, 200);
  assert.equal(f.urls.length, 2);
  f.tick(5000);
  assert.equal((await read()).status, 200);
  assert.equal(f.urls.length, 4);
});

it('supports all chart intervals with a bounded default window and an empty market history', async (t) => {
  const f = fixture(t, (url) => ({ symbol: 'BTC', timeframe: url.searchParams.get('timeframe'),
    from: Number(url.searchParams.get('from')), to: Number(url.searchParams.get('to')), bars: [], page: { hasMore: false } }));
  for (const [interval, minutes] of Object.entries({ '1m': 1, '5m': 5, '15m': 15, '1h': 60, '4h': 240, '1d': 1440 })) {
    const res = await f.get('BTC/candles?interval=' + interval);
    assert.deepEqual((await payload<{ bars: unknown[] }>(res)).data.bars, []);
    const params = f.urls.at(-1)!.searchParams;
    assert.equal(Number(params.get('to')) - Number(params.get('from')), minutes * 60_000 * 200);
  }
});

it('serves a recorded book best first and reuses its timestamp and snapshot across depths', async (t) => {
  const f = fixture(t);
  const first = await payload<Book>(await f.get('SOL/orderbook?depth=1'));
  assert.deepEqual(first.data.bids, [{ price: '65.44', size: '106.95' }]);
  assert.deepEqual(first.data.asks, [{ price: '65.45', size: '14.5' }]);
  assert.equal(first.data.spreadBps, 1.528);
  assert.ok(Number.isFinite(Date.parse(first.data.asOf)));
  const second = await payload<Book>(await f.get('SOL/orderbook'));
  assert.equal(second.data.asOf, first.data.asOf);
  assert.equal(second.data.bids.length, 20);
  assert.equal(f.urls.length, 1);
});

it('provides the available side of a one-sided book', async (t) => {
  const f = fixture(t, () => ({ symbol: 'HYPE', slot: 20, bids: [], asks: [[2, 4], [1, 5]] }));
  const body = await payload<Book>(await f.get('HYPE/orderbook?depth=1'));
  assert.deepEqual(body.data.asks, [{ price: '1', size: '5' }]);
  assert.equal(body.data.spreadBps, null);
  assert.ok(body.meta.missing.spreadBps);
});

it('serves the most recent fills first, preserving decimal precision and unavailable side', async (t) => {
  const fill = { marketSymbol: 'ETH', baseQty: '0.010000000000000001', quoteQty: '20', price: '2000.01',
    transactionSignature: 'fixture', instructionType: 'PlaceMarketOrder' };
  const f = fixture(t, (url) => {
    assert.equal(url.pathname, '/v1/trades/ETH/fills');
    return { data: [start, end].map((ms) => ({ ...fill, timestamp: new Date(ms).toISOString() })), nextCursor: null, hasMore: false };
  });
  const body = await payload<{ items: unknown[] }>(await f.get('ETH/trades?limit=1'));
  assert.deepEqual(body.data.items, [{ t: new Date(end).toISOString(), price: fill.price, size: fill.baseQty, side: null }]);
  assert.ok(body.meta.missing['items.side']);
  assert.equal(f.urls[0]?.searchParams.get('limit'), '1');
  await f.get('ETH/trades?limit=1');
  assert.equal(f.urls.length, 1);
  await f.get('ETH/trades');
  assert.equal(f.urls[1]?.searchParams.get('limit'), '50');
});

it('rejects unknown markets, invalid dates, bounds and counts before contacting Phoenix', async (t) => {
  const f = fixture(t);
  for (const route of ['candles', 'trades', 'orderbook']) assert.equal((await f.get('DOGE/' + route)).status, 404);
  for (const path of ['orderbook?depth=0', 'orderbook?depth=101', 'trades?limit=3.1', 'trades?limit=-1',
    'candles?interval=constructor', 'candles?from=2026-02-31T00:00:00Z', 'candles?to=100',
    'candles?from=2026-01-01T00:00:00Z', 'candles?from=2027-01-01T00:00:00Z']) {
    const res = await f.get('SOL/' + path);
    assert.equal(res.status, 400, path);
    assert.equal(await errorCode(res), 'validation_failed');
  }
  assert.equal(f.urls.length, 0);
});

it('sanitizes upstream failures, drops failed cache entries and rejects a repeated page cursor', async (t) => {
  let valid = false;
  const f = fixture(t, () => valid ? { data: [], nextCursor: null, hasMore: false }
    : { symbol: 'SOL', timeframe: '1m', from: start, to: end, bars: [], page: { hasMore: true, nextCursor: 'loop' } });
  for (const path of ['SOL/candles?' + range, 'SOL/orderbook', 'SOL/trades']) {
    const res = await f.get(path);
    assert.equal(res.status, 503);
    assert.equal(await errorCode(res), 'venue_unavailable');
  }
  valid = true;
  assert.deepEqual(await (await f.get('SOL/trades')).json(), { data: { items: [] } });
});
