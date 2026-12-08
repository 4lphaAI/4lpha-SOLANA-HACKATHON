import { describe, expect, it } from "vitest";
import {
  cancelOrder, closePosition, deposit, ExchangeError, liquidationPrice, newAccount, placeOrder, position, swapSpot, tick, valuation, withdraw,
  withdrawable, type Quote, type Quotes,
} from "../lib/demo/exchange";
import { base58, base58Decode, demoAddress, looksLikeDemoAddress } from "../lib/demo/address";

const T0 = Date.UTC(2026, 11, 8, 10, 15);

function sol(mark: number, extra: Partial<Quote> = {}): Quote {
  return {
    symbol: "SOL", mark, index: mark, fundingRate1h: 0.0001, maxLeverage: 20, takerBps: 5, lotDecimals: 2, asOfMs: T0,
    bids: [{ price: mark - 0.1, size: 5 }, { price: mark - 0.3, size: 50 }],
    asks: [{ price: mark + 0.1, size: 5 }, { price: mark + 0.3, size: 50 }],
    ...extra,
  };
}
const q = (mark: number, extra: Partial<Quote> = {}): Quotes => ({ SOL: sol(mark, extra) });

function funded(usdc = 1000) {
  const a = newAccount(T0);
  deposit(a, usdc, T0, "sig");
  return a;
}

describe("demo addresses", () => {
  it("start with Demo, are 44 base58 characters and decode to 32 bytes", () => {
    for (let i = 0; i < 50; i++) {
      const addr = demoAddress((n) => Uint8Array.from({ length: n }, () => Math.floor(Math.random() * 256)));
      expect(addr).toMatch(/^Demo[1-9A-HJ-NP-Za-km-z]{40}$/);
      expect(base58Decode(addr)).toHaveLength(32);
      expect(base58(base58Decode(addr))).toBe(addr);
      expect(looksLikeDemoAddress(addr)).toBe(true);
    }
    expect(looksLikeDemoAddress("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v")).toBe(false);
  });
});

describe("demo exchange orders", () => {
  it("refuses orders before the account is open", () => {
    const a = newAccount(T0);
    expect(() => placeOrder(a, q(100), { symbol: "SOL", side: "buy", type: "market", size: 1, leverage: 5, source: "manual" }, T0)).toThrow(ExchangeError);
  });

  it("walks the book for a market order and charges the taker fee", () => {
    const a = funded();
    const r = placeOrder(a, q(100), { symbol: "SOL", side: "buy", type: "market", size: 10, leverage: 5, source: "manual" }, T0);
    expect(r.fills).toHaveLength(1);
    // 5 at 100.1 and 5 at 100.3.
    expect(r.fills[0]!.price).toBeCloseTo(100.2, 9);
    expect(r.fills[0]!.feeUsdc).toBeCloseTo((10 * 100.2 * 5) / 10_000, 9);
    const p = position(a, "SOL")!;
    expect(p.size).toBe(10);
    expect(p.margin).toBeCloseTo((10 * 100.2) / 5, 9);
    expect(a.collateral).toBeCloseTo(1000 - r.fills[0]!.feeUsdc, 9);
  });

  it("refuses a market order the book cannot fill inside the slippage", () => {
    const a = funded();
    const thin = q(100, { asks: [{ price: 103, size: 50 }] });
    expect(() => placeOrder(a, thin, { symbol: "SOL", side: "buy", type: "market", size: 1, leverage: 5, slippageBps: 100, source: "manual" }, T0)).toThrow(/slippage/);
    expect(position(a, "SOL")).toBeUndefined();
  });

  it("refuses an order above the free margin and above the market's leverage", () => {
    const a = funded(100);
    expect(() => placeOrder(a, q(100), { symbol: "SOL", side: "buy", type: "market", size: 10, leverage: 5, source: "manual" }, T0)).toThrow(/margin/);
    expect(() => placeOrder(a, q(100), { symbol: "SOL", side: "buy", type: "market", size: 0.1, leverage: 50, source: "manual" }, T0)).toThrow(/up to 20x/);
  });

  it("rests a limit order and fills it in full at its price when the book trades through, as maker", () => {
    const a = funded();
    const r = placeOrder(a, q(100), { symbol: "SOL", side: "buy", type: "limit", size: 2, limitPrice: 98, leverage: 4, source: "manual", stopLoss: 90, takeProfit: 110 }, T0);
    expect(r.resting).not.toBeNull();
    expect(tick(a, q(99), T0 + 1000).fills).toHaveLength(0);
    const t = tick(a, q(97.95, { asks: [{ price: 97.98, size: 5 }], bids: [{ price: 97.9, size: 5 }] }), T0 + 2000);
    expect(t.fills).toHaveLength(1);
    expect(t.fills[0]!.price).toBe(98);
    expect(t.fills[0]!.role).toBe("maker");
    expect(a.orders).toHaveLength(0);
    expect(a.triggers.map((x) => x.kind).sort()).toEqual(["stop_loss", "take_profit"]);
    expect(a.history.find((h) => h.id === r.orderId)!.status).toBe("filled");
  });

  it("refuses a post-only order that would cross", () => {
    const a = funded();
    expect(() => placeOrder(a, q(100), { symbol: "SOL", side: "buy", type: "limit", size: 1, limitPrice: 101, postOnly: true, leverage: 2, source: "manual" }, T0)).toThrow(/post-only/);
  });

  it("cancels a resting order", () => {
    const a = funded();
    const r = placeOrder(a, q(100), { symbol: "SOL", side: "sell", type: "limit", size: 1, limitPrice: 105, leverage: 2, source: "manual" }, T0);
    cancelOrder(a, r.orderId, T0 + 1);
    expect(a.orders).toHaveLength(0);
    expect(a.history.find((h) => h.id === r.orderId)!.status).toBe("cancelled");
  });

  it("closes on the stop loss at market and books the loss", () => {
    const a = funded();
    placeOrder(a, q(100), { symbol: "SOL", side: "buy", type: "market", size: 1, leverage: 5, source: "manual", stopLoss: 95 }, T0);
    const t = tick(a, q(94.5), T0 + 1000);
    expect(t.fills[0]!.reason).toBe("stop_loss");
    expect(position(a, "SOL")).toBeUndefined();
    expect(a.triggers).toHaveLength(0);
    expect(a.realizedUsdc).toBeLessThan(-5);
  });

  it("nets an opposite order: realizes the closed part and flips the rest at the fill price", () => {
    const a = funded();
    placeOrder(a, q(100), { symbol: "SOL", side: "buy", type: "market", size: 2, leverage: 5, source: "manual" }, T0);
    placeOrder(a, q(110), { symbol: "SOL", side: "sell", type: "market", size: 3, leverage: 5, source: "manual" }, T0 + 1);
    const p = position(a, "SOL")!;
    expect(p.size).toBeCloseTo(-1, 9);
    expect(p.entry).toBeCloseTo(109.9, 9);
    expect(a.realizedUsdc).toBeCloseTo(2 * (109.9 - 100.1), 9);
  });

  it("closes a position in full", () => {
    const a = funded();
    placeOrder(a, q(100), { symbol: "SOL", side: "sell", type: "market", size: 3, leverage: 5, source: "manual" }, T0);
    closePosition(a, q(100), "SOL", T0 + 1, "manual");
    expect(position(a, "SOL")).toBeUndefined();
  });
});

describe("demo exchange funding, liquidation and funds", () => {
  it("settles funding once per UTC hour: longs pay when the rate is positive", () => {
    const a = funded();
    placeOrder(a, q(100), { symbol: "SOL", side: "buy", type: "market", size: 10, leverage: 5, source: "manual" }, T0);
    const before = a.collateral;
    expect(tick(a, q(100), T0 + 60_000).funding).toHaveLength(0);
    const nextHour = (Math.floor(T0 / 3_600_000) + 1) * 3_600_000;
    const t = tick(a, q(100), nextHour + 5);
    expect(t.funding).toHaveLength(1);
    expect(t.funding[0]!.amountUsdc).toBeCloseTo(-10 * 100 * 0.0001, 9);
    expect(a.collateral).toBeCloseTo(before - 0.1, 9);
    expect(tick(a, q(100), nextHour + 50_000).funding).toHaveLength(0);
  });

  it("liquidates every position when equity falls below maintenance", () => {
    const a = funded(50);
    placeOrder(a, q(100), { symbol: "SOL", side: "buy", type: "market", size: 4, leverage: 10, source: "manual" }, T0);
    const liq = liquidationPrice(a, "SOL", q(100))!;
    expect(liq).toBeGreaterThan(80);
    expect(liq).toBeLessThan(100);
    expect(tick(a, q(liq + 1), T0 + 1).liquidated).toBe(false);
    const t = tick(a, q(liq - 1), T0 + 2);
    expect(t.liquidated).toBe(true);
    expect(a.positions).toHaveLength(0);
    expect(t.fills[0]!.reason).toBe("liquidation");
  });

  it("withdraws only free collateral", () => {
    const a = funded(100);
    placeOrder(a, q(100), { symbol: "SOL", side: "buy", type: "market", size: 2, leverage: 4, source: "manual" }, T0);
    const max = withdrawable(a, q(100));
    // Initial margin is Phoenix's: 2 SOL x 100 / 20x maximum = 10 USDC, plus the entry fee already paid.
    expect(max).toBeGreaterThan(89);
    expect(max).toBeLessThan(90);
    expect(() => withdraw(a, q(100), max + 1, T0, "s")).toThrow(/can be withdrawn/);
    withdraw(a, q(100), max, T0, "s");
    expect(valuation(a, q(100)).available).toBeCloseTo(0, 6);
  });

  it("swaps USDC into spot collateral and back at the mark with the taker fee", () => {
    const a = funded(1000);
    swapSpot(a, q(100), "SOL", "buy", 5, T0, "ag_x");
    expect(a.spot.SOL).toBe(5);
    expect(a.collateral).toBeCloseTo(1000 - 500 - 0.25, 9);
    const v = valuation(a, q(100));
    expect(v.equity).toBeCloseTo(1000 - 0.25, 9);
    expect(v.riskEquity).toBeCloseTo(1000 - 0.25 - 100, 9);
    swapSpot(a, q(100), "SOL", "sell", 5, T0, "ag_x");
    expect(a.spot.SOL).toBeUndefined();
    expect(() => swapSpot(a, q(100), "SOL", "sell", 1, T0, "ag_x")).toThrow(/held/);
  });
});

describe("demo exchange audit regressions", () => {
  it("charges no funding for hours before the first position (the loop skips flat accounts)", () => {
    const a = funded(); // created at T0
    const later = T0 + 5 * 3_600_000 + 60_000;
    placeOrder(a, q(100), { symbol: "SOL", side: "buy", type: "market", size: 1, leverage: 5, source: "manual" }, later);
    expect(tick(a, q(100), later + 1000).funding).toHaveLength(0);
    const next = (Math.floor(later / 3_600_000) + 1) * 3_600_000;
    const t = tick(a, q(100), next + 1);
    expect(t.funding).toHaveLength(1);
    expect(t.funding[0]!.amountUsdc).toBeCloseTo(-1 * 100 * 0.0001, 9);
  });

  it("liquidates at the mark even when the book is thinner than the position", () => {
    const a = funded(50);
    placeOrder(a, q(100), { symbol: "SOL", side: "buy", type: "market", size: 4, leverage: 10, source: "manual" }, T0);
    const thin = q(85, { bids: [{ price: 84.9, size: 0.5 }], asks: [{ price: 85.1, size: 0.5 }] });
    const t = tick(a, thin, T0 + 1);
    expect(t.liquidated).toBe(true);
    expect(t.fills.at(-1)!.price).toBe(85);
  });
});
