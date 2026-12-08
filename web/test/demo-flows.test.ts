// Demo Mode end to end, offline: the real route handlers, the real browser checks (signInText, requestSetup's message,
// checkPrepared, checkSwapPrepared, signedResult) and the demo wallet's signing, against stubbed market data and a
// stubbed live plane (docs/specs/demo-mode.md, test plan).
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { getTransactionDecoder } from "@solana/kit";
import { setDemoDeps } from "../lib/demo/deps";
import { demoSignature, demoSignTransaction } from "../lib/demo/wallet";
import { base58 } from "../lib/demo/address";
import { allSessions, sessionByOwner } from "../lib/demo/store";
import { runTick } from "../lib/demo/loop";
import { placeOrder, valuation, type Account, type Quote, type Quotes, type Symbol } from "../lib/demo/exchange";
import type { MarketReader } from "../lib/demo/market";
import { signInText } from "../lib/manual/client";
import { checkPrepared } from "../lib/agent/template";
import { checkSwapPrepared } from "../lib/agent/swap";
import { serverIntent, signedResult } from "../lib/agent/client";
import { phoenixLoginMessageOk } from "../lib/agent/phoenixSession";
import type { AgentView, PreparedOperation } from "../lib/agent/types";
import * as session from "../app/api/demo/session/route";
import * as manualProxy from "../app/api/plane/[...path]/route";
import * as agentProxy from "../app/api/agent/plane/[...path]/route";
import * as manualCheck from "../app/api/manual/check/route";
import * as agentCheck from "../app/api/agent/check/route";
import * as agentSend from "../app/api/agent/send/route";
import * as account from "../app/api/account/route";
import * as walletUsdc from "../app/api/wallet/usdc/route";

const ORIGIN = "https://localhost:3443";
const HOST = "localhost:3443";
let mark: Record<Symbol, number> = { SOL: 100, BTC: 60000, ETH: 3000, HYPE: 30 };
let fundingApr = 10; // percent a year, every hour of the history

function quote(symbol: Symbol): Quote {
  const m = mark[symbol];
  const lot = symbol === "BTC" ? 4 : symbol === "ETH" ? 3 : symbol === "HYPE" ? 1 : 2;
  return {
    symbol, mark: m, index: m, fundingRate1h: 0.0000114, maxLeverage: symbol === "BTC" ? 40 : symbol === "HYPE" ? 10 : 25, takerBps: 3.5, lotDecimals: lot, asOfMs: Date.now(),
    bids: [{ price: m * 0.9999, size: 1e6 }], asks: [{ price: m * 1.0001, size: 1e6 }],
  };
}
function quotesNow(): Quotes {
  const out: Quotes = {};
  for (const s of ["SOL", "BTC", "ETH", "HYPE"] as Symbol[]) out[s] = quote(s);
  return out;
}

/** A demo agent's own account (each demo agent trades in an account of its own). */
function agentAccount(owner: string, agentId: string): Account {
  return sessionByOwner(owner)!.agents.find((a) => a.agentId === agentId)!.account;
}

const reader: MarketReader = {
  async quotes(symbols) {
    const out: Quotes = {};
    for (const s of symbols) out[s] = quote(s);
    return out;
  },
};

function gridNormalized(amountMicro: string) {
  return { strategyId: "grid", market: "SOL", preset: null, range: { lowerPrice: "90", upperPrice: "110", gridCount: 10 }, stops: { lowerPrice: "86", upperPrice: "114" }, params: { leverage: 1 }, amountMicro };
}
function carryNormalized(amountMicro: string) {
  return { strategyId: "neutral-carry", market: "SOL", preset: "standard", params: { bufferBps: 2000 }, amountMicro };
}
function dcaNormalized(amountMicro: string) {
  return { strategyId: "futures-dca", market: "SOL", side: "long", shape: "balanced", params: { leverage: 2, stepBps: 100, stepScalePct: 100, adds: 8, baseWeight: 30, addWeight: 15, takeProfitBps: 120, stopLossBps: 1200 }, amountMicro };
}

async function upstreamStub(method: "GET" | "POST", path: string, body?: string) {
  if (method === "POST" && path === "drafts/validate") {
    const d = JSON.parse(body ?? "{}") as Record<string, unknown>;
    const refuse = (field: string, rule: string) => ({ status: 200, body: JSON.stringify({ data: { ok: false, errors: [{ field, rule, message: rule }] } }) });
    // As the plane: a Grid takes a preset or a range, never both; a named DCA shape takes its leverage only.
    if (d.strategyId === "grid" && d.preset && d.range) return refuse("range", "one_of");
    const params = (d.params ?? {}) as Record<string, unknown>;
    if (d.strategyId === "futures-dca" && d.shape !== "custom" && Object.keys(params).some((k) => k !== "leverage")) return refuse("params", "shape_mismatch");
    let normalized: Record<string, unknown> = d;
    if (d.strategyId === "grid") normalized = { ...d, preset: d.preset ?? null };
    if (d.strategyId === "futures-dca" && d.shape === "balanced") normalized = { ...d, params: { leverage: params.leverage, stepBps: 100, stepScalePct: 100, adds: 8, baseWeight: 30, addWeight: 15, takeProfitBps: 120, stopLossBps: 1200 } };
    const estimate = d.strategyId === "grid" ? { qtyPerOrder: "0.2", buyOrders: 5, sellOrders: 5, worstLossAtStopMicro: "5000000" } : d.strategyId === "neutral-carry" ? { fundingRuleNow: fundingApr > 5 ? "enter" : "stay_out" } : {};
    return { status: 200, body: JSON.stringify({ data: { ok: true, errors: [], normalized, summary: [], permissions: [{ kind: "allow", text: "Trade" }], minimums: { amountMicro: "10000000" }, warnings: [], estimate } }) };
  }
  if (method === "GET" && path === "strategies") return { status: 200, body: JSON.stringify({ data: [] }) };
  return { status: 404, body: JSON.stringify({ error: { code: "not_found", message: "Unknown route." } }) };
}

beforeEach(() => {
  mark = { SOL: 100, BTC: 60000, ETH: 3000, HYPE: 30 };
  fundingApr = 10;
  setDemoDeps({
    reader,
    upstream: upstreamStub,
    funding: async (_s, nowMs) => ({ points: Array.from({ length: 200 }, (_, i) => ({ time: Math.floor(nowMs / 1000) - i * 3600, aprPct: fundingApr })) }),
    candles4h: async () => [],
  });
});
afterAll(() => setDemoDeps(null));

// ---------------------------------------------------------------- request helpers

function req(method: string, path: string, cookie: string | null, body?: unknown, extra: Record<string, string> = {}) {
  const headers: Record<string, string> = { ...extra };
  if (cookie) headers.cookie = cookie;
  if (method !== "GET") {
    headers.origin = ORIGIN;
    headers["content-type"] = "application/json";
  }
  return new Request(ORIGIN + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}
const params = (path: string) => ({ params: Promise.resolve({ path: path.split("/") }) });

async function plane(method: "GET" | "POST", path: string, cookie: string | null, body?: unknown, agent = false) {
  const mod = agent ? agentProxy : manualProxy;
  const r = req(method, (agent ? "/api/agent/plane/" : "/api/plane/") + path, cookie, body);
  const res = await (method === "GET" ? mod.GET(r, params(path.split("?")[0]!)) : mod.POST(r, params(path)));
  return { status: res.status, json: (await res.json()) as { data?: any; error?: { code?: string; message: string } } };
}

async function start(): Promise<{ cookie: string; owner: string }> {
  const res = await session.POST(req("POST", "/api/demo/session", null, { action: "start" }, { "x-real-ip": "203.0.113." + Math.floor(Math.random() * 250) }));
  const data = ((await res.json()) as { data: { owner: string } }).data;
  const cookies = res.headers.getSetCookie();
  const sid = cookies.find((c) => c.startsWith("__Host-4lpha-demo="))!.split(";")[0]!;
  expect(cookies.some((c) => /^__Host-4lpha-demo=[0-9a-f]{32}; HttpOnly; Secure; Path=\/; SameSite=Lax/.test(c))).toBe(true);
  return { cookie: sid + "; 4lpha-demo=1", owner: data.owner };
}

async function signText(message: string) {
  return base58(await demoSignature(new TextEncoder().encode(message)));
}

async function signIn(cookie: string, owner: string) {
  const n = await plane("POST", "auth/nonce", cookie, { wallet: owner });
  expect(signInText(n.json.data.message, owner, HOST)).toBe(true);
  const v = await plane("POST", "auth/verify", cookie, { wallet: owner, message: n.json.data.message, signature: await signText(n.json.data.message) });
  expect(v.status).toBe(200);
}

async function signWire(owner: string, base64: string) {
  const signed = await demoSignTransaction(owner, Uint8Array.from(Buffer.from(base64, "base64")));
  return Buffer.from(signed).toString("base64");
}

async function manualCheckOk(cookie: string, body: Record<string, unknown>) {
  const res = await manualCheck.POST(req("POST", "/api/manual/check", cookie, body));
  return ((await res.json()) as { data?: boolean }).data === true;
}

async function openAndFund(cookie: string, owner: string, amount = "500") {
  // A demo starts signed in with an open, empty Phoenix account: no wallet step and no setup signature.
  void signText;
  const ch = await plane("POST", "manual/funding/challenge", cookie, {});
  expect(ch.json.data.status).toBe("ready");
  const open = await plane("POST", "manual/funding/open", cookie, {});
  expect(open.json.data.status).toBe("ready");
  const requestId = randomUUID();
  const p = await plane("POST", "manual/funding/prepare", cookie, { amount, requestId });
  expect(p.json.data.operationId).toBe("manual_" + requestId);
  expect(await manualCheckOk(cookie, { owner, kind: "deposit", amountMicro: p.json.data.amountMicro, wire: p.json.data.transactions[0].base64 })).toBe(true);
  const sub = await plane("POST", "manual/submit", cookie, { operationId: p.json.data.operationId, wire: await signWire(owner, p.json.data.transactions[0].base64) });
  expect(sub.status).toBe(200);
  const op = await plane("GET", "operations/" + p.json.data.operationId, cookie);
  expect(op.json.data.status).toBe("confirmed");
  expect(op.json.data.transactions[0].signature).toBeNull();
}

async function runOwnerOp(cookie: string, owner: string, p: PreparedOperation, review: Parameters<typeof checkPrepared>[1], swapsEnabled = false) {
  const checked = checkPrepared(p, review);
  const intent = serverIntent(p, checked, owner, swapsEnabled);
  const c = await agentCheck.POST(req("POST", "/api/agent/check", cookie, { ...intent, wire: p.transactions[0]!.base64 }));
  expect(c.status).toBe(200);
  const signed = await demoSignTransaction(owner, Uint8Array.from(Buffer.from(p.transactions[0]!.base64, "base64")));
  const r = signedResult(p, checked, owner, signed);
  expect(r.changed).toBeUndefined();
  const s = await agentSend.POST(req("POST", "/api/agent/send", cookie, { ...intent, reviewedMessageBase64: p.expected.messageBase64, signedWire: r.signedWire }));
  expect(s.status).toBe(200);
  const confirmPath = p.kind === "deploy" ? "deploy/confirm" : "agents/" + p.agentId + "/" + (p.kind.startsWith("swap") ? "swap" : p.kind) + "/confirm";
  const conf = await plane("POST", confirmPath, cookie, { operationId: p.operationId, signatures: [{ id: p.transactions[0]!.id, signature: r.signature }] }, true);
  expect(conf.json.data.operation.status).toBe("confirmed");
}

async function tickAt(nowMs: number) {
  await runTick(reader, nowMs);
}

// ---------------------------------------------------------------- tests

describe("demo mode: session and the demo/live switch", () => {
  it("serves nothing live to a request with an unknown demo cookie", async () => {
    const r = await plane("GET", "owners/DemoAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/account", "__Host-4lpha-demo=" + "0".repeat(32));
    expect(r.status).toBe(410);
    expect(r.json.error?.code).toBe("demo_ended");
  });

  it("leaves a request without the demo cookie on the live path", async () => {
    const owner = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
    const r = await plane("GET", "owners/" + owner + "/account", null);
    // No PLANE_URL in the test environment: the live proxy answers, not the demo plane.
    expect(r.status).toBe(503);
  });

  it("starts ready to use (no wallet step) and refuses another owner's account inside a demo session", async () => {
    const { cookie, owner } = await start();
    expect((await plane("GET", "owners/" + owner + "/account", cookie)).status).toBe(200);
    // Signing in again still works (the web's own flow may ask); it changes nothing.
    await signIn(cookie, owner);
    const other = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
    // A live wallet's request inside a demo browser is told why, never served live or as another wallet.
    const foreign = await plane("GET", "owners/" + other + "/account", cookie);
    expect(foreign.status).toBe(409);
    expect(foreign.json.error?.code).toBe("demo_active");
    expect((await plane("POST", "auth/nonce", cookie, { wallet: other })).json.error?.code).toBe("demo_active");
    expect((await plane("POST", "agents/ag_00000000-0000-4000-8000-000000000000/stop", cookie, {}, true)).json.error?.code).toBe("demo_active");
    const acct = await plane("GET", "owners/" + owner + "/account", cookie);
    // Ready to use: 1,000 virtual USDC already in the account, an empty wallet (Deposit tops up).
    expect(acct.json.data).toMatchObject({ owner, registered: true, depositEnabled: true, manualLocked: false, equityMicro: "1000000000" });
    expect(sessionByOwner(owner)!.walletUsdc).toBe(0);
    expect((await plane("GET", "manual/funding/status", cookie)).json.data.walletUsdcMicro).toBe("1000000000");
  });

  it("refuses a cross-site write", async () => {
    const { cookie, owner } = await start();
    const r = new Request(ORIGIN + "/api/plane/auth/nonce", { method: "POST", headers: { cookie, origin: "https://evil.example", "content-type": "application/json" }, body: JSON.stringify({ wallet: owner }) });
    expect((await manualProxy.POST(r, params("auth/nonce"))).status).toBe(403);
  });
});

describe("demo mode: manual trading", () => {
  it("opens the account, deposits, trades with TP/SL, closes, withdraws", async () => {
    const { cookie, owner } = await start();
    await openAndFund(cookie, owner, "500");
    const s = sessionByOwner(owner)!;
    // The top-up came from the demo faucet (the wallet was empty), on top of the 1,000 a demo starts with.
    expect(s.walletUsdc).toBe(0);
    let acct = await plane("GET", "owners/" + owner + "/account", cookie);
    expect(acct.json.data.equityMicro).toBe("1500000000");

    const draft = { action: "order", symbol: "SOL", side: "buy", type: "market", margin: "50", leverage: 5, limitPrice: null, stopLoss: "90", takeProfit: "120", slippageBps: 100, id: null, postOnly: false };
    const q = await plane("POST", "manual/orders/validate", cookie, draft);
    expect(q.status).toBe(200);
    expect(q.json.data.ticket).toMatchObject({ action: "order", symbol: "SOL", side: "buy", size: "2.5" });
    const requestId = randomUUID();
    const p = await plane("POST", "manual/orders/prepare", cookie, { draft, ticket: q.json.data.ticket, trigger: null, expires: q.json.data.expires, proof: q.json.data.proof, feeShown: false, requestId });
    expect(p.status).toBe(200);
    // A tampered quote is refused.
    const bad = await plane("POST", "manual/orders/prepare", cookie, { draft: { ...draft, margin: "60" }, ticket: q.json.data.ticket, trigger: null, expires: q.json.data.expires, proof: q.json.data.proof, feeShown: false, requestId: randomUUID() });
    expect(bad.status).toBe(409); // another op is open
    expect(await manualCheckOk(cookie, { owner, ticket: p.json.data.ticket, trigger: null, slot: p.json.data.slot, wire: p.json.data.transactions[0].base64 })).toBe(true);
    // A wallet that changed the message is refused.
    const wrong = await plane("POST", "manual/submit", cookie, { operationId: p.json.data.operationId, wire: p.json.data.transactions[0].base64 });
    expect(wrong.status).toBe(400);
    expect((await plane("POST", "manual/submit", cookie, { operationId: p.json.data.operationId, wire: await signWire(owner, p.json.data.transactions[0].base64) })).status).toBe(200);
    acct = await plane("GET", "owners/" + owner + "/account", cookie);
    expect(acct.json.data.positions).toHaveLength(1);
    expect(acct.json.data.triggers.map((t: { kind: string }) => t.kind).sort()).toEqual(["stop_loss", "take_profit"]);
    const groups = await plane("GET", "manual/conditionals", cookie);
    expect(groups.json.data[0]).toMatchObject({ symbol: "SOL", above: "120", below: "90" });

    // Price moves; the account page reads the demo address publicly.
    mark.SOL = 104;
    const snap = await account.GET(new Request(ORIGIN + "/api/account?owner=" + owner + "&part=snapshot"));
    const snapData = ((await snap.json()) as { data: { positions: { unrealizedPnlMicro: string }[] } }).data;
    expect(Number(snapData.positions[0]!.unrealizedPnlMicro)).toBeGreaterThan(0);

    const closeDraft = { action: "close", symbol: "SOL", side: "buy", type: "market", margin: "", leverage: 1, limitPrice: null, stopLoss: null, takeProfit: null, slippageBps: 100, id: null, postOnly: false };
    const cq = await plane("POST", "manual/orders/validate", cookie, closeDraft);
    expect(cq.json.data.ticket).toMatchObject({ action: "close", side: "sell", size: "2.5" });
    const cp = await plane("POST", "manual/positions/SOL/close/prepare", cookie, { draft: closeDraft, ticket: cq.json.data.ticket, trigger: null, expires: cq.json.data.expires, proof: cq.json.data.proof, feeShown: false, requestId: randomUUID() });
    expect((await plane("POST", "manual/submit", cookie, { operationId: cp.json.data.operationId, wire: await signWire(owner, cp.json.data.transactions[0].base64) })).status).toBe(200);
    acct = await plane("GET", "owners/" + owner + "/account", cookie);
    expect(acct.json.data.positions).toHaveLength(0);
    expect(Number(acct.json.data.equityMicro)).toBeGreaterThan(500_000_000);

    const fills = await plane("GET", "owners/" + owner + "/fills", cookie);
    expect(fills.json.data.items).toHaveLength(2);

    const ws = await plane("GET", "manual/funding/withdraw/status", cookie);
    expect(ws.json.data).toMatchObject({ registered: true, manualLocked: false, reason: null });
    const wp = await plane("POST", "manual/funding/withdraw/prepare", cookie, { amount: "100", feeMicro: ws.json.data.feeMicro, feeShown: false, requestId: randomUUID() });
    expect(await manualCheckOk(cookie, { owner, kind: "withdraw", amountMicro: wp.json.data.amountMicro, feeMicro: wp.json.data.feeMicro, wire: wp.json.data.transactions[0].base64 })).toBe(true);
    expect((await plane("POST", "manual/submit", cookie, { operationId: wp.json.data.operationId, wire: await signWire(owner, wp.json.data.transactions[0].base64) })).status).toBe(200);
    expect(s.walletUsdc).toBe(100);
    const usdc = await walletUsdc.GET(new Request(ORIGIN + "/api/wallet/usdc?owner=" + owner));
    expect(((await usdc.json()) as { data: { atoms: string } }).data.atoms).toBe("100000000");
    // A top-up takes the wallet's USDC first, then the faucet: still up to 1,000 at a time.
    expect((await plane("GET", "manual/funding/status", cookie)).json.data.walletUsdcMicro).toBe("1000000000");
  });

  it("rests a limit order and fills it when the book trades through", async () => {
    const { cookie, owner } = await start();
    await openAndFund(cookie, owner, "300");
    const draft = { action: "order", symbol: "SOL", side: "buy", type: "limit", margin: "20", leverage: 3, limitPrice: "97", stopLoss: null, takeProfit: null, slippageBps: 100, id: null, postOnly: true };
    const q = await plane("POST", "manual/orders/validate", cookie, draft);
    const p = await plane("POST", "manual/orders/prepare", cookie, { draft, ticket: q.json.data.ticket, trigger: null, expires: q.json.data.expires, proof: q.json.data.proof, feeShown: false, requestId: randomUUID() });
    await plane("POST", "manual/submit", cookie, { operationId: p.json.data.operationId, wire: await signWire(owner, p.json.data.transactions[0].base64) });
    let acct = await plane("GET", "owners/" + owner + "/account", cookie);
    expect(acct.json.data.orders).toHaveLength(1);
    mark.SOL = 96.9;
    await tickAt(Date.now());
    acct = await plane("GET", "owners/" + owner + "/account", cookie);
    expect(acct.json.data.orders).toHaveLength(0);
    expect(acct.json.data.positions[0]).toMatchObject({ side: "long", entryPrice: "97" });
  });
});

describe("demo mode: agents", () => {
  it("deploys a Grid through the real browser checks, places orders, stops, withdraws and returns the permission", async () => {
    const { cookie, owner } = await start();
    await openAndFund(cookie, owner, "100");
    const n = gridNormalized("50000000");
    const v = await plane("POST", "drafts/validate", cookie, n, true);
    expect(v.json.data.ok).toBe(true);
    const prep = await plane("POST", "deploy/prepare", cookie, n, true);
    expect(prep.status).toBe(200);
    const p = prep.json.data as PreparedOperation;
    expect(p.expected.depositMicro).toBe("0"); // the main account already holds the USDC
    await runOwnerOp(cookie, owner, p, { kind: "deploy", owner, amountMicro: n.amountMicro, swapsEnabled: false });
    let agents = await plane("GET", "owners/" + owner + "/agents", cookie, undefined, true);
    expect(agents.json.data[0]).toMatchObject({ strategyId: "grid", state: "running", depositedMicro: "50000000", demoOpen: true });
    // The main account stays the owner's: not locked, 50 USDC moved to the agent's own account.
    const acct = await plane("GET", "owners/" + owner + "/account", cookie);
    expect(acct.json.data).toMatchObject({ manualLocked: false, demo: true });
    await tickAt(Date.now());
    const s = { account: agentAccount(owner, p.agentId), get walletUsdc() { return sessionByOwner(owner)!.walletUsdc; } };
    expect(sessionByOwner(owner)!.account.collateral).toBeCloseTo(1050, 6);
    expect(s.account.orders.length).toBeGreaterThan(0);
    expect(sessionByOwner(owner)!.account.orders).toHaveLength(0);
    // A buy fills when the price dips through it; the grid re-arms a sell one line up.
    mark.SOL = 97.9;
    await tickAt(Date.now());
    await tickAt(Date.now());
    expect(s.account.positions).toHaveLength(1);
    expect(s.account.triggers.some((t) => t.kind === "stop_loss" && t.price === 86)).toBe(true);
    // Stop flattens; then withdraw (which also revokes).
    await plane("POST", "agents/" + p.agentId + "/stop", cookie, {}, true);
    await tickAt(Date.now());
    agents = await plane("GET", "owners/" + owner + "/agents", cookie, undefined, true);
    expect(agents.json.data[0].state).toBe("stopped");
    expect(s.account.positions).toHaveLength(0);
    expect(s.account.orders).toHaveLength(0);
    const w = await plane("POST", "agents/" + p.agentId + "/withdraw/prepare", cookie, {}, true);
    expect(w.status).toBe(200);
    await runOwnerOp(cookie, owner, w.json.data, { kind: "withdraw", owner, agentKey: p.agentKey });
    expect(s.walletUsdc).toBeCloseTo(50, 1); // the agent's 50 USDC, less the grid's fees and fills
    expect(s.account.collateral).toBeCloseTo(0, 6);
    agents = await plane("GET", "owners/" + owner + "/agents", cookie, undefined, true);
    expect(agents.json.data[0].demoOpen).toBe(false);
    expect((await plane("POST", "agents/" + p.agentId + "/withdraw/prepare", cookie, {}, true)).status).toBe(400);
    // Public reads by agent id work without the cookie (marketplace pages), never with a write.
    const pub = await plane("GET", "agents/" + p.agentId, null, undefined, true);
    expect(pub.json.data.agentId).toBe(p.agentId);
  });

  it("keeps a small Grid running at its start (equity floor below the amount, not at it)", async () => {
    const { cookie, owner } = await start();
    await openAndFund(cookie, owner, "500");
    // An AI-mode Grid: the normalized draft names its preset and carries the range the plane computed.
    const n = { ...gridNormalized("10000000"), preset: "standard", range: { lowerPrice: "96", upperPrice: "104", gridCount: 8 }, stops: { lowerPrice: "95", upperPrice: "105" } };
    const p = (await plane("POST", "deploy/prepare", cookie, n, true)).json.data as PreparedOperation;
    await runOwnerOp(cookie, owner, p, { kind: "deploy", owner, amountMicro: n.amountMicro, swapsEnabled: false });
    await tickAt(Date.now());
    await tickAt(Date.now() + 3000);
    const view = (await plane("GET", "agents/" + p.agentId, cookie, undefined, true)).json.data as AgentView;
    expect(view.state).toBe("running");
    expect(agentAccount(owner, p.agentId).orders.length).toBeGreaterThan(0);
  });

  it("runs Arbitrage with the owner's swaps: Phoenix sign-in, swap in, hedge, stop, swap back, stopped", async () => {
    const { cookie, owner } = await start();
    await openAndFund(cookie, owner, "200");
    const n = carryNormalized("100000000");
    // A demo starts signed in to Phoenix (no wallet step); signing in again still works.
    expect((await plane("GET", "phoenix-session", cookie, undefined, true)).json.data.status).toBe("active");
    const nonce = await plane("POST", "phoenix-session/nonce", cookie, {}, true);
    expect(phoenixLoginMessageOk(nonce.json.data.message, owner, Date.now())).toBe(true);
    await plane("POST", "phoenix-session/verify", cookie, { signature: await signText(nonce.json.data.message) }, true);
    expect((await plane("GET", "phoenix-session", cookie, undefined, true)).json.data.status).toBe("active");
    const p = (await plane("POST", "deploy/prepare", cookie, n, true)).json.data as PreparedOperation;
    expect(p.expected.swapsEnabled).toBe(true);
    await runOwnerOp(cookie, owner, p, { kind: "deploy", owner, amountMicro: n.amountMicro, swapsEnabled: true }, true);
    let view = (await plane("GET", "agents/" + p.agentId, cookie, undefined, true)).json.data as AgentView;
    expect(view).toMatchObject({ state: "held", heldReason: "swap_in_pending" });
    expect(view.swap?.phase).toBe("awaiting_swap_in");
    const sp = (await plane("POST", "agents/" + p.agentId + "/swap/prepare", cookie, {}, true)).json.data as PreparedOperation;
    expect(sp.kind).toBe("swap_in");
    checkSwapPrepared(sp, { kind: "swap_in", owner, agent: view });
    await runSwap(cookie, owner, sp, view);
    const s = { account: agentAccount(owner, p.agentId) };
    expect(s.account.spot.SOL).toBeGreaterThan(0.7);
    await tickAt(Date.now());
    view = (await plane("GET", "agents/" + p.agentId, cookie, undefined, true)).json.data;
    expect(view.swap?.phase).toBe("hedged");
    expect(s.account.positions[0]!.size).toBeLessThan(0);
    // Funding settles hourly to the short.
    await plane("POST", "agents/" + p.agentId + "/stop", cookie, {}, true);
    await tickAt(Date.now());
    view = (await plane("GET", "agents/" + p.agentId, cookie, undefined, true)).json.data;
    expect(view).toMatchObject({ state: "stopping", heldReason: "swap_out_pending" });
    const out = (await plane("POST", "agents/" + p.agentId + "/swap/prepare", cookie, {}, true)).json.data as PreparedOperation;
    expect(out.kind).toBe("swap_out");
    checkSwapPrepared(out, { kind: "swap_out", owner, agent: view });
    await runSwap(cookie, owner, out, view);
    await tickAt(Date.now());
    view = (await plane("GET", "agents/" + p.agentId, cookie, undefined, true)).json.data;
    expect(view.state).toBe("stopped");
    expect(s.account.positions).toHaveLength(0);
    expect(s.account.spot.SOL).toBeUndefined();
  });

  it("refuses Arbitrage when funding is below the entry rule", async () => {
    fundingApr = 2;
    const { cookie, owner } = await start();
    await openAndFund(cookie, owner, "200");
    const nonce = await plane("POST", "phoenix-session/nonce", cookie, {}, true);
    await plane("POST", "phoenix-session/verify", cookie, { signature: await signText(nonce.json.data.message) }, true);
    expect((await plane("POST", "deploy/prepare", cookie, carryNormalized("50000000"), true)).json.error?.code).toBe("entry_not_eligible");
  });

  it("runs Futures DCA rounds: opens, settles a take profit, opens the next round", async () => {
    const { cookie, owner } = await start();
    await openAndFund(cookie, owner, "300");
    const n = dcaNormalized("200000000");
    const p = (await plane("POST", "deploy/prepare", cookie, n, true)).json.data as PreparedOperation;
    await runOwnerOp(cookie, owner, p, { kind: "deploy", owner, amountMicro: n.amountMicro, swapsEnabled: false });
    const t0 = Date.now();
    await tickAt(t0);
    const s = { account: agentAccount(owner, p.agentId) };
    expect(s.account.positions[0]!.size).toBeGreaterThan(0);
    let view = (await plane("GET", "agents/" + p.agentId, cookie, undefined, true)).json.data as AgentView;
    expect(view.dca).toMatchObject({ roundNo: 1, roundPhase: "active", side: "long" });
    expect(view.dca!.adds.length).toBeGreaterThan(3);
    mark.SOL = 101.5; // above the 1.2 % take profit
    await tickAt(t0 + 3000);
    await tickAt(t0 + 6000);
    view = (await plane("GET", "agents/" + p.agentId, cookie, undefined, true)).json.data;
    expect(view.dca).toMatchObject({ roundNo: 2, roundsSettled: 1, roundPhase: "idle" });
    expect(Number(view.dca!.settledNetMicro)).toBeGreaterThan(0);
    await tickAt(t0 + 70_000);
    view = (await plane("GET", "agents/" + p.agentId, cookie, undefined, true)).json.data;
    expect(view.dca!.roundPhase).toBe("active");
  });

  it("runs several agents beside manual trading, each in its own account, and revokes one into the main account", async () => {
    const { cookie, owner } = await start();
    await openAndFund(cookie, owner, "300");
    const p = (await plane("POST", "deploy/prepare", cookie, gridNormalized("50000000"), true)).json.data as PreparedOperation;
    await runOwnerOp(cookie, owner, p, { kind: "deploy", owner, amountMicro: "50000000", swapsEnabled: false });
    // Manual trading is open beside the agent.
    const draft = { action: "order", symbol: "SOL", side: "buy", type: "market", margin: "10", leverage: 2, limitPrice: null, stopLoss: null, takeProfit: null, slippageBps: 100, id: null, postOnly: false };
    expect((await plane("POST", "manual/orders/validate", cookie, draft)).json.error).toBeUndefined();
    const s = sessionByOwner(owner)!;
    placeOrder(s.account, quotesNow(), { symbol: "SOL", side: "buy", type: "market", size: 0.2, leverage: 2, limitPrice: null, slippageBps: 100, reduceOnly: false, postOnly: false, source: "manual", takeProfit: null, stopLoss: null }, Date.now());
    expect(s.account.positions).toHaveLength(1);
    // A second agent starts over the open manual position, funded from the main account and then the wallet
    // (400 USDC there, as after a withdrawal).
    s.walletUsdc = 400;
    const n2 = dcaNormalized("1400000000");
    const p2 = (await plane("POST", "deploy/prepare", cookie, n2, true)).json.data as PreparedOperation;
    expect(BigInt(p2.expected.depositMicro ?? "0")).toBeGreaterThan(0n);
    await runOwnerOp(cookie, owner, p2, { kind: "deploy", owner, amountMicro: n2.amountMicro, swapsEnabled: false });
    await tickAt(Date.now());
    const agents = (await plane("GET", "owners/" + owner + "/agents", cookie, undefined, true)).json.data as AgentView[];
    expect(agents.filter((a) => a.state === "running")).toHaveLength(2);
    expect(agentAccount(owner, p2.agentId).positions).toHaveLength(1);
    expect(s.account.positions).toHaveLength(1); // the manual one, apart
    // Value is only moved, never made: wallet + main + agents stay near the start, less fees and spread.
    const q = quotesNow();
    const total = () => s.walletUsdc + valuation(s.account, q).equity + s.agents.reduce((t, a) => t + valuation(a.account, q).equity, 0);
    // 1,000 at the start, 300 deposited, 400 in the wallet.
    expect(total()).toBeGreaterThan(1695);
    expect(total()).toBeLessThanOrEqual(1700 + 1e-6);
    // Revoke the running DCA: its position closes at market and what is left moves to the main account.
    const before = valuation(s.account, q).equity;
    const r = (await plane("POST", "agents/" + p2.agentId + "/revoke/prepare", cookie, {}, true)).json.data as PreparedOperation;
    await runOwnerOp(cookie, owner, r, { kind: "revoke", owner, agentKey: p2.agentKey });
    expect(agentAccount(owner, p2.agentId).positions).toHaveLength(0);
    expect(agentAccount(owner, p2.agentId).collateral).toBeCloseTo(0, 6);
    expect(valuation(s.account, q).equity).toBeGreaterThan(before + 1350);
    expect(total()).toBeGreaterThan(1690);
  });
});

async function runSwap(cookie: string, owner: string, p: PreparedOperation, agent: AgentView) {
  const intent = { operationId: p.operationId, kind: p.kind, owner, agentId: p.agentId };
  expect((await agentCheck.POST(req("POST", "/api/agent/check", cookie, { ...intent, wire: p.transactions[0]!.base64 }))).status).toBe(200);
  const signed = await demoSignTransaction(owner, Uint8Array.from(Buffer.from(p.transactions[0]!.base64, "base64")));
  const decoded = getTransactionDecoder().decode(signed);
  expect(Object.keys(decoded.signatures)).toEqual([owner]);
  const s = await agentSend.POST(req("POST", "/api/agent/send", cookie, { ...intent, reviewedMessageBase64: p.expected.messageBase64, signedWire: Buffer.from(signed).toString("base64") }));
  expect(s.status).toBe(200);
  void agent;
}

describe("demo mode: limits", () => {
  it("keeps sessions within the cap and creation within the per-IP rate", async () => {
    const ip = "198.51.100.7";
    let refused = 0;
    for (let i = 0; i < 22; i++) {
      const res = await session.POST(req("POST", "/api/demo/session", null, { action: "start" }, { "x-real-ip": ip }));
      if (res.status === 429) refused += 1;
    }
    expect(refused).toBeGreaterThanOrEqual(1);
    expect(allSessions().length).toBeLessThanOrEqual(5000);
  });
});

describe("demo mode: public views stay labelled", () => {
  it("answers whether an address or agent id is a demo one, from the server's sessions", async () => {
    const pub = await import("../app/api/demo/public/route");
    const { publicTarget } = await import("../components/demo/DemoModeBar");
    const { cookie, owner } = await start();
    await openAndFund(cookie, owner, "100");
    const p = (await plane("POST", "deploy/prepare", cookie, gridNormalized("20000000"), true)).json.data as PreparedOperation;
    const ask = async (q: string) => ((await pub.GET(new Request(ORIGIN + "/api/demo/public?" + q)).json()) as { data: { demo: boolean } }).data.demo;
    expect(await ask("owner=" + owner)).toBe(true);
    expect(await ask("agent=" + p.agentId)).toBe(true);
    expect(await ask("owner=EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v")).toBe(false);
    expect(await ask("agent=ag_00000000-0000-4000-8000-000000000000")).toBe(false);
    expect(publicTarget("/marketplace/runs/" + p.agentId, "")).toEqual({ agent: p.agentId });
    expect(publicTarget("/marketplace/runs/" + p.agentId + "/copy", "")).toEqual({ agent: p.agentId });
    expect(publicTarget("/agent", "?ghost=" + owner)).toEqual({ owner });
    expect(publicTarget("/agent", "")).toBeNull();
  });
});
