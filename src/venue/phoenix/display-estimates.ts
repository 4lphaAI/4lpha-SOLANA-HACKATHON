// Indicative figures only. The order review and submission paths never read this cache.
import { buildSubaccountMarginInputsFromSnapshot, createMarginCalculator,
  orderPriceUsdToTicksWithMarketParams, Side } from '@ellipsis-labs/rise';
import { createSolanaRpc } from '@solana/kit';
import { AppError } from '../../http/envelope.ts';
import { isMarket, type Market } from '../../domain/markets.ts';
import { formatScaled, numberToPlain } from '../../lib/decimal.ts';
import { readPrices, riskParams } from './owner-account.ts';
import { decimal, readDraft, priceOrder } from './manual-quote.ts';
import { createReadClient } from './reader.ts';

// A warm read can use the previous observation during refresh, but never beyond maxAge.
function snapshots<K, V>(load: (key: K) => Promise<V>, now: () => number, fresh: number, maxAge: number, limit: number) {
  type Entry = { sample?: { value: V; at: number }; loading?: Promise<{ value: V; at: number }>; retryAfter?: number };
  const entries = new Map<K, Entry>();
  return async (key: K) => {
    const start = now();
    const entry = entries.get(key) ?? {};
    if (!entries.has(key)) {
      if (entries.size >= limit) entries.delete(entries.keys().next().value!);
      entries.set(key, entry);
    }
    if (entry.sample && start - entry.sample.at < fresh) return entry.sample;
    if (entry.retryAfter && start < entry.retryAfter) {
      if (entry.sample && start - entry.sample.at < maxAge) return entry.sample;
      throw new Error('Snapshot temporarily unavailable');
    }
    entry.loading ??= load(key).then(value => {
      delete entry.retryAfter;
      return (entry.sample = { value, at: now() });
    }, e => { entry.retryAfter = now() + 1000; throw e; }).finally(() => { delete entry.loading; });
    if (entry.sample && start - entry.sample.at < maxAge) {
      void entry.loading.catch(() => {});
      return entry.sample;
    }
    return entry.loading;
  };
}

export function createDisplayEstimates(rpcUrl: string, apiUrl: string, now: () => number = Date.now) {
  const client = createReadClient({ rpcUrl, apiUrl });
  const rpc = createSolanaRpc(rpcUrl);
  const metadata = snapshots((symbol: Market) => client.api.markets().getMarket(symbol),now,30000,60000,4);
  const market = snapshots(async (symbol: Market) => {
    const [config, stats, book, slot] = await Promise.all([
      metadata(symbol), client.api.markets().getLatestMarketStats(symbol),
      client.api.orderbook().getOrderbook(symbol), rpc.getSlot({ commitment:'confirmed' }).send({abortSignal:AbortSignal.timeout(5000)}),
    ]);
    const m = config.value;
    if (m.symbol !== symbol || m.isolatedOnly || m.marketStatus.toLowerCase() !== 'active' ||
        stats.symbol !== symbol || book.symbol !== symbol || !(stats.mark_price > 0) || !(Math.abs(now()-Number(stats.timestamp_ms)) <= 60000) ||
        BigInt(book.slot)+150n < slot || BigInt(book.slot) > slot+150n) throw new Error('Market snapshot unavailable');
    return { m, markExpiresAt:Number(stats.timestamp_ms)+60000, pricing: { decimals:m.baseLotsDecimals, tickSize:BigInt(m.tickSize), mark:numberToPlain(stats.mark_price),
      feePpm:BigInt(Math.ceil(Math.max(0,m.takerFee,m.makerFee)*1000000)), tiers:m.leverageTiers, bids:book.bids, asks:book.asks },
      risk:createMarginCalculator([riskParams(m,stats.mark_price,stats.oracle_price)]) };
  },now,2200,15000,4);
  const account = snapshots(async (owner: string) => {
    const snapshot = await client.api.traders().getTraderStateSnapshot(owner,{traderPdaIndex:0});
    const mains = snapshot.snapshot.subaccounts.filter(s=>s.subaccountIndex===0);
    if (snapshot.authority !== owner || snapshot.traderPdaIndex !== 0 || mains.length !== 1) throw new Error('Account snapshot mismatch');
    const sub = mains[0]!;
    if (sub.splines.length) throw new Error('Unsupported spline exposure');
    return { sub, inputs:buildSubaccountMarginInputsFromSnapshot(sub) };
  },now,3000,12000,128);
  const portfolioRisk = snapshots((_key: string) => readPrices(client,now),now,4000,15000,1);

  async function portfolioFor(owner: string, symbol: Market) {
    const wallet = await account(owner);
    const { sub } = wallet.value;
    const needsPortfolio = sub.positions.some(x => x.symbol !== symbol) || sub.orders.some(x => x.symbol !== symbol) ||
      sub.spotCollaterals?.some(x => BigInt(x.balance) !== 0n);
    const portfolio = needsPortfolio ? await portfolioRisk('cross') : null;
    if (sub.spotCollaterals?.some(x => BigInt(x.balance) !== 0n &&
        !portfolio?.value.spots.some(s => s.assetIndex === x.assetIndex && s.symbol === x.symbol))) {
      throw new Error('Missing collateral valuation');
    }
    return { wallet, portfolio };
  }

  return async (input: unknown, owner: string | null) => {
    if (!input || typeof input !== 'object' || !('symbol' in input) || !isMarket(input.symbol)) throw new AppError('validation_failed');
    const symbol = input.symbol;
    const warm = Object.keys(input).length === 1;
    const draft = warm ? null : readDraft(input);
    if (draft && draft.action !== 'order') throw new AppError('validation_failed');
    const profileRead = owner ? portfolioFor(owner, symbol).catch(() => null) : null;
    const book = await market(symbol);
    // A cold account read can finish in the background. Until then the response explicitly uses margin-budget scope.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const profile = profileRead && await Promise.race([profileRead, new Promise<null>(resolve => {
      timer = setTimeout(() => resolve(null), 150);
    })]).finally(() => clearTimeout(timer));
    const wallet = profile?.wallet, portfolio = profile?.portfolio;
    const {m,pricing,risk} = book.value;
    const sub = wallet?.value.sub;
    const asOf = Math.min(book.at,wallet?.at ?? book.at,portfolio?.at ?? book.at);
    const validForMs = Math.min(book.value.markExpiresAt, book.at + 15000, wallet ? wallet.at + 12000 : Infinity,
      portfolio ? portfolio.at + 15000 : Infinity) - now();
    if (validForMs <= 0) throw new Error('Expired preview snapshot');
    if (!draft) return {asOf,validForMs};
    const calc = portfolio?.value.calculator ?? risk;
    const cross = wallet ? calc.computeSubaccountMargin(wallet.value.inputs).margin : null;
    const free = cross ? BigInt(cross.effectiveCollateralQuoteLots)-BigInt(cross.initialMarginQuoteLots) : 0n;
    const positionLots = BigInt(sub?.positions.find(x => x.symbol === symbol)?.basePositionLots ?? '0');
    const position = positionLots ? {
      side: positionLots > 0n ? 'long' : 'short',
      size: formatScaled(positionLots > 0n ? positionLots : -positionLots, pricing.decimals),
    } : undefined;
    const withinBudget = wallet != null && decimal(draft.margin, 6) <= free;
    const sides = (['buy','sell'] as const).map(side => {
      try {
        const order = {...draft,side,takeProfit:null,stopLoss:null};
        let q = priceOrder(order, { ...pricing, position: withinBudget ? position : undefined });
        const personal = withinBudget && BigInt(q.marginMicro) + BigInt(q.feeMicro) <= free;
        if (!personal && withinBudget && position) q = priceOrder(order, { ...pricing, position: undefined });
        const projection = (personal ? calc : risk).simulatePositionFill({
          subaccount:personal ? wallet.value.inputs : {subaccountIndex:0,collateralBalanceQuoteLots:q.marginMicro,markets:[]},
          symbol,side:side==='buy'?'bid':'ask',baseLots:String(q.lots),feeQuoteLots:q.feeMicro,
          priceTicks:String(orderPriceUsdToTicksWithMarketParams(q.fillPrice,m,side==='buy'?Side.Bid:Side.Ask)),
        });
        const liquidation = projection.liquidationPrice?.liquidationPriceUsd;
        return {scope:personal?'account':'budget',estimate:{ticket:q.ticket,fillPrice:q.fillPrice,
          notionalMicro:String(q.lots*q.fill/(10n**BigInt(pricing.decimals)*1000000n)),feeMicro:q.feeMicro,marginMicro:q.marginMicro,
          markPrice:pricing.mark,feeRateBps:Number(pricing.feePpm)/100,liquidationPrice:liquidation==null?null:numberToPlain(liquidation)}};
      } catch (e) {
        return {scope:wallet?'account':'budget',...(e instanceof AppError ? {error:e.message} : {})};
      }
    });
    return {asOf,validForMs,sides};
  };
}
