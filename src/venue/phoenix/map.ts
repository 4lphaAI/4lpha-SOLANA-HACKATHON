// Pure mappers from Rise SDK response objects to the plane's venue shapes. Unit traps handled here:
// Phoenix reports funding in PERCENT (per hour, per 8 h, per year); history timestamps are seconds and not
// always on the hour; collateral caps are atoms (bigint); SDK numbers must not leak as exponent strings.
import type {
  ApiCandleV2,
  MarketFillRecord,
  CollateralAssetsResponse,
  ExchangeMarketConfig,
  FundingRateHistoryResponse,
  LatestMarketStatsResponse,
  OrderbookView,
  TraderStateSnapshotResponse,
} from '@ellipsis-labs/rise';
import { numberToPlain, shiftDecimal } from '../../lib/decimal.ts';
import type {
  CandleBar,
  MarketTrade,
  FundingPoint,
  TraderMainAccount,
  VenueCollateral,
  VenueMarket,
  VenueMarketStats,
  VenueOrderbook,
  VenueTraderState,
} from './types.ts';


function feeToBps(fee: number): number {
  return Math.round(fee * 1_000_000) / 100;
}

function toBigIntOrNull(v: string | number | bigint | undefined | null): bigint | null {
  if (v === undefined || v === null) return null;
  try {
    return BigInt(v);
  } catch {
    return null;
  }
}

export function mapMarket(m: ExchangeMarketConfig): VenueMarket {
  const tier0 = m.leverageTiers[0];
  return {
    symbol: m.symbol,
    status: m.marketStatus,
    baseLotsDecimals: m.baseLotsDecimals,
    tickSize: m.tickSize,
    takerFeeBps: feeToBps(m.takerFee),
    makerFeeBps: feeToBps(m.makerFee),
    maxLeverage: tier0 ? tier0.maxLeverage : 1,
    leverageTiers: m.leverageTiers.map(({ maxSizeBaseLots, maxLeverage }) => ({ maxSizeBaseLots, maxLeverage })),
    openInterestCapLots: toBigIntOrNull(m.openInterestCapBaseLots) ?? 0n,
    openInterestLots: toBigIntOrNull(m.statsSnapshot?.openInterestBaseLots),
    isolatedOnly: m.isolatedOnly,
    maintenanceBps: m.riskFactors.maintenanceBps ?? m.riskFactors.maintenance * 100,
  };
}

/** Percent (a JS number from the SDK) to an exact decimal fraction string. */
export function percentNumberToFraction(pct: number): string {
  return shiftDecimal(numberToPlain(pct), -2);
}

export function mapMarketStats(s: LatestMarketStatsResponse): VenueMarketStats {
  return {
    symbol: s.symbol,
    markPrice: numberToPlain(s.mark_price),
    oraclePrice: numberToPlain(s.oracle_price),
    fundingRate1h: percentNumberToFraction(s.current_funding_rate),
    fundingApr: percentNumberToFraction(s.annualized_funding_rate),
    dayVolumeUsd: numberToPlain(s.day_volume_usd),
    openInterestBase: numberToPlain(s.open_interest),
    asOf: new Date(Number(s.timestamp_ms)).toISOString().replace('.000Z', 'Z'),
  };
}

export function mapCollateral(res: CollateralAssetsResponse): VenueCollateral[] {
  const out: VenueCollateral[] = [];
  for (const a of res.assets) {
    const spot = a.spot;
    if (!spot) continue; // USDC (the quote asset) has no spot config
    out.push({
      assetIndex: a.assetIndex,
      symbol: a.symbol,
      decimals: a.decimals,
      perpMarketSymbol: spot.perpMarketSymbol ?? null,
      mint: spot.mint ?? null,
      isActive: spot.isActive,
      marginDiscountBps: Math.max(spot.minMarginDiscountBps, spot.maxMarginDiscountBps),
      maxPerTraderAtoms: BigInt(spot.maxPerTraderBalance),
      maxGlobalAtoms: BigInt(spot.maxGlobalBalance),
      currGlobalAtoms: BigInt(spot.currGlobalBalance),
    });
  }
  return out;
}

export function mapFundingHistory(res: FundingRateHistoryResponse): FundingPoint[] {
  return res.rates.map((r) => ({
    t: Math.floor(Number(r.timestamp) / 3600) * 3600,
    rate1h: shiftDecimal(r.fundingRatePercentage.trim(), -2),
  }));
}

export function mapOrderbook(ob: OrderbookView): VenueOrderbook {
  const level = ([price, size]: [number, number]) => {
    if (price <= 0 || size <= 0) throw new RangeError('Invalid orderbook level');
    return { price: numberToPlain(price), size: numberToPlain(size) };
  };
  const bids = ob.bids.slice().sort((a, b) => b[0] - a[0]).map(level);
  const asks = ob.asks.slice().sort((a, b) => a[0] - b[0]).map(level);
  if (bids[0] && asks[0] && Number(bids[0].price) > Number(asks[0].price)) throw new RangeError('Crossed orderbook');
  return { symbol: ob.symbol, bids, asks };
}

export function mapCandle(bar: ApiCandleV2): CandleBar {
  if (bar.low <= 0 || bar.low > Math.min(bar.open, bar.close) || bar.high < Math.max(bar.open, bar.close) ||
      (bar.volume !== undefined && bar.volume < 0)) throw new RangeError('Invalid candle');
  return {
    t: new Date(bar.time).toISOString(), o: numberToPlain(bar.open), h: numberToPlain(bar.high),
    l: numberToPlain(bar.low), c: numberToPlain(bar.close), v: bar.volume === undefined ? null : numberToPlain(bar.volume),
  };
}

export function mapTrade(fill: MarketFillRecord, symbol: string): MarketTrade {
  const size = fill.baseQty.replace(/^-/, '');
  const positive = (s: string) => /^\d+(?:\.\d+)?$/.test(s) && /[1-9]/.test(s);
  if (fill.marketSymbol !== symbol || !positive(size) || !positive(fill.price)) throw new RangeError('Invalid market fill');
  // The SDK parses the wire ISO timestamp to milliseconds. No aggressor side is published.
  return { t: new Date(fill.timestamp).toISOString(), price: fill.price, size, side: null };
}

export function mapTraderState(res: TraderStateSnapshotResponse): VenueTraderState {
  const sub0 = res.snapshot.subaccounts.find((s) => s.subaccountIndex === 0);
  if (!sub0) return { authority: res.authority, exists: false, main: null };
  const main: TraderMainAccount = {
    quoteCollateralRaw: sub0.collateral,
    spot: (sub0.spotCollaterals ?? []).map((c) => ({ symbol: c.symbol, atoms: BigInt(c.balance), decimals: c.decimals })),
    positions: sub0.positions
      .filter((p) => p.basePositionLots !== '0')
      .map((p) => ({ symbol: p.symbol, baseLots: p.basePositionLots, entryPriceUsd: p.entryPriceUsd ?? null })),
    openOrders: sub0.orders.reduce((n, o) => n + o.orders.length, 0),
    triggers: sub0.triggers.reduce(
      (n, t) =>
        n +
        t.takeProfitTriggers.length +
        t.stopLossTriggers.length +
        t.conditionalTakeProfitTriggers.length +
        t.conditionalStopLossTriggers.length,
      0,
    ),
  };
  return { authority: res.authority, exists: true, main };
}

/** Merges paged funding points: one point per hour, ascending, the last page winning on duplicates. */
export function mergeFundingPoints(pages: readonly (readonly FundingPoint[])[]): FundingPoint[] {
  const byHour = new Map<number, FundingPoint>();
  for (const page of pages) for (const p of page) byHour.set(p.t, p);
  return [...byHour.values()].sort((a, b) => a.t - b.t);
}
