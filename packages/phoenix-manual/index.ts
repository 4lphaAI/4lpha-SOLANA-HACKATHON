import { address, type Instruction, createSolanaRpc } from '@solana/kit';
import {
  Side,
  OrderFlags,
  SelfTradeBehavior,
  flight,
  type Authority,
  type PhoenixClient,
  type ExchangeMarketConfig,
  deriveTraderAddresses,
  getPhoenixConditionalOrdersAddress,
  buildCancelConditionalOrderIx,
  buildTakeProfitStopLossTriggerOrders,
  orderPriceUsdToTicksWithMarketParams,
  buildMarketOrderPacketFromMarketParams,
  buildLimitOrderPacketFromMarketParams,
} from '@ellipsis-labs/rise';

export interface ReviewedTicket {
  action: 'order' | 'close' | 'cancel' | 'cancelTrigger';
  symbol: string;
  side: 'buy' | 'sell';
  type: 'market' | 'limit';
  size: string;
  price: string;
  stopLoss: string | null;
  takeProfit: string | null;
  slippageBps: number;
  postOnly: boolean;
  id: string | null;
}
export function assertReviewedTicket(t: ReviewedTicket) {
  const positive = (p: unknown) =>
    typeof p === 'string' && /^(0|[1-9]\d{0,15})(\.\d{1,12})?$/.test(p) && /[1-9]/.test(p);
  if (
    !t ||
    !['order', 'close', 'cancel', 'cancelTrigger'].includes(t.action) ||
    !['buy', 'sell'].includes(t.side) ||
    !['market', 'limit'].includes(t.type) ||
    !['SOL', 'BTC', 'ETH', 'HYPE'].includes(t.symbol) ||
    typeof t.postOnly !== 'boolean' ||
    !Number.isInteger(t.slippageBps) ||
    t.slippageBps < 10 ||
    t.slippageBps > 300 ||
    !positive(t.price) ||
    (t.action !== 'cancelTrigger' && !positive(t.size)) ||
    (t.action === 'cancelTrigger' && t.size !== '0') ||
    (t.postOnly && t.type !== 'limit')
  )
    throw new Error('Invalid reviewed ticket');
  const cancellation = t.action === 'cancel' || t.action === 'cancelTrigger';
  if (
    (cancellation ? typeof t.id !== 'string' || !/^\d{1,20}$/.test(t.id) || t.type !== 'limit' : t.id !== null) ||
    (t.action === 'close' && t.type !== 'market') ||
    (t.action !== 'order' && (t.postOnly || t.stopLoss !== null || t.takeProfit !== null)) ||
    (t.stopLoss !== null && !positive(t.stopLoss)) ||
    (t.takeProfit !== null && !positive(t.takeProfit))
  )
    throw new Error('Invalid order controls');
}
// Rebuild solely from the displayed ticket and independently resolved venue accounts.
export async function manualInstructions(
  client: PhoenixClient,
  market: ExchangeMarketConfig,
  owner: string,
  t: ReviewedTicket,
  options: { createConditions: boolean; slot: bigint },
): Promise<Instruction[]> {
  assertReviewedTicket(t);
  if (market.symbol !== t.symbol) throw new Error('Unsupported market');
  const authority = address(owner) as Authority;
  const who = {
    authority,
    symbol: t.symbol as Parameters<PhoenixClient['ixs']['buildPlaceLimitOrder']>[0]['symbol'],
    traderPdaIndex: 0,
    traderSubaccountIndex: 0,
  };
  const side = t.side === 'buy' ? Side.Bid : Side.Ask;
  const priceTicks = (p: string) => orderPriceUsdToTicksWithMarketParams(p, market, side);
  const limit = buildLimitOrderPacketFromMarketParams(
    { side, priceUsd: t.price, baseUnits: t.size, selfTradeBehavior: SelfTradeBehavior.Abort },
    market,
  );
  if (t.action === 'cancel')
    return [
      await client.ixs.buildCancelOrdersById({
        ...who,
        orders: [{ priceInTicks: priceTicks(t.price), orderSequenceNumber: BigInt(t.id!) }],
      }),
    ];
  if (t.action === 'cancelTrigger') {
    const index = Number(t.id);
    if (!Number.isSafeInteger(index) || index < 0 || index > 255) throw new Error('Invalid conditional order');
    const traderAccount = await deriveTraderAddresses(authority, 0, 0).traderAccount();
    return [
      buildCancelConditionalOrderIx({
        traderAccount,
        traderWallet: authority,
        orderbook: address(market.marketPubkey) as Parameters<
          typeof buildCancelConditionalOrderIx
        >[0]['orderbook'],
        traderConditionalOrders: await getPhoenixConditionalOrdersAddress({ traderAccount }),
        conditionalOrderIndex: index,
        disableFirst: true,
        disableSecond: true,
      }),
    ];
  }
  const out: Instruction[] = [];
  const triggers = t.stopLoss !== null || t.takeProfit !== null;
  if (triggers && options.createConditions)
    out.push(await client.ixs.buildCreateConditionalOrdersAccount({ ...who, payer: authority }));
  const triggerParams = buildTakeProfitStopLossTriggerOrders({
    primarySide: side,
    slippageBps: t.slippageBps,
    ...(t.takeProfit ? { takeProfitPrice: priceTicks(t.takeProfit) } : {}),
    ...(t.stopLoss ? { stopLossPrice: priceTicks(t.stopLoss) } : {}),
  });
  const post = { ...limit, slide: false };
  let placement: Instruction;
  if (t.type === 'limit' && triggers) {
    placement = await client.ixs.buildPlaceLimitOrderWithConditionals({
      ...who,
      ...triggerParams,
      slot: options.slot,
      payer: authority,
      orderPacket: t.postOnly ? { ...post, __kind: 'PostOnly' } : { ...limit, __kind: 'Limit' },
    });
  } else if (t.type === 'limit') {
    placement = t.postOnly
      ? await client.ixs.buildPlacePostOnlyOrder({ ...who, orderPacket: post })
      : await client.ixs.buildPlaceLimitOrder({ ...who, orderPacket: limit });
  } else {
    const packet = buildMarketOrderPacketFromMarketParams(
      {
        side,
        baseUnits: t.size,
        priceLimitUsd: t.price,
        orderFlags: t.action === 'close' ? OrderFlags.ReduceOnly : OrderFlags.None,
      },
      market,
    );
    placement = await client.ixs.buildPlaceMarketOrder({ ...who, orderPacket: packet });
  }
  if (placement.programAddress !== flight.FLIGHT_PROGRAM_ADDRESS)
    throw new Error('Missing registered Flight builder');
  out.push(placement);
  if (t.type === 'market' && triggers)
    out.push(
      await client.ixs.buildPlacePositionConditionalOrder({
        ...who,
        ...triggerParams,
        payer: authority,
        sizeBaseLots: limit.numBaseLots,
      }),
    );
  return out;
}
export async function conditionalAccount(owner: string) {
  const traderAccount = await deriveTraderAddresses(address(owner) as Authority, 0, 0).traderAccount();
  return getPhoenixConditionalOrdersAddress({ traderAccount });
}
export async function hasConditions(rpc: ReturnType<typeof createSolanaRpc>, owner: string) {
  return (
    (
      await rpc
        .getAccountInfo(await conditionalAccount(owner), { encoding: 'base64', commitment: 'confirmed' })
        .send({ abortSignal: AbortSignal.timeout(8000) })
    ).value !== null
  );
}
