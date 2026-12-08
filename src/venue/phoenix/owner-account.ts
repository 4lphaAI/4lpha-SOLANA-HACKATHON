import {
  buildSubaccountMarginInputsFromSnapshot, computeSubaccountLiquidationPricesFromMargin, createMarginCalculator,
  decodeTrader, deriveTraderAddresses, getPhoenixProgramAddress, priceUsdToTicksWithMarketParams, spotCollateralParamsFromAssets,
  type Authority, type ExchangeMarketConfig, type MarketParams, type PhoenixClient, type TraderStateSubaccountSnapshot,
  type TraderStateTrigger, type TraderStateTriggerRow,
} from '@ellipsis-labs/rise';
import { address, createSolanaRpc } from '@solana/kit';
import { ratioToDecimal, shiftDecimal } from '../../lib/decimal.ts';
import { TtlCache } from '../../lib/ttl-cache.ts';
import { VenueError } from './types.ts';
import { phoenixRetryAfterMs } from './rate-limit.ts';
import { TRADER_CAPABILITY_CAN_DEPOSIT } from './owner-ops/account.ts';

const MAX_MARK_AGE_MS = 5 * 60_000;

export function riskParams(m: ExchangeMarketConfig, mark: number, index: number): MarketParams {
  const bps = (exact: number | undefined, percent: number) => String(exact ?? Math.round(percent * 100));
  const r = m.riskFactors;
  return {
    symbol: m.symbol, assetId: m.assetId, isolatedOnly: m.isolatedOnly, baseLotDecimals: m.baseLotsDecimals,
    tickSize: String(m.tickSize), markPriceTicks: String(priceUsdToTicksWithMarketParams(mark, m, 'nearest')),
    ...(index > 0 ? { indexPriceTicks: String(priceUsdToTicksWithMarketParams(index, m, 'nearest')) } : {}),
    leverageTiers: m.leverageTiers.map((tier) => ({
      upperBoundSize: String(tier.maxSizeBaseLots), maxLeverage: String(tier.maxLeverage),
      limitOrderRiskFactorBps: bps(tier.limitOrderRiskFactorBps, tier.limitOrderRiskFactor),
    })),
    riskFactors: { maintenanceMarginFactorBps: bps(r.maintenanceBps, r.maintenance),
      backstopMarginFactorBps: bps(r.backstopBps, r.backstop), highRiskMarginFactorBps: bps(r.highRiskBps, r.highRisk) },
    cancelOrderRiskFactorBps: bps(r.cancelOrderBps, r.cancelOrder),
    upnlRiskFactor: bps(r.upnlBps, r.upnl), upnlRiskFactorForWithdrawals: bps(r.upnlForWithdrawalsBps, r.upnlForWithdrawals),
  };
}

export async function readPrices(client: PhoenixClient, now: () => number, guarded?: { market: string; markMicro: bigint }) {
  const markets = client.api.markets();
  const [configs, stats, assets] = await Promise.all([
    markets.getMarkets(), markets.getLatestMarketsStats(), client.api.collateral().getAssets(),
  ]);
  const prices = new Map(stats.markets.map((s) => [s.symbol, s]));
  const params = configs.flatMap((m) => {
    const s = prices.get(m.symbol);
    if (!s || s.mark_price <= 0 || !(Math.abs(now() - Number(s.timestamp_ms)) <= MAX_MARK_AGE_MS)) return [];
    const mark = guarded?.market === m.symbol ? Number(guarded.markMicro) / 1_000_000 : s.mark_price;
    return [riskParams(m, mark, s.oracle_price)];
  });
  const spots = spotCollateralParamsFromAssets(assets, new Map(configs.map((m) => [m.assetId, m.symbol])));
  return { calculator: createMarginCalculator(params, spots), spots };
}

function triggerList(sub: TraderStateSubaccountSnapshot, price: (symbol: string, ticks: string) => string,
  size: (symbol: string, lots: string) => string) {
  type Trigger = { symbol: string; triggerId: string; kind: 'take_profit' | 'stop_loss'; triggerPrice: string;
    size: string | null; status: string; conditional: boolean };
  const rows = new Map<string, Trigger>();
  function addGroup(symbol: string, group: TraderStateTriggerRow) {
    function add(kind: Trigger['kind'], id: string, trigger: TraderStateTrigger, status: string, lots?: string, conditional = false) {
      // A trigger can appear both on its position and in the account-wide snapshot.
      const key = JSON.stringify([symbol, kind, conditional, id]);
      rows.set(key, { symbol, triggerId: id, kind, triggerPrice: price(symbol, trigger.triggerPriceTicks),
        size: lots === undefined ? null : size(symbol, lots), status, conditional });
    }
    for (const row of group.takeProfitTriggers) add('take_profit', row.takeProfitId, row.trigger, row.status);
    for (const row of group.stopLossTriggers) add('stop_loss', row.stopLossId, row.trigger, row.status);
    for (const row of group.conditionalTakeProfitTriggers) add('take_profit', row.conditionalTakeProfitId, row.trigger, row.status,
      row.trigger.usePercent ? undefined : row.trigger.maxSizeLots, true);
    for (const row of group.conditionalStopLossTriggers) add('stop_loss', row.conditionalStopLossId, row.trigger, row.status,
      row.trigger.usePercent ? undefined : row.trigger.maxSizeLots, true);
  }
  for (const group of [...sub.positions, ...sub.triggers]) addGroup(group.symbol, group);
  return [...rows.values()];
}

function accountFigures(sub: TraderStateSubaccountSnapshot, { calculator, spots }: Awaited<ReturnType<typeof readPrices>>) {
  if (sub.splines.length) throw new Error('Unsupported spline exposure');
  for (const balance of sub.spotCollaterals ?? []) {
    if (BigInt(balance.balance) !== 0n && !spots.some((s) => s.assetIndex === balance.assetIndex && s.symbol === balance.symbol)) {
      throw new Error('Missing collateral valuation');
    }
  }
  const inputs = buildSubaccountMarginInputsFromSnapshot(sub);
  const result = calculator.computeSubaccountMargin(inputs);
  const liquidations = computeSubaccountLiquidationPricesFromMargin(result, calculator.markets, inputs);
  const { margin } = result;
  const equity = BigInt(margin.portfolioValueQuoteLots);
  const free = BigInt(margin.effectiveCollateralQuoteLots) - BigInt(margin.initialMarginQuoteLots);
  function units(symbol: string) {
    const m = calculator.markets[symbol];
    if (!m || m.markPriceTicks <= 0n) throw new Error('Missing market valuation');
    return m;
  }
  const size = (symbol: string, lots: string) => shiftDecimal(lots, -units(symbol).baseLotDecimals);
  const price = (symbol: string, ticks: string) => {
    const m = units(symbol);
    return shiftDecimal(String(BigInt(ticks) * m.tickSize), m.baseLotDecimals - 6);
  };
  const positions = result.marketMargins.filter((p) => BigInt(p.basePositionLots) !== 0n).map((p) => {
    const symbol = p.symbol;
    const notional = BigInt(p.positionValueQuoteLots);
    const liq = liquidations.positions.find((v) => v.symbol === symbol)?.liquidationPriceTicks;
    return { symbol, side: BigInt(p.basePositionLots) < 0n ? 'short' : 'long',
      size: size(symbol, p.basePositionLots.replace(/^-/, '')), entryPrice: price(symbol, p.entryPriceTicks),
      markPrice: price(symbol, String(units(symbol).markPriceTicks)), liquidationPrice: liq == null ? null : price(symbol, liq),
      unrealizedPnlMicro: p.unrealizedPnlQuoteLots, leverage: equity > 0n ? ratioToDecimal(notional < 0n ? -notional : notional, equity, 6) : null };
  });
  const orders = result.limitOrders.map((o) => {
    const filled = BigInt(o.initialSizeLots) - BigInt(o.tradeSizeRemainingLots);
    if (filled < 0n) throw new Error('Inconsistent order quantity');
    return { orderId: o.orderSequenceNumber, symbol: o.symbol, side: o.side === 'bid' ? 'buy' : 'sell',
      price: price(o.symbol, o.priceTicks), size: size(o.symbol, o.initialSizeLots), filled: size(o.symbol, String(filled)),
      reduceOnly: o.reduceOnly, placedAt: null };
  });
  return { quoteMicro: sub.collateral, pnlMicro: margin.unrealizedPnlQuoteLots, fundingMicro: margin.unsettledFundingQuoteLots,
    equityMicro: String(equity), availableMicro: String(free > 0n ? free : 0n),
    initialMarginMicro: margin.initialMarginQuoteLots, maintenanceMarginMicro: margin.maintenanceMarginQuoteLots,
    positions, orders, triggers: triggerList(sub, price, size) };
}

function mainTraderReader(rpcUrl: string) {
  const rpc = createSolanaRpc(rpcUrl);
  return async (owner: string, commitment: 'confirmed' | 'finalized' = 'confirmed') => {
    const pda = await deriveTraderAddresses(address(owner) as Authority, 0, 0).traderAccount();
    const { value } = await rpc.getAccountInfo(pda, { encoding: 'base64', commitment })
      .send({ abortSignal: AbortSignal.timeout(8000) });
    if (value === null) return null;
    if (value.executable || value.owner !== getPhoenixProgramAddress()) throw new Error('Unexpected account program');
    const trader = decodeTrader(Buffer.from(value.data[0], 'base64'));
    if (trader.key !== pda || trader.authority !== owner || trader.traderPdaIndex !== 0 || trader.traderSubaccountIndex !== 0) {
      throw new Error('Unexpected on-chain trader identity');
    }
    return trader;
  };
}
function fundingFlags(owner: string, trader: ReturnType<typeof decodeTrader> | null) {
  return {
    registered: trader !== null,
    delegated: trader !== null && trader.positionAuthority !== owner,
    depositEnabled: trader !== null && (Number(trader.state.flags) & TRADER_CAPABILITY_CAN_DEPOSIT) !== 0,
  };
}
export function createFundingStateReader(rpcUrl: string) {
  const read = mainTraderReader(rpcUrl);
  return async (owner: string, commitment: 'confirmed' | 'finalized' = 'confirmed') =>
    fundingFlags(owner, await read(owner, commitment));
}
/**
 * The owner's main account for display and review. With `ttlMs`, every caller inside the window (each open Trade
 * tab polls every 10 s) shares one read per owner, in flight included, to stay under Phoenix's rate limit. Readers
 * that gate a signed action must be created without it.
 */
export function createOwnerAccountReader(rpcUrl: string, client: PhoenixClient, now: () => number = Date.now,
  options: { readonly ttlMs?: number; readonly staleMs?: number } = {}) {
  const read = mainTraderReader(rpcUrl);
  const cache = new TtlCache(now);
  const fresh = readOwnerAccount(read, client, now, cache);
  const shared = new TtlCache(now, 256);
  const ttl = options.ttlMs ?? 0;
  if (ttl <= 0) return fresh;
  // Display only: after a Phoenix 429, wait out Retry-After before calling again (calling sooner extends the limit)
  // and serve the last good read for up to staleMs meanwhile.
  const staleMs = options.staleMs ?? 30_000;
  const last = new Map<string, { value: Awaited<ReturnType<typeof fresh>>; at: number }>();
  let coolUntil = 0;
  return async (owner: string) => {
    const good = last.get(owner);
    const usable = good && now() - good.at <= staleMs ? good.value : undefined;
    if (now() < coolUntil) {
      if (usable) return usable;
      throw new VenueError('phoenix', 'ownerAccount', new Error('rate_limited_cooldown'));
    }
    try {
      const value = await shared.get('owner:' + owner, ttl, () => fresh(owner));
      if (last.size >= 256 && !last.has(owner)) last.delete(last.keys().next().value as string);
      last.set(owner, { value, at: now() });
      return value;
    } catch (err) {
      const wait = phoenixRetryAfterMs(err);
      if (wait === null) throw err;
      coolUntil = Math.max(coolUntil, now() + wait);
      if (usable) return usable;
      throw err;
    }
  };
}
function readOwnerAccount(read: ReturnType<typeof mainTraderReader>, client: PhoenixClient, now: () => number, cache: TtlCache) {
  return async (owner: string) => {
    try {
      const trader = await read(owner);
      const state = fundingFlags(owner, trader);
      if (!trader) return { ...state, equityMicro: '0', availableMicro: '0', initialMarginMicro: '0',
        maintenanceMarginMicro: '0', positions: [], orders: [], triggers: [] };
      const snapshot = await client.api.traders().getTraderStateSnapshot(owner, { traderPdaIndex: 0 });
      const main = snapshot.snapshot.subaccounts.filter((sub) => sub.subaccountIndex === 0);
      if (snapshot.authority !== owner || snapshot.traderPdaIndex !== 0 || main.length !== 1 ||
          BigInt(snapshot.slot) < trader.sequenceNumber.lastUpdateSlot) throw new Error('Inconsistent trader snapshot');
      const sub = main[0]!;
      const needsPrices = sub.positions.length || sub.orders.length || sub.triggers.length ||
        sub.spotCollaterals?.some((balance) => BigInt(balance.balance) !== 0n);
      const prices = needsPrices
        ? await cache.get('market-risk', 5000, () => readPrices(client, now))
        : { calculator: createMarginCalculator([]), spots: [] };
      const { quoteMicro: _quote, pnlMicro: _pnl, fundingMicro: _funding, ...figures } = accountFigures(sub, prices);
      return { ...state, ...figures };
    } catch (err) {
      throw new VenueError('phoenix', 'ownerAccount', err);
    }
  };
}

/** Tick-start valuation. Compare balances in native units before combining API and confirmed RPC observations. */
export function createCarryValuation(client: PhoenixClient, now: () => number = Date.now) {
  return async (owner: string, chain: import('./chain-trader.ts').ChainTraderState, market: string, marketId: number, floor: bigint,
    pricing: { markMicro: bigint; index: number; decimals: number }) => {
    const snapshot = await client.api.traders().getTraderStateSnapshot(owner, { traderPdaIndex: 0 });
    if (snapshot.authority !== owner || snapshot.traderPdaIndex !== 0 || chain.authority !== owner) throw new Error('account mismatch');
    if (BigInt(snapshot.slot) < floor || BigInt(snapshot.slot) < (chain.lastUpdateSlot ?? floor)) throw new Error('slot_behind');
    const main = snapshot.snapshot.subaccounts.filter(s => s.subaccountIndex === 0);
    if (main.length !== 1) throw new Error('missing main account');
    const sub = main[0]!;
    if (chain.quoteMicro !== BigInt(sub.collateral)) throw new Error('quote balance mismatch');
    const spot = (sub.spotCollaterals ?? []).filter(s => BigInt(s.balance) !== 0n);
    if (spot.length !== chain.spotCollateral.size || spot.some(s => BigInt(s.balance) !== chain.spotCollateral.get(s.assetIndex))) throw new Error('balance mismatch');
    const pos = sub.positions.find(p => p.symbol === market);
    if (BigInt(pos?.basePositionLots ?? 0) !== (chain.positions.get(marketId) ?? 0n)) throw new Error('position mismatch');
    const f = accountFigures(sub, await readPrices(client, now, { market, markMicro: pricing.markMicro }));
    const buffer = BigInt(f.quoteMicro) + BigInt(f.pnlMicro) + BigInt(f.fundingMicro);
    const atoms = chain.spotCollateral.get(pricing.index) ?? 0n;
    return { equity: buffer + atoms * pricing.markMicro / (10n ** BigInt(pricing.decimals)), buffer,
      available: BigInt(f.availableMicro), initial: BigInt(f.initialMarginMicro), maintenance: BigInt(f.maintenanceMarginMicro),
      resting: f.orders.length > 0 };
  };
}
