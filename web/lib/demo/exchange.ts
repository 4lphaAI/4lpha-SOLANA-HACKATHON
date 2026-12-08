// The demo exchange: one virtual Phoenix cross-margin account per demo owner, priced from live public market data.
// Pure functions over plain data, so every rule is unit-tested (test/demo-exchange.test.ts). Nothing here signs,
// sends or reads a wallet. Rules (docs/specs/demo-mode.md, "Exchange"):
// - market orders walk the live order book, limited by the slippage the ticket allows; a missing book fills at the
//   mark plus half the taker fee as spread;
// - a marketable limit order takes liquidity up to its price, the rest rests; post-only refuses a cross;
// - a resting order fills in full at its price once the opposite best price trades through it (maker fee);
// - take profit and stop loss trigger on the mark price and close at market (reduce only);
// - funding settles at each UTC hour from the live hourly rate (positive: longs pay shorts);
// - liquidation: when equity falls below maintenance (half the initial margin at the market's maximum leverage),
//   every position closes at the mark.
export const MARKETS = ["SOL", "BTC", "ETH", "HYPE"] as const;
export type Symbol = (typeof MARKETS)[number];
export const isSymbol = (s: unknown): s is Symbol => typeof s === "string" && (MARKETS as readonly string[]).includes(s);

/** Spot collateral the account may hold (Neutral Carry), with Phoenix's collateral discounts (registry 2026-12-03). */
export const SPOT_DISCOUNT: Record<Symbol, number> = { SOL: 0.2, BTC: 0.2, ETH: 0.25, HYPE: 0.35 };
export const MAKER_BPS = 0.5;
export const MAINTENANCE_RATIO = 0.5;
export const MAX_HISTORY = 400;
export const MAX_OPEN_ORDERS = 200;

export interface Level {
  readonly price: number;
  readonly size: number;
}
export interface Quote {
  readonly symbol: Symbol;
  readonly mark: number;
  readonly index: number;
  /** Funding per hour as a fraction of notional (0.0000125 = 0.00125 % an hour). */
  readonly fundingRate1h: number;
  readonly maxLeverage: number;
  readonly takerBps: number;
  readonly lotDecimals: number;
  readonly bids?: readonly Level[];
  readonly asks?: readonly Level[];
  readonly asOfMs: number;
}
export type Quotes = Partial<Record<Symbol, Quote>>;

export type Side = "buy" | "sell";
/** Who placed it: "manual", "chat" or an agent id. */
export type Source = string;

export interface Position {
  symbol: Symbol;
  /** Signed base size: positive long, negative short. */
  size: number;
  entry: number;
  /** Margin the position was opened with (notional at entry / leverage), USDC. */
  margin: number;
  openedAt: number;
  fundingUsdc: number;
}
export interface Order {
  id: string;
  symbol: Symbol;
  side: Side;
  price: number;
  size: number;
  filled: number;
  leverage: number;
  reduceOnly: boolean;
  postOnly: boolean;
  createdAt: number;
  source: Source;
  /** Take profit and stop loss to attach when this order fills. */
  takeProfit: number | null;
  stopLoss: number | null;
  tag?: string;
}
export interface Trigger {
  id: string;
  symbol: Symbol;
  kind: "take_profit" | "stop_loss";
  price: number;
  /** null: the whole position when it triggers. */
  size: number | null;
  createdAt: number;
  source: Source;
}
export interface Fill {
  id: string;
  orderId: string;
  symbol: Symbol;
  side: Side;
  price: number;
  size: number;
  feeUsdc: number;
  role: "taker" | "maker";
  realizedUsdc: number;
  at: number;
  source: Source;
  reason: "order" | "close" | "take_profit" | "stop_loss" | "liquidation";
}
export interface OrderRecord {
  id: string;
  symbol: Symbol;
  side: Side;
  type: "market" | "limit" | "trigger";
  price: number | null;
  size: number;
  filled: number;
  status: "filled" | "cancelled" | "rejected" | "open" | "partially_filled";
  reduceOnly: boolean;
  at: number;
  updatedAt: number;
  source: Source;
}
export interface FundingRecord {
  symbol: Symbol;
  amountUsdc: number;
  rate1h: number;
  size: number;
  at: number;
}
export interface FlowRecord {
  id: string;
  kind: "deposit" | "withdraw";
  amountUsdc: number;
  at: number;
  signature: string;
}
export interface SwapRecord {
  id: string;
  symbol: Symbol;
  side: Side;
  base: number;
  price: number;
  feeUsdc: number;
  at: number;
  source: Source;
}

export interface Account {
  registered: boolean;
  /** USDC collateral (negative = USDC debt against spot collateral). */
  collateral: number;
  spot: Partial<Record<Symbol, number>>;
  positions: Position[];
  orders: Order[];
  triggers: Trigger[];
  fills: Fill[];
  history: OrderRecord[];
  funding: FundingRecord[];
  flows: FlowRecord[];
  swaps: SwapRecord[];
  feesUsdc: number;
  fundingUsdc: number;
  realizedUsdc: number;
  nextId: number;
  lastFundingHour: number;
  liquidations: number;
}

export function newAccount(nowMs: number): Account {
  return {
    registered: false, collateral: 0, spot: {}, positions: [], orders: [], triggers: [], fills: [], history: [], funding: [],
    flows: [], swaps: [], feesUsdc: 0, fundingUsdc: 0, realizedUsdc: 0, nextId: 1, lastFundingHour: Math.floor(nowMs / 3_600_000), liquidations: 0,
  };
}

export class ExchangeError extends Error {
  constructor(readonly code: string, message: string, readonly field = "order", readonly nearestValid?: string) {
    super(message);
  }
}

const EPS = 1e-12;
export const roundTo = (x: number, decimals: number) => {
  const f = 10 ** decimals;
  return Math.round(x * f) / f;
};
export const floorTo = (x: number, decimals: number) => {
  const f = 10 ** decimals;
  return Math.floor(x * f + 1e-9) / f;
};
const cap = <T>(list: T[]) => {
  if (list.length > MAX_HISTORY) list.splice(0, list.length - MAX_HISTORY);
};

export function nextId(a: Account): string {
  const id = String(a.nextId);
  a.nextId += 1;
  return id;
}

export function position(a: Account, symbol: Symbol): Position | undefined {
  return a.positions.find((p) => p.symbol === symbol && Math.abs(p.size) > EPS);
}

export function unrealized(p: Position, mark: number): number {
  return p.size * (mark - p.entry);
}

/** Phoenix initial margin of a notional: notional / the market's maximum leverage (tier 0). */
function initialOf(notional: number, quote: Quote | undefined, symbol: Symbol) {
  return notional / (quote?.maxLeverage ?? FALLBACK_MAX_LEVERAGE[symbol]);
}
const FALLBACK_MAX_LEVERAGE: Record<Symbol, number> = { SOL: 25, BTC: 40, ETH: 25, HYPE: 10 };

/**
 * Valuation at the current marks, as Phoenix margins a cross account: initial margin is each position's and each
 * resting order's notional at the market's maximum leverage, maintenance half of it. The ticket's leverage only sizes
 * an order. A market without a quote counts at its entry price (no unrealized PnL).
 */
export function valuation(a: Account, q: Quotes) {
  let upnl = 0;
  let marginUsed = 0;
  let maintenance = 0;
  let notional = 0;
  for (const p of a.positions) {
    const quote = q[p.symbol];
    const mark = quote?.mark ?? p.entry;
    upnl += unrealized(p, mark);
    const n = Math.abs(p.size) * mark;
    notional += n;
    const im = initialOf(n, quote, p.symbol);
    marginUsed += im;
    maintenance += im * MAINTENANCE_RATIO;
  }
  let spotValue = 0;
  let spotDiscounted = 0;
  for (const [sym, base] of Object.entries(a.spot) as [Symbol, number][]) {
    const mark = q[sym]?.mark ?? 0;
    spotValue += base * mark;
    spotDiscounted += base * mark * (1 - SPOT_DISCOUNT[sym]);
  }
  const reserved = a.orders.reduce((s, o) => (o.reduceOnly ? s : s + initialOf((o.size - o.filled) * o.price, q[o.symbol], o.symbol)), 0);
  const equity = a.collateral + spotValue + upnl;
  const riskEquity = a.collateral + spotDiscounted + upnl;
  const available = Math.max(0, riskEquity - marginUsed - reserved);
  return { equity, riskEquity, upnl, marginUsed, maintenance, notional, spotValue, spotDiscounted, reserved, available };
}

/** Liquidation price of one position, the account's other risk held at current marks (cross margin). */
export function liquidationPrice(a: Account, symbol: Symbol, q: Quotes): number | null {
  const p = position(a, symbol);
  const quote = q[symbol];
  if (!p || !quote) return null;
  const v = valuation(a, q);
  const mm = MAINTENANCE_RATIO / quote.maxLeverage;
  const otherMaint = v.maintenance - Math.abs(p.size) * quote.mark * mm;
  // Equity without this position's unrealized PnL, less the other positions' maintenance.
  const c = v.riskEquity - unrealized(p, quote.mark) - otherMaint;
  const s = Math.abs(p.size);
  const price = p.size > 0 ? (s * p.entry - c) / (s * (1 - mm)) : (c + s * p.entry) / (s * (1 + mm));
  return Number.isFinite(price) && price > 0 ? price : null;
}

/** Average price for `size` taken from the book side, or null when the book cannot fill it within `limit`. */
export function walk(levels: readonly Level[] | undefined, size: number, limit: number, side: Side): { price: number; filled: number } | null {
  if (!levels || !levels.length) return null;
  let left = size;
  let cost = 0;
  for (const l of levels) {
    if (side === "buy" ? l.price > limit + EPS : l.price < limit - EPS) break;
    const take = Math.min(left, l.size);
    cost += take * l.price;
    left -= take;
    if (left <= EPS) break;
  }
  const filled = size - Math.max(0, left);
  return filled > EPS ? { price: cost / filled, filled } : null;
}

function applyFill(a: Account, f: Omit<Fill, "id" | "realizedUsdc">, leverage: number): Fill {
  // Funding accrues only while a position exists: the first position of a flat account starts the clock now.
  if (!a.positions.some((x) => Math.abs(x.size) > EPS)) a.lastFundingHour = Math.floor(f.at / 3_600_000);
  const signed = f.side === "buy" ? f.size : -f.size;
  let p = position(a, f.symbol);
  let realized = 0;
  if (!p) {
    p = { symbol: f.symbol, size: 0, entry: f.price, margin: 0, openedAt: f.at, fundingUsdc: 0 };
    a.positions = a.positions.filter((x) => x.symbol !== f.symbol);
    a.positions.push(p);
  }
  if (p.size === 0 || Math.sign(p.size) === Math.sign(signed)) {
    const total = Math.abs(p.size) + f.size;
    p.entry = (Math.abs(p.size) * p.entry + f.size * f.price) / total;
    p.margin += (f.size * f.price) / leverage;
    p.size += signed;
    if (Math.abs(p.size) === f.size) p.openedAt = f.at;
  } else {
    const closing = Math.min(Math.abs(p.size), f.size);
    realized = (p.size > 0 ? 1 : -1) * closing * (f.price - p.entry);
    const keep = (Math.abs(p.size) - closing) / Math.abs(p.size);
    p.margin *= keep;
    p.size += signed;
    const opened = f.size - closing;
    if (opened > EPS) {
      p.entry = f.price;
      p.margin = (opened * f.price) / leverage;
      p.openedAt = f.at;
      p.fundingUsdc = 0;
    }
  }
  if (Math.abs(p.size) <= EPS) {
    a.positions = a.positions.filter((x) => x !== p);
    // Position-attached triggers have nothing left to protect.
    a.triggers = a.triggers.filter((t) => t.symbol !== f.symbol);
    a.orders = a.orders.filter((o) => !(o.symbol === f.symbol && o.reduceOnly));
  }
  a.collateral += realized - f.feeUsdc;
  a.realizedUsdc += realized;
  a.feesUsdc += f.feeUsdc;
  const fill: Fill = { ...f, id: nextId(a), realizedUsdc: realized };
  a.fills.push(fill);
  cap(a.fills);
  return fill;
}

function record(a: Account, r: OrderRecord) {
  const i = a.history.findIndex((x) => x.id === r.id);
  if (i >= 0) a.history[i] = r;
  else a.history.push(r);
  cap(a.history);
}

function attach(a: Account, symbol: Symbol, takeProfit: number | null, stopLoss: number | null, at: number, source: Source) {
  if (!position(a, symbol)) return;
  if (takeProfit !== null) {
    a.triggers = a.triggers.filter((t) => !(t.symbol === symbol && t.kind === "take_profit"));
    a.triggers.push({ id: nextId(a), symbol, kind: "take_profit", price: takeProfit, size: null, createdAt: at, source });
  }
  if (stopLoss !== null) {
    a.triggers = a.triggers.filter((t) => !(t.symbol === symbol && t.kind === "stop_loss"));
    a.triggers.push({ id: nextId(a), symbol, kind: "stop_loss", price: stopLoss, size: null, createdAt: at, source });
  }
}

export interface PlaceInput {
  symbol: Symbol;
  side: Side;
  type: "market" | "limit";
  size: number;
  leverage: number;
  limitPrice?: number | null;
  slippageBps?: number;
  reduceOnly?: boolean;
  postOnly?: boolean;
  takeProfit?: number | null;
  stopLoss?: number | null;
  source: Source;
  reason?: Fill["reason"];
  tag?: string;
}

/** Shared checks for a new order: market data, size, leverage, reduce-only and margin. Returns the size to trade. */
export function checkOrder(a: Account, q: Quotes, o: PlaceInput): { size: number; quote: Quote } {
  const quote = q[o.symbol];
  if (!quote || !(quote.mark > 0)) throw new ExchangeError("market_data_unavailable", `No live price for ${o.symbol} right now. Try again in a minute.`, "symbol");
  if (!a.registered) throw new ExchangeError("not_registered", "Open your Phoenix account and deposit USDC first.");
  if (o.type === "limit" && a.orders.length >= MAX_OPEN_ORDERS) throw new ExchangeError("too_many_orders", "This demo account already holds " + MAX_OPEN_ORDERS + " open orders. Cancel some first.");
  let size = floorTo(o.size, quote.lotDecimals);
  if (!(size > 0)) throw new ExchangeError("size_too_small", "The order is smaller than one lot.", "size");
  if (!(o.leverage >= 1) || o.leverage > quote.maxLeverage + EPS) {
    throw new ExchangeError("leverage_too_high", `${o.symbol} allows up to ${quote.maxLeverage}x.`, "leverage", String(quote.maxLeverage));
  }
  const p = position(a, o.symbol);
  const closingSide = p ? (p.size > 0 ? "sell" : "buy") : null;
  if (o.reduceOnly) {
    if (!p || closingSide !== o.side) throw new ExchangeError("reduce_only", "There is no position for this reduce-only order to reduce.");
    size = Math.min(size, Math.abs(p.size));
  }
  const reducing = p && closingSide === o.side ? Math.min(size, Math.abs(p.size)) : 0;
  const opening = size - reducing;
  if (opening > EPS && !o.reduceOnly) {
    const price = o.type === "limit" && o.limitPrice ? o.limitPrice : quote.mark;
    // The ticket's own margin (notional / its leverage) must be free, and never less than Phoenix's initial margin.
    const need = (opening * price) / Math.min(o.leverage, quote.maxLeverage) + (opening * price * quote.takerBps) / 10_000;
    const free = valuation(a, q).available;
    if (need > free + 1e-6) {
      throw new ExchangeError("insufficient_margin", `This order needs ${need.toFixed(2)} USDC of margin; ${Math.max(0, free).toFixed(2)} USDC is available.`, "margin", Math.max(0, free).toFixed(2));
    }
  }
  return { size, quote };
}

/** Places an order now: fills what it can, rests the rest (limit). Returns the fills and the resting order, if any. */
export function placeOrder(a: Account, q: Quotes, o: PlaceInput, nowMs: number): { orderId: string; fills: Fill[]; resting: Order | null } {
  const { size, quote } = checkOrder(a, q, o);
  const orderId = nextId(a);
  const fills: Fill[] = [];
  const takeProfit = o.takeProfit ?? null;
  const stopLoss = o.stopLoss ?? null;
  const rec: OrderRecord = { id: orderId, symbol: o.symbol, side: o.side, type: o.type, price: o.type === "limit" ? o.limitPrice ?? null : null, size, filled: 0, status: "open", reduceOnly: !!o.reduceOnly, at: nowMs, updatedAt: nowMs, source: o.source };
  if (o.type === "market") {
    const slip = (o.slippageBps ?? 100) / 10_000;
    const limit = o.side === "buy" ? quote.mark * (1 + slip) : quote.mark * (1 - slip);
    const book = o.side === "buy" ? quote.asks : quote.bids;
    let w = walk(book, size, limit, o.side);
    if (!book || !book.length) {
      const spread = (quote.takerBps / 2 / 10_000) * quote.mark;
      w = { price: o.side === "buy" ? quote.mark + spread : quote.mark - spread, filled: size };
    }
    if (!w) {
      rec.status = "rejected";
      record(a, rec);
      throw new ExchangeError("slippage", "The book cannot fill this order inside the allowed slippage. Nothing was traded.", "slippageBps");
    }
    const filled = floorTo(w.filled, quote.lotDecimals);
    if (!(filled > 0)) throw new ExchangeError("slippage", "The book cannot fill this order inside the allowed slippage. Nothing was traded.", "slippageBps");
    fills.push(applyFill(a, { orderId, symbol: o.symbol, side: o.side, price: w.price, size: filled, feeUsdc: (filled * w.price * quote.takerBps) / 10_000, role: "taker", at: nowMs, source: o.source, reason: o.reason ?? "order" }, o.leverage));
    rec.filled = filled;
    rec.status = filled + EPS >= size ? "filled" : "partially_filled";
    rec.price = w.price;
    record(a, rec);
    attach(a, o.symbol, takeProfit, stopLoss, nowMs, o.source);
    return { orderId, fills, resting: null };
  }
  const price = o.limitPrice;
  if (!price || !(price > 0)) throw new ExchangeError("limit_price", "Enter a limit price.", "limitPrice");
  const book = o.side === "buy" ? quote.asks : quote.bids;
  const best = book?.[0]?.price ?? null;
  const crosses = best !== null && (o.side === "buy" ? best <= price + EPS : best >= price - EPS);
  let left = size;
  if (crosses) {
    if (o.postOnly) {
      rec.status = "rejected";
      record(a, rec);
      throw new ExchangeError("post_only", "A post-only order would trade now at this price. Move the price away from the market.", "limitPrice");
    }
    const w = walk(book, size, price, o.side);
    if (w) {
      const filled = floorTo(w.filled, quote.lotDecimals);
      if (filled > 0) {
        fills.push(applyFill(a, { orderId, symbol: o.symbol, side: o.side, price: w.price, size: filled, feeUsdc: (filled * w.price * quote.takerBps) / 10_000, role: "taker", at: nowMs, source: o.source, reason: o.reason ?? "order" }, o.leverage));
        left = roundTo(size - filled, quote.lotDecimals);
      }
    }
  }
  rec.filled = size - left;
  if (left <= EPS) {
    rec.status = "filled";
    record(a, rec);
    attach(a, o.symbol, takeProfit, stopLoss, nowMs, o.source);
    return { orderId, fills, resting: null };
  }
  const resting: Order = { id: orderId, symbol: o.symbol, side: o.side, price, size, filled: size - left, leverage: o.leverage, reduceOnly: !!o.reduceOnly, postOnly: !!o.postOnly, createdAt: nowMs, source: o.source, takeProfit, stopLoss, ...(o.tag ? { tag: o.tag } : {}) };
  a.orders.push(resting);
  rec.status = rec.filled > 0 ? "partially_filled" : "open";
  record(a, rec);
  if (fills.length) attach(a, o.symbol, takeProfit, stopLoss, nowMs, o.source);
  return { orderId, fills, resting };
}

export function cancelOrder(a: Account, id: string, nowMs: number): Order {
  const o = a.orders.find((x) => x.id === id);
  if (!o) throw new ExchangeError("not_found", "That order is no longer open.", "order");
  a.orders = a.orders.filter((x) => x !== o);
  const rec = a.history.find((x) => x.id === id);
  if (rec) record(a, { ...rec, status: "cancelled", updatedAt: nowMs });
  return o;
}

export function cancelTrigger(a: Account, id: string): Trigger {
  const t = a.triggers.find((x) => x.id === id);
  if (!t) throw new ExchangeError("not_found", "That take profit or stop loss is no longer open.", "order");
  a.triggers = a.triggers.filter((x) => x !== t);
  return t;
}

export function addTrigger(a: Account, symbol: Symbol, kind: Trigger["kind"], price: number, nowMs: number, source: Source): Trigger {
  if (!position(a, symbol)) throw new ExchangeError("no_position", "There is no position to protect.");
  a.triggers = a.triggers.filter((t) => !(t.symbol === symbol && t.kind === kind));
  const t: Trigger = { id: nextId(a), symbol, kind, price, size: null, createdAt: nowMs, source };
  a.triggers.push(t);
  return t;
}

/** Closes the whole position at market (reduce only). */
export function closePosition(a: Account, q: Quotes, symbol: Symbol, nowMs: number, source: Source, reason: Fill["reason"] = "close", slippageBps = 300): Fill[] {
  const p = position(a, symbol);
  if (!p) throw new ExchangeError("no_position", `There is no ${symbol} position to close.`);
  const quote = q[symbol];
  if (!quote) throw new ExchangeError("market_data_unavailable", `No live price for ${symbol} right now.`, "symbol");
  const side: Side = p.size > 0 ? "sell" : "buy";
  const size = Math.abs(p.size);
  const book = side === "buy" ? quote.asks : quote.bids;
  const slip = slippageBps / 10_000;
  const limit = side === "buy" ? quote.mark * (1 + slip) : quote.mark * (1 - slip);
  // A liquidation closes at the mark; any other close walks the book inside its slippage.
  const w = reason === "liquidation" ? { price: quote.mark, filled: size } : (book && walk(book, size, limit, side)) || { price: side === "buy" ? quote.mark * (1 + quote.takerBps / 20_000) : quote.mark * (1 - quote.takerBps / 20_000), filled: size };
  // A close always closes in full: a thin book is filled at the walked average for what it holds and at the limit for
  // the rest, so the demo never leaves a stub position behind a close.
  const price = w.filled + EPS >= size ? w.price : (w.price * w.filled + limit * (size - w.filled)) / size;
  const orderId = nextId(a);
  const fill = applyFill(a, { orderId, symbol, side, price, size, feeUsdc: (size * price * quote.takerBps) / 10_000, role: "taker", at: nowMs, source, reason }, 1);
  record(a, { id: orderId, symbol, side, type: reason === "take_profit" || reason === "stop_loss" ? "trigger" : "market", price, size, filled: size, status: "filled", reduceOnly: true, at: nowMs, updatedAt: nowMs, source });
  return [fill];
}

/** Swaps between USDC collateral and spot collateral inside the account (Neutral Carry), at the mark plus taker fee. */
export function swapSpot(a: Account, q: Quotes, symbol: Symbol, side: Side, base: number, nowMs: number, source: Source): SwapRecord {
  const quote = q[symbol];
  if (!quote) throw new ExchangeError("market_data_unavailable", `No live price for ${symbol} right now.`, "symbol");
  if (!(base > 0)) throw new ExchangeError("size_too_small", "Nothing to swap.", "size");
  const held = a.spot[symbol] ?? 0;
  if (side === "sell" && base > held + EPS) throw new ExchangeError("insufficient_spot", `Only ${held} ${symbol} is held.`, "size");
  const fee = (base * quote.mark * quote.takerBps) / 10_000;
  if (side === "buy") {
    a.collateral -= base * quote.mark + fee;
    a.spot[symbol] = held + base;
  } else {
    a.collateral += base * quote.mark - fee;
    const rest = held - base;
    if (rest <= EPS) delete a.spot[symbol];
    else a.spot[symbol] = rest;
  }
  a.feesUsdc += fee;
  const s: SwapRecord = { id: nextId(a), symbol, side, base, price: quote.mark, feeUsdc: fee, at: nowMs, source };
  a.swaps.push(s);
  cap(a.swaps);
  return s;
}

export interface TickResult {
  fills: Fill[];
  funding: FundingRecord[];
  liquidated: boolean;
}

/** One pass of the matching engine: resting orders, triggers, hourly funding, liquidation. */
export function tick(a: Account, q: Quotes, nowMs: number): TickResult {
  const out: TickResult = { fills: [], funding: [], liquidated: false };
  // Resting orders: fill in full at the order price once the opposite best price (or the mark, without a book) trades through.
  for (const o of [...a.orders]) {
    const quote = q[o.symbol];
    if (!quote) continue;
    const opp = o.side === "buy" ? quote.asks?.[0]?.price ?? quote.mark : quote.bids?.[0]?.price ?? quote.mark;
    const through = o.side === "buy" ? opp <= o.price + EPS : opp >= o.price - EPS;
    if (!through) continue;
    let size = o.size - o.filled;
    const p = position(a, o.symbol);
    if (o.reduceOnly) {
      const closingSide = p ? (p.size > 0 ? "sell" : "buy") : null;
      if (!p || closingSide !== o.side) {
        cancelOrder(a, o.id, nowMs);
        continue;
      }
      size = Math.min(size, Math.abs(p.size));
    }
    a.orders = a.orders.filter((x) => x !== o);
    const fill = applyFill(a, { orderId: o.id, symbol: o.symbol, side: o.side, price: o.price, size, feeUsdc: (size * o.price * MAKER_BPS) / 10_000, role: "maker", at: nowMs, source: o.source, reason: "order" }, o.leverage);
    out.fills.push(fill);
    const rec = a.history.find((x) => x.id === o.id);
    if (rec) record(a, { ...rec, filled: rec.size, status: "filled", updatedAt: nowMs });
    attach(a, o.symbol, o.takeProfit, o.stopLoss, nowMs, o.source);
  }
  // Take profit and stop loss on the mark.
  for (const t of [...a.triggers]) {
    const quote = q[t.symbol];
    const p = position(a, t.symbol);
    if (!quote || !p) continue;
    const long = p.size > 0;
    const hit = t.kind === "stop_loss" ? (long ? quote.mark <= t.price : quote.mark >= t.price) : long ? quote.mark >= t.price : quote.mark <= t.price;
    if (!hit) continue;
    a.triggers = a.triggers.filter((x) => x !== t);
    out.fills.push(...closePosition(a, q, t.symbol, nowMs, t.source, t.kind));
  }
  // Hourly funding: one settlement per UTC hour crossed since the last one (at most 24 caught up at once).
  const hour = Math.floor(nowMs / 3_600_000);
  // No position: nothing accrues, and the next settlement counts only hours with a position.
  if (!a.positions.length) a.lastFundingHour = hour;
  if (hour > a.lastFundingHour) {
    const hours = Math.min(24, hour - a.lastFundingHour);
    for (const p of a.positions) {
      const quote = q[p.symbol];
      if (!quote) continue;
      const amount = -p.size * quote.mark * quote.fundingRate1h * hours;
      a.collateral += amount;
      a.fundingUsdc += amount;
      p.fundingUsdc += amount;
      const r: FundingRecord = { symbol: p.symbol, amountUsdc: amount, rate1h: quote.fundingRate1h, size: p.size, at: hour * 3_600_000 };
      a.funding.push(r);
      out.funding.push(r);
    }
    cap(a.funding);
    a.lastFundingHour = hour;
  }
  // Liquidation.
  if (a.positions.length) {
    const v = valuation(a, q);
    if (v.riskEquity < v.maintenance) {
      for (const p of [...a.positions]) {
        if (!q[p.symbol]) continue;
        out.fills.push(...closePosition(a, q, p.symbol, nowMs, "manual", "liquidation", 10_000));
      }
      for (const o of [...a.orders]) cancelOrder(a, o.id, nowMs);
      a.orders = [];
      a.triggers = [];
      a.liquidations += 1;
      out.liquidated = true;
    }
  }
  return out;
}

export function deposit(a: Account, amountUsdc: number, nowMs: number, signature: string): FlowRecord {
  if (!(amountUsdc > 0)) throw new ExchangeError("amount", "Enter an amount above zero.", "amount");
  a.registered = true;
  a.collateral += amountUsdc;
  const f: FlowRecord = { id: nextId(a), kind: "deposit", amountUsdc, at: nowMs, signature };
  a.flows.push(f);
  cap(a.flows);
  return f;
}

/** What the owner may withdraw now: free collateral, never more than the USDC held. */
export function withdrawable(a: Account, q: Quotes): number {
  const v = valuation(a, q);
  return Math.max(0, Math.min(a.collateral, v.available));
}

export function withdraw(a: Account, q: Quotes, amountUsdc: number, nowMs: number, signature: string): FlowRecord {
  if (!(amountUsdc > 0)) throw new ExchangeError("amount", "Enter an amount above zero.", "amount");
  const max = withdrawable(a, q);
  if (amountUsdc > max + 1e-6) throw new ExchangeError("insufficient_funds", `Up to ${max.toFixed(2)} USDC can be withdrawn now.`, "amount", max.toFixed(2));
  a.collateral -= amountUsdc;
  const f: FlowRecord = { id: nextId(a), kind: "withdraw", amountUsdc, at: nowMs, signature };
  a.flows.push(f);
  cap(a.flows);
  return f;
}
