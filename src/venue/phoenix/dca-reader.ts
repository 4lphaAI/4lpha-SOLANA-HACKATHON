// Futures DCA chain read (docs/specs/futures-dca.md v0.4.1 sections 3.4 and 5.1). FULL-CHAIN ITEM.
// One atomic RPC read (Grid's account set: global configuration, the trader, its conditional orders, the exchange
// indexes and the agent market's book) assembled into the engine's DcaChainView. It reuses Grid's decoders and
// cross-checks by import, but not Grid's conditional reader, which throws on an inert occupied index and keeps one
// direction per side: DCA reads every occupied index with both legs (dca-chain.ts). Any inconsistency throws, so the
// worker marks the chain unavailable and the tick decides nothing (spec 5.1).
import {
  type Authority, decodeActiveTraderBuffer, decodeGlobalConfiguration, decodeGlobalTraderIndex, decodeOrderbook, decodePerpAssetMap,
  decodeTrader, getPhoenixConditionalOrdersAddress, getPhoenixGlobalConfigurationAddress, type PhoenixClient,
} from '@ellipsis-labs/rise';
import type { Market } from '../../domain/markets.ts';
import { numberToPlain } from '../../lib/decimal.ts';
import type { DcaBookOrder, DcaChainView } from '../../strategies/futures-dca/io.ts';
import { dcaConditionals } from './dca-chain.ts';
import { assertBufferMatchesBook, gridAccountState, gridBook, type GridAccountRead } from './grid-chain.ts';
import { exactAmount } from './grid-history.ts';

type Trader = ReturnType<typeof decodeTrader>;
type IndexEntries = ReturnType<typeof decodeGlobalTraderIndex>['entries'];
type BufferEntries = ReturnType<typeof decodeActiveTraderBuffer>['entries'];
type MarketEntries = ReturnType<typeof decodePerpAssetMap>['metadata']['entries'];

export interface DcaChainParts {
  readonly trader: Trader;
  readonly traderAddress: string;
  readonly index: IndexEntries;
  readonly buffer: BufferEntries;
  readonly markets: MarketEntries;
  readonly market: string;
  readonly slot: bigint;
  /** The owner's resting orders in the agent market, from its book. */
  readonly bookOrders: readonly DcaBookOrder[];
  readonly bestBidTicks: bigint | null;
  readonly bestAskTicks: bigint | null;
  /** The conditional orders account bytes; null when the account does not exist. */
  readonly conditionalBytes: Uint8Array | null;
}

/**
 * The agent market's position sequence, from the same sources as `gridAccountState` takes the position: the active
 * trader buffer entry when the trader is active (it is the current position), else the trader account's own entry.
 */
function agentSequence(p: DcaChainParts, assetId: number): number | null {
  const node = p.index.find((e) => String(e.trader) === String(p.trader.key));
  let pos = p.trader.positions.entries.find((e) => Number(e.key) === assetId)?.value ?? null;
  if (node) {
    for (const entry of p.buffer) {
      if (entry.id.traderId !== node.nodeIndex || entry.id.assetId !== assetId || entry.value.kind !== 'position') continue;
      pos = entry.value.value.position;
    }
  }
  if (!pos || !pos.baseLotPosition) return null;
  return pos.positionSequenceNumber;
}

/** Assemble the view from decoded parts (pure). Throws on any inconsistency. */
export function dcaChainView(p: DcaChainParts): DcaChainView {
  const account = gridAccountState(p.trader, p.index, p.buffer, p.markets, p.market as Market, p.slot);
  const registered = p.markets.find((m) => String(m.key) === p.market);
  if (!registered) throw new Error('DCA market unavailable');
  const assetId = registered.value.staticMarketParams.assetId;
  if (p.bookOrders.some((o) => o.symbol !== p.market)) throw new Error('foreign book order');
  assertBufferMatchesBook(p.bookOrders, p.market, account.agentHasOrderHeads);
  const lots = account.positions.find((x) => x.symbol === p.market)?.lots ?? 0n;
  const sequence = agentSequence(p, assetId);
  if ((lots === 0n) !== (sequence === null)) throw new Error('position and its sequence disagree');
  const conditionals = dcaConditionals(p.traderAddress, p.trader.occupiedConditionalOrderIndices, p.conditionalBytes, assetId);
  return {
    observedSlot: p.slot,
    position: { lots, sequence },
    otherPositions: account.positions.filter((x) => x.symbol !== p.market).map((x) => ({ symbol: x.symbol, lots: x.lots })),
    orders: [...p.bookOrders, ...account.otherMarketOrders],
    conditionalAccountExists: conditionals.accountExists,
    conditionalCapacity: conditionals.capacity,
    conditionalOccupied: conditionals.occupied,
    conditionals: conditionals.inMarket,
    accountEquityMicro: account.accountEquityMicro,
    bestBidTicks: p.bestBidTicks,
    bestAskTicks: p.bestAskTicks,
  };
}

export interface DcaChainRead extends DcaChainView {
  readonly traderAddress: string;
  /** The trader's position authority at this slot (the agent key while delegated). */
  readonly delegate: string;
  readonly readAtMs: number;
}

/** The atomic chain read (Grid's account set and checks), assembled for DCA. */
export function createDcaChainReader(client: PhoenixClient, read: GridAccountRead, now: () => number = Date.now) {
  return async (owner: string, market: Market, minContextSlot = 0n): Promise<DcaChainRead> => {
    const snapshot = await client.exchange.ready();
    const trader = await client.pda.getTraderAddress({ authority: owner as Authority, traderPdaIndex: 0, subaccountIndex: 0 });
    const conditional = await getPhoenixConditionalOrdersAddress({ traderAccount: trader });
    const config = await getPhoenixGlobalConfigurationAddress();
    const { perpAssetMap, globalTraderIndex, activeTraderBuffer } = snapshot.exchange;
    const chosen = snapshot.markets.find((m) => m.symbol === market);
    if (!chosen) throw new Error('DCA market unavailable');
    const readAtMs = now();
    const batch = await read([config, trader, conditional, perpAssetMap, ...globalTraderIndex, ...activeTraderBuffer, chosen.marketPubkey], minContextSlot);
    if (batch.slot < minContextSlot) throw new Error('stale DCA snapshot');
    const required = (key: string) => {
      const data = batch.accounts.get(key);
      if (!data) throw new Error('missing DCA account');
      return data;
    };
    const global = decodeGlobalConfiguration(required(config));
    if (global.perpAssetMapKey !== perpAssetMap || global.globalTraderIndexHeaderKey !== globalTraderIndex[0] ||
        global.activeTraderBufferHeaderKey !== activeTraderBuffer[0]) throw new Error('exchange account mismatch');
    const markets = decodePerpAssetMap(required(perpAssetMap)).metadata.entries;
    const registered = markets.find((m) => String(m.key) === market);
    if (!registered || registered.value.staticMarketParams.marketAccount !== chosen.marketPubkey) throw new Error('market address mismatch');
    const t = decodeTrader(required(trader));
    if (t.key !== trader || t.authority !== owner || t.traderPdaIndex || t.traderSubaccountIndex || t.numMarketsWithSplines) throw new Error('unexpected DCA trader');
    const index = decodeGlobalTraderIndex(globalTraderIndex.map(required)).entries;
    const buffer = decodeActiveTraderBuffer(activeTraderBuffer.map(required)).entries;
    const node = index.find((e) => String(e.trader) === String(t.key));
    const book = decodeOrderbook(required(chosen.marketPubkey));
    if (book.header.assetSymbol !== market || book.header.assetId !== registered.value.staticMarketParams.assetId) throw new Error('book market mismatch');
    const fromBook = gridBook(book, node ? node.nodeIndex : -1, batch.slot);
    if (!batch.accounts.has(conditional)) throw new Error('missing conditional account response');
    const view = dcaChainView({
      trader: t, traderAddress: trader, index, buffer, markets, market, slot: batch.slot,
      bookOrders: fromBook.orders, bestBidTicks: fromBook.bestBidTicks, bestAskTicks: fromBook.bestAskTicks,
      conditionalBytes: batch.accounts.get(conditional) ?? null,
    });
    return { ...view, traderAddress: trader, delegate: String(t.positionAuthority), readAtMs };
  };
}

/**
 * The opposite touch including spline liquidity from Phoenix's API book, as Grid's reader does (the FIFO book alone
 * can miss it). `unitMicro` is micro-USDC per whole token per tick.
 */
export function touchWithSplines(levels: readonly (readonly [number, number])[], initial: bigint | null, bid: boolean, unitMicro: bigint): bigint | null {
  let best = initial;
  for (const [price, size] of levels) {
    const micro = exactAmount(numberToPlain(price), 6);
    if (!(size > 0) || micro <= 0n || micro % unitMicro) throw new Error('inexact book');
    const tick = micro / unitMicro;
    if (best === null || (bid ? tick > best : tick < best)) best = tick;
  }
  return best;
}
