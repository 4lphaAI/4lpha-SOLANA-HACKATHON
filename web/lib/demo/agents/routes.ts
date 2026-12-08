// Demo answers for the agent surface (src/http/app.ts agent reads, owner-ops.ts, phoenix-session.ts), in the plane's
// shapes, so web/lib/agent/* and the strategy screens run unchanged on virtual agents. Validation and the strategy
// catalog stay the live plane's (lib/demo/upstream.ts); prepare, confirm and every owner action act on the demo session.
import { randomBytes, randomUUID } from "node:crypto";
import { cancelOrder, closePosition, deposit, isSymbol, liquidationPrice, newAccount, swapSpot, valuation, withdraw, withdrawable, type Account, type Quotes } from "../exchange";
import { dec, iso, micro, microPos, price as fmtPrice } from "../format";
import { lastQuotes } from "../loop";
import { base58 } from "../address";
import { err, ok, demoActive, newOperation, settleExpiry, symbolsOf, demoTextSignature, checkSigned, SHARED, type Ctx, type Reply } from "../manual";
import type { DemoOperation, DemoState } from "../store";
import { ownerOpTx, swapTx, demoSignatureOf, messageOfWire } from "../tx";
import { upstream } from "../upstream";
import { activeAgents, agentEquity, MAX_ACTIVE_AGENTS } from "./run";
import { isDemoStrategy, log, type DemoAgent } from "./types";
import { gridInputOf, planGrid } from "./grid";
import { carryStart, carrySwapIn, carrySwapOut, carryView, carryEntryEligible, type CarrySim } from "./carry";
import { dcaStart, dcaView } from "./dca";
import { regimeStart, regimeView, regimeSwapIn, regimeSwapOut } from "./regime";
import { PHOENIX_PROGRAM, COMPUTE_BUDGET_PROGRAM, TOKEN_PROGRAM } from "../../agent/message";
import { PARROT_PROGRAM, SWAP_ASSETS, type SwapMarket } from "../../agent/swap";

const ACTIVITY_PAGE = 50;
const MIN_SOL_LAMPORTS = "5000000";
const DAY = 86_400_000;
const STRATEGY_LABEL: Record<string, string> = { grid: "Grid", "neutral-carry": "Arbitrage", "futures-dca": "Futures DCA", regime: "Smart Switch" };

// ------------------------------------------------------------------ views

/** The agent's own account in the owner-account shape (lib/agent/AgentsTable accountBook), priced at the last snapshot. */
function bookOf(acct: Account, q: Quotes) {
  const v = valuation(acct, q);
  return {
    equityMicro: microPos(v.equity),
    positions: acct.positions.map((p) => {
      const mark = q[p.symbol]?.mark ?? p.entry;
      const liq = liquidationPrice(acct, p.symbol, q);
      return { symbol: p.symbol, side: p.size > 0 ? "long" : "short", size: dec(Math.abs(p.size), 8), entryPrice: fmtPrice(p.entry), markPrice: fmtPrice(mark),
        liquidationPrice: liq === null ? null : fmtPrice(liq), unrealizedPnlMicro: micro(p.size * (mark - p.entry)) };
    }),
    orders: acct.orders.map((o) => ({ orderId: o.id, symbol: o.symbol, side: o.side, price: fmtPrice(o.price), size: dec(o.size - o.filled, 8), filled: dec(o.filled, 8), reduceOnly: o.reduceOnly })),
    triggers: acct.triggers.map((t) => ({ symbol: t.symbol, triggerId: t.id, kind: t.kind, triggerPrice: fmtPrice(t.price), size: null })),
  };
}

/** True while the agent still has an account to give back: Withdraw or Revoke is left to do. */
export function agentOpen(a: DemoAgent): boolean {
  return a.state !== "preparing" && !a.revoked;
}

export function agentViewData(s: DemoState, a: DemoAgent, now: number, q: Quotes = lastQuotes()) {
  const n = a.normalized;
  const started = a.startedAt !== null;
  const equity = !started ? null : a.equityUsdc ?? a.amountUsdc;
  const book = bookOf(a.account, q);
  return {
    agentId: a.agentId, owner: s.owner, account: { portfolioIndex: 0, subaccountIndex: 0 }, agentKey: a.agentKey, state: a.state, heldReason: a.heldReason,
    strategyId: a.strategyId, market: a.market, preset: a.preset, params: (n.params as Record<string, unknown>) ?? {},
    ...(a.strategyId === "futures-dca" ? { side: n.side } : {}),
    ...(a.strategyId === "grid" ? { range: n.range ?? null, stops: n.stops ?? null } : {}),
    startedAt: a.startedAt === null ? null : iso(a.startedAt), stoppedAt: a.stoppedAt === null ? null : iso(a.stoppedAt), depositedMicro: micro(a.amountUsdc),
    equityMicro: equity === null ? null : micro(equity), pnlMicro: equity === null ? null : micro(equity - a.amountUsdc),
    valuationAt: a.valuationAt === null ? null : iso(a.valuationAt), finalEquity: a.finalEquity,
    fundingEarnedMicro: null, feesPaidMicro: null, bufferMicro: null, marginHealth: null, positions: book.positions, collateral: [],
    // Demo Mode only: the agent's own account (its table row reads it instead of the main account), and whether
    // Withdraw or Revoke is still open for it (each demo agent has its own account, so not only the newest one).
    demoBook: book, demoOpen: agentOpen(a),
    swap: a.strategyId === "neutral-carry" ? carryView(a.sim.carry as CarrySim | undefined) : a.strategyId === "regime" ? carryView(a.sim.carry as CarrySim | undefined) : null,
    dca: a.strategyId === "futures-dca" ? dcaView(a, now) : null,
    regime: a.strategyId === "regime" ? regimeView(a, now) : null,
    asOf: iso(now),
  };
}

const MISSING = { missing: { fundingEarnedMicro: "Demo Mode follows the live plane: not reported per agent.", feesPaidMicro: "Not reported per agent.", bufferMicro: "Not reported per agent.", marginHealth: "Not reported per agent." } };

export async function ownerAgents(s: DemoState, owner: string): Promise<Reply> {
  if (owner !== s.owner) return ok([]);
  const now = Date.now();
  const list = s.agents
    .filter((a) => a.state !== "stopped" || (a.stoppedAt ?? now) > now - 30 * DAY)
    .sort((x, y) => y.createdAt - x.createdAt)
    .map((a) => agentViewData(s, a, now));
  return ok(list, list.length ? MISSING : undefined);
}

export async function agentView(s: DemoState, a: DemoAgent): Promise<Reply> {
  return ok(agentViewData(s, a, Date.now()), MISSING);
}

export function agentRead(c: Ctx, id: string): Reply {
  const a = c.s.agents.find((x) => x.agentId === id);
  if (!a) return demoActive();
  return ok(agentViewData(c.s, a, c.now), MISSING);
}

export function activity(a: DemoAgent, cursor: string | null): Reply {
  const items = [...a.activity].reverse();
  const start = cursor && /^\d{1,18}$/.test(cursor) ? Number(cursor) : 0;
  const page = items.slice(start, start + ACTIVITY_PAGE);
  return ok({ items: page, nextCursor: start + ACTIVITY_PAGE < items.length ? String(start + ACTIVITY_PAGE) : null });
}

export function activityRead(c: Ctx, id: string, cursor: string | null): Reply {
  const a = c.s.agents.find((x) => x.agentId === id);
  if (!a) return demoActive();
  return activity(a, cursor);
}

export function balances(c: Ctx, owner: string): Reply {
  if (owner !== c.s.owner) return demoActive();
  return ok({ owner, usdcMicro: microPos(c.s.walletUsdc), solLamports: String(Math.round(c.s.walletSol * 1e9)), minSolLamportsToStart: MIN_SOL_LAMPORTS, asOf: iso(c.now) });
}

// ------------------------------------------------------------------ Phoenix session (Arbitrage, Smart Switch)

const phoenixNonces = SHARED.phoenixNonces;

export function phoenixSession(c: Ctx): Reply {
  if (!c.s.signedIn) return err(401, "unauthorized", "Sign in with your wallet first.");
  return ok(c.s.phoenixSession ? { status: "active", refreshExpiresAt: iso(c.now + 7 * DAY) } : { status: "none" });
}

export function phoenixNonce(c: Ctx): Reply {
  if (!c.s.signedIn) return err(401, "unauthorized", "Sign in with your wallet first.");
  const expiresAt = c.now + 10 * 60_000;
  const message = ["phoenix-wallet-login-v1", "wallet:" + c.s.owner, "nonce:" + randomBytes(16).toString("hex"), "expires_at:" + iso(expiresAt)].join("\n");
  phoenixNonces.set(c.s.sid, { message, expiresAt });
  return ok({ message, expiresAt: iso(expiresAt) });
}

export function phoenixVerify(c: Ctx, body: Record<string, unknown>): Reply {
  if (!c.s.signedIn) return err(401, "unauthorized", "Sign in with your wallet first.");
  const n = phoenixNonces.get(c.s.sid);
  if (!n || c.now > n.expiresAt) return err(410, "expired", "The Phoenix sign-in expired. Sign in again.");
  if (body.signature !== demoTextSignature(n.message)) return err(401, "unauthorized", "The Phoenix sign-in signature did not match.");
  phoenixNonces.delete(c.s.sid);
  c.s.phoenixSession = true;
  return ok({ status: "active" });
}

// ------------------------------------------------------------------ validate (live plane), prepare, confirm

/** The plane's permission lines, said for a demo agent (its own account; manual trading stays open beside it). */
export function demoPermissions(list: unknown): unknown {
  if (!Array.isArray(list)) return list;
  return list.map((p) => {
    if (!p || typeof p !== "object" || typeof (p as { text?: unknown }).text !== "string") return p;
    const text = (p as { text: string }).text;
    if (/^Do not trade by hand/i.test(text)) return { ...p, text: "Demo Mode: this agent has its own account, so you can run several agents and keep trading by hand." };
    return { ...p, text: text.replace(/from your main Phoenix account/g, "from this agent's own demo account") };
  });
}

export async function validate(_c: Ctx, raw: string): Promise<Reply> {
  const u = await upstream("POST", "drafts/validate", raw);
  try {
    const j = JSON.parse(u.body) as { data?: unknown; error?: { code: string; message: string }; meta?: Record<string, unknown> };
    if (j.data && typeof j.data === "object" && "permissions" in j.data) {
      j.data = { ...(j.data as Record<string, unknown>), permissions: demoPermissions((j.data as { permissions: unknown }).permissions) };
    }
    return { status: u.status, ...(j.error ? { error: j.error } : { data: j.data }), ...(j.meta ? { meta: j.meta } : {}) };
  } catch {
    return err(502, "unavailable", "The 4lpha service returned an unreadable answer.");
  }
}

function openOwnerOp(s: DemoState, now: number): DemoOperation | null {
  for (const op of Object.values(s.operations)) {
    settleExpiry(op, now);
    if (op.status === "prepared" && op.id.startsWith("op_")) return op;
  }
  return null;
}

/** A new agent account: registered, empty (funded when the start is signed). */
function agentAccount(now: number): Account {
  const a = newAccount(now);
  a.registered = true;
  return a;
}

/** An account with nothing left in it but USDC. */
function flat(a: Account): boolean {
  return !a.positions.length && !a.orders.length && !a.triggers.length && !Object.values(a.spot).some((x) => (x ?? 0) > 1e-12);
}

function sameJson(a: unknown, b: unknown): boolean {
  const norm = (x: unknown): unknown => (Array.isArray(x) ? x.map(norm) : x && typeof x === "object" ? Object.fromEntries(Object.keys(x as object).sort().map((k) => [k, norm((x as Record<string, unknown>)[k])])) : x);
  return JSON.stringify(norm(a)) === JSON.stringify(norm(b));
}

function deploySummary(strategy: string, depositMicro: string, fromMainMicro: string, agentKey: string, extra: string[]): string[] {
  const fromMain = Number(fromMainMicro) / 1e6;
  const fromWallet = Number(depositMicro) / 1e6;
  return [
    "Funds this " + (STRATEGY_LABEL[strategy] ?? strategy) + " agent's own demo account with " +
      [fromMain > 0 ? dec(fromMain, 6) + " USDC from your main Phoenix account" : "", fromWallet > 0 ? dec(fromWallet, 6) + " USDC from your wallet" : ""].filter(Boolean).join(" and ") + ".",
    "Lets 4lpha's agent key " + agentKey.slice(0, 4) + "..." + agentKey.slice(-4) + " trade in that account only. It cannot withdraw.",
    "Demo Mode: each agent has its own account, so you can run several and keep trading by hand.",
    ...extra,
  ];
}

export async function prepareDeploy(c: Ctx, body: Record<string, unknown>): Promise<Reply> {
  if (!c.s.signedIn) return err(401, "unauthorized", "Sign in with your wallet first.");
  const strategyId = body.strategyId;
  if (!isDemoStrategy(strategyId) || !isSymbol(body.market)) return err(400, "validation_failed", "Unknown strategy or market.");
  if (openOwnerOp(c.s, c.now)) return err(409, "operation_pending", "Another transaction is waiting for your signature.");
  if (activeAgents(c.s).length >= MAX_ACTIVE_AGENTS) return err(409, "agent_exists", "Demo Mode runs up to " + MAX_ACTIVE_AGENTS + " agents at once. Stop one before you start another.");
  if (!c.s.account.registered) return err(409, "trader_not_activated", "Open your Phoenix account first.");
  // The live plane validates the draft again; the prepared draft must be exactly what it returns.
  const v = await validate(c, JSON.stringify(stripNormalized(body)));
  const vd = v.data as { ok?: boolean; normalized?: Record<string, unknown>; permissions?: unknown[]; estimate?: Record<string, unknown>; errors?: unknown[] } | undefined;
  if (v.error) return v;
  if (!vd?.ok || !vd.normalized) return err(400, "validation_failed", "The draft changed. Review it again.", { errors: vd?.errors ?? [] });
  if (!samePlan(vd.normalized, body)) return err(400, "validation_failed", "The draft changed. Review it again.", { errors: [{ field: "draft", rule: "changed", message: "The draft changed. Review it again." }] });
  if (strategyId === "neutral-carry" && vd.estimate?.fundingRuleNow !== "enter") {
    return err(409, "entry_not_eligible", "Funding does not meet the entry rule now (7-day average above 5 % a year). Nothing was started.");
  }
  if ((strategyId === "neutral-carry" || strategyId === "regime") && !c.s.phoenixSession) return err(409, "phoenix_session_missing", "Sign in to Phoenix first.");
  // Free USDC in the main account first (as live counts the USDC already there), the rest from the wallet.
  const amount = Number(body.amountMicro) / 1e6;
  // With open positions or orders the main account's free USDC moves with the price until the start is signed: keep 5 %
  // of it back, so the start does not fail on a small move (it is checked again when it runs).
  const main = c.s.account;
  const free = withdrawable(main, await c.quotes(symbolsOf(main)));
  const mainFree = Math.floor((main.positions.length || main.orders.length ? free * 0.95 : free) * 1e6) / 1e6;
  const fromMainUsdc = Math.min(amount, mainFree);
  const depositUsdc = Math.max(0, Math.round((amount - fromMainUsdc) * 1e6) / 1e6);
  if (depositUsdc > c.s.walletUsdc + 1e-9) {
    const have = (mainFree + c.s.walletUsdc).toFixed(2);
    return err(400, "validation_failed", "Your demo wallet and main account do not hold enough free USDC for this start.", { errors: [{ field: "amountMicro", rule: "wallet_usdc", message: "You have " + have + " free USDC (wallet plus main account)." }] });
  }
  const agentId = "ag_" + randomUUID();
  const agentKey = base58(randomBytes(32));
  const operationId = "op_" + randomUUID();
  const swapsEnabled = strategyId === "neutral-carry";
  const depositMicro = micro(depositUsdc);
  const tx = await ownerOpTx({ kind: "deploy", owner: c.s.owner, agentKey, depositMicro: BigInt(depositMicro), swapsEnabled });
  const agent: DemoAgent = {
    agentId, agentKey, strategyId, market: body.market, preset: typeof body.preset === "string" ? body.preset : strategyId === "futures-dca" ? String(body.shape ?? "") : null,
    normalized: body, state: "preparing", heldReason: null, createdAt: c.now, startedAt: null, stoppedAt: null, amountUsdc: amount, account: agentAccount(c.now),
    equityUsdc: null, valuationAt: null, finalEquity: false, activity: [], withdrawn: false, revoked: false, sim: {}, request: "none",
  };
  c.s.agents.push(agent);
  // Bounded history: every agent that is not stopped or still holds its account, plus the newest 50 stopped ones.
  const stopped = c.s.agents.filter((x) => x.state === "stopped" && !agentOpen(x)).sort((x, y) => y.createdAt - x.createdAt);
  const drop = new Set(stopped.slice(50).map((x) => x.agentId));
  if (drop.size) c.s.agents = c.s.agents.filter((x) => !drop.has(x.agentId));
  const extra: string[] = [];
  const est = vd.estimate ?? {};
  if (strategyId === "grid" && typeof est.qtyPerOrder === "string") extra.push("Places " + est.buyOrders + " buys and " + est.sellOrders + " sells of " + est.qtyPerOrder + " " + body.market + "; worst loss at the stops about " + dec(Number(est.worstLossAtStopMicro ?? 0) / 1e6, 2) + " USDC.");
  if (strategyId === "futures-dca") extra.push("Opens a " + String(body.side) + " round with a take profit and a stop loss on every round.");
  const fromMainMicro = micro(fromMainUsdc);
  const op = newOperation(c.s, operationId, "deploy", { txId: "start-1", agentId, depositMicro, fromMainMicro, swapsEnabled }, tx.messageBase64, c.now);
  const prepared = {
    operationId, kind: "deploy", agentId, account: { portfolioIndex: 0, subaccountIndex: 0 }, agentKey, permissions: vd.permissions ?? [],
    transactions: [{ id: "start-1", base64: tx.wireBase64, summary: deploySummary(strategyId, depositMicro, fromMainMicro, agentKey, extra) }],
    expected: { depositMicro, positionAuthority: agentKey, swapsEnabled, programs: [...new Set(tx.template.map((t) => t.programId))], instructions: { "start-1": tx.template }, feePayer: c.s.owner, signers: [c.s.owner], messageBase64: tx.messageBase64 },
    expiresAt: iso(op.expiresAt),
  };
  op.result = prepared;
  return ok(prepared);
}

/**
 * The normalized draft mapped back to the input drafts/validate takes, pinning the same plan: a Grid as its exact range
 * and stops (never preset and range together, which the plane refuses), a Futures DCA with a named shape as the shape
 * and leverage only (custom keeps its fields), Arbitrage and Smart Switch as they are (the plane accepts their
 * normalized form, checked against the plane on 2026-12-08).
 */
export function inputOf(n: Record<string, unknown>): Record<string, unknown> {
  if (n.strategyId === "grid") {
    const params = (n.params as Record<string, unknown> | undefined) ?? {};
    return { strategyId: "grid", market: n.market, range: n.range, stops: n.stops, params: { leverage: params.leverage ?? 1 }, amountMicro: n.amountMicro };
  }
  if (n.strategyId === "futures-dca" && n.shape !== "custom") {
    const params = (n.params as Record<string, unknown> | undefined) ?? {};
    return { strategyId: "futures-dca", market: n.market, side: n.side, shape: n.shape, params: { leverage: params.leverage }, amountMicro: n.amountMicro };
  }
  return { ...n };
}

/** The plan the agent runs: normalized fields compared without the Grid's preset label (the input carries the range). */
function samePlan(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const strip = (x: Record<string, unknown>) => (x.strategyId === "grid" ? { ...x, preset: null } : x);
  return sameJson(strip(a), strip(b));
}

function stripNormalized(n: Record<string, unknown>): Record<string, unknown> {
  return inputOf(n);
}

export async function prepareOwnerOp(c: Ctx, agentId: string, action: "withdraw" | "revoke" | "swap"): Promise<Reply> {
  const a = c.s.agents.find((x) => x.agentId === agentId);
  if (!a) return demoActive();
  if (!c.s.signedIn) return err(401, "unauthorized", "Sign in with your wallet first.");
  if (action !== "swap" && !agentOpen(a)) return err(400, "validation_failed", "This agent has already given its account back.", { errors: [{ field: "agent", rule: "not_delegated", message: "Nothing left to withdraw or revoke." }] });
  if (openOwnerOp(c.s, c.now)) return err(409, "operation_pending", "Another transaction is waiting for your signature.");
  const operationId = "op_" + randomUUID();
  if (action === "withdraw") {
    if (a.state !== "stopped") return err(409, "agent_not_stopped", "Stop the agent and wait until it is stopped before you withdraw.");
    if (!flat(a.account)) return err(409, "main_account_not_empty", "This agent's account still holds positions, orders or spot. Revoke moves them to your main account.");
    const q = await c.quotes(symbolsOf(a.account));
    const amount = Math.floor(withdrawable(a.account, q) * 1e6) / 1e6;
    if (!(amount > 0)) return err(400, "validation_failed", "There is nothing to withdraw.", { errors: [{ field: "amountMicro", rule: "nothing_to_withdraw", message: "There is nothing to withdraw." }] });
    const withdrawMicro = micro(amount);
    const tx = await ownerOpTx({ kind: "withdraw", owner: c.s.owner, withdrawMicro: BigInt(withdrawMicro) });
    const op = newOperation(c.s, operationId, "withdraw", { txId: "withdraw-1", agentId, withdrawMicro }, tx.messageBase64, c.now);
    op.result = {
      operationId, kind: "withdraw", agentId, account: { portfolioIndex: 0, subaccountIndex: 0 }, agentKey: a.agentKey, permissions: [],
      transactions: [{ id: "withdraw-1", base64: tx.wireBase64, summary: ["Withdraws " + dec(amount, 6) + " USDC from this agent's demo account to your wallet.", "Returns the trading permission to your wallet."] }],
      expected: { withdrawMicro, positionAuthority: c.s.owner, programs: [...new Set(tx.template.map((t) => t.programId))], instructions: { "withdraw-1": tx.template }, feePayer: c.s.owner, signers: [c.s.owner], messageBase64: tx.messageBase64 },
      expiresAt: iso(op.expiresAt),
    };
    return ok(op.result);
  }
  if (action === "revoke") {
    if (a.revoked) return err(400, "validation_failed", "Your account is already yours: nothing to revoke.", { errors: [{ field: "agent", rule: "not_delegated", message: "Nothing to revoke." }] });
    const tx = await ownerOpTx({ kind: "revoke", owner: c.s.owner });
    const op = newOperation(c.s, operationId, "revoke", { txId: "revoke-1", agentId }, tx.messageBase64, c.now);
    op.result = {
      operationId, kind: "revoke", agentId, account: { portfolioIndex: 0, subaccountIndex: 0 }, agentKey: a.agentKey, permissions: [],
      transactions: [{ id: "revoke-1", base64: tx.wireBase64, summary: ["Returns the trading permission to your wallet. The agent stops; nothing is withdrawn.", "Demo Mode: what this agent's account holds moves to your main Phoenix account, with its positions closed at market."] }],
      expected: { positionAuthority: c.s.owner, programs: [...new Set(tx.template.map((t) => t.programId))], instructions: { "revoke-1": tx.template }, feePayer: c.s.owner, signers: [c.s.owner], messageBase64: tx.messageBase64 },
      expiresAt: iso(op.expiresAt),
    };
    return ok(op.result);
  }
  // Owner-signed swap: the direction comes from the swap phase.
  const carry = a.sim.carry as CarrySim | undefined;
  if (!carry || (a.strategyId !== "neutral-carry" && a.strategyId !== "regime")) return err(400, "validation_failed", "This agent has no swap to sign.", { errors: [{ field: "agent", rule: "no_swap", message: "No swap to sign." }] });
  const kind = carry.phase === "awaiting_swap_in" && a.state === "held" ? "swap_in" : carry.phase === "awaiting_swap_out" && a.state === "stopping" ? "swap_out" : null;
  if (!kind) return err(400, "validation_failed", "There is no swap to sign now.", { errors: [{ field: "agent", rule: "no_swap", message: "No swap to sign now." }] });
  if (!c.s.phoenixSession) return err(409, "phoenix_session_missing", "Sign in to Phoenix first.");
  const q = await c.quotes([a.market], [a.market]);
  const quote = q[a.market];
  if (!quote) return err(409, "market_not_ready", "Phoenix prices are not available right now. Try again in a minute.");
  const asset = SWAP_ASSETS[a.market as SwapMarket];
  let amountIn: bigint;
  let fairOut: bigint;
  if (kind === "swap_in") {
    if (carry.swapInDeadline !== null && c.now > carry.swapInDeadline) return err(409, "swap_in_expired", "The swap was not signed in time.");
    if (!(await carryEntryEligible(a.market))) return err(409, "entry_not_eligible", "Funding does not meet the entry rule now (7-day average above 5 % a year). Nothing was swapped.");
    const base = Math.min(a.amountUsdc, Math.max(0, a.account.collateral));
    const usdcIn = Math.floor((base * (10_000 - carry.bufferBps)) / 10_000 * 1e6);
    amountIn = BigInt(usdcIn);
    fairOut = BigInt(Math.floor((usdcIn / 1e6 / quote.mark) * 10 ** asset.decimals));
  } else {
    const atoms = Math.floor(Math.min(a.account.spot[a.market] ?? 0, carry.remaining) * 10 ** asset.decimals);
    if (atoms <= 0) return err(400, "validation_failed", "There is no spot to swap back.", { errors: [{ field: "agent", rule: "nothing_to_swap", message: "No spot to swap back." }] });
    amountIn = BigInt(atoms);
    fairOut = BigInt(Math.floor((atoms / 10 ** asset.decimals) * quote.mark * 1e6));
  }
  if (amountIn <= 0n || fairOut <= 0n) return err(400, "validation_failed", "The swap amount is too small.", { errors: [{ field: "amountMicro", rule: "quote", message: "The swap amount is too small." }] });
  const minOut = (fairOut * 9_950n) / 10_000n;
  const tx = swapTx(c.s.owner, operationId, a.market as SwapMarket, kind === "swap_in" ? "buy" : "sell", amountIn, minOut);
  const op = newOperation(c.s, operationId, kind, { txId: kind + "-1", agentId, amountIn: amountIn.toString(), minOut: minOut.toString(), fairOut: fairOut.toString() }, tx.messageBase64, c.now);
  const fmtIn = kind === "swap_in" ? dec(Number(amountIn) / 1e6, 6) + " USDC" : dec(Number(amountIn) / 10 ** asset.decimals, asset.decimals) + " " + asset.symbol;
  const fmtOut = kind === "swap_in" ? dec(Number(minOut) / 10 ** asset.decimals, asset.decimals) + " " + asset.symbol : dec(Number(minOut) / 1e6, 6) + " USDC";
  op.result = {
    operationId, kind, agentId, account: { portfolioIndex: 0, subaccountIndex: 0 }, agentKey: a.agentKey, permissions: [],
    transactions: [{ id: kind + "-1", base64: tx.wireBase64, summary: kind === "swap_in"
      ? ["Swaps " + fmtIn + " for at least " + fmtOut + " inside your Phoenix account.", "After it lands, 4lpha's agent opens a short of the same size. Until the short fills, the " + a.market + " is unhedged."]
      : ["Swaps " + fmtIn + " for at least " + fmtOut + " inside your Phoenix account.", "After it lands, 4lpha's agent closes the short. Then you can withdraw."] }],
    expected: {
      programs: [COMPUTE_BUDGET_PROGRAM, PARROT_PROGRAM, PHOENIX_PROGRAM, TOKEN_PROGRAM], instructions: {}, feePayer: c.s.owner, signers: [c.s.owner], messageBase64: tx.messageBase64, lookupTables: {},
      swap: { direction: kind === "swap_in" ? "buy" : "sell", market: a.market, asset: asset.symbol, amountInAtoms: amountIn.toString(), minOutAtoms: minOut.toString(), fairOutAtoms: fairOut.toString() },
    },
    expiresAt: iso(op.expiresAt),
  };
  return ok(op.result);
}

export function operation(c: Ctx, id: string): Reply {
  if (!c.s.signedIn) return err(401, "unauthorized", "Sign in with your wallet first.");
  const op = c.s.operations[id];
  if (!op) return err(404, "not_found", "Operation not found.");
  return ok(opView(op, c.now));
}

function opView(op: DemoOperation, now: number) {
  settleExpiry(op, now);
  return {
    operationId: op.id, kind: op.kind, status: op.status === "prepared" ? "awaiting_signatures" : op.status === "submitting" ? "submitted" : op.status,
    transactions: [{ id: String(op.payload.txId), signature: null, landed: op.status === "confirmed", slot: null, ...(op.error ? { error: op.error } : {}) }],
    hints: [], observed: null, updatedAt: iso(op.status === "prepared" ? op.createdAt : now),
  };
}

export async function confirm(c: Ctx, kind: "deploy" | "withdraw" | "revoke" | "swap", agentId: string | null, body: Record<string, unknown>): Promise<Reply> {
  if (!c.s.signedIn) return err(401, "unauthorized", "Sign in with your wallet first.");
  const id = body.operationId;
  const op = typeof id === "string" ? c.s.operations[id] : undefined;
  if (!op || !op.id.startsWith("op_")) return err(404, "not_found", "Operation not found.");
  const kindOk = kind === "swap" ? op.kind === "swap_in" || op.kind === "swap_out" : op.kind === kind;
  if (!kindOk || (agentId !== null && op.payload.agentId !== agentId)) return err(404, "not_found", "Operation not found.");
  if (!Array.isArray(body.signatures)) return err(400, "validation_failed", "Send the signatures.");
  const a = c.s.agents.find((x) => x.agentId === op.payload.agentId);
  return ok({ operation: opView(op, c.now), agent: { agentId: String(op.payload.agentId), state: a?.state ?? "stopped", heldReason: a?.heldReason ?? null } });
}

// ------------------------------------------------------------------ owner controls

export async function control(c: Ctx, agentId: string, action: "pause" | "resume" | "stop"): Promise<Reply> {
  const a = c.s.agents.find((x) => x.agentId === agentId);
  if (!a) return demoActive();
  if (!c.s.signedIn) return err(401, "unauthorized", "Sign in with your wallet first.");
  const carry = a.sim.carry as CarrySim | undefined;
  const swapOpen = Object.values(c.s.operations).some((op) => {
    settleExpiry(op, c.now);
    return op.status === "prepared" && (op.kind === "swap_in" || op.kind === "swap_out") && op.payload.agentId === agentId;
  });
  if (action === "pause" && carry?.phase === "hedging") return err(409, "swap_in_flight", "The agent is placing its hedge. Try again in a moment.");
  if ((action === "pause" || action === "stop") && swapOpen) return err(409, "swap_in_flight", "A swap is waiting for your signature. Finish or let it expire first.");
  if (action === "pause" && (a.state === "running" || a.state === "held")) {
    a.sim.pausedFrom = { state: a.state, reason: a.heldReason };
    a.state = "paused";
    a.heldReason = null;
    a.request = "pause";
    log(a, "paused", "Owner paused strategy.", c.now);
  } else if (action === "resume" && a.state === "paused") {
    const from = (a.sim.pausedFrom as { state?: DemoAgent["state"]; reason?: string | null } | undefined) ?? {};
    a.state = from.state ?? "running";
    a.heldReason = from.reason ?? null;
    a.request = "resume";
    log(a, "resumed", "Owner resumed strategy.", c.now);
  } else if (action === "stop" && a.state !== "stopped" && a.state !== "stopping" && a.state !== "preparing") {
    a.state = "stopping";
    a.heldReason = null;
    a.request = "stop";
  } else if (action === "stop" && a.strategyId === "regime" && a.state === "stopping" && (a.sim.switchExit as boolean | undefined)) {
    a.sim.switchExit = false;
    log(a, "stopped", "Owner stopped. The agent stops after the swap back.", c.now);
  }
  return ok({ agentId, state: a.state, heldReason: a.heldReason, strategyId: a.strategyId, market: a.market, updatedAt: iso(c.now) });
}

// ------------------------------------------------------------------ check and send (/api/agent/check, /api/agent/send)

/** The demo transaction check: the wire is exactly an owner operation this session prepared, unsigned and unexpired. */
export function agentCheck(s: DemoState, body: Record<string, unknown>, now: number): Reply {
  if (body.owner !== s.owner) return demoActive();
  if (typeof body.operationId !== "string" || typeof body.wire !== "string") return err(400, "validation_failed", "Independent verification failed (request). Nothing was sent.");
  const op = s.operations[body.operationId];
  if (!op || !op.id.startsWith("op_")) return err(400, "validation_failed", "Independent verification failed (operation). Nothing was sent.");
  settleExpiry(op, now);
  const message = messageOfWire(body.wire);
  if (op.status !== "prepared" || op.kind !== body.kind || !message || Buffer.from(message).toString("base64") !== op.messageBase64) {
    return err(400, "validation_failed", "Independent verification failed (message). Nothing was sent.");
  }
  return ok({ ok: true, unitsConsumed: null });
}

export async function agentSend(c: Ctx, body: Record<string, unknown>): Promise<Reply> {
  if (body.owner !== c.s.owner) return demoActive();
  if (typeof body.operationId !== "string") return err(400, "validation_failed", "The signed transaction did not match. Nothing was sent.");
  const op = c.s.operations[body.operationId];
  if (!op || !op.id.startsWith("op_") || op.kind !== body.kind) return err(400, "validation_failed", "The signed transaction did not match. Nothing was sent.");
  settleExpiry(op, c.now);
  if (op.status === "expired") return err(410, "expired", "This review expired. Review it again. Nothing was sent.");
  if (op.status !== "prepared") return err(409, "operation_pending", "This operation was already sent.");
  if (body.reviewedMessageBase64 !== op.messageBase64) return err(400, "wallet_change_refused", "The wallet changed the reviewed transaction. Nothing was sent.");
  const bad = checkSigned(c.s, op, body.signedWire);
  if (bad) return err(400, "validation_failed", bad + " Nothing was sent.");
  op.status = "submitting";
  await executeOwnerOp(c, op);
  return ok({ signature: base58(demoSignatureOf(Buffer.from(op.messageBase64, "base64"))) });
}

async function executeOwnerOp(c: Ctx, op: DemoOperation) {
  const s = c.s;
  const a = s.agents.find((x) => x.agentId === op.payload.agentId);
  try {
    if (!a) throw new Error("The agent is gone.");
    const q: Quotes = await c.quotes([...new Set([a.market, ...symbolsOf(s.account), ...symbolsOf(a.account)])], [a.market]);
    if (op.kind === "deploy") {
      const dep = Number(op.payload.depositMicro) / 1e6;
      const fromMain = Number(op.payload.fromMainMicro ?? 0) / 1e6;
      if (dep > s.walletUsdc + 1e-9) throw new Error("Your demo wallet does not hold enough USDC.");
      // Checked again now: the main account may have traded since the review.
      if (fromMain > withdrawable(s.account, q) + 1e-6) throw new Error("Your main Phoenix account no longer has " + dec(fromMain, 2) + " free USDC. Review the start again.");
      if (fromMain > 0) withdraw(s.account, q, fromMain, c.now, "demo");
      if (dep > 0) s.walletUsdc -= dep;
      deposit(a.account, fromMain + dep, c.now, "demo");
      const equity = valuation(a.account, q).equity;
      a.startedAt = c.now;
      a.equityUsdc = equity;
      a.valuationAt = c.now;
      const deployed = "Deployed: funded its own demo account with " + dec(fromMain + dep, 2) + " USDC and gave the agent key trading permission there.";
      if (a.strategyId === "neutral-carry") {
        a.sim.carry = carryStart(a, c.now, false);
        a.state = "held";
        a.heldReason = "swap_in_pending";
        log(a, "deployed", deployed + " Next: sign the swap into spot collateral.", c.now);
      } else {
        a.state = "running";
        log(a, "deployed", deployed, c.now);
        if (a.strategyId === "grid") {
          const inp = gridInputOf(a.normalized);
          const quote = q[a.market];
          const plan = inp && quote ? planGrid(inp, quote.mark, quote.lotDecimals) : "No live price for this market right now.";
          if (typeof plan === "string") {
            a.sim.grid = undefined;
            a.state = "held";
            a.heldReason = "venue_unavailable";
            log(a, "held", "The grid could not start: " + plan, c.now);
          } else a.sim.grid = plan;
        } else if (a.strategyId === "futures-dca") dcaStart(a, c.now);
        else if (a.strategyId === "regime") regimeStart(a, c.now);
      }
    } else if (op.kind === "withdraw") {
      const amount = Number(op.payload.withdrawMicro) / 1e6;
      withdraw(a.account, q, amount, c.now, "demo");
      s.walletUsdc += amount;
      // Dust left by the floor to whole micro-USDC goes to the main account, so the agent account ends empty.
      sweepToMain(s, a, q, c.now);
      a.withdrawn = true;
      a.revoked = true;
      log(a, "withdrawn", "Withdrew " + dec(amount, 2) + " USDC to your wallet.", c.now);
      log(a, "revoked", "Trading permission returned to your wallet.", c.now);
    } else if (op.kind === "revoke") {
      a.revoked = true;
      if (a.state !== "stopped") {
        // Live keeps the positions in the main account; here they close at market first, then the account moves over.
        for (const o of [...a.account.orders]) cancelOrder(a.account, o.id, c.now);
        a.account.triggers = [];
        for (const p of [...a.account.positions]) closePosition(a.account, q, p.symbol, c.now, a.agentId);
        a.state = "stopped";
        a.heldReason = null;
        a.stoppedAt = a.stoppedAt ?? c.now;
        a.equityUsdc = agentEquity(s, a, q);
        a.valuationAt = c.now;
        a.finalEquity = true;
        const carry = a.sim.carry as CarrySim | undefined;
        if (carry) carry.phase = "done";
      }
      const moved = sweepToMain(s, a, q, c.now);
      log(a, "revoked", "Trading permission returned to your wallet." + (moved ? " " + moved : ""), c.now);
    } else if (op.kind === "swap_in") {
      const usdcIn = Number(op.payload.amountIn) / 1e6;
      const quote = q[a.market];
      if (!quote) throw new Error("No live price.");
      const base = usdcIn / quote.mark;
      swapSpot(a.account, q, a.market, "buy", base, c.now, a.agentId);
      if (a.strategyId === "regime") regimeSwapIn(a, base, c.now);
      else carrySwapIn(a, base, usdcIn, c.now);
    } else if (op.kind === "swap_out") {
      const asset = SWAP_ASSETS[a.market as SwapMarket];
      const base = Number(op.payload.amountIn) / 10 ** asset.decimals;
      const held = a.account.spot[a.market] ?? 0;
      swapSpot(a.account, q, a.market, "sell", Math.min(base, held), c.now, a.agentId);
      if (a.strategyId === "regime") regimeSwapOut(a, Math.min(base, held), c.now, a.account.spot[a.market] ?? 0);
      else carrySwapOut(a, Math.min(base, held), c.now, a.account.spot[a.market] ?? 0);
    }
    op.status = "confirmed";
  } catch (e) {
    op.status = "failed";
    op.error = e instanceof Error ? e.message : "The demo exchange refused this transaction.";
    if (a && op.kind === "deploy") {
      a.state = "stopped";
      a.stoppedAt = c.now;
      a.revoked = true;
      log(a, "failed", "Did not start: " + op.error + " Nothing moved.", c.now);
    }
  }
}

/**
 * Moves what is left in an agent's account (USDC and spot collateral; positions must be closed) to the main account and
 * empties it. Returns a sentence for the activity, or "" when nothing moved.
 */
function sweepToMain(s: DemoState, a: DemoAgent, q: Quotes, now: number): string {
  const acct = a.account;
  const parts: string[] = [];
  const usdc = withdrawable(acct, q);
  if (usdc > 1e-6) {
    withdraw(acct, q, usdc, now, "demo");
    deposit(s.account, usdc, now, "demo");
    parts.push(dec(usdc, 2) + " USDC");
  }
  for (const [sym, size] of Object.entries(acct.spot) as [keyof typeof acct.spot, number | undefined][]) {
    if (!size || size <= 1e-12) continue;
    s.account.spot[sym] = (s.account.spot[sym] ?? 0) + size;
    s.account.registered = true;
    parts.push(dec(size, 8) + " " + sym);
    delete acct.spot[sym];
  }
  return parts.length ? "Moved " + parts.join(" and ") + " to your main Phoenix account." : "";
}

/** Unsigned deploys that expired leave the agent "Did not start", as the plane does. */
export function settleExpiredDeploys(s: DemoState, now: number) {
  for (const op of Object.values(s.operations)) {
    settleExpiry(op, now);
    if (op.kind === "deploy" && op.status === "expired") {
      const a = s.agents.find((x) => x.agentId === op.payload.agentId);
      if (a && a.state === "preparing") {
        a.state = "stopped";
        a.stoppedAt = now;
        a.revoked = true;
      }
    }
  }
}

