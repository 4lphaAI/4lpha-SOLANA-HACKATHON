import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { decodeTrader, type Orderbook, type PhoenixClient } from '@ellipsis-labs/rise';
import fixture from './fixtures/phoenix/grid-placement.json' with { type: 'json' };
import { FAKE_RPC, phoenixClient } from './helpers/agent.ts';
import { installReplay } from './helpers/replay.ts';
import { createGridReader } from '../src/venue/phoenix/grid-reader.ts';
import type { TxAttempt } from '../src/store/execution.ts';
import stopFixture from './fixtures/phoenix/chain-trader-active-stop.json' with { type: 'json' };
import { gridBook, gridStops, gridAccountState, gridAccountRead, assertBufferMatchesBook } from '../src/venue/phoenix/grid-chain.ts';
import { gridStatuses, historyPage, mapGridFill, mapGridStatus, pollGridFills, unsignedOrderId, type HistoryPage } from '../src/venue/phoenix/grid-history.ts';

const facts = { tickSize: 100, baseLotsDecimals: 2 };
const high = (1n << 64n) - 1n;
const fill = (i: number) => ({ fillId: 'fill-' + i, marketSymbol: 'SOL', price: '75.05', slot: i, slotIndex: 1,
  instructionIndex: 2, eventIndex: 3, traderPdaIndex: 0, subaccountIndex: 0, baseLotsBefore: '0', baseLotsAfter: '0.01',
  baseLotsDelta: '0.01', orderSequenceNumber: i, tradeType: 'limit', liquidity: 'maker', instructionType: 'PlaceLimitOrder' });
const page = (data: ReadonlyArray<Record<string, unknown>>, prevCursor: string | null, nextCursor: string | null = null, hasMore = false): HistoryPage =>
  ({ data, prevCursor, nextCursor, hasMore });
describe('Phoenix Grid chain and history mappers', () => {
  it('reads a confirmed wire transaction fixture and joins only the placed events at its block and instruction indices', async () => {
    const requests: string[] = [];
    const replay = installReplay((url, init) => {
      if (url.origin === FAKE_RPC) {
        const req = JSON.parse(String(init?.body)) as { method: string; id: string; params: unknown[] };
        requests.push(req.method);
        assert.deepEqual(req.params[0], req.method === 'getTransaction' ? fixture.signature : fixture.slot);
        const result = req.method === 'getTransaction' ? fixture.transaction : req.method === 'getBlock' ? fixture.block : null;
        assert.ok(result);
        return Response.json({ jsonrpc: '2.0', id: req.id, result });
      }
      if (url.pathname.endsWith('/orders_v2')) {
        assert.equal(url.searchParams.get('limit'), '1000');
        assert.equal(url.searchParams.get('market_symbol'), 'SOL');
        assert.equal(url.searchParams.get('trader_pda_index'), '0');
        assert.equal(url.searchParams.get('subaccount_index'), '0');
        return Response.json(fixture.page);
      }
      return undefined;
    });
    try {
      const reader = createGridReader(phoenixClient(), FAKE_RPC);
      const attempt: TxAttempt = { attemptKey: fixture.hash, signature: fixture.signature, status: 'confirmed', slot: String(fixture.slot),
        agentId: 'g', purpose: 'grid_place', intentId: 'action', step: 'place', blockhash: '', lastValidBlockHeight: '2000', feeBoundLamports: '10000',
        createdAt: '', updatedAt: '', error: null };
      assert.deepEqual(await reader.placed(attempt, fixture.owner, 'SOL'), fixture.placed.map(p => ({
        clientOrderId: BigInt(p.clientOrderId), orderSeq: BigInt(p.orderSeq),
      })));
      assert.deepEqual(requests.sort(), ['getBlock', 'getTransaction']);
    } finally { replay.restore(); }
  });

  function accountState(markSlot: bigint, missing = false) {
    const accounts: Record<string, string> = stopFixture.accounts;
    const t = decodeTrader(Buffer.from(accounts[stopFixture.traderAddress]!, 'base64'));
    const markets = [{ key: 'SOL', value: { staticMarketParams: { assetId: 0, tickSize: 100n },
      oraclePrice: { markPrice: { price: { ticks: 6670n, slot: markSlot } } },
      fundingAccumulator: { cumulativeFundingRate: t.positions.entries[0]!.value.cumulativeFundingSnapshot } } }];
    return gridAccountState(t, missing ? [] : [{ trader: t.key, nodeIndex: 7, state: t.state }], [],
      markets as unknown as Parameters<typeof gridAccountState>[3], 'SOL', 1000n);
  }
  it('reads a cold trader (a position, no global trader node) from its own account: positions and equity as with a node', () => {
    // Mainnet 2026-12-07: a market IOC fill left a position on a trader that Phoenix had not put in the index.
    const cold = accountState(1000n, true);
    const active = accountState(1000n, false);
    assert.deepEqual(cold.positions, active.positions);
    assert.ok(cold.positions.length > 0, 'the position is read');
    assert.equal(cold.accountEquityMicro, active.accountEquityMicro);
    assert.equal(cold.traderNodeIndex, -1);
    assert.deepEqual(cold.otherMarketOrders, []);
  });
  it('cross-checks the buffer against the book by raw presence, expired orders included', () => {
    const o = (symbol: string, lastValidSlot: bigint | null) => ({ symbol, orderSeq: 1n, side: 'buy' as const, priceTicks: 1n, remainingLots: 1n, lastValidSlot });
    assert.doesNotThrow(() => assertBufferMatchesBook([o('SOL', 10n)], 'SOL', true), 'an expired-only book still matches its heads');
    assert.doesNotThrow(() => assertBufferMatchesBook([o('BTC', null)], 'SOL', false));
    assert.doesNotThrow(() => assertBufferMatchesBook([], 'SOL', false));
    assert.throws(() => assertBufferMatchesBook([], 'SOL', true), /disagrees/);
    assert.throws(() => assertBufferMatchesBook([o('SOL', null)], 'SOL', false), /disagrees/);
  });
  it('treats a trader without a node and without positions as inactive (collateral only, gate G9 2026-12-04)', () => {
    const accounts: Record<string, string> = stopFixture.accounts;
    const t = decodeTrader(Buffer.from(accounts[stopFixture.traderAddress]!, 'base64'));
    const flat = { ...t, positions: { ...t.positions, entries: [] } } as typeof t;
    const markets = [{ key: 'SOL', value: { staticMarketParams: { assetId: 0, tickSize: 100n },
      oraclePrice: { markPrice: { price: { ticks: 6670n, slot: 1000n } } }, fundingAccumulator: { cumulativeFundingRate: 0n } } }];
    const view = gridAccountState(flat, [], [], markets as unknown as Parameters<typeof gridAccountState>[3], 'SOL', 1000n);
    assert.deepEqual(view.positions, []);
    assert.equal(view.traderNodeIndex, -1);
    assert.deepEqual(view.otherMarketOrders, []);
    assert.equal(view.agentHasOrderHeads, false);
    assert.equal(view.accountEquityMicro, BigInt(t.state.quoteLotCollateral));
  });
  it('reports whole account equity and rejects marks older than 150 slots or in the future', () => {
    const view = accountState(850n);
    assert.equal(view.accountEquityMicro, 2_999_765n + 668_800n - 667_000n);
    assert.equal('agentEquityMicro' in view, false);
    for (const slot of [849n, 1001n]) assert.equal(accountState(slot).accountEquityMicro, null);
  });
  it('adds pending funding when the accumulator moved past the position snapshot (Phoenix formula, mainnet check)', () => {
    const accounts: Record<string, string> = stopFixture.accounts;
    const t = decodeTrader(Buffer.from(accounts[stopFixture.traderAddress]!, 'base64'));
    const pos = t.positions.entries[0]!.value;
    const market = (acc: bigint) => [{ key: 'SOL', value: { staticMarketParams: { assetId: 0, tickSize: 100n },
      oraclePrice: { markPrice: { price: { ticks: 6670n, slot: 1000n } } }, fundingAccumulator: { cumulativeFundingRate: acc } } }];
    const at = (acc: bigint) => gridAccountState(t, [{ trader: t.key, nodeIndex: 7, state: t.state }], [],
      market(acc) as unknown as Parameters<typeof gridAccountState>[3], 'SOL', 1000n).accountEquityMicro!;
    const settled = at(pos.cumulativeFundingSnapshot);
    // the accumulator 60 above the snapshot: a position of L lots changes equity by -60 x L (longs pay, shorts receive)
    assert.equal(at(pos.cumulativeFundingSnapshot + 60n) - settled, -60n * pos.baseLotPosition);
    assert.equal(at(pos.cumulativeFundingSnapshot - 60n) - settled, 60n * pos.baseLotPosition);
    // the mainnet reading of 2026-12-07: a 5-lot short, accumulator 79313 against snapshot 79253, Phoenix +300
    assert.equal(-(79_313n - 79_253n) * -5n, 300n);
  });
  it('measures the actual snapshot key count and UTF-8 JSON response bytes', async () => {
    let bytes = 0;
    const replay = installReplay((_url, init) => {
      const { id } = JSON.parse(String(init?.body)) as { id: string };
      const raw = JSON.stringify({ jsonrpc: '2.0', id, result: { context: { slot: 1000 }, value: [null, null] } }, null, 2) + '\n';
      bytes = Buffer.byteLength(raw);
      return new Response(raw);
    });
    try {
      const measurements: { accountKeyCount: number; responseBytes: number }[] = [];
      const batch = await gridAccountRead(FAKE_RPC, m => measurements.push(m))([stopFixture.owner, stopFixture.traderAddress], 990n);
      assert.equal(batch.slot, 1000n);
      assert.deepEqual(measurements, [{ accountKeyCount: 2, responseBytes: bytes }]);
    } finally { replay.restore(); }
  });

  it('joins bid sequence counters, signed representations and raw wire ids without floating point', () => {
    assert.equal(unsignedOrderId(19, 'buy'), high - 19n);
    assert.equal(unsignedOrderId('-20', 'buy'), high - 19n);
    assert.equal(unsignedOrderId(String(high - 19n), 'buy'), high - 19n);
    assert.equal(unsignedOrderId(19n, 'sell'), 19n);
    for (const n of ['-20', String(1n << 64n), Number(1n << 63n)]) assert.throws(() => unsignedOrderId(n, 'sell'));
  });
  it('decodes only the live stop of this market from the recorded conditional account and refuses inconsistent indices', () => {
    const accounts: Record<string, string> = stopFixture.accounts;
    const bytes = Buffer.from(accounts[stopFixture.conditionalOrdersAddress]!, 'base64');
    const read = (indices: number[], assetId: number, who = stopFixture.traderAddress) => gridStops(who, indices, bytes, assetId, 'SOL');
    assert.deepEqual(read([1], 0), { stopIndices: [1], stops: [{ symbol: 'SOL', side: 'buy', triggerTicks: BigInt(stopFixture.sentTriggerTicks) }] });
    assert.deepEqual(read([1], 9), { stopIndices: [], stops: [] });
    assert.throws(() => read([], 0));
    assert.throws(() => read([1], 0, stopFixture.owner));
  });
  it('preserves raw book expiry, remaining lots and owner identity while excluding expired rows from the touch', () => {
    const entry = (id: number, seq: bigint, price: bigint, expiry: bigint | null) => ({
      orderId: { orderSequenceNumber: seq, priceInTicks: price },
      order: { traderPositionId: { assetId: 0, traderId: id }, numBaseLotsRemaining: 2n, lastValidSlot: expiry },
    });
    const book = { header: { assetSymbol: 'SOL', assetId: 0 },
      bids: [entry(3, high - 5n, 90n, 100n), entry(3, high - 4n, 98n, 99n), entry(4, high - 3n, 95n, null)],
      asks: [entry(3, 9n, 101n, null)] } as unknown as Orderbook;
    const result = gridBook(book, 3, 100n);
    assert.equal(result.bestBidTicks, 95n);
    assert.equal(result.bestAskTicks, 101n);
    assert.deepEqual(result.orders.map(o => [o.orderSeq, o.side, o.priceTicks, o.remainingLots, o.lastValidSlot]),
      [[high - 5n, 'buy', 90n, 2n, 100n], [high - 4n, 'buy', 98n, 2n, 99n], [9n, 'sell', 101n, 2n, null]]);
    assert.deepEqual(gridBook(book, 99, 100n).orders, []);
  });
  it('maps signed fills, chronology, exact ticks, unknown events and taker stop execution', () => {
    assert.deepEqual(mapGridFill(fill(2), facts), { fillId: 'fill-2', symbol: 'SOL', orderSeq: high - 2n,
      side: 'buy', priceTicks: 7505n, lots: 1n, baseLotsAfter: 1n, tradeType: 'trade', slot: 2n });
    for (const [raw, want] of [['adl', 'adl'], ['liquidation', 'liquidation'], ['new_kind', 'other']]) {
      assert.equal(mapGridFill({ ...fill(2), tradeType: raw, orderSequenceNumber: null }, facts).tradeType, want);
    }
    const stop = { ...fill(2), liquidity: 'taker', instructionType: 'ExecuteConditionalOrders', baseLotsDelta: '-0.01', baseLotsAfter: '-0.01', orderSequenceNumber: null };
    assert.equal(mapGridFill(stop, facts).tradeType, 'stop');
    assert.equal(mapGridFill({ ...stop, liquidity: 'maker' }, facts).tradeType, 'trade');
    assert.equal(mapGridFill(stop, facts).side, 'sell');
    assert.equal(mapGridFill({ ...fill(1), price: '1.0000001' }, facts).tradeType, 'other');
    assert.equal(mapGridFill({ ...fill(1), baseLotsAfter: '2' }, facts).tradeType, 'other');
  });
  it('rounds float-rendered lot strings to the nearest lot and refuses anything off a lot', () => {
    const floaty = { ...fill(2), baseLotsBefore: '0.01', baseLotsAfter: '0.5800000000000001', baseLotsDelta: '0.5700000000000001' };
    assert.deepEqual([mapGridFill(floaty, facts).lots, mapGridFill(floaty, facts).baseLotsAfter, mapGridFill(floaty, facts).tradeType], [57n, 58n, 'trade']);
    for (const bad of ['0.575', '0.57000001', '0x1', '1e400', '']) {
      assert.equal(mapGridFill({ ...floaty, baseLotsDelta: bad }, facts).tradeType, 'other');
    }
    const status = { currentOrderState: { orderSequenceNumber: 9, side: 'ask', filledBaseQty: '0.5700000000000001', orderStatus: 'filled' } };
    assert.equal(mapGridStatus(status, 2)?.filledLots, 57n);
    assert.equal(mapGridStatus({ currentOrderState: { ...status.currentOrderState, filledBaseQty: '0.575' } }, 2)?.status, 'unknown');
  });
  it('reads exact numeric JSON tokens and requests the trader PDA, previous cursor and limit 1000', async () => {
    const client = { api: { fetch: async (method: string, path: string, opts: unknown) => {
      assert.equal(method, 'GET');
      assert.equal(path, '/v1/traders/pda/trades_v2');
      assert.deepEqual(opts, { params: { limit: 1000, cursor: 'prev', trader_pda_index: 0, subaccount_index: 0 } });
      return new Response('{"hasMore":false,"data":[{"orderSequenceNumber":18446744073709551611}],"prevCursor":"new"}');
    } } } as unknown as PhoenixClient;
    const p = await historyPage(client, 'pda', 'trades_v2', 'prev');
    assert.equal(p.data[0]?.orderSequenceNumber, '18446744073709551611');
  });
  it('backfills newest-first history, pages forward from the previous cursor, and deduplicates', async () => {
    const source = new Map<string | null, HistoryPage>([[null, page([fill(3), fill(2)], 'p3', 'n2', true)],
      ['n2', page([fill(2), fill(1)], 'p2')], ['p3', page([fill(5), fill(4)], 'p5', null, true)], ['p5', page([fill(6)], 'p6')] ]);
    const calls: (string | null)[] = [];
    const read = async (c: string | null) => { calls.push(c); return source.get(c)!; };
    const a = await pollGridFills(null, read, () => facts);
    assert.equal(a.historyComplete, true);
    assert.deepEqual(a.fills.map(f => f.fillId), ['fill-1', 'fill-2', 'fill-3']);
    const b = await pollGridFills(a.fillCursor, read, () => facts);
    assert.equal(b.historyComplete, true);
    assert.deepEqual(b.fills.map(f => f.fillId), ['fill-4', 'fill-5', 'fill-6']);
    assert.equal(b.fillCursor, 'p6');
    assert.deepEqual(calls, [null, 'n2', 'p3', 'p5']);
  });
  it('preserves the checkpoint on missing pages or repeated cursors', async () => {
    for (const read of [async () => { throw new Error('offline'); }, async () => page([fill(2)], 'p1', null, true), async () => page([], 'p2', 'next', true),
      async (c: string | null) => { if (c === 'p1') return page([{ ...fill(2), price: 'bad' }], 'p2', null, true); throw new Error('second page failed'); }]) {
      assert.deepEqual(await pollGridFills('p1', read, () => facts), { historyComplete: false, fills: [], fillCursor: 'p1' });
    }
  });
  it('surfaces malformed liquidation, ADL and unknown fields, preserves foreign symbols and skips other accounts', async () => {
    const result = await pollGridFills(null, async () => page([
      { ...fill(2), tradeType: 'liquidation', price: '75.051' }, { ...fill(3), tradeType: 'adl', price: '75.051' },
      { ...fill(4), eventIndex: {} }, { ...fill(5), marketSymbol: 'NEW' }, { ...fill(6), subaccountIndex: 1 },
      { ...fill(7), traderPdaIndex: 2 }, fill(8),
    ], 'next'), symbol => { if (symbol === 'NEW') throw new Error('unknown market'); return facts; });
    assert.equal(result.historyComplete, true);
    assert.equal(result.fillCursor, 'next');
    assert.deepEqual(result.fills.map(f => [f.slot, f.symbol, f.tradeType]), [[2n, 'SOL', 'other'], [3n, 'SOL', 'other'],
      [4n, 'SOL', 'other'], [5n, 'NEW', 'other'], [8n, 'SOL', 'trade']]);
  });
  it('keeps reading order status after a malformed or foreign row', async () => {
    const good = { marketSymbol: 'SOL', traderPdaIndex: 0, traderSubaccountIndex: 0,
      currentOrderState: { orderSequenceNumber: 9, side: 'ask', filledBaseQty: '0.02', orderStatus: 'filled' } };
    const result = await gridStatuses([9n, 10n], 'SOL', 2, async () => page([
      { ...good, currentOrderState: { ...good.currentOrderState, orderSequenceNumber: 10, filledBaseQty: {} } }, { ...good, traderSubaccountIndex: 1 },
      { ...good, marketSymbol: 'BTC' }, good], null));
    assert.deepEqual(result.map(r => [r.orderSeq, r.status]), [[10n, 'unknown'], [9n, 'filled']]);
  });
  it('pages order status by market and id, retains the cancellation reason, never infers expiry from absence', async () => {
    const item = (id: number, status: string, reason?: string) => ({ traderPdaIndex: 0, traderSubaccountIndex: 0, marketSymbol: 'SOL',
      currentOrderState: { orderSequenceNumber: id, orderStatus: status, filledBaseQty: '0.02', side: 'bid', cancelReason: reason } });
    const pages = [page([item(4, 'filled'), item(5, 'cancelled', 'user_request')], null, 'next', true), page([item(6, 'cancelled', 'expired')], null)];
    const result = await gridStatuses([4n, 5n, 6n, 7n].map(n => high - n), 'SOL', 2, async () => pages.shift()!);
    assert.deepEqual(result.map(r => [r.status, r.reason, r.filledLots]),
      [['filled', null, 2n], ['cancelled', 'user_request', 2n], ['expired', 'expired', 2n], ['unknown', null, 0n]]);
    assert.equal(mapGridStatus(item(1, 'active'), 2)?.status, 'open');
  });
});
