// Demo Grid: the live Grid rules (src/strategies/grid/{plan,engine}.ts) on the demo account, without slots and journals.
// Plan: G + 1 price lines from lower to upper, the line nearest the mark left empty, buys below it and sells above it,
// lotsPerLevel = floor(leverage x amount / (G x mark)). A filled buy re-arms a sell one line up; a filled sell re-arms a
// buy one line down. Post-only orders keep a touch margin of 5 bps from the book. A reduce-only backstop sits at the stop
// price on the losing side of any position. Range stop (mark at or beyond a stop price) and equity stop
// (agent equity <= amount - 1.5 x worst loss at the stops) flatten the account. Pause cancels the resting orders and
// keeps the position and its backstop.
import { addTrigger, cancelOrder, closePosition, floorTo, placeOrder, position, type Quotes } from "../exchange";
import type { DemoState } from "../store";
import { agentEquity } from "./run";
import { log, type DemoAgent } from "./types";

export const TOUCH_BPS = 5;
const PLACE_PER_TICK = 8;
const MAKER_BPS = 0.5;
const STOP_EXIT_BPS = 15.5;

interface Slot {
  k: number;
  price: number;
  side: "buy" | "sell" | null;
  state: "idle" | "pending" | "resting";
  orderId: string | null;
}
export interface GridSim {
  lower: number;
  upper: number;
  G: number;
  step: number;
  stopLower: number;
  stopUpper: number;
  leverage: number;
  lots: number;
  lotDecimals: number;
  emptySlot: number;
  maxLong: number;
  maxShort: number;
  worstLoss: number;
  amount: number;
  slots: Slot[];
  phase: "running" | "paused" | "held" | "stopping" | "stopped" | "stopped_out";
  stopReason: "user_stop" | "range_stop" | "equity_stop" | "venue_event" | null;
  holdReason: string | null;
  /** Smart Switch leg: the regime agent owns this grid and decides what happens after a stop. */
  leg?: boolean;
}

export interface GridInput {
  lower: number;
  upper: number;
  G: number;
  stopLower: number;
  stopUpper: number;
  leverage: number;
  amount: number;
}

/** Builds the live plan at the current mark. Returns a reason string when the plan cannot start. */
export function planGrid(inp: GridInput, mark: number, lotDecimals: number): GridSim | string {
  const step = (inp.upper - inp.lower) / inp.G;
  if (!(step > 0) || (step / inp.upper) * 10_000 < 25) return "The grid step is too small.";
  let emptySlot = 0;
  let best = Infinity;
  for (let k = 0; k <= inp.G; k++) {
    const d = Math.abs(inp.lower + k * step - mark);
    if (d < best - 1e-12) {
      best = d;
      emptySlot = k;
    }
  }
  if (!(inp.lower < mark && mark < inp.upper) || emptySlot < 1 || emptySlot > inp.G - 1) return "The price is outside the grid range.";
  const lots = floorTo((inp.leverage * inp.amount) / (inp.G * mark), lotDecimals);
  if (!(lots > 0)) return "The amount is below one lot per order.";
  const slots: Slot[] = [];
  let longWalk = 0;
  let shortWalk = 0;
  for (let k = 0; k <= inp.G; k++) {
    const price = inp.lower + k * step;
    const side = k < emptySlot ? "buy" : k > emptySlot ? "sell" : null;
    slots.push({ k, price, side, state: side ? "pending" : "idle", orderId: null });
    if (side === "buy") longWalk += (price - inp.stopLower) * lots;
    if (side === "sell") shortWalk += (inp.stopUpper - price) * lots;
  }
  const maxLong = emptySlot * lots;
  const maxShort = (inp.G - emptySlot) * lots;
  const costs = (n: number, stop: number) => (n * inp.upper * MAKER_BPS) / 10_000 + (n * stop * STOP_EXIT_BPS) / 10_000;
  const worstLoss = Math.max(longWalk + costs(maxLong, inp.stopLower), shortWalk + costs(maxShort, inp.stopUpper));
  return { ...inp, step, lots, lotDecimals, emptySlot, maxLong, maxShort, worstLoss, slots, phase: "running", stopReason: null, holdReason: null };
}

export function gridInputOf(n: Record<string, unknown>): GridInput | null {
  const range = n.range as { lowerPrice?: string; upperPrice?: string; gridCount?: number } | undefined;
  const stops = n.stops as { lowerPrice?: string; upperPrice?: string } | undefined;
  const params = n.params as { leverage?: number } | undefined;
  const lower = Number(range?.lowerPrice);
  const upper = Number(range?.upperPrice);
  const G = Number(range?.gridCount);
  const stopLower = Number(stops?.lowerPrice);
  const stopUpper = Number(stops?.upperPrice);
  const amount = Number(n.amountMicro) / 1e6;
  if (![lower, upper, G, stopLower, stopUpper, amount].every((x) => Number.isFinite(x) && x > 0) || !Number.isInteger(G) || G < 2) return null;
  return { lower, upper, G, stopLower, stopUpper, leverage: Math.max(1, Number(params?.leverage ?? 1)), amount };
}

function cancelAll(a: DemoAgent, g: GridSim, now: number) {
  for (const slot of g.slots) {
    if (slot.state === "resting" && slot.orderId) {
      try {
        cancelOrder(a.account, slot.orderId, now);
      } catch {
        // Already gone (filled this tick): the fill pass re-arms it next time.
      }
      slot.state = slot.side ? "pending" : "idle";
      slot.orderId = null;
    }
  }
}

function rearm(g: GridSim, k: number, side: "buy" | "sell") {
  const t = g.slots[k];
  if (!t) return;
  if (t.state === "resting") return;
  t.side = side;
  t.state = "pending";
  t.orderId = null;
}

/** One tick of a Grid (standalone agent or Smart Switch leg). Returns true once the grid is flat and finished. */
export async function tickGrid(s: DemoState, a: DemoAgent, g: GridSim, q: Quotes, now: number, request: DemoAgent["request"]): Promise<boolean> {
  const quote = q[a.market];
  const acct = a.account;
  if (request === "stop" && g.phase !== "stopped" && g.phase !== "stopped_out") {
    g.phase = "stopping";
    g.stopReason = g.stopReason ?? "user_stop";
  } else if (request === "pause" && g.phase === "running") g.phase = "paused";
  else if (request === "resume" && g.phase === "paused") g.phase = "running";
  if (g.phase === "stopped" || g.phase === "stopped_out") return true;
  // Fills: a resting order no longer on the book filled (our own cancels clear orderId first).
  for (const slot of g.slots) {
    if (slot.state !== "resting" || !slot.orderId) continue;
    if (acct.orders.some((o) => o.id === slot.orderId)) continue;
    const filled = acct.fills.some((f) => f.orderId === slot.orderId);
    const side = slot.side;
    slot.state = "idle";
    slot.orderId = null;
    if (filled && side === "buy") rearm(g, slot.k + 1, "sell");
    else if (filled && side === "sell") rearm(g, slot.k - 1, "buy");
    else if (!filled && side) slot.state = "pending";
  }
  if (!quote) return false;
  const p = position(acct, a.market);
  // A position closed by the backstop or by liquidation ends the grid like the live venue event.
  if (g.phase !== "stopping" && acct.fills.some((f) => f.symbol === a.market && f.at > a.startedAt! && (f.reason === "stop_loss" || f.reason === "liquidation") && f.at >= now - 10_000)) {
    g.phase = "stopping";
    g.stopReason = "range_stop";
  }
  if (g.phase !== "stopping") {
    if (quote.mark <= g.stopLower || quote.mark >= g.stopUpper) {
      g.phase = "stopping";
      g.stopReason = "range_stop";
      log(a, "held", "The price reached the grid's stop. The grid closes and the account goes to USDC.", now);
    } else if (agentEquity(s, a, q) <= g.amount - (3 * g.worstLoss) / 2) {
      g.phase = "stopping";
      g.stopReason = "equity_stop";
      log(a, "held", "The agent's equity reached its floor. The grid closes and the account goes to USDC.", now);
    }
  }
  if (g.phase === "stopping") {
    cancelAll(a, g, now);
    for (const o of [...acct.orders].filter((o) => o.symbol === a.market)) cancelOrder(acct, o.id, now);
    if (position(acct, a.market)) closePosition(acct, q, a.market, now, a.agentId, "close", 100);
    acct.triggers = acct.triggers.filter((t) => t.symbol !== a.market);
    g.phase = g.stopReason === "user_stop" ? "stopped" : "stopped_out";
    return true;
  }
  // Backstop on the losing side of the position.
  if (p) {
    const want = p.size > 0 ? g.stopLower : g.stopUpper;
    const have = acct.triggers.find((t) => t.symbol === a.market && t.kind === "stop_loss");
    if (!have || Math.abs(have.price - want) > 1e-9) addTrigger(acct, a.market, "stop_loss", want, now, a.agentId);
  }
  if (g.phase === "paused" || g.phase === "held") {
    cancelAll(a, g, now);
    return false;
  }
  // Placement: pending lines nearest the mark first, inside the exposure limits and the touch margin.
  const bestAsk = quote.asks?.[0]?.price ?? quote.mark;
  const bestBid = quote.bids?.[0]?.price ?? quote.mark;
  const pos = p?.size ?? 0;
  let openBuy = 0;
  let openSell = 0;
  for (const o of acct.orders) {
    if (o.symbol !== a.market) continue;
    if (o.side === "buy") openBuy += o.size - o.filled;
    else openSell += o.size - o.filled;
  }
  const eligible = g.slots
    .filter((x) => x.state === "pending" && x.side)
    .filter((x) => (x.side === "buy" ? x.price * (1 + TOUCH_BPS / 10_000) <= bestAsk : x.price >= bestBid * (1 + TOUCH_BPS / 10_000)))
    .sort((x, y) => Math.abs(x.price - quote.mark) - Math.abs(y.price - quote.mark));
  let placed = 0;
  for (const slot of eligible) {
    if (placed >= PLACE_PER_TICK) break;
    const fits = slot.side === "buy" ? pos + openBuy + g.lots <= g.maxLong + 1e-9 : -pos + openSell + g.lots <= g.maxShort + 1e-9;
    if (!fits) continue;
    try {
      const r = placeOrder(acct, q, { symbol: a.market, side: slot.side!, type: "limit", size: g.lots, limitPrice: slot.price, leverage: g.leverage, postOnly: true, source: a.agentId, tag: "grid:" + slot.k }, now);
      if (r.resting) {
        slot.state = "resting";
        slot.orderId = r.orderId;
        if (slot.side === "buy") openBuy += g.lots;
        else openSell += g.lots;
      }
      placed += 1;
    } catch {
      // A cross or a margin refusal: try again next tick.
    }
  }
  return false;
}

export async function stepGrid(s: DemoState, a: DemoAgent, q: Quotes, now: number) {
  const g = a.sim.grid as GridSim | undefined;
  if (!g) {
    // Held at the start (no price or no plan): Stop ends it; otherwise the plan is tried again on each tick.
    if (a.state === "stopping" || a.request === "stop") {
      a.request = "none";
      finishAgent(s, a, q, now, "Grid stopped. The account is flat in USDC.");
      return;
    }
    const inp = gridInputOf(a.normalized);
    const quote = q[a.market];
    if (!inp || !quote || a.state === "paused") return;
    const plan = planGrid(inp, quote.mark, quote.lotDecimals);
    if (typeof plan === "string") return;
    a.sim.grid = plan;
    a.state = "running";
    a.heldReason = null;
    log(a, "resumed", "Live prices are back. The grid starts.", now);
    return;
  }
  const request = a.request;
  a.request = "none";
  if (request === "pause" && a.state === "running") {
    a.state = "paused";
    log(a, "paused", "Owner paused strategy.", now);
  } else if (request === "resume" && a.state === "paused") {
    a.state = "running";
    log(a, "resumed", "Owner resumed strategy.", now);
  } else if (request === "stop") a.state = "stopping";
  const done = await tickGrid(s, a, g, q, now, request);
  if (done) finishAgent(s, a, q, now, "Grid stopped. The account is flat in USDC.");
}

/** Ends an agent: valuation frozen at the flat account, row stopped. */
export function finishAgent(s: DemoState, a: DemoAgent, q: Quotes, now: number, text: string) {
  a.equityUsdc = agentEquity(s, a, q);
  a.valuationAt = now;
  a.finalEquity = true;
  a.state = "stopped";
  a.heldReason = null;
  a.stoppedAt = now;
  log(a, "stopped", text, now);
}
