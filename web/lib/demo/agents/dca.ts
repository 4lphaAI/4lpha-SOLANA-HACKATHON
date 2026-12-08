// Demo Futures DCA, the live round rules (src/strategies/futures-dca/{plan,engine}.ts): a round opens at market with
// the base order (inside 1 % of the anchor), places post-only adds at widening offsets away from the anchor, and keeps a
// take profit and a stop loss on the whole position from its average entry. A take profit settles the round (capital
// K += net) and the next round opens after a 60 s cooldown; a stop loss or the equity floor ends the agent.
import { addTrigger, cancelOrder, closePosition, floorTo, placeOrder, position, type Quotes } from "../exchange";
import { dec, iso, micro, price as fmtPrice } from "../format";
import type { DemoState } from "../store";
import { agentEquity } from "./run";
import { finishAgent, TOUCH_BPS } from "./grid";
import { log, type DemoAgent } from "./types";

const COOLDOWN_MS = 60_000;
const MAX_ROUND_USDC = 2000;
const MIN_ORDER_USDC = 5;

interface Add {
  k: number;
  price: number;
  size: number;
  orderId: string | null;
  filled: boolean;
}
interface Round {
  roundNo: number;
  result: "open" | "take_profit" | "ended";
  netMicro: string | null;
  openedAt: string | null;
  closedAt: string | null;
  openSignature: null;
}
export interface DcaSim {
  side: "long" | "short";
  leverage: number;
  stepBps: number;
  stepScalePct: number;
  adds: number;
  baseWeight: number;
  addWeight: number;
  takeProfitBps: number;
  stopLossBps: number;
  K: number;
  roundNo: number;
  roundPhase: "idle" | "opening" | "active" | "closing";
  phase: "running" | "paused" | "held" | "stopping" | "stopped" | "stopped_out";
  stopReason: "user_stop" | "stop_loss" | "equity_stop" | "venue_event" | null;
  heldReason: string | null;
  lastRefusal: string | null;
  anchor: number | null;
  basis: number | null;
  tp: number | null;
  sl: number | null;
  addList: Add[];
  roundsSettled: number;
  settledNet: number;
  rounds: Round[];
  cooldownUntil: number;
  roundStartEquity: number;
  equityFloor: number;
  openedAtMs: number | null;
  /** Highest fill id seen (fill ids only grow; the fill list itself is capped). */
  lastFillId: number;
}

export function dcaStart(a: DemoAgent, now: number) {
  const p = (a.normalized.params ?? {}) as Record<string, number>;
  const sim: DcaSim = {
    side: a.normalized.side === "short" ? "short" : "long", leverage: Number(p.leverage ?? 1), stepBps: Number(p.stepBps ?? 100), stepScalePct: Number(p.stepScalePct ?? 100),
    adds: Number(p.adds ?? 8), baseWeight: Number(p.baseWeight ?? 30), addWeight: Number(p.addWeight ?? 15), takeProfitBps: Number(p.takeProfitBps ?? 120), stopLossBps: Number(p.stopLossBps ?? 1200),
    K: a.amountUsdc, roundNo: 1, roundPhase: "idle", phase: "running", stopReason: null, heldReason: null, lastRefusal: null, anchor: null, basis: null, tp: null, sl: null,
    addList: [], roundsSettled: 0, settledNet: 0, rounds: [], cooldownUntil: now, roundStartEquity: a.amountUsdc, equityFloor: 0, openedAtMs: null, lastFillId: 0,
  };
  a.sim.dca = sim;
}

function bracket(sim: DcaSim, basis: number) {
  const long = sim.side === "long";
  return {
    tp: long ? basis * (1 + sim.takeProfitBps / 10_000) : basis * (1 - sim.takeProfitBps / 10_000),
    sl: long ? basis * (1 - sim.stopLossBps / 10_000) : basis * (1 + sim.stopLossBps / 10_000),
  };
}

/** Add prices at offsets o_k = o_(k-1) + step x scale^(k-1), away from the anchor. */
export function addPlan(sim: DcaSim, anchor: number, capital: number, lotDecimals: number): { baseSize: number; adds: Add[]; worstLoss: number } {
  const W = sim.baseWeight + sim.adds * sim.addWeight;
  const baseMargin = (capital * sim.baseWeight) / W;
  const addMargin = (capital * sim.addWeight) / W;
  const long = sim.side === "long";
  const worstBase = long ? anchor * 1.01 : anchor * 0.99;
  const baseSize = floorTo((baseMargin * sim.leverage) / (long ? worstBase : anchor), lotDecimals);
  const adds: Add[] = [];
  let o = 0;
  for (let k = 1; k <= sim.adds; k++) {
    o += (sim.stepBps / 10_000) * Math.pow(sim.stepScalePct / 100, k - 1);
    const price = long ? anchor * (1 - o) : anchor * (1 + o);
    const size = floorTo((addMargin * sim.leverage) / price, lotDecimals);
    if (size > 0 && price > 0 && size * price >= MIN_ORDER_USDC) adds.push({ k, price, size, orderId: null, filled: false });
  }
  // Worst loss: every add filled and the stop hit from the resulting basis, plus taker fees on the way out.
  const qty = baseSize + adds.reduce((s, x) => s + x.size, 0);
  const cost = baseSize * worstBase + adds.reduce((s, x) => s + x.size * x.price, 0);
  const basis = qty > 0 ? cost / qty : anchor;
  const stop = long ? basis * (1 - sim.stopLossBps / 10_000) : basis * (1 + sim.stopLossBps / 10_000);
  const worstLoss = qty * Math.abs(basis - stop) + (qty * stop * 3.5) / 10_000 + (cost * 3.5) / 10_000;
  return { baseSize, adds, worstLoss };
}

function cancelAdds(a: DemoAgent, sim: DcaSim, now: number) {
  for (const x of sim.addList) {
    if (x.orderId && a.account.orders.some((o) => o.id === x.orderId)) cancelOrder(a.account, x.orderId, now);
    if (!x.filled) x.orderId = null;
  }
}

function settleRound(a: DemoAgent, sim: DcaSim, result: Round["result"], net: number, now: number) {
  const r = sim.rounds.find((x) => x.roundNo === sim.roundNo);
  if (r) {
    r.result = result;
    r.netMicro = micro(net);
    r.closedAt = iso(now);
  }
}

export async function stepDca(s: DemoState, a: DemoAgent, q: Quotes, now: number) {
  const sim = a.sim.dca as DcaSim | undefined;
  if (!sim) return;
  const request = a.request;
  a.request = "none";
  const acct = a.account;
  const quote = q[a.market];
  if (request === "stop" || a.state === "stopping") {
    if (sim.phase !== "stopped" && sim.phase !== "stopped_out") {
      sim.phase = "stopping";
      sim.stopReason = sim.stopReason ?? "user_stop";
    }
  } else if (request === "pause" && sim.phase === "running") sim.phase = "paused";
  else if (request === "resume" && sim.phase === "paused") sim.phase = "running";

  // Closes by the bracket since the last tick.
  const newFills = acct.fills.filter((f) => Number(f.id) > sim.lastFillId && f.symbol === a.market);
  for (const f of acct.fills) if (Number(f.id) > sim.lastFillId) sim.lastFillId = Number(f.id);
  for (const x of sim.addList) if (x.orderId && !acct.orders.some((o) => o.id === x.orderId) && acct.fills.some((f) => f.orderId === x.orderId)) x.filled = true;
  const tpHit = newFills.some((f) => f.reason === "take_profit");
  const slHit = newFills.some((f) => f.reason === "stop_loss" || f.reason === "liquidation");
  if (sim.roundPhase === "active" && (tpHit || slHit) && !position(acct, a.market)) {
    cancelAdds(a, sim, now);
    const net = agentEquity(s, a, q) - sim.roundStartEquity;
    if (tpHit && !slHit) {
      settleRound(a, sim, "take_profit", net, now);
      sim.K += net;
      sim.roundsSettled += 1;
      sim.settledNet += net;
      sim.roundNo += 1;
      sim.roundPhase = "idle";
      sim.cooldownUntil = now + COOLDOWN_MS;
      sim.basis = sim.tp = sim.sl = sim.anchor = null;
      sim.addList = [];
      if (net < 0) sim.heldReason = "round_net_loss";
    } else {
      settleRound(a, sim, "ended", net, now);
      sim.phase = "stopped_out";
      sim.stopReason = newFills.some((f) => f.reason === "liquidation") ? "venue_event" : "stop_loss";
    }
  }
  if (sim.phase === "stopped_out" || sim.phase === "stopped") {
    acct.triggers = acct.triggers.filter((t) => t.symbol !== a.market);
    finishAgent(s, a, q, now, sim.stopReason === "user_stop" ? "Futures DCA stopped. The account is flat in USDC." : "Futures DCA ended at " + (sim.stopReason === "stop_loss" ? "its stop loss" : sim.stopReason === "equity_stop" ? "its equity floor" : "a Phoenix liquidation or settlement") + " (" + sim.stopReason + "). The account is flat in USDC. Deploy again to continue.");
    return;
  }
  if (!quote) return;
  // Equity floor.
  if (sim.phase !== "stopping" && sim.roundPhase === "active" && agentEquity(s, a, q) <= sim.equityFloor) {
    sim.phase = "stopping";
    sim.stopReason = "equity_stop";
  }
  if (sim.phase === "stopping") {
    cancelAdds(a, sim, now);
    for (const o of [...acct.orders].filter((o) => o.symbol === a.market)) cancelOrder(acct, o.id, now);
    if (position(acct, a.market)) closePosition(acct, q, a.market, now, a.agentId, "close", 100);
    acct.triggers = acct.triggers.filter((t) => t.symbol !== a.market);
    if (sim.roundPhase === "active") settleRound(a, sim, "ended", agentEquity(s, a, q) - sim.roundStartEquity, now);
    sim.phase = sim.stopReason === "user_stop" ? "stopped" : "stopped_out";
    finishAgent(s, a, q, now, sim.stopReason === "user_stop" ? "Futures DCA stopped. The account is flat in USDC." : "Futures DCA ended at its equity floor (equity_stop). The account is flat in USDC. Deploy again to continue.");
    return;
  }
  const p = position(acct, a.market);
  // Rebracket from the average entry whenever it moved (an add filled).
  if (p && sim.roundPhase === "active") {
    if (sim.basis === null || Math.abs(p.entry - sim.basis) / sim.basis > 1e-9) {
      sim.basis = p.entry;
      const b = bracket(sim, p.entry);
      sim.tp = b.tp;
      sim.sl = b.sl;
    }
    addTrigger(acct, a.market, "take_profit", sim.tp!, now, a.agentId);
    addTrigger(acct, a.market, "stop_loss", sim.sl!, now, a.agentId);
  }
  if (sim.phase === "paused" || sim.phase === "held" || sim.heldReason) {
    cancelAdds(a, sim, now);
    return;
  }
  if (sim.roundPhase === "idle" && now >= sim.cooldownUntil && !p) {
    const capital = Math.min(sim.K, agentEquity(s, a, q), MAX_ROUND_USDC);
    const plan = addPlan(sim, quote.mark, capital, quote.lotDecimals);
    if (!(plan.baseSize > 0) || plan.baseSize * quote.mark < MIN_ORDER_USDC) {
      sim.heldReason = "below_minimum";
      sim.lastRefusal = "below_minimum";
      return;
    }
    try {
      placeOrder(acct, q, { symbol: a.market, side: sim.side === "long" ? "buy" : "sell", type: "market", size: plan.baseSize, leverage: sim.leverage, slippageBps: 100, source: a.agentId }, now);
    } catch (e) {
      sim.lastRefusal = e instanceof Error ? e.message.slice(0, 80) : "refused";
      sim.cooldownUntil = now + 30_000;
      return;
    }
    const pos = position(acct, a.market);
    sim.anchor = quote.mark;
    sim.roundStartEquity = agentEquity(s, a, q);
    // The plane floors 1.5 x worst loss in micro-USDC; at USDC scale that floor is the exact value.
    sim.equityFloor = sim.roundStartEquity - (3 * plan.worstLoss) / 2;
    sim.addList = plan.adds;
    sim.roundPhase = "active";
    sim.openedAtMs = now;
    sim.basis = pos?.entry ?? quote.mark;
    const b = bracket(sim, sim.basis);
    sim.tp = b.tp;
    sim.sl = b.sl;
    if (pos) {
      addTrigger(acct, a.market, "take_profit", b.tp, now, a.agentId);
      addTrigger(acct, a.market, "stop_loss", b.sl, now, a.agentId);
    }
    sim.rounds.unshift({ roundNo: sim.roundNo, result: "open", netMicro: null, openedAt: iso(now), closedAt: null, openSignature: null });
    if (sim.rounds.length > 50) sim.rounds.length = 50;
    log(a, "opened", "Round " + sim.roundNo + ": " + sim.side + " " + dec(plan.baseSize, 6) + " " + a.market + " at about " + fmtPrice(sim.basis) + ", take profit " + fmtPrice(b.tp) + ", stop " + fmtPrice(b.sl) + ".", now);
    return;
  }
  // Adds: post-only, keeping the touch margin, nearest first.
  if (sim.roundPhase === "active" && p) {
    const bestAsk = quote.asks?.[0]?.price ?? quote.mark;
    const bestBid = quote.bids?.[0]?.price ?? quote.mark;
    for (const x of sim.addList) {
      if (x.filled || x.orderId) continue;
      const side = sim.side === "long" ? "buy" : "sell";
      const ok = side === "buy" ? x.price * (1 + TOUCH_BPS / 10_000) <= bestAsk : x.price >= bestBid * (1 + TOUCH_BPS / 10_000);
      if (!ok) continue;
      try {
        const r = placeOrder(acct, q, { symbol: a.market, side, type: "limit", size: x.size, limitPrice: x.price, leverage: sim.leverage, postOnly: true, source: a.agentId, tag: "dca:" + x.k }, now);
        if (r.resting) x.orderId = r.orderId;
        else x.filled = true;
      } catch {
        // try again next tick
      }
    }
  }
}

export function dcaView(a: DemoAgent, _now: number) {
  const sim = a.sim.dca as DcaSim | undefined;
  if (!sim) return null;
  return {
    roundNo: sim.roundNo, roundPhase: sim.roundPhase, phase: sim.phase, heldReason: sim.heldReason, stopReason: sim.stopReason, lastRefusal: sim.lastRefusal, side: sim.side,
    addsTotal: sim.addList.length, addsFilled: sim.addList.filter((x) => x.filled).length, adds: sim.addList.map((x) => ({ k: x.k, price: fmtPrice(x.price), filled: x.filled })),
    basisPrice: sim.basis === null ? null : fmtPrice(sim.basis), takeProfitPrice: sim.tp === null ? null : fmtPrice(sim.tp), stopLossPrice: sim.sl === null ? null : fmtPrice(sim.sl),
    roundsSettled: sim.roundsSettled, settledNetMicro: micro(sim.settledNet), capitalMicro: micro(sim.K), observedSlot: String(Math.floor(Date.now() / 400)), rounds: sim.rounds,
  };
}
