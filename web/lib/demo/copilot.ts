// Chat orders in Demo Mode: one virtual balance for the ticket and the chat. A chat draft (built by code from the
// user's own words, ruling 11) executes on the demo account instead of the copilot's separate paper account, and the
// copilot's paper summary mirrors the demo account so drafts check the same free margin.
import { computeOrder } from "../copilot/order/compute";
import type { OrderBlockData, PaperSummary } from "../copilot/order/handler";
import type { PaperAccount } from "../copilot/order/paper";
import type { Session } from "../copilot/engine";
import { closePosition, isSymbol, placeOrder, position, valuation, ExchangeError, type Quotes, type Symbol } from "./exchange";
import { dec, price as fmtPrice } from "./format";
import { readQuotes } from "./plane";
import { manualLocked } from "./manual";
import { demoFrom, hasDemoCookie, type DemoState } from "./store";

const POS_ID = (symbol: string) => "pos_demo-" + symbol;

export function demoPaper(s: DemoState, q: Quotes): PaperAccount {
  const v = valuation(s.account, q);
  return {
    cashUsdc: dec(Math.max(0, v.available), 6),
    realizedPnlUsdc: dec(s.account.realizedUsdc, 6),
    fills: [],
    positions: s.account.positions.map((p) => {
      const tp = s.account.triggers.find((t) => t.symbol === p.symbol && t.kind === "take_profit");
      const sl = s.account.triggers.find((t) => t.symbol === p.symbol && t.kind === "stop_loss");
      return {
        id: POS_ID(p.symbol), symbol: p.symbol, side: p.size > 0 ? "long" : "short", sizeBase: dec(Math.abs(p.size), 8), entryPrice: fmtPrice(p.entry),
        leverage: "1", marginUsdc: dec(p.margin, 6), stopPrice: sl ? fmtPrice(sl.price) : null, takeProfitPrice: tp ? fmtPrice(tp.price) : null, openedAt: new Date(p.openedAt).toISOString(),
      };
    }),
  };
}

export function demoSummary(s: DemoState, q: Quotes): PaperSummary {
  const paper = demoPaper(s, q);
  return {
    cashUsdc: paper.cashUsdc,
    realizedPnlUsdc: paper.realizedPnlUsdc,
    positions: paper.positions.map((p) => {
      const mark = q[p.symbol as Symbol]?.mark;
      const pos = position(s.account, p.symbol as Symbol);
      return { id: p.id, symbol: p.symbol, side: p.side, sizeBase: p.sizeBase, entryPrice: p.entryPrice, markPrice: mark ? fmtPrice(mark) : null, unrealizedUsdc: mark && pos ? dec(pos.size * (mark - pos.entry), 6) : null, stopPrice: p.stopPrice, takeProfitPrice: p.takeProfitPrice };
    }),
  };
}

/** Every copilot run route in a demo browser: never a live chat order, and drafts check the demo account. */
export async function demoCopilotRun(req: Request, session: Session) {
  if (!hasDemoCookie(req)) return;
  session.liveOrders = false;
  const s = demoFrom(req);
  if (s) await mirrorPaper(s, session);
}

/** Before a copilot turn: the paper account the drafts check is the demo account. */
export async function mirrorPaper(s: DemoState, session: Session) {
  const q = await readQuotes(s.account.positions.map((p) => p.symbol)).catch(() => ({}) as Quotes);
  session.orderState.paper = demoPaper(s, q);
}

export async function demoChatExecute(s: DemoState, session: Session, orderId: string): Promise<OrderBlockData | null> {
  const stored = session.orderState.orders[orderId];
  if (!stored) return null;
  const base = { orderId, text: stored.text, execution: "paper" as const, sample: false };
  const symbol = stored.fields.symbol;
  const q = isSymbol(symbol) ? await readQuotes([symbol, ...s.account.positions.map((p) => p.symbol)], [symbol]).catch(() => ({}) as Quotes) : ({} as Quotes);
  const refuse = (message: string, code = "rejected"): OrderBlockData => ({ ...base, status: "rejected", order: null, errors: [{ code: code as never, field: "order", message, hint: "Nothing was placed." }], fill: null, account: demoSummary(s, q) });
  if (s.chatOrders[orderId]) return refuse("This order was already placed.", "already_filled");
  if (!isSymbol(symbol)) return refuse("Demo chat orders take SOL, BTC, ETH or HYPE.", "unsupported_market");
  if (!s.account.registered) return refuse("Open your Phoenix account and deposit USDC on the Trade screen first.");
  if (manualLocked(s).locked) return refuse("An agent is active on this account. Stop it before trading by hand.");
  const quote = q[symbol];
  if (!quote) return refuse("No live price for " + symbol + " right now. Try again in a minute.", "market_data_unavailable");
  const free = valuation(s.account, q).available;
  const res = computeOrder(stored.fields, { symbol, markPrice: String(quote.mark), maxLeverage: quote.maxLeverage, takerBps: quote.takerBps, asOf: new Date(quote.asOfMs).toISOString() }, dec(Math.max(0, free), 6));
  if (!res.ok) return { ...base, status: "rejected", order: null, errors: res.errors, fill: null, account: demoSummary(s, q) };
  const o = res.order;
  try {
    const r = placeOrder(s.account, q, {
      symbol, side: o.side === "long" ? "buy" : "sell", type: o.orderType, size: Number(o.sizeBase), leverage: Number(o.leverage),
      limitPrice: o.orderType === "limit" ? Number(o.entryPrice) : null, slippageBps: 100,
      takeProfit: o.takeProfitPrice ? Number(o.takeProfitPrice) : null, stopLoss: o.stopPrice ? Number(o.stopPrice) : null, source: "chat",
    }, Date.now());
    s.chatOrders[orderId] = { at: Date.now(), orderId: r.orderId };
    const keys = Object.keys(s.chatOrders);
    for (const k of keys.slice(0, Math.max(0, keys.length - 200))) delete s.chatOrders[k];
    const f = r.fills[0];
    return {
      ...base, status: "filled", order: o, errors: [],
      fill: f ? { orderId, positionId: POS_ID(symbol), symbol, side: o.side, price: fmtPrice(f.price), sizeBase: dec(f.size, 8), notionalUsdc: dec(f.size * f.price, 6), marginUsdc: o.marginUsdc, feeUsdc: dec(f.feeUsdc, 6), at: new Date(f.at).toISOString() } : null,
      account: demoSummary(s, q),
    };
  } catch (e) {
    return refuse(e instanceof ExchangeError ? e.message : "The demo exchange refused this order.");
  }
}

export async function demoChatClose(s: DemoState, positionId: string): Promise<{ ok: true; pnlUsdc: string; account: PaperSummary } | { ok: false; message: string }> {
  const symbol = positionId.startsWith("pos_demo-") ? positionId.slice("pos_demo-".length) : "";
  if (!isSymbol(symbol) || !position(s.account, symbol)) return { ok: false, message: "That position is already closed." };
  if (manualLocked(s).locked) return { ok: false, message: "An agent is active on this account. Stop it before trading by hand." };
  const q = await readQuotes([symbol, ...s.account.positions.map((p) => p.symbol)], [symbol]);
  try {
    const before = s.account.realizedUsdc - s.account.feesUsdc;
    closePosition(s.account, q, symbol, Date.now(), "chat");
    return { ok: true, pnlUsdc: dec(s.account.realizedUsdc - s.account.feesUsdc - before, 6), account: demoSummary(s, q) };
  } catch (e) {
    return { ok: false, message: e instanceof ExchangeError ? e.message : "The demo exchange refused the close." };
  }
}
