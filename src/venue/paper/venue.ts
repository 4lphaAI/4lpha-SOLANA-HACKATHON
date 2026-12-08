import type { Market } from '../../domain/markets.ts';
import { minBig, numberToPlain } from '../../lib/decimal.ts';
import type { ExecutionInstruction, ExecutionVenue, Side } from '../execution.ts';
import type { FundingPoint, MarketTrade } from '../phoenix/types.ts';
import { abs, account, BPS, ceil, decimal, levels, type Instrument, type Ledger } from './account.ts';
import { validateFrame, type PaperFrame } from './feed.ts';

const HOUR = 3_600_000;
const RATE_SCALE = 10n ** 18n;
export class PaperRefusal extends Error {}
export interface Settlement { hour: number; amountMicro: bigint }
export interface MarketEvents { settlements: Settlement[]; autoSales: Map<Market, bigint>; pendingHours: number }

export class PaperVenue implements ExecutionVenue {
  private ledger: Ledger;
  private readonly now: () => number;
  readonly slippageBps: bigint;
  readonly builderBps: bigint;

  constructor(depositMicro: bigint, options: { now?: () => number; slippageBps?: bigint; builderBps?: bigint } = {}) {
    this.now = options.now ?? Date.now;
    this.slippageBps = options.slippageBps ?? 10n;
    this.builderBps = options.builderBps ?? 0n;
    if (depositMicro <= 0n || this.slippageBps < 0n || this.slippageBps >= BPS || this.builderBps < 0n || this.builderBps > BPS) {
      throw new RangeError('Invalid paper deposit or fee assumptions');
    }
    this.ledger = { usdc: depositMicro, funding: 0n, fees: 0n, liquidated: false, instruments: new Map(), orders: new Map() };
  }

  readAccount() { return account(this.ledger); }

  /** A rejected frame or pair can be retried without duplicating fills, settlements or depth. */
  private atomic<T>(fn: () => T): T {
    const previous = this.ledger;
    this.ledger = structuredClone(previous);
    try {
      return fn();
    } catch (error) {
      this.ledger = previous;
      throw error;
    }
  }

  advance(frame: PaperFrame, at = this.now()): MarketEvents {
    const { market, venueMarket: m, book, collateral: c, stats } = frame;
    validateFrame(frame, at);
    const mark = decimal(stats.markPrice, 6);
    if (mark <= 0n) throw new Error('Invalid paper mark');
    return this.atomic(() => {
      const old = this.ledger.instruments.get(market);
      if (old && (at <= old.at || old.market.baseLotsDecimals !== m.baseLotsDecimals ||
          old.collateral.symbol !== c.symbol || old.collateral.decimals !== c.decimals)) throw new Error('Incompatible paper frame');
      const i: Instrument = {
        market: m, collateral: c, at, mark, lotScale: 10n ** BigInt(m.baseLotsDecimals), atomScale: 10n ** BigInt(c.decimals),
        bids: levels(book.bids, m.baseLotsDecimals), asks: levels(book.asks, m.baseLotsDecimals),
        lots: old?.lots ?? 0n, atoms: old?.atoms ?? 0n, pendingFunding: old?.pendingFunding ?? new Map(),
      };
      this.ledger.instruments.set(market, i);
      if (old) {
        this.ledger.usdc += i.lots * mark / i.lotScale - i.lots * old.mark / i.lotScale;
        if (i.lots !== 0n) {
          for (let t = (Math.floor(old.at / HOUR) + 1) * HOUR; t <= at; t += HOUR) {
            i.pendingFunding.set(t / 1000, i.lots * mark / i.lotScale);
          }
        }
      }
      const settlements = this.settle(i, frame.funding);
      this.latchLiquidation();
      const autoSales = this.convertDebt();
      this.latchLiquidation();
      this.matchTrades(market, i, old?.at ?? at, frame.trades);
      return { settlements, autoSales, pendingHours: i.pendingFunding.size };
    });
  }

  private settle(i: Instrument, points: readonly FundingPoint[]): Settlement[] {
    const settlements: Settlement[] = [];
    for (const point of points) {
      if (!Number.isSafeInteger(point.t)) throw new Error('Invalid funding timestamp');
      const rate = decimal(point.rate1h, 18);
      const notional = i.pendingFunding.get(point.t);
      if (notional === undefined) continue;
      const amountMicro = -notional * rate / RATE_SCALE;
      this.ledger.usdc += amountMicro;
      this.ledger.funding += amountMicro;
      i.pendingFunding.delete(point.t);
      settlements.push({ hour: point.t, amountMicro });
    }
    return settlements;
  }

  private convertDebt(): Map<Market, bigint> {
    const sales = new Map<Market, bigint>();
    const debt = -this.ledger.usdc;
    if (debt <= 0n || debt * 2n <= this.readAccount().discountedEquityMicro + debt) return sales;
    for (const [market, i] of this.ledger.instruments) {
      if (!i.atoms || !i.collateral.isActive) continue;
      const atoms = minBig(i.atoms, ceil(-this.ledger.usdc * i.atomScale * BPS, i.mark * (BPS - this.slippageBps)));
      this.swap(i, 'sell', atoms);
      sales.set(market, atoms);
      if (this.ledger.usdc >= 0n) break;
    }
    return sales;
  }

  execute(instructions: readonly ExecutionInstruction[]): void {
    this.atomic(() => {
      for (const cmd of instructions) this.apply(cmd);
      this.latchLiquidation();
    });
  }

  private latchLiquidation() {
    this.ledger.liquidated ||= this.readAccount().liquidated;
    if (this.ledger.liquidated) this.ledger.orders.clear();
  }

  private apply(cmd: ExecutionInstruction): void {
    if (cmd.kind === 'cancel') {
      this.ledger.orders.delete(cmd.id);
      return;
    }
    const i = this.ledger.instruments.get(cmd.market);
    if (!i) throw new PaperRefusal('Market has no observation');
    if (cmd.kind === 'swap') {
      this.swap(i, cmd.side, cmd.atoms);
      return;
    }
    if (cmd.lots <= 0n) throw new PaperRefusal('Lots must be positive');
    if (cmd.kind === 'limit') {
      const best = cmd.side === 'buy' ? i.asks[0] : i.bids[0];
      const crosses = best && (cmd.side === 'buy' ? cmd.priceMicro >= best.price : cmd.priceMicro <= best.price);
      if (this.ledger.liquidated || i.market.status !== 'active' || i.market.isolatedOnly || cmd.priceMicro <= 0n || crosses || this.ledger.orders.has(cmd.id)) {
        throw new PaperRefusal('Resting order refused');
      }
      this.ledger.orders.set(cmd.id, { ...cmd });
      return;
    }
    if (cmd.kind === 'close' && cmd.lots > abs(i.lots)) throw new PaperRefusal('Close exceeds position');
    const side = cmd.kind === 'close' ? (i.lots > 0n ? 'sell' : 'buy') : cmd.side;
    let left = cmd.lots;
    let quote = 0n;
    for (const level of side === 'buy' ? i.asks : i.bids) {
      const take = minBig(left, level.lots);
      quote += take * level.price;
      level.lots -= take;
      left -= take;
      if (!left) break;
    }
    if (left) throw new PaperRefusal('Insufficient displayed depth');
    this.fill(i, side, cmd.lots, quote, i.market.takerFeeBps);
  }

  private swap(i: Instrument, side: Side, atoms: bigint): void {
    if (atoms <= 0n) throw new PaperRefusal('Swap quantity must be positive');
    const denominator = i.atomScale * BPS;
    if (side === 'buy') {
      const cost = ceil(atoms * i.mark * (BPS + this.slippageBps), denominator);
      if (this.ledger.liquidated || !i.collateral.isActive || i.atoms + atoms > i.collateral.maxPerTraderAtoms ||
          cost > this.ledger.usdc) throw new PaperRefusal('Collateral capacity or USDC insufficient');
      this.ledger.usdc -= cost;
      i.atoms += atoms;
      const a = this.readAccount();
      if (a.discountedEquityMicro < a.initialMarginMicro) throw new PaperRefusal('Insufficient margin for collateral swap');
    } else {
      if (atoms > i.atoms) throw new PaperRefusal('Insufficient spot collateral');
      this.ledger.usdc += atoms * i.mark * (BPS - this.slippageBps) / denominator;
      i.atoms -= atoms;
    }
  }

  private fill(i: Instrument, side: Side, lots: bigint, priceTimesLots: bigint, feeBps: number): void {
    const change = side === 'buy' ? lots : -lots;
    const next = i.lots + change;
    const addsRisk = (next > 0n && change > 0n) || (next < 0n && change < 0n);
    const rate = numberToPlain(feeBps);
    const places = rate.split('.')[1]?.length ?? 0;
    const scale = 10n ** BigInt(places);
    const fee = ceil(priceTimesLots * (decimal(rate, places) + this.builderBps * scale), i.lotScale * BPS * scale);
    const quote = side === 'buy' ? ceil(priceTimesLots, i.lotScale) : -(priceTimesLots / i.lotScale);
    const cashChange = next * i.mark / i.lotScale - i.lots * i.mark / i.lotScale - quote - fee;
    i.lots = next;
    this.ledger.usdc += cashChange;
    if (addsRisk) {
      const a = this.readAccount();
      if (a.liquidated || i.market.status !== 'active' || i.market.isolatedOnly || a.discountedEquityMicro < a.initialMarginMicro) {
        i.lots -= change;
        this.ledger.usdc -= cashChange;
        throw new PaperRefusal('Insufficient margin or market inactive');
      }
    }
    this.ledger.fees += fee;
  }

  private matchTrades(market: Market, i: Instrument, after: number, trades: readonly MarketTrade[]): void {
    const prints = trades.map(trade => {
      const t = Date.parse(trade.t);
      const price = decimal(trade.price, 6);
      const volume = decimal(trade.size, i.market.baseLotsDecimals);
      if (!Number.isFinite(t) || price <= 0n || volume < 0n) throw new Error('Invalid printed trade');
      return { t, price, volume };
    });
    if (this.ledger.liquidated) return;
    for (const print of prints.sort((a, b) => a.t - b.t)) {
      const { t, price } = print;
      if (!(after < t && t <= i.at)) continue;
      let volume = print.volume;
      const orders = [...this.ledger.orders.values()].filter(o => o.market === market &&
        (o.side === 'buy' ? price < o.priceMicro : price > o.priceMicro));
      // Stable sort preserves placement order at a level. More aggressive levels have priority.
      orders.sort((a, b) => a.side !== b.side || a.priceMicro === b.priceMicro ? 0 :
        (a.priceMicro > b.priceMicro) === (a.side === 'buy') ? -1 : 1);
      for (const o of orders) {
        if (!volume) break;
        const lots = minBig(o.lots, volume);
        try {
          this.fill(i, o.side, lots, lots * o.priceMicro, i.market.makerFeeBps);
        } catch (error) {
          if (!(error instanceof PaperRefusal)) throw error;
          this.ledger.orders.delete(o.id);
          continue;
        }
        volume -= lots;
        if (lots === o.lots) this.ledger.orders.delete(o.id);
        else this.ledger.orders.set(o.id, { ...o, lots: o.lots - lots });
        this.latchLiquidation();
        if (this.ledger.liquidated) return;
      }
    }
  }
}
