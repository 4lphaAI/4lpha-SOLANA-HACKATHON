import {
  type Authority, decodeActiveTraderBuffer, decodeConditionalOrderCollection, decodeGlobalConfiguration,
  decodeGlobalTraderIndex, decodeOrderbook, decodePerpAssetMap, decodeTrader, Direction,
  getPhoenixConditionalOrdersAddress, getPhoenixGlobalConfigurationAddress, getPhoenixProgramAddress, type Orderbook,
  type PhoenixClient, Side, StopLossOrderKind,
} from '@ellipsis-labs/rise';
import { createHttpTransport } from '@solana/rpc-transport-http';
import { parseJsonWithBigInts, stringifyJsonWithBigInts } from '@solana/rpc-spec-types';
import { address, createSolanaRpc, createSolanaRpcFromTransport } from '@solana/kit';
import type { Market } from '../../domain/markets.ts';
import type { GridChainView } from '../../signer/privy/types.ts';
import type { ObservedOrder, ObservedPosition, ObservedStop } from '../../strategies/grid/io.ts';
import { unsignedOrderId } from './grid-history.ts';

export interface GridAccountBatch {
  readonly slot: bigint;
  readonly accounts: ReadonlyMap<string, Uint8Array | null>;
}
export type GridAccountRead = (keys: readonly string[], minContextSlot: bigint) => Promise<GridAccountBatch>;

export type SnapshotMeasurement = (result: { accountKeyCount: number; responseBytes: number }) => void;
export function gridAccountRead(url: string, measure?: SnapshotMeasurement): GridAccountRead {
  if (!url.startsWith('https://')) throw new RangeError('chain RPC requires https');
  const defaultRpc = createSolanaRpc(url);
  return async (keys, minContextSlot) => {
    const rpc = measure ? createSolanaRpcFromTransport(createHttpTransport({
      url, toJson: stringifyJsonWithBigInts, fromJson(raw) {
        measure({ accountKeyCount: keys.length, responseBytes: Buffer.byteLength(raw, 'utf8') });
        return parseJsonWithBigInts(raw);
      },
    })) : defaultRpc;
    if (keys.length > 100) throw new Error('Grid snapshot exceeds the atomic RPC account limit');
    const res = await rpc.getMultipleAccounts(keys.map(k => address(k)), { commitment: 'confirmed', encoding: 'base64', minContextSlot }).send();
    const accounts = new Map<string, Uint8Array | null>();
    if (res.context.slot < minContextSlot || res.value.length !== keys.length) throw new Error('incomplete Grid snapshot');
    for (const [i, key] of keys.entries()) {
      const acc = res.value[i];
      if (acc && acc.owner !== getPhoenixProgramAddress()) throw new Error('foreign account program');
      accounts.set(key, acc ? Buffer.from(acc.data[0], 'base64') : null);
    }
    return { slot: res.context.slot, accounts };
  };
}

export function gridAccountState(t: ReturnType<typeof decodeTrader>, index: ReturnType<typeof decodeGlobalTraderIndex>['entries'],
  buffer: ReturnType<typeof decodeActiveTraderBuffer>['entries'], markets: ReturnType<typeof decodePerpAssetMap>['metadata']['entries'], market: Market, slot: bigint) {
  // Phoenix's global trader index holds only traders in the active-trader buffer. A trader without a node is "cold"
  // (Phoenix's trader state `cold`, `isInActiveTraders: false`): it has no book orders (books name owners by node) and
  // no buffer entries, and its own account holds its current positions and collateral. A cold trader CAN hold a
  // position: a market IOC fill with no resting order left one on mainnet (Futures DCA, BTC, 2026-12-07). Its
  // positions and equity then come from the trader account below.
  const node = index.find(e => String(e.trader) === String(t.key));
  const active = node ? buffer.filter(e => e.id.traderId === node.nodeIndex) : [];
  const positions = new Map(t.positions.entries.map(e => [Number(e.key), e.value]));
  const agentAssetId = markets.find(x => x.key === market)?.value.staticMarketParams.assetId;
  if (agentAssetId === undefined) throw new Error('Grid market unavailable');
  // Resting orders in other markets, from the buffer's per-market order heads and totals (gate G9, 2026-12-04:
  // reading every market's book is about 1.5 MB each and does not fit one RPC response). One synthetic order per
  // side per market: enough for the engine's foreign-order hold, never used for sizing.
  const otherMarketOrders: ObservedOrder[] = [];
  let agentHasOrderHeads = false;
  for (const entry of active) {
    if (entry.value.kind === 'unknown') throw new Error('unknown active trader entry');
    if (entry.value.kind !== 'position') continue;
    const p = entry.value.value;
    positions.set(entry.id.assetId, p.position);
    const bidLots = BigInt(p.totalNonReduceOnlyBidBaseLots) + BigInt(p.totalReduceOnlyBidBaseLots);
    const askLots = BigInt(p.totalNonReduceOnlyAskBaseLots) + BigInt(p.totalReduceOnlyAskBaseLots);
    const hasBids = p.bidOrdersHead !== null || bidLots > 0n;
    const hasAsks = p.askOrdersHead !== null || askLots > 0n;
    if (entry.id.assetId === agentAssetId) {
      agentHasOrderHeads = hasBids || hasAsks;
      continue;
    }
    if (!hasBids && !hasAsks) continue;
    const m = markets.find(x => x.value.staticMarketParams.assetId === entry.id.assetId);
    const symbol = m ? String(m.key) : `asset-${entry.id.assetId}`;
    if (hasBids) otherMarketOrders.push({ symbol, orderSeq: 0n, side: 'buy', priceTicks: 0n, remainingLots: bidLots > 0n ? bidLots : 1n, lastValidSlot: null });
    if (hasAsks) otherMarketOrders.push({ symbol, orderSeq: 0n, side: 'sell', priceTicks: 0n, remainingLots: askLots > 0n ? askLots : 1n, lastValidSlot: null });
  }
  const observedPositions: ObservedPosition[] = [];
  let equity: bigint | null = BigInt(node ? node.state.quoteLotCollateral : t.state.quoteLotCollateral);
  for (const [assetId, pos] of positions) {
    if (!pos.baseLotPosition) continue;
    const m = markets.find(x => x.value.staticMarketParams.assetId === assetId);
    if (!m) throw new Error('unknown position market');
    observedPositions.push({ symbol: m.key, lots: pos.baseLotPosition });
    // Settled funding is already in collateral. Pending funding (Phoenix docs, "Funding rate", settlement): the
    // accumulator moved since the position's snapshot, times the position size; in quote lots (micro-USDC) per base
    // lot, paid by longs when the accumulator rises. Checked on mainnet 2026-12-07 against Phoenix's own
    // unsettledFundingQuoteLots: a 5-lot BTC short with the accumulator 60 above its snapshot reads +300.
    const mark = m.value.oraclePrice.markPrice.price;
    if (m.key !== market || mark.ticks <= 0n || mark.slot > slot || slot - mark.slot > 150n) equity = null;
    else if (equity !== null) {
      const pendingFunding = -(m.value.fundingAccumulator.cumulativeFundingRate - pos.cumulativeFundingSnapshot) * pos.baseLotPosition;
      equity += pos.virtualQuoteLotPosition + pos.baseLotPosition * mark.ticks * m.value.staticMarketParams.tickSize + pendingFunding;
    }
  }
  // traderNodeIndex -1 when inactive: no book order can match it.
  return { positions: observedPositions, accountEquityMicro: equity, traderNodeIndex: node ? node.nodeIndex : -1, otherMarketOrders, agentHasOrderHeads };
}

export function gridBook(book: Orderbook, ownNode: number, slot: bigint) {
  const orders: ObservedOrder[] = [];
  const fields = new Set<string>();
  const occupancy = new Map<string, { raw: number; expired: number }>();
  let bestBidTicks: bigint | null = null;
  let bestAskTicks: bigint | null = null;
  for (const side of ['buy', 'sell'] as const) {
    for (const { orderId, order } of side === 'buy' ? book.bids : book.asks) {
      const ticks = BigInt(orderId.priceInTicks);
      if (ticks <= 0n || order.numBaseLotsRemaining <= 0n || order.traderPositionId.assetId !== book.header.assetId) throw new Error('invalid book entry');
      const key = side + ':' + order.traderPositionId.traderId;
      const count = occupancy.get(key) ?? { raw: 0, expired: 0 };
      count.raw++;
      if (order.lastValidSlot !== null && order.lastValidSlot < slot) count.expired++;
      occupancy.set(key, count);
      if (order.traderPositionId.traderId === ownNode) {
        for (const name of [...Object.keys(orderId), ...Object.keys(order)]) fields.add(name);
        orders.push({
          symbol: book.header.assetSymbol, side, priceTicks: ticks, remainingLots: BigInt(order.numBaseLotsRemaining),
          lastValidSlot: order.lastValidSlot, orderSeq: unsignedOrderId(orderId.orderSequenceNumber, side),
        });
      }
      if (order.lastValidSlot !== null && order.lastValidSlot < slot) continue;
      if (side === 'buy' && (bestBidTicks === null || ticks > bestBidTicks)) bestBidTicks = ticks;
      if (side === 'sell' && (bestAskTicks === null || ticks < bestAskTicks)) bestAskTicks = ticks;
    }
  }
  const counts = [...occupancy.values()];
  return { orders, bestBidTicks, bestAskTicks, bookEvidence: { ownerFields: [...fields], maxRawPerTraderSide: Math.max(0, ...counts.map(c => c.raw)),
    sidesAbove64WithExpired: counts.filter(c => c.raw > 64 && c.expired > 0).length } };
}
export function gridStops(traderAddress: string, indices: readonly number[], condBytes: Uint8Array | null, assetId: number, market: Market) {
  const stops: ObservedStop[] = [];
  const stopIndices: number[] = [];
  const cond = condBytes ? decodeConditionalOrderCollection(condBytes) : null;
  if (cond && cond.header.traderKey !== traderAddress) throw new Error('foreign conditional orders');
  
  if (cond?.activeOrderIndices.some(i => !indices.includes(i)) || indices.some(i => !cond?.activeOrderIndices.includes(i))) throw new Error('inconsistent conditional orders');
  for (const index of indices) {
    const o = cond?.orders[index];
    if (!o?.isActive) throw new Error('missing active order');
    if (o.assetId !== assetId) continue;
    stopIndices.push(index);
    if (!o.usePercent || o.percent !== 100 || o.orderId !== null) continue;
    for (const [trigger, buy] of [[o.greaterTriggerOrder, true], [o.lessTriggerOrder, false]] as const) {
      if (trigger.isActive && trigger.orderKind === StopLossOrderKind.IOC && trigger.tradeSide === (buy ? Side.Bid : Side.Ask) &&
          trigger.executionDirection === (buy ? Direction.GreaterThan : Direction.LessThan)) {
        stops.push({ symbol: market, side: buy ? 'buy' : 'sell', triggerTicks: trigger.triggerPrice });
      }
    }
  }
  return { stops, stopIndices };
}

/**
 * The buffer must agree with the book on the agent's market: this checks, every read, the source of the other-market
 * orders (fail closed). Raw presence, expired orders included: the buffer's order heads still link an expired order
 * until Phoenix removes it from the book.
 */
export function assertBufferMatchesBook(orders: readonly ObservedOrder[], market: string, agentHasOrderHeads: boolean): void {
  if (orders.some(o => o.symbol === market) !== agentHasOrderHeads) throw new Error('active trader buffer disagrees with the Grid book');
}

export interface GridAccountView extends GridChainView {
  readonly traderAddress: string;
  readonly traderNodeIndex: number;
  readonly conditionalAccountExists: boolean;
  readonly stopIndices: readonly number[];
  readonly allConditionalCount: number;
  readonly bookEvidence: ReturnType<typeof gridBook>['bookEvidence'];
  readonly accountEquityMicro: bigint | null;
}
export function createGridChainReader(client: PhoenixClient, read: GridAccountRead, now = Date.now) {
  return async (owner: string, market: Market, minContextSlot = 0n): Promise<GridAccountView> => {
    const snapshot = await client.exchange.ready();
    const trader = await client.pda.getTraderAddress({ authority: owner as Authority, traderPdaIndex: 0, subaccountIndex: 0 });
    const conditional = await getPhoenixConditionalOrdersAddress({ traderAccount: trader });
    const config = await getPhoenixGlobalConfigurationAddress();
    const { perpAssetMap, globalTraderIndex, activeTraderBuffer } = snapshot.exchange;
    const chosen = snapshot.markets.find(m => m.symbol === market);
    if (!chosen) throw new Error('Grid market unavailable');
    // One atomic call: the trader, its conditional orders, the exchange indexes and the agent market's book. Orders in
    // other markets come from the active trader buffer in the same call (gate G9, 2026-12-04: every market's book
    // is over 100 accounts and about 1.5 MB each).
    {
      const readAtMs = now();
      const batch = await read([config, trader, conditional, perpAssetMap, ...globalTraderIndex, ...activeTraderBuffer, chosen.marketPubkey], minContextSlot);
      if (batch.slot < minContextSlot) throw new Error('stale Grid snapshot');
      const accounts = new Map(batch.accounts);
      const required = (key: string) => {
        const data = accounts.get(key);
        if (!data) throw new Error('missing Grid account');
        return data;
      };
      const global = decodeGlobalConfiguration(required(config));
      if (global.perpAssetMapKey !== perpAssetMap || global.globalTraderIndexHeaderKey !== globalTraderIndex[0] ||
          global.activeTraderBufferHeaderKey !== activeTraderBuffer[0]) throw new Error('exchange account mismatch');
      const markets = decodePerpAssetMap(required(perpAssetMap)).metadata.entries;
      // every market of the registry read in the core call, the agent's market included
      if (!markets.some(m => String(m.value.staticMarketParams.marketAccount) === String(chosen.marketPubkey))) throw new Error('market address mismatch');
      const books = [String(chosen.marketPubkey)];
      const registered = markets.find(m => String(m.key) === market);
      if (!registered || registered.value.staticMarketParams.marketAccount !== chosen.marketPubkey) throw new Error('market address mismatch');
      const t = decodeTrader(required(trader));
      if (t.key !== trader || t.authority !== owner || t.traderPdaIndex || t.traderSubaccountIndex || t.numMarketsWithSplines) throw new Error('unexpected Grid trader');
      const account = gridAccountState(t, decodeGlobalTraderIndex(globalTraderIndex.map(required)).entries,
        decodeActiveTraderBuffer(activeTraderBuffer.map(required)).entries, markets, market, batch.slot);
      const orders: ObservedOrder[] = [];
      let bestBidTicks: bigint | null = null;
      let bestAskTicks: bigint | null = null;
      let bookEvidence: ReturnType<typeof gridBook>['bookEvidence'] | undefined;
      for (const key of books) {
        const book = decodeOrderbook(required(key));
        if (!markets.some(m => m.key === book.header.assetSymbol && m.value.staticMarketParams.assetId === book.header.assetId &&
            m.value.staticMarketParams.marketAccount === key)) throw new Error('book market mismatch');
        const result = gridBook(book, account.traderNodeIndex, batch.slot);
        orders.push(...result.orders);
        if (key === chosen.marketPubkey) ({ bestBidTicks, bestAskTicks, bookEvidence } = result);
      }
      if (!bookEvidence) throw new Error('missing market book');
      assertBufferMatchesBook(orders, market, account.agentHasOrderHeads);
      orders.push(...account.otherMarketOrders);
      if (!batch.accounts.has(conditional)) throw new Error('missing conditional account response');
      const condBytes = batch.accounts.get(conditional) ?? null;
      const indices = t.occupiedConditionalOrderIndices;
      const { stops, stopIndices } = gridStops(trader, indices, condBytes, registered.value.staticMarketParams.assetId, market);
      return { owner, delegate: t.positionAuthority, market, readAtMs, observedSlot: batch.slot, traderAddress: trader, ...account,
        orders, stops, bestBidTicks, bestAskTicks, bookEvidence, stopIndices, allConditionalCount: indices.length,
        conditionalAccountExists: !!condBytes };
    }
  };
}
