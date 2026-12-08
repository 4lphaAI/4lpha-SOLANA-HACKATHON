import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DcaOrderRecord } from '../src/strategies/futures-dca/io.ts';
import {
  externalFlowAfter, mapDcaOrderRow, mapDcaPosition, mapDcaTrade, matchOrderRows, pollDcaTrades, readDcaOrderRows, readDcaPositions,
  readExternalFlow, tradeKeyOf, zeroFillProven, type HistoryMarketFacts, type JsonPage, type PositionApi,
} from '../src/venue/phoenix/dca-history.ts';
import type { HistoryPage } from '../src/venue/phoenix/grid-history.ts';
import recorded from './fixtures/phoenix/grid-trades-v2.json' with { type: 'json' };

type Row = Record<string, unknown>;
// SOL on Phoenix: tickSize 100, baseLotsDecimals 2 (one tick = 10,000 micro-USDC).
const SOL: HistoryMarketFacts = { symbol: 'SOL', tickMicro: 10_000n, baseLotsDecimals: 2 };
const market = (s: string): HistoryMarketFacts => {
  if (s !== 'SOL') throw new Error('unknown market');
  return SOL;
};
const recordedRows = (recorded.body as { data: Row[] }).data;

const trade = (over: Row = {}): Row => ({
  traderPdaIndex: 0, subaccountIndex: 0, marketSymbol: 'SOL', signature: 'SIG1', slot: 100, slotIndex: 2, instructionIndex: 1,
  eventIndex: 3, instructionType: 'PlaceMarketOrder', baseLotsBefore: '0', baseLotsAfter: '0.05', baseLotsDelta: '0.05',
  price: '67.14999999999999', liquidity: 'taker', orderSequenceNumber: null, tradeType: 'market', ...over,
});
const historyPage = (data: Row[], prevCursor: string | null, nextCursor: string | null = null, hasMore = false): HistoryPage =>
  ({ data, prevCursor, nextCursor, hasMore });

// ------------------------------------------------------------------------------------------------ trades

test('a recorded trades_v2 row maps exactly, signature and coordinates kept', () => {
  const r = recordedRows[0]!;
  const t = mapDcaTrade(r, market);
  assert.equal(t.signature, r.signature);
  assert.equal(t.key, `${r.slot}:${r.slotIndex}:${r.instructionIndex}:${r.eventIndex}`);
  assert.equal(t.side, 'buy');
  assert.equal(t.lots, 1n);
  assert.equal(t.baseLotsAfter, 0n);
  assert.equal(t.priceTicks, 6695n);
  assert.equal(t.kind, 'trade');
  assert.equal(t.orderSeq, null);
});

test('float-rendered prices recover their tick; a null signature stays null', () => {
  const t = mapDcaTrade(trade({ signature: null }), market);
  assert.equal(t.priceTicks, 6715n);
  assert.equal(t.signature, null);
  assert.equal(t.key, '100:2:1:3');
});

test('trade kinds: a conditional execution is conditional, never a stop; liquidation and adl kept', () => {
  assert.equal(mapDcaTrade(trade({ tradeType: 'stop' }), market).kind, 'conditional');
  assert.equal(mapDcaTrade(trade({ instructionType: 'ExecutePositionConditionalOrder' }), market).kind, 'conditional');
  assert.equal(mapDcaTrade(trade({ instructionType: 'Execute_Position_Conditional_Order', liquidity: 'maker' }), market).kind, 'trade');
  assert.equal(mapDcaTrade(trade({ tradeType: 'liquidation' }), market).kind, 'liquidation');
  assert.equal(mapDcaTrade(trade({ tradeType: 'adl' }), market).kind, 'adl');
  assert.equal(mapDcaTrade(trade({ tradeType: 'weird' }), market).kind, 'other');
});

test('a row that will not parse throws rather than becoming a trade', () => {
  assert.throws(() => mapDcaTrade(trade({ price: '67.155' }), market)); // half a tick
  assert.throws(() => mapDcaTrade(trade({ baseLotsDelta: '0.04' }), market)); // delta disagrees with before/after
  assert.throws(() => mapDcaTrade(trade({ liquidity: 'both' }), market));
  assert.throws(() => mapDcaTrade(trade({ marketSymbol: 'DOGE' }), market));
  assert.throws(() => mapDcaTrade(trade({ slot: -1 }), market));
  assert.equal(tradeKeyOf(trade({ slot: 'x' })), null);
});

test('polling: unparsed rows are reported by key, other accounts skipped, rows ordered by coordinates', async () => {
  const rows = [
    trade({ slot: 101, slotIndex: 0, eventIndex: 0 }),
    trade({ slot: 100, slotIndex: 5, eventIndex: 0 }),
    trade({ slot: 100, slotIndex: 5, eventIndex: 0 }), // duplicate key
    trade({ slot: 102, price: '1.005' }), // unparseable
    trade({ slot: 103, subaccountIndex: 1 }), // another account
  ];
  const res = await pollDcaTrades(null, async () => historyPage(rows, 'P1'), market);
  assert.ok(res.available);
  assert.deepEqual(res.value.rows.map((t) => t.key), ['100:5:1:0', '101:0:1:0']);
  assert.deepEqual(res.value.unparsed, ['102:2:1:3']);
  assert.equal(res.value.complete, true);
  assert.equal(res.value.cursor, 'P1');
});

test('polling: unfinished paging, a repeated cursor or a failed page is unavailable, never empty', async () => {
  const unfinished = await pollDcaTrades(null, async () => historyPage([trade()], 'P', null, true), market);
  assert.deepEqual(unfinished, { available: false });
  const failing = await pollDcaTrades('C', async () => { throw new Error('503'); }, market);
  assert.deepEqual(failing, { available: false });
  const empty = await pollDcaTrades(null, async () => historyPage([], null, null, true), market);
  assert.deepEqual(empty, { available: false });
});

test('polling forward from a saved cursor follows prevCursor until a short final page', async () => {
  const pages: Record<string, HistoryPage> = {
    C0: historyPage(Array.from({ length: 1000 }, (_, i) => trade({ slot: 200 + i })), 'C1'),
    C1: historyPage([trade({ slot: 1300 })], 'C2'),
  };
  const res = await pollDcaTrades('C0', async (c) => pages[c!]!, market);
  assert.ok(res.available);
  assert.equal(res.value.rows.length, 1001);
  assert.equal(res.value.cursor, 'C2');
});

// ------------------------------------------------------------------------------------------------ positions

const summary = (over: Row = {}): Row => ({
  positionId: 'pos-1', marketSymbol: 'SOL', traderPdaIndex: 0, subaccountIndex: 0, status: 'closed', side: 'long',
  openKey: { slot: 100, slotIndex: 2, eventIndex: 3 }, closeReason: 'takeProfit', complete: true, netPnl: '1.234567', ...over,
});
const ptrade = (slot: number, tpsl: unknown = null): Row => ({ slot, slotIndex: 1, eventIndex: 0, tpsl });

test('a position record maps closeReason, tpsl per trade and netPnl exactly', () => {
  const p = mapDcaPosition(summary(), [ptrade(100), ptrade(150, 'takeProfit')]);
  assert.equal(p.positionId, 'pos-1');
  assert.equal(p.openKey, '100:2:3');
  assert.equal(p.closeReason, 'takeProfit');
  assert.equal(p.netPnlMicro, 1_234_567n);
  assert.equal(p.complete, true);
  assert.deepEqual(p.trades, [{ key: '100:1:0', tpsl: null }, { key: '150:1:0', tpsl: 'takeProfit' }]);
});

test('a position record that cannot be trusted is marked incomplete, never guessed', () => {
  assert.equal(mapDcaPosition(summary({ netPnl: '1.0000005' }), []).complete, false);
  assert.equal(mapDcaPosition(summary({ netPnl: '1.0000005' }), []).netPnlMicro, null);
  assert.equal(mapDcaPosition(summary(), [ptrade(1, 'trailing')]).complete, false);
  assert.equal(mapDcaPosition(summary(), null).complete, false);
  assert.equal(mapDcaPosition(summary({ complete: false }), []).complete, false);
  assert.equal(mapDcaPosition(summary({ closeReason: 'somethingNew' }), []).closeReason, 'unknown');
  assert.equal(mapDcaPosition(summary({ status: 'pending' }), []).status, 'unknown');
  assert.throws(() => mapDcaPosition(summary({ openKey: null }), []));
});

function positionApi(list: Row[], extra: Record<string, Row> = {}, failTrades = false): PositionApi {
  return {
    async list(cursor) {
      return cursor === null ? { data: list.slice(0, 2), hasMore: list.length > 2, nextCursor: 'n2' } : { data: list.slice(2), hasMore: false, nextCursor: null };
    },
    async get(id) {
      const r = extra[id];
      if (!r) throw new Error('404');
      return r;
    },
    async trades(id) {
      if (failTrades) throw new Error('503');
      return { data: [ptrade(100), ptrade(160, id === 'pos-1' ? 'takeProfit' : null)], hasMore: false, nextCursor: null };
    },
  };
}

test('positions by id and since a slot: cross account, agent market, paged to completion', async () => {
  const list = [
    summary({ positionId: 'pos-3', openKey: { slot: 300, slotIndex: 0, eventIndex: 0 }, status: 'open', closeReason: null }),
    summary({ positionId: 'old', openKey: { slot: 50, slotIndex: 0, eventIndex: 0 } }),
    summary({ positionId: 'pos-2', openKey: { slot: 250, slotIndex: 0, eventIndex: 0 } }), // after an older one: still found
    summary({ positionId: 'iso', subaccountIndex: 1, openKey: { slot: 400, slotIndex: 0, eventIndex: 0 } }),
    summary({ positionId: 'eth', marketSymbol: 'ETH', openKey: { slot: 400, slotIndex: 0, eventIndex: 0 } }),
  ];
  const res = await readDcaPositions(positionApi(list, { 'pos-1': summary() }), 'SOL', { positionIds: ['pos-1'], sinceSlot: 200n });
  assert.ok(res.available);
  assert.deepEqual(res.value.map((p) => p.positionId).sort(), ['pos-1', 'pos-2', 'pos-3']);
  assert.equal(res.value.find((p) => p.positionId === 'pos-1')!.trades[1]!.tpsl, 'takeProfit');
});

test('positions: a failed trade read or a missing or foreign record is unavailable', async () => {
  assert.deepEqual(await readDcaPositions(positionApi([], { 'pos-1': summary() }, true), 'SOL', { positionIds: ['pos-1'], sinceSlot: null }), { available: false });
  assert.deepEqual(await readDcaPositions(positionApi([]), 'SOL', { positionIds: ['missing'], sinceSlot: null }), { available: false });
  assert.deepEqual(await readDcaPositions(positionApi([], { x: summary({ positionId: 'x', marketSymbol: 'ETH' }) }), 'SOL', { positionIds: ['x'], sinceSlot: null }), { available: false });
  const ok = await readDcaPositions(positionApi([]), 'SOL', { positionIds: [], sinceSlot: null });
  assert.deepEqual(ok, { available: true, value: [] });
});

// ------------------------------------------------------------------------------------------------ order history

const orderRow = (over: Row = {}): Row => ({
  marketSymbol: 'SOL', traderPdaIndex: 0, traderSubaccountIndex: 0, slot: 500, slotIndex: 7, instructionIndex: 1, eventIndex: 0,
  status: 'cancelled', intended: { clientOrderId: null }, placedOrder: null, currentOrderState: null,
  fillBeforePlacement: { totalBaseQtyFilled: '0', totalQuoteQtyFilled: '0', totalTakerFee: '0', totalNumFills: 0, numTrades: 0 }, ...over,
});

test('zero_fill_predicate_requires_terminal_status_and_explicit_zero', () => {
  const ok = mapDcaOrderRow(orderRow(), 2)!;
  assert.equal(ok.fillsBeforePlacement, 0);
  assert.equal(ok.filledLots, 0n);
  assert.equal(ok.terminal, true);
  assert.equal(zeroFillProven([ok]), true);
  const bad = (over: Row) => zeroFillProven([mapDcaOrderRow(orderRow(over), 2)!]);
  assert.equal(bad({ status: 'mysteryStatus' }), false, 'an unknown status is not terminal');
  assert.equal(bad({ status: 'active' }), false);
  assert.equal(bad({ fillBeforePlacement: null }), false, 'an absent aggregate is not proof');
  assert.equal(bad({ fillBeforePlacement: { totalBaseQtyFilled: '0.01', totalNumFills: 1 } }), false, 'a positive quantity');
  assert.equal(bad({ fillBeforePlacement: { totalBaseQtyFilled: '0.01', totalNumFills: 0 } }), false, 'a contradictory aggregate');
  assert.equal(bad({ placedOrder: { orderSequenceNumber: 5, side: 'bid' } }), false, 'a placed order rested');
  assert.equal(bad({ currentOrderState: { orderSequenceNumber: 5, side: 'bid', orderStatus: 'active', filledBaseQty: '0' } }), false);
  assert.equal(zeroFillProven([ok, ok]), false, 'duplicate matches');
  assert.equal(zeroFillProven([]), false, 'no matched row');
});

test('order rows: client ids (little-endian hex), sequences and filled lots of a resting order', () => {
  const r = mapDcaOrderRow(orderRow({
    status: 'filled', intended: { clientOrderId: '05000000000000000000000000000000' },
    placedOrder: { orderSequenceNumber: 42, side: 'ask', clientOrderId: '05000000000000000000000000000000' },
    currentOrderState: { orderSequenceNumber: 42, side: 'ask', orderStatus: 'filled', filledBaseQty: '0.3' },
    fillBeforePlacement: { totalBaseQtyFilled: '0', totalNumFills: 0 },
  }), 2)!;
  assert.equal(r.clientOrderId, 5n);
  assert.equal(r.orderSeq, 42n);
  assert.equal(r.filledLots, 30n);
  assert.equal(r.terminal, true);
  assert.equal(r.placedOrderPresent, true);
  // a terminal row status whose current state is still active is not terminal
  assert.equal(mapDcaOrderRow(orderRow({ status: 'filled', currentOrderState: { orderSequenceNumber: 42, side: 'ask', orderStatus: 'active', filledBaseQty: '0.1' } }), 2)!.terminal, false);
  assert.equal(mapDcaOrderRow(orderRow({ slot: 'bad' }), 2), null);
});

test('a resting order ends by its current state: Phoenix keeps the row status "placed" (mainnet rows, 2026-12-07)', () => {
  // the HYPE add cancelled when it expired: row status "placed", current state "cancelled", nothing filled
  const rested = (orderStatus: string, filledBaseQty = '0') => mapDcaOrderRow(orderRow({
    status: 'placed', intended: { clientOrderId: '05000000000000000000000000000000' }, fillBeforePlacement: null,
    placedOrder: { orderSequenceNumber: 34013366, side: 'sell', clientOrderId: '05000000000000000000000000000000' },
    currentOrderState: { orderSequenceNumber: 34013366, side: 'sell', remainingBaseQty: '0', filledBaseQty, orderStatus },
  }), 2)!;
  assert.deepEqual([rested('cancelled').terminal, rested('cancelled').filledLots], [true, 0n]);
  assert.deepEqual([rested('filled', '0.09').terminal, rested('filled', '0.09').filledLots], [true, 9n]);
  assert.equal(rested('expired').terminal, true);
  assert.equal(rested('open').terminal, false, 'still resting');
  assert.equal(rested('placed').terminal, false);
  // a placed order whose current state is missing is not terminal
  assert.equal(mapDcaOrderRow(orderRow({ status: 'placed', placedOrder: { orderSequenceNumber: 5, side: 'sell' }, currentOrderState: null }), 2)!.terminal, false);
  // the zero-fill proof still needs an order that never rested
  assert.equal(zeroFillProven([rested('cancelled')]), false);
});

test('matching: by instruction coordinates, by sequence and by client id; other markets and accounts ignored', () => {
  const items = [
    orderRow(),
    orderRow({ instructionIndex: 2 }),
    orderRow({ marketSymbol: 'ETH' }),
    orderRow({ traderSubaccountIndex: 1 }),
    orderRow({ slot: 600, placedOrder: { orderSequenceNumber: 9, side: 'ask' } }),
  ];
  const byIx = matchOrderRows(items, 'SOL', 2, { instructions: [{ slot: 500n, slotIndex: 7, instructionIndex: 1 }], orderSeqs: [], clientOrderIds: [] });
  assert.equal(byIx.length, 1);
  const unknownIndex = matchOrderRows(items, 'SOL', 2, { instructions: [{ slot: 500n, slotIndex: null, instructionIndex: 2 }], orderSeqs: [], clientOrderIds: [] });
  assert.equal(unknownIndex.length, 1);
  assert.equal(matchOrderRows(items, 'SOL', 2, { instructions: [], orderSeqs: [9n], clientOrderIds: [] }).length, 1);
});

test('order rows read: paged to completion, unavailable on failure or unfinished paging', async () => {
  const pages: Record<string, HistoryPage> = {
    first: historyPage([orderRow({ instructionIndex: 9 })], null, 'p2', true),
    p2: historyPage([orderRow()], null, null, false),
  };
  const q = { instructions: [{ slot: 500n, slotIndex: 7, instructionIndex: 1 }], orderSeqs: [], clientOrderIds: [] };
  const res = await readDcaOrderRows(async (c) => pages[c ?? 'first']!, 'SOL', 2, q);
  assert.ok(res.available);
  assert.equal(res.value.length, 1);
  assert.deepEqual(await readDcaOrderRows(async () => historyPage([], null, null, true), 'SOL', 2, q), { available: false });
  assert.deepEqual(await readDcaOrderRows(async () => { throw new Error('x'); }, 'SOL', 2, q), { available: false });
  const none: DcaOrderRecord[] = [];
  assert.deepEqual(await readDcaOrderRows(async () => { throw new Error('x'); }, 'SOL', 2, { instructions: [], orderSeqs: [], clientOrderIds: [] }), { available: true, value: none });
});

// ------------------------------------------------------------------------------------------------ collateral flows

const flow = (over: Row): Row => ({ traderPdaIndex: 0, traderSubaccountIndex: 0, assetIndex: 4294967295, category: 'deposit', amount: 1_000_000, slot: 900, slotIndex: 3, eventIndex: 0, ...over });
const deploy = { slot: 900n, slotIndex: 3 };

test('external flows: only after the deploy coordinates, quote asset, main account; offsetting flows still count', () => {
  assert.equal(externalFlowAfter([flow({})], deploy), false, 'the deploy transaction itself');
  assert.equal(externalFlowAfter([flow({ slotIndex: 2 })], deploy), false, 'before, same slot');
  assert.equal(externalFlowAfter([flow({ slot: 899, slotIndex: 99 })], deploy), false);
  assert.equal(externalFlowAfter([flow({ slotIndex: 4 })], deploy), true, 'after, same slot');
  assert.equal(externalFlowAfter([flow({ slot: 950, amount: 5_000_000 }), flow({ slot: 951, category: 'withdrawal', amount: -5_000_000 })], deploy), true);
  assert.equal(externalFlowAfter([flow({ slot: 950, category: 'transfer' })], deploy), true);
  assert.equal(externalFlowAfter([flow({ slot: 950, category: 'swap' })], deploy), false, 'a swap is not an external flow');
  assert.equal(externalFlowAfter([flow({ slot: 950, assetIndex: 4294901760 })], deploy), false, 'another asset');
  assert.equal(externalFlowAfter([flow({ slot: 950, traderSubaccountIndex: 1 })], deploy), false, 'another subaccount');
  assert.equal(externalFlowAfter([flow({ slot: 950, traderPdaIndex: 1 })], deploy), false, 'another trader');
});

test('external flows read: stops once it reaches the deploy, unavailable when paging cannot finish', async () => {
  const pages: Record<string, JsonPage> = {
    first: { data: [flow({ slot: 990, category: 'swap' })], hasMore: true, nextCursor: 'c2' },
    c2: { data: [flow({ slot: 950, category: 'withdrawal' }), flow({ slot: 800 })], hasMore: true, nextCursor: 'c3' },
  };
  const res = await readExternalFlow(async (c) => pages[c ?? 'first']!, deploy);
  assert.deepEqual(res, { available: true, value: true });
  const quiet = await readExternalFlow(async () => ({ data: [flow({ slot: 800 })], hasMore: true, nextCursor: 'never' }), deploy);
  assert.deepEqual(quiet, { available: true, value: false });
  assert.deepEqual(await readExternalFlow(async () => ({ data: [flow({ slot: 990 })], hasMore: true, nextCursor: null }), deploy), { available: false });
  assert.deepEqual(await readExternalFlow(async () => { throw new Error('x'); }, deploy), { available: false });
});
