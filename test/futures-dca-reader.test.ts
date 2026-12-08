import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeTrader } from '@ellipsis-labs/rise';
import { dcaChainView, touchWithSplines, type DcaChainParts } from '../src/venue/phoenix/dca-reader.ts';
import stopFixture from './fixtures/phoenix/chain-trader-active-stop.json' with { type: 'json' };

// Public mainnet bytes of the G3 burner (2026-12-04): a short of 1 lot with a 100 % position stop that buys back.
const accounts: Record<string, string> = stopFixture.accounts;
const t = decodeTrader(Buffer.from(accounts[stopFixture.traderAddress]!, 'base64'));
const condBytes = Buffer.from(accounts[stopFixture.conditionalOrdersAddress]!, 'base64');
const pos = t.positions.entries[0]!.value;

function markets(markSlot: bigint, funding = pos.cumulativeFundingSnapshot) {
  return [{ key: 'SOL', value: { staticMarketParams: { assetId: 0, tickSize: 100n, marketAccount: 'm' },
    oraclePrice: { markPrice: { price: { ticks: 6670n, slot: markSlot } } }, fundingAccumulator: { cumulativeFundingRate: funding } } }] as unknown as DcaChainParts['markets'];
}

function parts(over: Partial<DcaChainParts> = {}): DcaChainParts {
  return {
    trader: t, traderAddress: stopFixture.traderAddress,
    index: [{ trader: t.key, nodeIndex: 7, state: t.state }] as unknown as DcaChainParts['index'],
    buffer: [], markets: markets(1000n), market: 'SOL', slot: 1000n, bookOrders: [], bestBidTicks: 6660n, bestAskTicks: 6680n,
    conditionalBytes: condBytes, ...over,
  };
}

test('assembles a real short: signed lots, its sequence, both legs of its stop, equity', () => {
  const v = dcaChainView(parts());
  assert.equal(v.observedSlot, 1000n);
  assert.equal(v.position.lots, -1n);
  assert.equal(v.position.sequence, pos.positionSequenceNumber);
  assert.deepEqual(v.otherPositions, []);
  assert.equal(v.conditionalAccountExists, true);
  assert.equal(v.conditionals.length, 1);
  assert.equal(v.conditionals[0]!.greater.tradeSide, 'buy');
  assert.equal(v.conditionals[0]!.greater.active, true);
  assert.equal(v.conditionals[0]!.less.active, false);
  assert.ok(v.accountEquityMicro !== null);
  assert.deepEqual([v.bestBidTicks, v.bestAskTicks], [6660n, 6680n]);
});

test('an unsettled funding difference is included as pending funding (Phoenix formula, checked on mainnet 2026-12-07)', () => {
  const settled = dcaChainView(parts({ markets: markets(1000n, pos.cumulativeFundingSnapshot) })).accountEquityMicro!;
  const pending = dcaChainView(parts({ markets: markets(1000n, pos.cumulativeFundingSnapshot + 1n) })).accountEquityMicro!;
  assert.equal(pending - settled, -1n * pos.baseLotPosition);
});

test('the active trader buffer entry is the current position and its sequence', () => {
  const live = { ...pos, baseLotPosition: -3n, positionSequenceNumber: pos.positionSequenceNumber + 5 };
  const buffer = [{ nodeIndex: 0, id: { traderId: 7, assetId: 0 }, value: { kind: 'position', value: {
    position: live, lowestAsk: 0, askOrdersHead: null, highestBid: 0, bidOrdersHead: null,
    totalNonReduceOnlyAskBaseLots: 0, totalReduceOnlyAskBaseLots: 0, totalNonReduceOnlyBidBaseLots: 0, totalReduceOnlyBidBaseLots: 0 } } }] as unknown as DcaChainParts['buffer'];
  const v = dcaChainView(parts({ buffer }));
  assert.equal(v.position.lots, -3n);
  assert.equal(v.position.sequence, pos.positionSequenceNumber + 5);
});

test('a flat trader has no sequence; with no conditional account the state is explicit', () => {
  const flat = { ...t, positions: { ...t.positions, entries: [] }, occupiedConditionalOrderIndices: [] } as typeof t;
  const v = dcaChainView(parts({ trader: flat, index: [] as unknown as DcaChainParts['index'], conditionalBytes: null }));
  assert.deepEqual(v.position, { lots: 0n, sequence: null });
  assert.equal(v.conditionalAccountExists, false);
  assert.deepEqual(v.conditionals, []);
});

test('book orders that the buffer does not account for, or of another market, fail the read', () => {
  const order = { symbol: 'SOL', orderSeq: 5n, side: 'buy' as const, priceTicks: 6600n, remainingLots: 1n, lastValidSlot: 2000n };
  assert.throws(() => dcaChainView(parts({ bookOrders: [order] })), /disagrees/);
  assert.throws(() => dcaChainView(parts({ bookOrders: [{ ...order, symbol: 'ETH' }] })), /foreign book order/);
});

test('a foreign or inconsistent conditional collection fails the read', () => {
  assert.throws(() => dcaChainView(parts({ traderAddress: '11111111111111111111111111111111' })), /foreign conditional/);
  const extra = { ...t, occupiedConditionalOrderIndices: [...t.occupiedConditionalOrderIndices, 9] } as typeof t;
  assert.throws(() => dcaChainView(parts({ trader: extra })), /inconsistent/);
});

test('spline liquidity can improve the touch; inexact levels fail', () => {
  assert.equal(touchWithSplines([[66.7, 1], [66.65, 2]], 6660n, true, 10_000n), 6670n);
  assert.equal(touchWithSplines([[66.9, 1]], 6680n, false, 10_000n), 6680n);
  assert.equal(touchWithSplines([], null, false, 10_000n), null);
  assert.throws(() => touchWithSplines([[66.705, 1]], null, true, 10_000n), /inexact/);
});
