import { minBig, parseScaled } from '../../lib/decimal.ts';
import type { Market } from '../../domain/markets.ts';
import type { ExecutionAccount, RestingOrder } from '../execution.ts';
import type { OrderbookLevel, VenueCollateral, VenueMarket } from '../phoenix/types.ts';

export const BPS = 10_000n;
export function ceil(n: bigint, d: bigint): bigint { return n <= 0n ? n / d : (n + d - 1n) / d; }
export function abs(n: bigint): bigint { return n < 0n ? -n : n; }

export function decimal(text: string, places: number): bigint {
  const n = parseScaled(text, places);
  if (n === null) throw new Error('Invalid decimal in market data');
  return n;
}

export interface Level { price: bigint; lots: bigint }
export function levels(rows: readonly OrderbookLevel[], lotDecimals: number): Level[] {
  return rows.map(row => {
    const price = decimal(row.price, 6);
    const lots = decimal(row.size, lotDecimals);
    if (price <= 0n || lots < 0n) throw new Error('Invalid depth');
    return { price, lots };
  });
}

export interface Instrument {
  market: VenueMarket;
  collateral: VenueCollateral;
  mark: bigint;
  lotScale: bigint;
  atomScale: bigint;
  at: number;
  bids: Level[];
  asks: Level[];
  lots: bigint;
  atoms: bigint;
  pendingFunding: Map<number, bigint>; // UTC hour (seconds) to signed notional in micro-USDC
}

export interface Ledger {
  usdc: bigint;
  funding: bigint;
  fees: bigint;
  liquidated: boolean;
  instruments: Map<Market, Instrument>;
  orders: Map<string, RestingOrder>;
}

function leverage(market: VenueMarket, lots: bigint): bigint {
  let previous: VenueMarket['leverageTiers'][number] | undefined;
  for (const tier of market.leverageTiers) {
    const end = BigInt(tier.maxSizeBaseLots);
    if (lots <= end) {
      if (!previous) return BigInt(tier.maxLeverage);
      const start = BigInt(previous.maxSizeBaseLots);
      return (BigInt(previous.maxLeverage) * (end - lots) + BigInt(tier.maxLeverage) * (lots - start)) / (end - start);
    }
    previous = tier;
  }
  return 1n;
}

export function account(ledger: Ledger): ExecutionAccount {
  let equity = ledger.usdc;
  let discounted = ledger.usdc;
  let initial = 0n;
  let maintenance = 0n;
  const spotAtoms = new Map<string, bigint>();
  const positionLots = new Map<Market, bigint>();
  for (const [market, i] of ledger.instruments) {
    const c = i.collateral;
    spotAtoms.set(c.symbol, i.atoms);
    positionLots.set(market, i.lots);
    equity += i.atoms * i.mark / i.atomScale;
    const eligible = c.isActive ? minBig(i.atoms, c.maxPerTraderAtoms) : 0n;
    discounted += eligible * i.mark * (BPS - BigInt(c.marginDiscountBps)) / (i.atomScale * BPS);
    const margin = ceil(abs(i.lots) * i.mark, i.lotScale * leverage(i.market, abs(i.lots)));
    initial += margin;
    maintenance += ceil(margin * BigInt(i.market.maintenanceBps), BPS);
  }
  const liquidated = ledger.liquidated || discounted < maintenance;
  return {
    usdcMicro: ledger.usdc, equityMicro: equity, discountedEquityMicro: discounted, initialMarginMicro: initial,
    maintenanceMicro: maintenance, liquidated, health: liquidated ? 'act' : discounted < initial ? 'watch' : 'ok',
    spotAtoms, positionLots, orders: [...ledger.orders.values()].map(order => ({ ...order })),
    fundingEarnedMicro: ledger.funding, feesPaidMicro: ledger.fees,
  };
}
