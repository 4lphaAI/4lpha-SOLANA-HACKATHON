import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { createManualVenue } from '../src/venue/phoenix/manual.ts';
import { mainTraderAddress } from '../src/venue/phoenix/owner-ops/addresses.ts';
import { installReplay, FIXTURE_API_URL } from './helpers/replay.ts';

// trades_v2 and orders_v2 are keyed by the trader PDA; the authority path answers 404 (FINDINGS.md, gate G9).
test('Manual fills and order history read the trader PDA routes and map display fields', async () => {
  const owner = 'acmKWssXsrrnWFvGeUZ6xEK4GCx4QBmBTNipEoRPTrV';
  const trader = await mainTraderAddress(owner);
  const recorded = JSON.parse(readFileSync(new URL('./fixtures/phoenix/grid-trades-v2.json', import.meta.url), 'utf8')) as { body: unknown };
  const trades = typeof recorded.body === 'string' ? JSON.parse(recorded.body) : recorded.body;
  const seen: string[] = [];
  const replay = installReplay((url) => {
    if (!url.pathname.startsWith('/v1/traders/')) return undefined;
    seen.push(url.pathname + '?' + url.searchParams.toString());
    if (!url.pathname.startsWith('/v1/traders/' + trader + '/')) return Response.json({ error: 'not_found' }, { status: 404 });
    if (url.pathname.endsWith('/trades_v2')) return Response.json(trades);
    return Response.json({ hasMore: false, nextCursor: null, data: [{ marketSymbol: 'SOL', orderType: 'market', status: 'filled',
      createdAt: '2026-12-06T10:00:00Z', intended: { side: 'bid', baseQty: '0.1', priceUsd: '60.3' },
      currentOrderState: { filledBaseQty: '0.1', price: '59.73' }, isReduceOnly: false, isConditionalOrder: false, isStopLoss: false }] });
  });
  try {
    const venue = createManualVenue('https://rpc.offline.test', FIXTURE_API_URL, 'ESpvQ1JEN7VtgYMdsqVLkX5WSCEqcNs8iW2DNVpiNgNT');
    const fills = await venue.history(owner, 'fills');
    assert.ok(fills.items.length > 0);
    const first = fills.items[0]!;
    const f = first.fields as Record<string, unknown>;
    assert.equal(first.symbol, 'SOL');
    assert.equal(f.side, 'buy');
    assert.equal(f.size, '0.01');
    assert.equal(f.price, '66.95');
    assert.equal(f.fee, '0.000235');
    const orders = await venue.history(owner, 'orders/history');
    assert.deepEqual(orders.items[0]?.fields, { side: 'bid', type: 'market', status: 'filled', price: '59.73', size: '0.1',
      filled: '0.1', reduceOnly: false, trigger: null });
    assert.ok(seen.every((s) => s.startsWith('/v1/traders/' + trader + '/')), 'never the authority path');
    assert.ok(seen.every((s) => s.includes('trader_pda_index=0') && s.includes('subaccount_index=0') && s.includes('limit=30')));
  } finally {
    replay.restore();
  }
});
