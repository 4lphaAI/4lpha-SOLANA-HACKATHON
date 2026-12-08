import type { Market } from '../../src/domain/markets.ts';
import type { PaperFrame } from '../../src/venue/paper/feed.ts';

export const START = Date.UTC(2026, 11, 1);
export const HOUR = 3_600_000;
export const USDC = 1_000_000n;
export const TOKEN = 1_000_000_000n;

export function frame(at = START, price = '100', market: Market = 'SOL'): PaperFrame {
  const symbol = { SOL: 'SOL', BTC: 'cbBTC', ETH: 'wETH', HYPE: 'wHYPE' }[market];
  const level = { price, size: '1000' };
  return {
    market,
    venueMarket: { symbol: market, status: 'active', baseLotsDecimals: 2, takerFeeBps: 3.5, makerFeeBps: 0.5,
      maxLeverage: 25, maintenanceBps: 5000, isolatedOnly: false, openInterestCapLots: 1000000n, openInterestLots: 10n,
      leverageTiers: [{ maxLeverage: 25, maxSizeBaseLots: 1000 }, { maxLeverage: 5, maxSizeBaseLots: 2000 }] },
    collateral: { symbol, decimals: 9, perpMarketSymbol: market, mint: null, isActive: true, marginDiscountBps: 2000,
      maxPerTraderAtoms: 1000n * TOKEN, maxGlobalAtoms: 100000n * TOKEN, currGlobalAtoms: 0n },
    stats: { symbol: market, asOf: new Date(at).toISOString(), markPrice: price, oraclePrice: price,
      fundingApr: '0.1752', fundingRate1h: '0.00002', dayVolumeUsd: '1000000', openInterestBase: '0.1' },
    book: { symbol: market, bids: [level], asks: [level] }, trades: [],
    funding: Array.from({ length: 168 }, (_, n) => ({ t: (Math.floor(at / HOUR) - 167 + n) * 3600, rate1h: '0.00002' })),
  };
}
