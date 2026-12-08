// Glue between chat order commands and the copilot engine (ruling 11 plus the paper mode chosen
// by the colleague on 2026-12-05). Builds the sigma.order@1 block; nothing here signs or sends.
import type { Market, Strategy } from "@/lib/types";
import { computeOrder, type ComputedOrder, type MarketTerms, type OrderError } from "./compute";
import { coerceFields, numbersNotFromUser, parseOrderText, unusedUserNumbers, type OrderFields } from "./parse";
import { liveCapErrors, withDefaultStop } from "./live";
import { alternativesFor, symbolsOf, universeFromPlaneMarkets, type MarketUniverse } from "../markets";
import { availableUsdc, closePaper, executePaper, isPaperAccount, newPaperAccount, unrealizedUsdc, type PaperAccount, type PaperFill } from "./paper";

export type OrderExecution = "paper" | "live";

export type StoredOrder = {
  fields: OrderFields;
  text: string;
  createdAt: number;
  execution?: OrderExecution;
  /** Live: set before the order goes to the plane, so it is never sent twice from this session. */
  sentAt?: number;
};

export type OrderBlockData = {
  orderId: string;
  /** The user's own sentence, so the card shows what was read. */
  text: string;
  execution: OrderExecution;
  /** Live only: "submitted" (sent, not yet seen filled) and "unknown" (no answer in time; check before anything else). */
  status: "draft" | "invalid" | "filled" | "rejected" | "submitted" | "unknown";
  /** Live only: the Phoenix transaction signature, for the Solscan link. */
  signature?: string | null;
  /** Live only: the stop loss was not in the user's words; the ruling 12 default was added. */
  stopDefaulted?: boolean;
  order: ComputedOrder | null;
  errors: OrderError[];
  fill: PaperFill | null;
  account: PaperSummary | null;
  sample: boolean;
};

export type PaperSummary = {
  cashUsdc: string;
  realizedPnlUsdc: string;
  positions: Array<{ id: string; symbol: string; side: "long" | "short"; sizeBase: string; entryPrice: string; markPrice: string | null; unrealizedUsdc: string | null; stopPrice: string | null; takeProfitPrice: string | null }>;
};

/** Order state kept on the server-side session. */
export type OrderState = { paper: PaperAccount; orders: Record<string, StoredOrder> };

export function emptyOrderState(): OrderState {
  return { paper: newPaperAccount(), orders: {} };
}

/** Restores order state from a stored record, dropping anything malformed. */
export function restoreOrderState(raw: unknown): OrderState {
  const r = (raw && typeof raw === "object" ? raw : {}) as { paper?: unknown; orders?: unknown };
  const orders: Record<string, StoredOrder> = {};
  if (r.orders && typeof r.orders === "object") {
    for (const [id, v] of Object.entries(r.orders as Record<string, unknown>)) {
      const o = v as Partial<StoredOrder> | null;
      if (/^ord_[A-Za-z0-9-]{8,64}$/.test(id) && o && typeof o.text === "string" && typeof o.createdAt === "number") {
        orders[id] = { fields: coerceFields(o.fields), text: o.text.slice(0, 300), createdAt: o.createdAt, execution: o.execution === "live" ? "live" : "paper", ...(typeof o.sentAt === "number" ? { sentAt: o.sentAt } : {}) };
      }
    }
  }
  return { paper: isPaperAccount(r.paper) ? r.paper : newPaperAccount(), orders };
}

/** Market terms for one symbol from the plane's market list and the venue taker fee. */
export function marketTerms(markets: unknown, strategies: Strategy[], symbol: string | undefined): MarketTerms | null {
  if (!symbol || !Array.isArray(markets)) return null;
  const m = (markets as Market[]).find((x) => x && x.symbol === symbol);
  const taker = strategies.find((s) => typeof s.fees?.venueTakerBps === "number")?.fees.venueTakerBps;
  if (!m || typeof m.markPrice !== "string" || typeof m.maxLeverage !== "number" || typeof taker !== "number") return null;
  return { symbol: m.symbol, markPrice: m.markPrice, maxLeverage: m.maxLeverage, takerBps: taker, asOf: m.asOf };
}

export function summarize(acct: PaperAccount, markets: unknown): PaperSummary {
  const list = Array.isArray(markets) ? (markets as Market[]) : [];
  return {
    cashUsdc: acct.cashUsdc,
    realizedPnlUsdc: acct.realizedPnlUsdc,
    positions: acct.positions.map((p) => {
      const mark = list.find((m) => m.symbol === p.symbol)?.markPrice ?? null;
      return { id: p.id, symbol: p.symbol, side: p.side, sizeBase: p.sizeBase, entryPrice: p.entryPrice, markPrice: mark, unrealizedUsdc: mark ? unrealizedUsdc(p, mark) : null, stopPrice: p.stopPrice, takeProfitPrice: p.takeProfitPrice };
    }),
  };
}

/** The user's words, or LLM-proposed fields checked against them. Returns the card data. */
export function draftOrder(input: {
  state: OrderState;
  orderId: string;
  userText: string;
  proposed?: unknown;
  markets: unknown;
  strategies: Strategy[];
  sample: boolean;
  now: number;
  /** "live" only when the server allows live chat orders and the user's browser is in live full access. */
  execution?: OrderExecution;
  /** The live market list (lib/copilot/markets.ts); without it, the markets given here. */
  universe?: MarketUniverse;
  /** The market of the page the user is on; a live draft may take its market from it. */
  pageMarket?: string;
}): OrderBlockData {
  const execution: OrderExecution = input.execution === "live" ? "live" : "paper";
  const universe = input.universe ?? universeFromPlaneMarkets(input.markets, "plane");
  const symbols = symbolsOf(universe);
  const parsed = parseOrderText(input.userText, symbols);
  // Code's own reading wins; LLM fields only fill what code could not read, and every number must be the user's.
  const llm = input.proposed === undefined ? {} : coerceFields(input.proposed, symbols);
  const fields: OrderFields = { ...llm, ...Object.fromEntries(Object.entries(parsed.fields).filter(([, v]) => v !== undefined)) };
  if (fields.orderType === "market") delete fields.limitPrice;
  const errors: OrderError[] = [];
  const foreign = numbersNotFromUser(fields, input.userText);
  if (foreign.length) {
    errors.push({ code: "number_not_from_user", field: "order", message: "Some numbers were not in your message.", hint: "Type the order with your own numbers, for example \"long $100 SOL with 10% stop loss\"." });
  }
  const unused = foreign.length ? [] : unusedUserNumbers(fields, input.userText);
  if (unused.length) {
    errors.push({
      code: "number_not_understood",
      field: "order",
      message: `I could not tell what ${unused.map((n) => `"${n}"`).join(", ")} means in this order, so nothing was placed.`,
      hint: "Write it as \"long $50 SOL at 3x leverage\", \"stop loss 10%\" or \"take profit 8%\".",
    });
  }
  // A live draft is placed with no click (ruling 12), so its side and market are never the model's guess
  // (ruling 11): the side must be in the user's words, the market in the words or the page the user is on.
  // Paper drafts and the Trade ticket show the reading on the card before anything happens.
  if (execution === "live") {
    if (fields.side && !parsed.fields.side) {
      errors.push({ code: "missing_side", field: "side", message: "Long or short? A live order never guesses the direction.", hint: "Say long or short, for example \"long $50 SOL at 3x, stop loss 10%\"." });
    } else if (parsed.fields.side && !parsed.isOrder) {
      // "should I long $100 SOL at 5x?" names a side but asks a question: never placed with no click.
      errors.push({ code: "not_an_order", field: "order", message: "That does not read as an order, so no live order was drafted.", hint: "Type the order itself, for example \"long $50 SOL at 3x, stop loss 10%\". Questions are answered, never placed." });
    }
    const pageSymbol = input.pageMarket ? symbols.find((s) => s.toUpperCase() === input.pageMarket!.toUpperCase()) : undefined;
    if (fields.symbol && !parsed.fields.symbol && fields.symbol !== pageSymbol) {
      errors.push({ code: "missing_symbol", field: "symbol", message: "Which market? A live order never guesses it.", hint: "Name the market, for example \"long $50 SOL at 3x, stop loss 10%\"." });
    }
  }
  if (parsed.unsupportedSymbol && !fields.symbol) {
    const alts = alternativesFor(universe, parsed.unsupportedSymbol);
    errors.push({ code: "unsupported_market", field: "symbol", message: `${parsed.unsupportedSymbol} is not an active market on Phoenix.`, hint: alts.length ? `Close or most traded markets: ${alts.join(", ")}.` : "Ask which markets Phoenix lists now." });
  }
  const base = { orderId: input.orderId, text: input.userText.slice(0, 300), execution, fill: null, sample: input.sample };
  if (errors.length) return { ...base, status: "invalid", order: null, errors, account: summarize(input.state.paper, input.markets) };

  // Live orders always carry a stop loss (ruling 12). The default is added after the number check,
  // so it is never mistaken for a number the user wrote, and the card says it was added.
  // Live: a leverage above the market's maximum is refused as such, before the default stop is checked
  // against a liquidation price that only exists because of that leverage.
  const liveMax = execution === "live" && finalSymbolMax(universe, fields.symbol);
  if (execution === "live" && fields.leverage && liveMax && Number(fields.leverage) > liveMax) {
    return { ...base, status: "invalid", order: null, errors: [{ code: "leverage_too_high", field: "leverage", message: `${fields.symbol} allows up to ${liveMax}x.`, hint: `Use ${liveMax}x or less.`, nearestValid: String(liveMax) }], account: null };
  }
  const live = execution === "live" ? withDefaultStop(fields) : { fields, defaulted: false };
  const finalFields = live.fields;
  // Live: the paper balance is not the real one; the plane checks the real margin before it signs.
  const free = execution === "live" ? null : availableUsdc(input.state.paper);
  const res = computeOrder(finalFields, marketTerms(input.markets, input.strategies, finalFields.symbol), free);
  input.state.orders[input.orderId] = { fields: finalFields, text: base.text, createdAt: input.now, execution };
  // Keep the last 30 drafts.
  const ids = Object.keys(input.state.orders);
  for (const id of ids.slice(0, Math.max(0, ids.length - 30))) delete input.state.orders[id];
  if (!res.ok) return { ...base, status: "invalid", order: null, errors: res.errors, account: summarize(input.state.paper, input.markets) };
  if (execution === "live") {
    const capErrors = liveCapErrors(res.order, universe);
    if (capErrors.length) return { ...base, status: "invalid", order: res.order, errors: capErrors, account: null, stopDefaulted: live.defaulted };
    return { ...base, status: "draft", order: res.order, errors: [], account: null, stopDefaulted: live.defaulted };
  }
  return { ...base, status: "draft", order: res.order, errors: [], account: summarize(input.state.paper, input.markets) };
}

/** The market's own maximum leverage from the market list, or null when unknown. */
function finalSymbolMax(u: MarketUniverse, symbol: string | undefined): number | null {
  const m = symbol ? u.markets.find((x) => x.symbol === symbol) : undefined;
  return m && Number.isFinite(m.maxLeverage) && m.maxLeverage >= 1 ? m.maxLeverage : null;
}

/** Executes a stored draft in the paper account. Recomputes from the stored fields and the current market. */
export function executeStoredOrder(input: {
  state: OrderState;
  orderId: string;
  markets: unknown;
  strategies: Strategy[];
  sample: boolean;
  now: Date;
  newId: () => string;
}): OrderBlockData | null {
  const stored = input.state.orders[input.orderId];
  if (!stored) return null;
  const terms = marketTerms(input.markets, input.strategies, stored.fields.symbol);
  const res = executePaper(input.state.paper, input.orderId, stored.fields, terms, input.now, input.newId);
  const base = { orderId: input.orderId, text: stored.text, execution: "paper" as const, sample: input.sample };
  if (!res.ok) {
    return { ...base, status: "rejected", order: null, errors: res.errors as OrderError[], fill: null, account: summarize(input.state.paper, input.markets) };
  }
  input.state.paper = res.account;
  return { ...base, status: "filled", order: res.order, errors: [], fill: res.fill, account: summarize(res.account, input.markets) };
}

export function closeStoredPosition(input: { state: OrderState; positionId: string; markets: unknown; strategies: Strategy[] }): { ok: true; pnlUsdc: string; account: PaperSummary } | { ok: false; message: string } {
  const p = input.state.paper.positions.find((x) => x.id === input.positionId);
  if (!p) return { ok: false, message: "That paper position is already closed." };
  const terms = marketTerms(input.markets, input.strategies, p.symbol);
  if (!terms) return { ok: false, message: `No mark price for ${p.symbol} right now.` };
  const res = closePaper(input.state.paper, input.positionId, terms.markPrice, terms.takerBps);
  if (!res.ok) return res;
  input.state.paper = res.account;
  return { ok: true, pnlUsdc: res.pnlUsdc, account: summarize(res.account, input.markets) };
}

/** Short code-built sentence for the chat after a draft. No figure here is written by the model. */
export function draftSentence(d: OrderBlockData): string {
  if (d.status === "invalid") return `I could not build that order: ${d.errors.map((e) => e.message).join(" ")}`;
  const o = d.order!;
  if (d.execution === "live") {
    const stop = d.stopDefaulted ? " A 10 % stop loss was added (live orders always carry one)." : "";
    return `Live order ready: ${o.side} ${o.sizeBase} ${o.symbol} (${o.notionalUsdc} USDC at ${o.leverage}x) on Phoenix with real funds.${stop} The card shows every number.`;
  }
  return `Order ready: ${o.side} ${o.sizeBase} ${o.symbol} (${o.notionalUsdc} USDC at ${o.leverage}x) on the paper account. The card shows every number.`;
}

export { parseOrderText };
