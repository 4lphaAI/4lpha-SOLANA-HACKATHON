// Demo answers for the manual trading surface: sign-in, the owner's account, Phoenix account setup, deposit, orders,
// close, cancel, withdraw, history and operations, in the plane's shapes (src/http/manual-*.ts, owner-auth.ts,
// app.ts) so web/components/manual/* runs unchanged. Everything acts on the demo session's own virtual account.
import { createHmac, randomBytes } from "node:crypto";
import {
  cancelOrder, closePosition, deposit, ExchangeError, isSymbol, liquidationPrice, newAccount, placeOrder, position, valuation, walk, withdraw,
  withdrawable, floorTo, type Account, type Quotes, type Symbol,
} from "./exchange";
import { dec, iso, micro, microPos, parsePrice, parseUsdc, price as fmtPrice } from "./format";
import { base58 } from "./address";
import { shared, topUpAvailable, type DemoOperation, type DemoState } from "./store";
import { demoSignatureOf, manualTx, messageOfWire, signaturesOfWire } from "./tx";
import { activeAgents } from "./agents/run";

export interface Reply {
  status: number;
  data?: unknown;
  error?: { code: string; message: string };
  meta?: Record<string, unknown>;
}
/** A demo session answering for another wallet or agent: this browser is in Demo Mode (a live tab next to a demo tab). */
export const DEMO_ACTIVE = "This browser is in Demo Mode. Exit the demo to use your wallet.";
export const demoActive = (): Reply => ({ status: 409, error: { code: "demo_active", message: DEMO_ACTIVE } });
export const ok = (data: unknown, meta?: Record<string, unknown>): Reply => ({ status: 200, data, ...(meta ? { meta } : {}) });
export const err = (status: number, code: string, message: string, meta?: Record<string, unknown>): Reply => ({ status, error: { code, message }, ...(meta ? { meta } : {}) });

export interface Ctx {
  s: DemoState;
  host: string;
  now: number;
  quotes(symbols: readonly Symbol[], books?: readonly Symbol[]): Promise<Quotes>;
}

const OP_TTL_MS = 60_000;
export const SHARED = shared();
const PROOF_KEY = SHARED.proofKey;
const MAX_OPERATIONS = 200;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const WITHDRAW_FEE_USDC = 0;
const PAGE = 30;

// ------------------------------------------------------------------ sign-in

interface Challenge {
  message: string;
  expiresAt: number;
}
const challenges: Map<string, Challenge> = SHARED.challenges;

export function authNonce(c: Ctx, body: Record<string, unknown>): Reply {
  if (body.wallet !== c.s.owner) return demoActive();
  const nonce = randomBytes(16).toString("hex");
  const issued = new Date(c.now).toISOString();
  const expires = new Date(c.now + 5 * 60_000).toISOString();
  const message = [
    c.host + " wants you to sign in with your Solana account:",
    c.s.owner,
    "",
    "Sign in to 4lpha SOL. This message authorizes no transactions.",
    "",
    "URI: https://" + c.host,
    "Version: 1",
    "Chain ID: mainnet",
    "Nonce: " + nonce,
    "Issued At: " + issued,
    "Expiration Time: " + expires,
  ].join("\n");
  challenges.set(c.s.sid + ":auth", { message, expiresAt: c.now + 5 * 60_000 });
  return ok({ message, expiresAt: expires });
}

/** The demo wallet's placeholder over a text message, base58 (what the browser sends as "signature"). */
export function demoTextSignature(message: string): string {
  return base58(demoSignatureOf(new TextEncoder().encode(message)));
}

export function authVerify(c: Ctx, body: Record<string, unknown>): Reply {
  const ch = challenges.get(c.s.sid + ":auth");
  if (body.wallet !== c.s.owner || typeof body.message !== "string" || typeof body.signature !== "string") return err(400, "validation_failed", "Invalid sign-in request.");
  if (!ch || ch.message !== body.message) return err(401, "unauthorized", "Sign-in challenge missing. Sign in again.");
  if (c.now > ch.expiresAt) return err(410, "expired", "The sign-in request expired. Sign in again.");
  if (body.signature !== demoTextSignature(body.message)) return err(401, "unauthorized", "Wallet signature did not match.");
  challenges.delete(c.s.sid + ":auth");
  c.s.signedIn = true;
  return ok({ owner: c.s.owner });
}

export function needSession(c: Ctx, owner?: string): Reply | null {
  if (owner !== undefined && owner !== c.s.owner) return demoActive();
  if (!c.s.signedIn) return err(401, "unauthorized", "Sign in with your wallet first.");
  return null;
}

// ------------------------------------------------------------------ account

/**
 * Never locked in Demo Mode: each demo agent trades in an account of its own, so the main account stays the owner's to
 * trade by hand (live locks it while its one agent holds the permission, ruling 7).
 */
export function manualLocked(_s: DemoState): { locked: boolean; agentId: string | null } {
  return { locked: false, agentId: null };
}

/** Conditional groups: the take profit and stop loss of one market form one group, id = its lowest trigger id. */
export function groups(a: Account) {
  const bySymbol = new Map<Symbol, { id: string; above: number | null; below: number | null }>();
  for (const t of a.triggers) {
    const p = position(a, t.symbol);
    const long = p ? p.size > 0 : true;
    const g = bySymbol.get(t.symbol) ?? { id: t.id, above: null, below: null };
    if (Number(t.id) < Number(g.id)) g.id = t.id;
    const isAbove = (t.kind === "take_profit") === long;
    if (isAbove) g.above = t.price;
    else g.below = t.price;
    bySymbol.set(t.symbol, g);
  }
  return [...bySymbol.entries()].map(([symbol, g]) => ({ id: g.id, symbol, above: g.above, below: g.below }));
}

export function accountData(s: DemoState, q: Quotes, now: number) {
  const a = s.account;
  const v = valuation(a, q);
  const lock = manualLocked(s);
  return {
    owner: s.owner,
    account: { portfolioIndex: 0, subaccountIndex: 0 },
    registered: a.registered,
    depositEnabled: a.registered,
    equityMicro: microPos(v.equity),
    availableMicro: microPos(v.available),
    initialMarginMicro: microPos(v.marginUsed),
    maintenanceMarginMicro: microPos(v.maintenance),
    positions: a.positions.map((p) => {
      const mark = q[p.symbol]?.mark ?? p.entry;
      const liq = liquidationPrice(a, p.symbol, q);
      return {
        symbol: p.symbol, side: p.size > 0 ? "long" : "short", size: dec(Math.abs(p.size), 8), entryPrice: fmtPrice(p.entry), markPrice: fmtPrice(mark),
        liquidationPrice: liq === null ? null : fmtPrice(liq), unrealizedPnlMicro: micro(p.size * (mark - p.entry)),
        leverage: v.equity > 0 ? dec((Math.abs(p.size) * mark) / v.equity, 2) : null,
      };
    }),
    orders: a.orders.map((o) => ({ orderId: o.id, symbol: o.symbol, side: o.side, price: fmtPrice(o.price), size: dec(o.size - o.filled, 8), filled: dec(o.filled, 8), reduceOnly: o.reduceOnly, placedAt: null })),
    triggers: a.triggers.map((t) => ({ symbol: t.symbol, triggerId: t.id, kind: t.kind, triggerPrice: fmtPrice(t.price), size: null, status: "active", conditional: true })),
    manualLocked: lock.locked,
    lockedByAgentId: lock.agentId,
    // Demo Mode only: agents run in accounts of their own, so open positions here do not block a start.
    demo: true,
    asOf: iso(now),
    orderWalletAssertions: false,
  };
}

export async function ownerAccount(c: Ctx, owner: string): Promise<Reply> {
  const gate = needSession(c, owner);
  if (gate) return gate;
  return ok(accountData(c.s, await c.quotes(symbolsOf(c.s.account)), c.now));
}

export function symbolsOf(a: Account): Symbol[] {
  const set = new Set<Symbol>([...a.positions.map((p) => p.symbol), ...a.orders.map((o) => o.symbol), ...(Object.keys(a.spot) as Symbol[])]);
  return [...set];
}

// ------------------------------------------------------------------ history pages (fills, funding, orders/history)

function page<T>(rows: T[], cursor: string | null) {
  const start = cursor && /^o\d{1,6}$/.test(cursor) ? Number(cursor.slice(1)) : 0;
  const items = rows.slice(start, start + PAGE);
  return { items, nextCursor: start + PAGE < rows.length ? "o" + (start + PAGE) : null };
}

export interface HistoryRow {
  symbol: string;
  text: string;
  signature: null;
  time: number;
  fields: Record<string, string | number | boolean | null>;
}

export function historyRows(a: Account, kind: "fills" | "funding" | "orders", publicText = false): HistoryRow[] {
  const text = (s: string) => (publicText ? "" : s);
  if (kind === "fills") {
    return [...a.fills].reverse().map((f) => ({
      symbol: f.symbol, text: text(f.side + " " + dec(f.size, 8) + " " + f.symbol + " at " + fmtPrice(f.price)), signature: null, time: f.at,
      fields: { side: f.side, size: dec(f.size, 8), price: fmtPrice(f.price), fee: dec(f.feeUsdc, 6), realizedPnl: dec(f.realizedUsdc, 6), liquidity: f.role, type: f.reason === "order" ? (f.role === "maker" ? "limit" : "market") : f.reason },
    }));
  }
  if (kind === "funding") {
    return [...a.funding].reverse().map((r) => ({
      symbol: r.symbol, text: text("Funding " + dec(r.amountUsdc, 6) + " USDC"), signature: null, time: r.at,
      fields: { side: r.size > 0 ? "long" : "short", size: dec(Math.abs(r.size), 8), payment: dec(r.amountUsdc, 6), ratePct: r.rate1h * 100 },
    }));
  }
  return [...a.history].reverse().map((h) => ({
    symbol: h.symbol, text: text(h.type + " " + h.side + " " + dec(h.size, 8) + " " + h.symbol + " " + h.status), signature: null, time: h.at,
    fields: { side: h.side, type: h.type === "trigger" ? "market" : h.type, status: h.status, price: h.type === "market" ? null : h.price === null ? null : fmtPrice(h.price), size: dec(h.size, 8), filled: dec(h.filled, 8), reduceOnly: h.reduceOnly, trigger: null },
  }));
}

export function historyPage(c: Ctx, owner: string, kind: "fills" | "funding" | "orders", cursor: string | null): Reply {
  if (owner !== c.s.owner) return demoActive();
  if (!c.s.signedIn) return err(401, "unauthorized", "Sign in with your wallet first.");
  return ok(page(historyRows(c.s.account, kind), cursor));
}

// ------------------------------------------------------------------ operations

export function newOperation(s: DemoState, id: string, kind: string, payload: Record<string, unknown>, messageBase64: string, now: number): DemoOperation {
  for (const [k, op] of Object.entries(s.operations)) if (now - op.createdAt > 3_600_000) delete s.operations[k];
  const ids = Object.keys(s.operations);
  for (const k of ids.slice(0, Math.max(0, ids.length - MAX_OPERATIONS + 1))) if (s.operations[k]!.status !== "prepared") delete s.operations[k];
  const op: DemoOperation = { id, kind, createdAt: now, expiresAt: now + OP_TTL_MS, status: "prepared", signature: null, payload, messageBase64 };
  s.operations[id] = op;
  return op;
}

/** An unsigned operation past its expiry becomes expired (the UI unlocks then). */
export function settleExpiry(op: DemoOperation, now: number) {
  if (op.status === "prepared" && now > op.expiresAt) op.status = "expired";
}

export function openOperation(s: DemoState, prefix: string, now: number): DemoOperation | null {
  for (const op of Object.values(s.operations)) {
    settleExpiry(op, now);
    if (op.status === "prepared" && op.kind.startsWith(prefix)) return op;
  }
  return null;
}

export function operationView(op: DemoOperation, now: number) {
  settleExpiry(op, now);
  const status = op.status === "prepared" ? "awaiting_signatures" : op.status === "submitting" ? "submitted" : op.status;
  return {
    operationId: op.id,
    kind: op.kind,
    ...(op.kind === "manual_deposit" ? { deposit: { amountMicro: String(op.payload.amountMicro), expiresAt: iso(op.expiresAt) } } : {}),
    status,
    // Demo: no Solana signature exists, so no Solscan link is offered.
    transactions: [{ id: String(op.payload.txId ?? "manual-1"), signature: null, landed: op.status === "confirmed", slot: null, ...(op.error ? { error: op.error } : {}) }],
    hints: [],
    observed: null,
    updatedAt: iso(op.status === "prepared" ? op.createdAt : now),
  };
}

export function getOperation(c: Ctx, id: string): Reply {
  if (!c.s.signedIn) return err(401, "unauthorized", "Sign in with your wallet first.");
  const op = c.s.operations[id];
  if (!op) return err(404, "not_found", "Operation not found.");
  return ok(operationView(op, c.now));
}

/** The signed wire must carry exactly the prepared message and the demo wallet's placeholder in the owner's slot. */
export function checkSigned(s: DemoState, op: DemoOperation, wire: unknown): string | null {
  if (typeof wire !== "string" || !/^[A-Za-z0-9+/=]{80,4000}$/.test(wire)) return "Invalid transaction encoding.";
  const message = messageOfWire(wire);
  if (!message || Buffer.from(message).toString("base64") !== op.messageBase64) return "The wallet returned a different transaction.";
  const sigs = signaturesOfWire(wire);
  const mine = sigs?.[s.owner];
  if (!sigs || Object.keys(sigs).length !== 1 || !mine) return "The transaction is not signed by your demo wallet.";
  if (Buffer.from(mine).toString("hex") !== Buffer.from(demoSignatureOf(message)).toString("hex")) return "The demo wallet signature did not match.";
  return null;
}

// ------------------------------------------------------------------ funding: setup, deposit, withdraw

export function fundingStatus(c: Ctx, solCost: boolean): Reply {
  const gate = needSession(c);
  if (gate) return gate;
  const lock = manualLocked(c.s);
  const a = c.s.account;
  return ok({
    // Deposit tops the account up: the wallet's USDC, or up to TOP_UP_USDC of virtual USDC when the wallet holds less.
    owner: c.s.owner, registered: a.registered, activated: a.registered, finalizing: false, walletUsdcMicro: microPos(topUpAvailable(c.s)), walletAssertions: false,
    ...(solCost && a.registered ? { solCost: { walletSol: dec(c.s.walletSol, 9), tokenAccountRentSol: "0", estimatedFeeSol: "0.000015", walletReserveSol: "0.002", suggestedTopUpSol: "0", insufficient: false } } : {}),
    manualLocked: lock.locked, canSponsor: true, enabled: true,
  });
}

export function fundingChallenge(c: Ctx): Reply {
  const gate = needSession(c);
  if (gate) return gate;
  if (manualLocked(c.s).locked) return err(409, "manual_locked", "An agent is active or your main account is still delegated. Stop and revoke before trading by hand.");
  if (c.s.account.registered) return ok({ status: "ready" });
  const nonce = randomBytes(16).toString("hex");
  const expiresAt = new Date(c.now + 5 * 60_000).toISOString();
  const message = [
    "Setup Phoenix Account",
    "I authorize 4lpha to open my Phoenix account only. 4lpha pays the setup fee.",
    "Wallet: " + c.s.owner,
    "Site: https://" + c.host,
    "Network: Solana mainnet",
    "Nonce: " + nonce,
    "Expires: " + expiresAt,
  ].join("\n");
  challenges.set(c.s.sid + ":setup", { message, expiresAt: c.now + 5 * 60_000 });
  return ok({ status: "signature_required", nonce, expiresAt, message });
}

export function fundingOpen(c: Ctx, body: Record<string, unknown>): Reply {
  const gate = needSession(c);
  if (gate) return gate;
  if (c.s.account.registered) return ok({ status: "ready" });
  const ch = challenges.get(c.s.sid + ":setup");
  if (typeof body.signature !== "string" || typeof body.nonce !== "string") return err(400, "validation_failed", "Sign the setup request in your wallet.");
  if (!ch || !ch.message.includes("Nonce: " + body.nonce + "\n") || !ch.message.endsWith("Expires: " + String(body.expiresAt))) return err(400, "validation_failed", "Sign the setup request in your wallet.");
  if (c.now > ch.expiresAt) return err(410, "expired", "The setup request expired. Sign it again.");
  if (body.signature !== demoTextSignature(ch.message)) return err(401, "unauthorized", "Wallet setup signature did not match.");
  challenges.delete(c.s.sid + ":setup");
  c.s.account.registered = true;
  return ok({ status: "ready" });
}

export function fundingPrepare(c: Ctx, body: Record<string, unknown>): Reply {
  const gate = needSession(c);
  if (gate) return gate;
  if (manualLocked(c.s).locked) return err(409, "manual_locked", "An agent is active or your main account is still delegated. Stop and revoke before trading by hand.");
  if (!c.s.account.registered) return err(409, "trader_not_activated", "Open your Phoenix account first.");
  const amount = parseUsdc(body.amount);
  const requestId = body.requestId;
  if (amount === null || !(amount > 0) || typeof requestId !== "string" || !UUID_V4.test(requestId)) return err(400, "validation_failed", "Enter a USDC amount.");
  const id = "manual_" + requestId;
  const amountMicro = micro(amount);
  const existing = c.s.operations[id];
  if (existing) {
    settleExpiry(existing, c.now);
    if (existing.status === "prepared" && existing.payload.amountMicro === amountMicro) return ok(existing.result);
    return err(409, "operation_pending", "This deposit was already prepared. Start a new one.");
  }
  const other = openOperation(c.s, "manual_", c.now);
  if (other) return err(409, "operation_pending", "Another transaction is waiting for your signature.");
  if (amount > topUpAvailable(c.s) + 1e-9) return err(400, "validation_failed", "Up to " + dec(topUpAvailable(c.s), 2) + " virtual USDC per deposit.");
  const tx = manualTx(c.s.owner, id, "deposit " + dec(amount, 6) + " USDC");
  const op = newOperation(c.s, id, "manual_deposit", { amountMicro, txId: "manual-1" }, tx.messageBase64, c.now);
  op.result = { operationId: id, kind: "manual_deposit", bindDeposit: true, walletAssertions: false, owner: c.s.owner, amountMicro, expiresAt: iso(op.expiresAt), transactions: [{ id: "manual-1", base64: tx.wireBase64 }] };
  return ok(op.result);
}

export async function withdrawStatus(c: Ctx): Promise<Reply> {
  const gate = needSession(c);
  if (gate) return gate;
  const a = c.s.account;
  const lock = manualLocked(c.s);
  if (!a.registered) {
    return ok({ owner: c.s.owner, registered: false, delegated: false, availableMicro: "0", feeMicro: "0", reason: "No Phoenix account yet.", phoenixAvailableMicro: "0", agentView: null, manualLocked: false, enabled: true, walletAssertions: false });
  }
  const q = await c.quotes(symbolsOf(a));
  const free = withdrawable(a, q);
  const agent = c.s.agents.length ? (activeAgents(c.s).length ? "running" : "history") : null;
  const reason = lock.locked ? (lock.agentId ? "Manual withdrawal is locked while the agent is active." : "Trading access is still delegated. Revoke access to enable manual withdrawal.") : null;
  return ok({
    owner: c.s.owner, registered: true, delegated: lock.locked && !lock.agentId, availableMicro: lock.locked ? "0" : microPos(free), feeMicro: micro(WITHDRAW_FEE_USDC), reason,
    phoenixAvailableMicro: microPos(free), agentView: agent, manualLocked: lock.locked, enabled: true, walletAssertions: false,
  });
}

export async function withdrawPrepare(c: Ctx, body: Record<string, unknown>): Promise<Reply> {
  const gate = needSession(c);
  if (gate) return gate;
  const keys = Object.keys(body).sort().join(",");
  if (keys !== "amount,feeMicro,feeShown,requestId") return err(400, "validation_failed", "Invalid withdrawal request.");
  if (manualLocked(c.s).locked) return err(409, "manual_locked", "An agent is active or your main account is still delegated. Stop and revoke before trading by hand.");
  const amount = parseUsdc(body.amount);
  const requestId = body.requestId;
  if (amount === null || !(amount > 0) || typeof requestId !== "string" || !UUID_V4.test(requestId)) return err(400, "validation_failed", "Enter a USDC amount.");
  if (body.feeMicro !== micro(WITHDRAW_FEE_USDC)) return err(400, "validation_failed", "The Phoenix fee changed. Refresh the amount.");
  const id = "manual_" + requestId;
  if (c.s.operations[id] || openOperation(c.s, "manual_", c.now)) return err(409, "operation_pending", "A previous transaction needs reconciliation.");
  const q = await c.quotes(symbolsOf(c.s.account));
  if (amount > withdrawable(c.s.account, q) + 1e-6) return err(400, "validation_failed", "Withdrawable USDC changed. Refresh the amount.");
  const amountMicro = micro(amount);
  const tx = manualTx(c.s.owner, id, "withdraw " + dec(amount, 6) + " USDC");
  const op = newOperation(c.s, id, "manual_withdraw", { amountMicro, feeMicro: body.feeMicro, txId: "manual-1" }, tx.messageBase64, c.now);
  op.result = { operationId: id, kind: "manual_withdraw", owner: c.s.owner, amountMicro, feeMicro: String(body.feeMicro), expiresAt: iso(op.expiresAt), walletAssertions: false, transactions: [{ id: "manual-1", base64: tx.wireBase64 }] };
  return ok(op.result);
}

// ------------------------------------------------------------------ orders: validate, preview, prepare

export interface Draft {
  action: "order" | "close" | "cancel" | "cancelTrigger";
  symbol: Symbol;
  side: "buy" | "sell";
  type: "market" | "limit";
  margin: string;
  leverage: number;
  limitPrice: string | null;
  stopLoss: string | null;
  takeProfit: string | null;
  slippageBps: number;
  id: string | null;
  postOnly: boolean;
}
const DRAFT_KEYS = ["action", "symbol", "side", "type", "margin", "leverage", "limitPrice", "stopLoss", "takeProfit", "slippageBps", "id", "postOnly"];

export function readDraft(raw: unknown): Draft | string {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "Invalid order.";
  const d = raw as Record<string, unknown>;
  for (const k of Object.keys(d)) if (!DRAFT_KEYS.includes(k)) return "Unknown order field " + k + ".";
  if (!["order", "close", "cancel", "cancelTrigger"].includes(String(d.action))) return "Unknown order action.";
  if (!isSymbol(d.symbol)) return "Choose SOL, BTC, ETH or HYPE.";
  if (d.side !== "buy" && d.side !== "sell") return "Choose buy or sell.";
  if (d.type !== "market" && d.type !== "limit") return "Choose market or limit.";
  if (typeof d.margin !== "string") return "Enter a margin.";
  if (typeof d.leverage !== "number" || !Number.isInteger(d.leverage) || d.leverage < 1 || d.leverage > 1000) return "Leverage must be a whole number.";
  if (typeof d.slippageBps !== "number" || !Number.isInteger(d.slippageBps) || d.slippageBps < 10 || d.slippageBps > 300) return "Slippage must be between 0.1 % and 3 %.";
  if (typeof d.postOnly !== "boolean" || (d.postOnly && d.type !== "limit")) return "Post-only needs a limit order.";
  for (const k of ["limitPrice", "stopLoss", "takeProfit"]) if (d[k] !== null && typeof d[k] !== "string") return "Invalid price.";
  if ((d.type === "limit") !== (typeof d.limitPrice === "string" && d.limitPrice !== "") && d.action === "order") return "A limit order needs a limit price.";
  if ((d.action === "cancel" || d.action === "cancelTrigger") ? typeof d.id !== "string" || !/^\d{1,20}$/.test(d.id) : d.id !== null) return "Invalid order id.";
  if (d.action === "order") {
    const m = parseUsdc(d.margin);
    if (m === null || !(m > 0)) return "Enter a margin above zero.";
  }
  return d as unknown as Draft;
}

interface Ticket {
  action: Draft["action"];
  symbol: Symbol;
  side: "buy" | "sell";
  type: "market" | "limit";
  size: string;
  price: string;
  stopLoss: string | null;
  takeProfit: string | null;
  slippageBps: number;
  id: string | null;
  postOnly: boolean;
}

function proofOf(owner: string, draft: unknown, ticket: unknown, trigger: unknown, expires: number) {
  return createHmac("sha256", PROOF_KEY).update(JSON.stringify({ owner, draft, ticket, trigger, expires })).digest("hex");
}

const clone = (a: Account): Account => structuredClone(a);

/** Estimate an order on a copy of the account (or a margin-only budget account): fill, fee, liquidation. */
function estimateOrder(base: Account, q: Quotes, d: Draft, now: number): { ticket: Ticket; fillPrice: number; notional: number; fee: number; margin: number; liq: number | null; mark: number; feeRateBps: number } | string {
  const quote = q[d.symbol];
  if (!quote) return "Phoenix prices are stale. Refresh the quote.";
  const margin = parseUsdc(d.margin)!;
  if (d.leverage > quote.maxLeverage) return "Leverage exceeds this market tier.";
  const limit = d.type === "limit" ? parsePrice(d.limitPrice) : null;
  if (d.type === "limit" && (limit === null || Number.isNaN(limit))) return "Enter a valid limit price.";
  if (limit !== null && Math.abs(limit! - quote.mark) / quote.mark > 0.1) return "Limit price must be within 10% of the mark.";
  const ref = limit ?? quote.mark;
  const size = floorTo((margin * d.leverage) / ref, quote.lotDecimals);
  if (!(size > 0)) return "The order is smaller than one lot.";
  const slip = d.slippageBps / 10_000;
  let fillPrice = ref;
  if (d.type === "market") {
    const worst = d.side === "buy" ? quote.mark * (1 + slip) : quote.mark * (1 - slip);
    const book = d.side === "buy" ? quote.asks : quote.bids;
    if (book && book.length) {
      const w = walk(book, size, worst, d.side);
      if (!w || w.filled + 1e-12 < size) return "Insufficient depth inside your slippage limit.";
      fillPrice = w.price;
    }
  }
  const notional = size * fillPrice;
  const fee = (notional * quote.takerBps) / 10_000;
  const tp = parsePrice(d.takeProfit);
  const sl = parsePrice(d.stopLoss);
  if (Number.isNaN(tp) || Number.isNaN(sl)) return "Trigger price must be a positive price.";
  const long = d.side === "buy";
  if ((tp !== null && (long ? tp <= fillPrice : tp >= fillPrice)) || (sl !== null && (long ? sl >= fillPrice : sl <= fillPrice))) return "Trigger price is on the wrong side of entry.";
  const sim = clone(base);
  sim.registered = true;
  let liq: number | null = null;
  try {
    placeOrder(sim, { ...q, [d.symbol]: { ...quote, bids: undefined, asks: undefined, mark: fillPrice } }, { symbol: d.symbol, side: d.side, type: "market", size, leverage: d.leverage, source: "manual" }, now);
    liq = liquidationPrice(sim, d.symbol, { ...q, [d.symbol]: quote });
  } catch (e) {
    if (e instanceof ExchangeError && e.code === "insufficient_margin") return "Available margin must cover the order and fees.";
    if (e instanceof ExchangeError) return e.message;
    return "This order cannot be estimated right now.";
  }
  if (sl !== null && liq !== null && (long ? sl <= liq : sl >= liq)) return "The stop must be before liquidation.";
  const worst = d.type === "market" ? (long ? quote.mark * (1 + slip) : quote.mark * (1 - slip)) : limit!;
  const ticket: Ticket = { action: "order", symbol: d.symbol, side: d.side, type: d.type, size: dec(size, quote.lotDecimals), price: fmtPrice(worst), stopLoss: d.stopLoss, takeProfit: d.takeProfit, slippageBps: d.slippageBps, id: null, postOnly: d.postOnly };
  return { ticket, fillPrice, notional, fee, margin, liq, mark: quote.mark, feeRateBps: quote.takerBps };
}

export async function validateOrder(c: Ctx, body: unknown): Promise<Reply> {
  const gate = needSession(c);
  if (gate) return gate;
  const d = readDraft(body);
  if (typeof d === "string") return err(400, "validation_failed", d);
  const lock = manualLocked(c.s);
  if (lock.locked) return err(409, "manual_locked", "An agent is active or your main account is still delegated. Stop and revoke before trading by hand.");
  if (!c.s.account.registered) return err(409, "trader_not_activated", "Open your Phoenix account first.");
  const q = await c.quotes([d.symbol, ...symbolsOf(c.s.account)], [d.symbol]);
  const a = c.s.account;
  const expires = c.now + OP_TTL_MS;
  let body2: Record<string, unknown>;
  if (d.action === "order") {
    const e = estimateOrder(a, q, d, c.now);
    if (typeof e === "string") return err(400, "validation_failed", e);
    const free = valuation(a, q).available;
    if (e.margin + e.fee > free + 1e-6) return err(400, "validation_failed", "Available margin must cover the order and fees.");
    body2 = { ticket: e.ticket, fillPrice: fmtPrice(e.fillPrice), notionalMicro: micro(e.notional), feeMicro: micro(e.fee), feeRateBps: e.feeRateBps, marginMicro: micro(e.margin), markPrice: fmtPrice(e.mark), liquidationPrice: e.liq === null ? null : fmtPrice(e.liq), trigger: null };
  } else if (d.action === "close") {
    const p = position(a, d.symbol);
    const quote = q[d.symbol];
    if (!p) return err(400, "validation_failed", "This position is already closed.");
    if (!quote) return err(503, "venue_unavailable", "Phoenix prices are stale. Refresh the quote.");
    const side = p.size > 0 ? "sell" : "buy";
    const slip = d.slippageBps / 10_000;
    const size = Math.abs(p.size);
    const book = side === "buy" ? quote.asks : quote.bids;
    const worst = side === "buy" ? quote.mark * (1 + slip) : quote.mark * (1 - slip);
    const w = book && book.length ? walk(book, size, worst, side) : { price: quote.mark, filled: size };
    const fill = w?.price ?? quote.mark;
    const ticket: Ticket = { action: "close", symbol: d.symbol, side, type: d.type, size: dec(size, quote.lotDecimals), price: fmtPrice(worst), stopLoss: null, takeProfit: null, slippageBps: d.slippageBps, id: null, postOnly: false };
    body2 = { ticket, fillPrice: fmtPrice(fill), notionalMicro: micro(size * fill), feeMicro: micro((size * fill * quote.takerBps) / 10_000), feeRateBps: quote.takerBps, marginMicro: "0", markPrice: fmtPrice(quote.mark), liquidationPrice: null, trigger: null };
  } else if (d.action === "cancel") {
    const o = a.orders.find((x) => x.id === d.id && x.symbol === d.symbol);
    if (!o) return err(400, "validation_failed", "This open order no longer exists.");
    const ticket: Ticket = { action: "cancel", symbol: o.symbol, side: o.side, type: "limit", size: dec(o.size - o.filled, 8), price: fmtPrice(o.price), stopLoss: null, takeProfit: null, slippageBps: d.slippageBps, id: o.id, postOnly: false };
    body2 = { ticket, fillPrice: null, notionalMicro: null, feeMicro: "0", marginMicro: "0", liquidationPrice: null, trigger: null };
  } else {
    const g = groups(a).find((x) => x.id === d.id && x.symbol === d.symbol);
    if (!g) return err(400, "validation_failed", "This trigger group no longer exists.");
    const trigger = { id: g.id, symbol: g.symbol, above: g.above === null ? null : fmtPrice(g.above), below: g.below === null ? null : fmtPrice(g.below) };
    const ticket: Ticket = { action: "cancelTrigger", symbol: g.symbol, side: "buy", type: "limit", size: "0", price: "1", stopLoss: null, takeProfit: null, slippageBps: d.slippageBps, id: g.id, postOnly: false };
    body2 = { ticket, fillPrice: null, notionalMicro: null, feeMicro: "0", marginMicro: "0", liquidationPrice: null, trigger };
  }
  const proof = proofOf(c.s.owner, d, body2.ticket, body2.trigger, expires);
  return ok({ ...body2, expires, proof, enabled: true, walletAssertions: false });
}

export async function orderPreview(c: Ctx, body: Record<string, unknown>, owner: string | null): Promise<Reply> {
  if (owner !== null) {
    const gate = needSession(c, owner);
    if (gate) return gate;
  }
  if (!isSymbol(body.symbol)) return err(400, "validation_failed", "Choose SOL, BTC, ETH or HYPE.");
  const validForMs = 3000;
  if (Object.keys(body).length === 1) return ok({ asOf: c.now, validForMs });
  const d = readDraft(body);
  if (typeof d === "string") return err(400, "validation_failed", d);
  if (d.action !== "order") return err(400, "validation_failed", "Preview takes an order.");
  const q = await c.quotes([d.symbol, ...symbolsOf(c.s.account)], [d.symbol]);
  const scope = owner !== null && c.s.account.registered ? "account" : "budget";
  const sides = (["buy", "sell"] as const).map((side) => {
    const base = scope === "account" ? c.s.account : (() => {
      const b = newAccount(c.now);
      b.registered = true;
      // Margin-only scope: the margin plus the fee, as the plane's "budget" preview.
      const m = parseUsdc(d.margin) ?? 0;
      b.collateral = m + (m * d.leverage * 30) / 10_000 + 1;
      return b;
    })();
    const e = estimateOrder(base, q, { ...d, side, stopLoss: null, takeProfit: null }, c.now);
    if (typeof e === "string") return { scope, error: e };
    return { scope, estimate: { ticket: e.ticket, fillPrice: fmtPrice(e.fillPrice), notionalMicro: micro(e.notional), feeMicro: micro(e.fee), marginMicro: micro(e.margin), markPrice: fmtPrice(e.mark), feeRateBps: e.feeRateBps, liquidationPrice: e.liq === null ? null : fmtPrice(e.liq) } };
  });
  return ok({ asOf: c.now, validForMs, sides });
}

export async function prepareOrder(c: Ctx, path: string, body: Record<string, unknown>): Promise<Reply> {
  const gate = needSession(c);
  if (gate) return gate;
  const d = readDraft(body.draft);
  if (typeof d === "string") return err(400, "validation_failed", d);
  const want = d.action === "order" ? "manual/orders/prepare" : d.action === "close" ? "manual/positions/" + d.symbol + "/close/prepare" : "manual/" + (d.action === "cancel" ? "orders" : "triggers") + "/" + d.id + "/cancel/prepare";
  if (path !== want) return err(400, "validation_failed", "The order does not match this action.");
  if (manualLocked(c.s).locked) return err(409, "manual_locked", "An agent is active or your main account is still delegated. Stop and revoke before trading by hand.");
  const requestId = body.requestId;
  if (typeof requestId !== "string" || !UUID_V4.test(requestId)) return err(400, "validation_failed", "Invalid request id.");
  const id = "manual_" + requestId;
  if (c.s.operations[id]) return err(409, "operation_pending", "This order was already prepared. Review it again.");
  if (openOperation(c.s, "manual_", c.now)) return err(409, "operation_pending", "Another transaction is waiting for your signature.");
  const expires = Number(body.expires);
  if (!Number.isFinite(expires) || c.now > expires || typeof body.proof !== "string" || body.proof !== proofOf(c.s.owner, d, body.ticket, body.trigger ?? null, expires)) {
    return err(400, "validation_failed", "This review has changed or expired. Review a fresh quote.");
  }
  const ticket = body.ticket as Ticket;
  const kind = d.action === "order" ? "manual_order" : d.action === "close" ? "manual_close" : "manual_cancel";
  const tx = manualTx(c.s.owner, id, d.action + " " + ticket.side + " " + ticket.size + " " + d.symbol);
  const op = newOperation(c.s, id, kind, { draft: d, ticket, trigger: body.trigger ?? null, txId: "manual-1" }, tx.messageBase64, c.now);
  const prepared = { operationId: id, kind, expiresAt: iso(op.expiresAt), slot: String(Math.floor(c.now / 400)), ticket, trigger: body.trigger ?? null, transactions: [{ id: "manual-1", base64: tx.wireBase64 }], bindOrder: true, createConditions: !!(d.takeProfit || d.stopLoss), walletAssertions: false };
  op.result = prepared;
  return ok(prepared);
}

/** The demo "independent check": the wire is exactly a transaction this session prepared, unsigned and unexpired. */
export function demoCheck(s: DemoState, body: Record<string, unknown>, now: number): boolean {
  if (body.owner !== s.owner || typeof body.wire !== "string") return false;
  const message = messageOfWire(body.wire);
  if (!message) return false;
  const b64 = Buffer.from(message).toString("base64");
  return Object.values(s.operations).some((op) => {
    settleExpiry(op, now);
    return op.status === "prepared" && op.messageBase64 === b64;
  });
}

// ------------------------------------------------------------------ submit (executes on the demo account)

export async function submit(c: Ctx, body: Record<string, unknown>): Promise<Reply> {
  const gate = needSession(c);
  if (gate) return gate;
  const id = body.operationId;
  if (typeof id !== "string") return err(400, "validation_failed", "Invalid operation.");
  const op = c.s.operations[id];
  if (!op || !op.kind.startsWith("manual_")) return err(404, "not_found", "Operation not found.");
  settleExpiry(op, c.now);
  if (op.status === "expired") return err(410, "expired", "This signing request expired. Nothing was sent.");
  if (op.status !== "prepared") return err(409, "operation_pending", "A different version is already bound to this operation.");
  const bad = checkSigned(c.s, op, body.wire);
  if (bad) return err(400, "validation_failed", bad);
  // Claimed before the first await: a second submit of this operation finds it no longer "prepared".
  op.status = "submitting";
  await execute(c, op);
  return ok({ signature: base58(demoSignatureOf(Buffer.from(op.messageBase64, "base64"))) });
}

async function execute(c: Ctx, op: DemoOperation) {
  const a = c.s.account;
  const sig = "demo";
  try {
    if (op.kind === "manual_deposit") {
      const amount = Number(op.payload.amountMicro) / 1e6;
      if (amount > topUpAvailable(c.s) + 1e-9) throw new ExchangeError("insufficient_funds", "Up to " + dec(topUpAvailable(c.s), 2) + " virtual USDC per deposit.");
      // The wallet's USDC first; the rest is new virtual USDC from the demo faucet.
      c.s.walletUsdc -= Math.min(amount, Math.max(0, c.s.walletUsdc));
      deposit(a, amount, c.now, sig);
    } else if (op.kind === "manual_withdraw") {
      const amount = Number(op.payload.amountMicro) / 1e6;
      const q = await c.quotes(symbolsOf(a));
      withdraw(a, q, amount, c.now, sig);
      c.s.walletUsdc += amount - WITHDRAW_FEE_USDC;
    } else {
      const d = op.payload.draft as Draft;
      const t = op.payload.ticket as Ticket;
      if (manualLocked(c.s).locked) throw new ExchangeError("manual_locked", "An agent is active. Stop it before trading by hand.");
      const q = await c.quotes([d.symbol, ...symbolsOf(a)], [d.symbol]);
      if (d.action === "order") {
        placeOrder(a, q, {
          symbol: d.symbol, side: d.side, type: d.type, size: Number(t.size), leverage: d.leverage, limitPrice: d.type === "limit" ? Number(t.price) : null, slippageBps: d.slippageBps,
          postOnly: d.postOnly, takeProfit: parsePrice(d.takeProfit), stopLoss: parsePrice(d.stopLoss), source: "manual",
        }, c.now);
      } else if (d.action === "close") {
        closePosition(a, q, d.symbol, c.now, "manual", "close", d.slippageBps);
      } else if (d.action === "cancel") {
        cancelOrder(a, d.id!, c.now);
      } else {
        const g = groups(a).find((x) => x.id === d.id && x.symbol === d.symbol);
        if (!g) throw new ExchangeError("not_found", "The triggers changed. Review them again.");
        a.triggers = a.triggers.filter((x) => x.symbol !== d.symbol);
      }
    }
    op.status = "confirmed";
  } catch (e) {
    op.status = "failed";
    op.error = e instanceof ExchangeError ? e.message : "The demo exchange refused this transaction.";
  }
  op.signature = null;
}

export function pending(c: Ctx): Reply {
  const gate = needSession(c);
  if (gate) return gate;
  return ok(openOperation(c.s, "manual_", c.now)?.id ?? null);
}

export function conditionals(c: Ctx): Reply {
  const gate = needSession(c);
  if (gate) return gate;
  return ok(groups(c.s.account).map((g) => ({ id: g.id, symbol: g.symbol, above: g.above === null ? null : fmtPrice(g.above), below: g.below === null ? null : fmtPrice(g.below) })));
}
