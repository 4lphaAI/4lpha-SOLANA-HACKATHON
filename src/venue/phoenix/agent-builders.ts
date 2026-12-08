// Build-only wrappers for the instructions the AGENT signs in the owner's main account (docs/specs/executor.md
// section 2): market IOC orders with a price limit, the position stop, cancels and the conditional orders account.
// The client has no Flight configuration, so nothing is wrapped and no builder fee is ever set. Nothing here signs
// or sends. Sizes are bigint base lots; prices are micro-USDC per whole token, converted to ticks by the SDK with the
// conservative rounding (a buy rounds down, a sell rounds up).
import {
  type Authority,
  buildCancelConditionalOrderIx,
  Direction,
  getPhoenixConditionalOrdersAddress,
  type ImmediateOrCancelOrderPacket,
  OrderFlags,
  type PostOnlyOrderPacket,
  orderPriceUsdToTicksWithMarketParams,
  type PhoenixClient,
  SelfTradeBehavior,
  Side,
  StopLossOrderKind,
} from '@ellipsis-labs/rise';
import type { Instruction } from '@solana/kit';
import type { Market } from '../../domain/markets.ts';
import { formatScaled } from '../../lib/decimal.ts';
import type { PlaceOrder } from '../../strategies/grid/io.ts';
import type { GridCancelIds, TradeSide } from '../../signer/privy/types.ts';
import { MAIN_ACCOUNT } from './builders.ts';
import { MAX_CONDITIONAL_CAPACITY } from './inspect.ts';

const MAX_LOTS = (1n << 63n) - 1n;

export interface AgentMarket {
  readonly symbol: Market;
  readonly assetId: number;
  readonly orderbook: string;
  readonly tickSize: number;
  readonly baseLotsDecimals: number;
}

export interface AgentParties {
  readonly owner: string;
  readonly agent: string;
}

export interface AgentBuilders {
  market(symbol: Market): Promise<AgentMarket>;
  /** Price in micro-USDC per whole token to ticks; a buy rounds down, a sell rounds up (the SDK's order rounding). */
  priceToTicks(market: AgentMarket, priceMicro: bigint, side: TradeSide): bigint;
  conditionalOrdersAddress(owner: string): Promise<string>;
  createConditionalOrdersAccount(p: AgentParties & { readonly feePayer: string }): Promise<Instruction>;
  /** A market IOC for exactly `lots` (all or nothing), never without a price limit. */
  marketOrder(p: AgentParties & { readonly symbol: Market; readonly side: TradeSide; readonly lots: bigint; readonly limitTicks: bigint; readonly reduceOnly: boolean }): Promise<Instruction>;
  /** A position stop for 100 % of the position: a short's stop buys back, a long's sells, IOC at `executionTicks`. */
  positionStop(p: AgentParties & {
    readonly feePayer: string;
    readonly symbol: Market;
    readonly positionSide: 'short' | 'long';
    readonly triggerTicks: bigint;
    readonly executionTicks: bigint;
  }): Promise<Instruction>;
  /**
   * Futures DCA's bracket (docs/specs/futures-dca.md section 3.4): ONE position conditional for 100 % of the position
   * with both legs IOC. A long's legs sell: the greater leg is the take profit, the less leg the stop. A short's legs
   * buy: the less leg is the take profit, the greater leg the stop. The fee payer pays any rent.
   */
  positionBracket(p: AgentParties & {
    readonly feePayer: string;
    readonly symbol: Market;
    readonly positionSide: 'short' | 'long';
    readonly takeProfit: { readonly triggerTicks: bigint; readonly executionTicks: bigint };
    readonly stopLoss: { readonly triggerTicks: bigint; readonly executionTicks: bigint };
  }): Promise<Instruction>;
  postOnly(p: AgentParties & { readonly symbol: Market; readonly order: PlaceOrder }): Promise<Instruction>;
  cancelById(p: AgentParties & { readonly symbol: Market; readonly orders: GridCancelIds }): Promise<Instruction>;
  cancelAllOrders(p: AgentParties & { readonly symbol: Market }): Promise<Instruction>;
  cancelStop(p: AgentParties & { readonly symbol: Market; readonly index: number }): Promise<Instruction>;
}

function lotsOk(lots: bigint): bigint {
  if (lots <= 0n || lots > MAX_LOTS) throw new RangeError('lots out of range');
  return lots;
}

function ticksOk(ticks: bigint): bigint {
  if (ticks <= 0n || ticks > MAX_LOTS) throw new RangeError('ticks out of range');
  return ticks;
}

const auth = (a: string): Authority => a as Authority;
/** The SDK brands market symbols; the brand is type-only. */
const sym = (s: Market): Parameters<PhoenixClient['ixs']['buildCancelAll']>[0]['symbol'] => s as Parameters<PhoenixClient['ixs']['buildCancelAll']>[0]['symbol'];
const account = { traderPdaIndex: MAIN_ACCOUNT.portfolioIndex, traderSubaccountIndex: MAIN_ACCOUNT.subaccountIndex };

export function createAgentBuilders(client: PhoenixClient): AgentBuilders {
  async function context(symbol: Market) {
    await client.exchange.ready();
    const ctx = client.exchange.instructionContext(symbol);
    if (!ctx) throw new Error('market unknown to the exchange metadata');
    return ctx;
  }
  return {
    async market(symbol) {
      const ctx = await context(symbol);
      const m = ctx.market;
      if (m.isolatedOnly) throw new Error('isolated-only market');
      return { symbol, assetId: Number(m.assetId), orderbook: String(m.marketPubkey), tickSize: Number(m.tickSize), baseLotsDecimals: Number(m.baseLotsDecimals) };
    },
    priceToTicks(market, priceMicro, side) {
      if (priceMicro <= 0n) throw new RangeError('price must be positive');
      const usd = formatScaled(priceMicro, 6);
      return BigInt(orderPriceUsdToTicksWithMarketParams(usd, { tickSize: market.tickSize, baseLotsDecimals: market.baseLotsDecimals }, side === 'buy' ? Side.Bid : Side.Ask));
    },
    async conditionalOrdersAddress(owner) {
      const trader = await client.pda.getTraderAddress({ authority: auth(owner), traderPdaIndex: account.traderPdaIndex, subaccountIndex: account.traderSubaccountIndex });
      return String(await getPhoenixConditionalOrdersAddress({ traderAccount: trader }));
    },
    async createConditionalOrdersAccount({ owner, agent, feePayer }) {
      return client.ixs.buildCreateConditionalOrdersAccount({
        authority: auth(owner), positionAuthority: auth(agent), payer: auth(feePayer), capacity: MAX_CONDITIONAL_CAPACITY, ...account,
      });
    },
    async marketOrder({ owner, agent, symbol, side, lots, limitTicks, reduceOnly }) {
      const n = lotsOk(lots);
      const orderPacket: ImmediateOrCancelOrderPacket = {
        side: side === 'buy' ? Side.Bid : Side.Ask,
        priceInTicks: ticksOk(limitTicks) as ImmediateOrCancelOrderPacket['priceInTicks'],
        numBaseLots: n as ImmediateOrCancelOrderPacket['numBaseLots'],
        numQuoteLots: null,
        minBaseLotsToFill: n as ImmediateOrCancelOrderPacket['minBaseLotsToFill'],
        minQuoteLotsToFill: 1n as ImmediateOrCancelOrderPacket['minQuoteLotsToFill'], // the SDK default G3 used
        selfTradeBehavior: SelfTradeBehavior.Abort,
        matchLimit: null,
        clientOrderId: 0n,
        lastValidSlot: null,
        orderFlags: reduceOnly ? OrderFlags.ReduceOnly : OrderFlags.None,
        cancelExisting: false,
      };
      return client.ixs.buildPlaceMarketOrder({ authority: auth(owner), positionAuthority: auth(agent), symbol: sym(symbol), orderPacket, ...account });
    },
    async positionStop({ owner, agent, feePayer, symbol, positionSide, triggerTicks, executionTicks }) {
      const trigger = {
        triggerDirection: positionSide === 'short' ? Direction.GreaterThan : Direction.LessThan,
        tradeSide: positionSide === 'short' ? Side.Bid : Side.Ask,
        orderKind: StopLossOrderKind.IOC,
        triggerPrice: ticksOk(triggerTicks),
        executionPrice: ticksOk(executionTicks),
      } as const;
      return client.ixs.buildPlacePositionConditionalOrder({
        authority: auth(owner), positionAuthority: auth(agent), payer: auth(feePayer), symbol,
        greaterTriggerOrder: positionSide === 'short' ? trigger : null,
        lessTriggerOrder: positionSide === 'long' ? trigger : null,
        sizePercent: 100,
        ...account,
      } as Parameters<typeof client.ixs.buildPlacePositionConditionalOrder>[0]);
    },
    async positionBracket({ owner, agent, feePayer, symbol, positionSide, takeProfit, stopLoss }) {
      const long = positionSide === 'long';
      const tradeSide = long ? Side.Ask : Side.Bid; // a long's legs sell, a short's buy
      const leg = (triggerTicks: bigint, executionTicks: bigint, direction: Direction) => ({
        triggerDirection: direction, tradeSide, orderKind: StopLossOrderKind.IOC,
        triggerPrice: ticksOk(triggerTicks), executionPrice: ticksOk(executionTicks),
      } as const);
      // Long: the take profit fires as the mark rises (greater), the stop as it falls (less). Short: the reverse.
      const tp = leg(takeProfit.triggerTicks, takeProfit.executionTicks, long ? Direction.GreaterThan : Direction.LessThan);
      const sl = leg(stopLoss.triggerTicks, stopLoss.executionTicks, long ? Direction.LessThan : Direction.GreaterThan);
      if (long ? tp.triggerPrice <= sl.triggerPrice : tp.triggerPrice >= sl.triggerPrice) throw new RangeError('take profit on the wrong side of the stop');
      return client.ixs.buildPlacePositionConditionalOrder({
        authority: auth(owner), positionAuthority: auth(agent), payer: auth(feePayer), symbol,
        greaterTriggerOrder: long ? tp : sl,
        lessTriggerOrder: long ? sl : tp,
        sizePercent: 100,
        ...account,
      } as Parameters<typeof client.ixs.buildPlacePositionConditionalOrder>[0]);
    },
    async postOnly({ owner, agent, symbol, order }) {
      if ((order.side !== 'buy' && order.side !== 'sell') || order.clientOrderId < 0n || order.clientOrderId >= 1n << 128n ||
          order.lastValidSlot <= 0n || order.lastValidSlot >= 1n << 64n) throw new RangeError('invalid post-only order');
      const orderPacket: PostOnlyOrderPacket = {
        side: order.side === 'buy' ? Side.Bid : Side.Ask, priceInTicks: ticksOk(order.priceTicks) as PostOnlyOrderPacket['priceInTicks'],
        numBaseLots: lotsOk(order.lots) as PostOnlyOrderPacket['numBaseLots'], clientOrderId: order.clientOrderId,
        lastValidSlot: order.lastValidSlot, orderFlags: OrderFlags.None, slide: false, cancelExisting: false,
      };
      return client.ixs.buildPlacePostOnlyOrder({ authority: auth(owner), positionAuthority: auth(agent), symbol: sym(symbol), ...account, orderPacket });
    },
    async cancelById({ owner, agent, symbol, orders }) {
      if (!orders.length || new Set(orders.map(o => o.orderSeq)).size !== orders.length) throw new RangeError('invalid cancel ids');
      const ids = orders.map(({ side, orderSeq, priceTicks }) => {
        if (orderSeq < 0n || orderSeq >= 1n << 64n || (orderSeq >> 63n ? 'buy' : 'sell') !== side) throw new RangeError('invalid cancel side or id');
        return { priceInTicks: ticksOk(priceTicks), orderSequenceNumber: orderSeq };
      });
      return client.ixs.buildCancelOrdersById({ authority: auth(owner), positionAuthority: auth(agent), symbol: sym(symbol), orders: ids, ...account });
    },
    async cancelAllOrders({ owner, agent, symbol }) {
      return client.ixs.buildCancelAll({ authority: auth(owner), positionAuthority: auth(agent), symbol: sym(symbol), ...account });
    },
    async cancelStop({ owner, agent, symbol, index }) {
      if (!Number.isInteger(index) || index < 0 || index > 255) throw new RangeError('stop index out of range');
      const ctx = await context(symbol);
      const trader = await client.pda.getTraderAddress({ authority: auth(owner), traderPdaIndex: account.traderPdaIndex, subaccountIndex: account.traderSubaccountIndex });
      const conditional = await getPhoenixConditionalOrdersAddress({ traderAccount: trader });
      return buildCancelConditionalOrderIx({
        traderAccount: trader,
        traderWallet: auth(agent),
        orderbook: ctx.market.marketPubkey as Parameters<typeof buildCancelConditionalOrderIx>[0]['orderbook'],
        traderConditionalOrders: conditional,
        conditionalOrderIndex: index,
        disableFirst: true,
        disableSecond: true,
      });
    },
  };
}
