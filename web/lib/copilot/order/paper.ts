// Paper account for chat orders (Vulcan-style `paper` mode): live or sample mark prices, no wallet,
// no real funds. Pure functions; the engine stores the account on the server-side session.
import { computeOrder, fmt, toFixed, type ComputedOrder, type MarketTerms } from "./compute";
import type { OrderFields } from "./parse";

/** Practice balance for a new paper account (play money, labelled as such everywhere). */
export const PAPER_START_USDC = "1000";

export type PaperPosition = {
  id: string;
  symbol: string;
  side: "long" | "short";
  sizeBase: string;
  entryPrice: string;
  leverage: string;
  marginUsdc: string;
  stopPrice: string | null;
  takeProfitPrice: string | null;
  openedAt: string;
};

export type PaperFill = {
  orderId: string;
  positionId: string;
  symbol: string;
  side: "long" | "short";
  price: string;
  sizeBase: string;
  notionalUsdc: string;
  marginUsdc: string;
  feeUsdc: string;
  at: string;
};

export type PaperAccount = {
  cashUsdc: string;
  positions: PaperPosition[];
  fills: PaperFill[];
  realizedPnlUsdc: string;
};

export function newPaperAccount(): PaperAccount {
  return { cashUsdc: PAPER_START_USDC, positions: [], fills: [], realizedPnlUsdc: "0" };
}

/** Free cash: what a new order can use as margin and fees. */
export function availableUsdc(acct: PaperAccount): string {
  return acct.cashUsdc;
}

export type ExecuteResult =
  | { ok: true; account: PaperAccount; fill: PaperFill; order: ComputedOrder }
  | { ok: false; errors: Array<{ code: string; field: string; message: string; hint: string; nearestValid?: string }> };

/**
 * Fills a market order now at the mark price, or a limit order at its price (paper fills limits
 * immediately; a real limit rests in the book). Numbers are recomputed here from the stored
 * fields and the current market, never taken from the browser.
 */
export function executePaper(acct: PaperAccount, orderId: string, fields: OrderFields, market: MarketTerms | null, now: Date, newId: () => string): ExecuteResult {
  if (acct.fills.some((f) => f.orderId === orderId)) {
    return { ok: false, errors: [{ code: "already_filled", field: "order", message: "This order was already placed.", hint: "Ask for a new order." }] };
  }
  const res = computeOrder(fields, market, availableUsdc(acct));
  if (!res.ok) return res;
  const o = res.order;
  const cost = toFixed(o.marginUsdc)! + toFixed(o.feeUsdc)!;
  const cash = toFixed(acct.cashUsdc)! - cost;
  const positionId = newId();
  const at = now.toISOString();
  const fill: PaperFill = {
    orderId,
    positionId,
    symbol: o.symbol,
    side: o.side,
    price: o.entryPrice,
    sizeBase: o.sizeBase,
    notionalUsdc: o.notionalUsdc,
    marginUsdc: o.marginUsdc,
    feeUsdc: o.feeUsdc,
    at,
  };
  const position: PaperPosition = {
    id: positionId,
    symbol: o.symbol,
    side: o.side,
    sizeBase: o.sizeBase,
    entryPrice: o.entryPrice,
    leverage: o.leverage,
    marginUsdc: o.marginUsdc,
    stopPrice: o.stopPrice,
    takeProfitPrice: o.takeProfitPrice,
    openedAt: at,
  };
  return {
    ok: true,
    order: o,
    fill,
    account: { ...acct, cashUsdc: fmt(cash, 2), positions: [...acct.positions, position], fills: [...acct.fills, fill].slice(-50) },
  };
}

/** Unrealized PnL of one position at a mark price, in USDC. */
export function unrealizedUsdc(p: PaperPosition, mark: string): string {
  const size = toFixed(p.sizeBase)!;
  const diff = toFixed(mark)! - toFixed(p.entryPrice)!;
  const pnl = (size * (p.side === "long" ? diff : -diff)) / 1_000_000_000n;
  return fmt(pnl, 2);
}

/** Closes a position at the mark: margin plus PnL minus the taker fee goes back to cash. */
export function closePaper(acct: PaperAccount, positionId: string, mark: string, takerBps: number): { ok: true; account: PaperAccount; pnlUsdc: string } | { ok: false; message: string } {
  const p = acct.positions.find((x) => x.id === positionId);
  if (!p) return { ok: false, message: "That paper position is already closed." };
  const notional = (toFixed(p.sizeBase)! * toFixed(mark)!) / 1_000_000_000n;
  const fee = (notional * toFixed(String(takerBps))!) / (10_000n * 1_000_000_000n);
  const pnl = toFixed(unrealizedUsdc(p, mark))! - fee;
  return {
    ok: true,
    pnlUsdc: fmt(pnl, 2),
    account: {
      ...acct,
      cashUsdc: fmt(toFixed(acct.cashUsdc)! + toFixed(p.marginUsdc)! + pnl, 2),
      positions: acct.positions.filter((x) => x.id !== positionId),
      realizedPnlUsdc: fmt(toFixed(acct.realizedPnlUsdc)! + pnl, 2),
    },
  };
}

/** Rejects stored state that is not a well-formed paper account (file store is user-writable in dev). */
export function isPaperAccount(x: unknown): x is PaperAccount {
  const a = x as Partial<PaperAccount> | null;
  return !!a && typeof a.cashUsdc === "string" && (toFixed(a.cashUsdc) ?? -1n) >= 0n && Array.isArray(a.positions) && Array.isArray(a.fills) && typeof a.realizedPnlUsdc === "string";
}
