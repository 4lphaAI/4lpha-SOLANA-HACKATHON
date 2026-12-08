// Demo Smart Switch (plane id "regime"), the live rules (src/strategies/regime/*, src/workers/regime.ts): ADX(14) on
// complete 4 h mark candles, below 20 is range and above 25 is trend, a change needs 3 confirming candles. Range runs a
// Grid leg (half width 12 x ATR, clamped to 3..25 %, up to 10 lines a side, 1x, stops 2 steps outside); trend runs the
// Arbitrage leg (owner-signed swaps) when the funding rule says enter, otherwise the agent waits in USDC. Decisions are
// taken at most every 60 s: in USDC at each new hour, in a leg at each 4 h close.
import { deps } from "../deps";
import { valuation, type Quotes } from "../exchange";
import { dec, iso, price as fmtPrice } from "../format";
import type { DemoState } from "../store";
import { aprFromHourly, decideFunding, fundingWindows, RULES } from "./funding";
import { carryStart, carrySwapIn, carrySwapOut, tickCarry, type CarrySim } from "./carry";
import { finishAgent, planGrid, tickGrid, type GridSim } from "./grid";
import { agentEquity } from "./run";
import { log, type DemoAgent } from "./types";

const PERIOD = 14;
const RANGE_BELOW = 20;
const TREND_ABOVE = 25;
const CONFIRM = 3;
const EVAL_MS = 60_000;
const HOUR = 3_600_000;
const BUCKET = 4 * HOUR;
const NAME: Record<string, string> = { grid: "Grid", carry: "Arbitrage", flat: "USDC" };

export interface RegimeSim {
  mode: "grid" | "carry" | "flat";
  legPhase: "idle" | "starting" | "running" | "exiting";
  regime: "range" | "trend" | "unknown" | null;
  adx: number | null;
  atr: number | null;
  fundingApr7d: number | null;
  target: "grid" | "carry" | "flat" | "hold" | null;
  reason: string | null;
  decidedAt: number | null;
  nextCheckAt: number | null;
  lastSwitch: { at: string; from: string; to: string; price: string | null } | null;
  lastEvalAt: number;
  lastBucket: number | null;
  lastHour: number | null;
  lastGridStopMs: number;
  carryEnteredAt: number | null;
  pendingTarget: "grid" | "carry" | "flat" | null;
}

export function regimeStart(a: DemoAgent, now: number) {
  const sim: RegimeSim = {
    mode: "flat", legPhase: "idle", regime: null, adx: null, atr: null, fundingApr7d: null, target: null, reason: null, decidedAt: null, nextCheckAt: now,
    lastSwitch: null, lastEvalAt: 0, lastBucket: null, lastHour: null, lastGridStopMs: 0, carryEnteredAt: null, pendingTarget: null,
  };
  a.sim.regime = sim;
}

interface Bar {
  time: number;
  high: number;
  low: number;
  close: number;
}

/** Wilder ADX and ATR over 4 h bars (oldest first). */
export function adxAtr(bars: readonly Bar[], n = PERIOD): { adx: number[]; atr: number[] } {
  const tr: number[] = [];
  const pdm: number[] = [];
  const mdm: number[] = [];
  for (let i = 1; i < bars.length; i++) {
    const b = bars[i]!;
    const p = bars[i - 1]!;
    tr.push(Math.max(b.high - b.low, Math.abs(b.high - p.close), Math.abs(b.low - p.close)));
    const up = b.high - p.high;
    const down = p.low - b.low;
    pdm.push(up > down && up > 0 ? up : 0);
    mdm.push(down > up && down > 0 ? down : 0);
  }
  const adx: number[] = [];
  const atr: number[] = [];
  if (tr.length < 2 * n) return { adx, atr };
  let sTr = tr.slice(0, n).reduce((s, x) => s + x, 0) / n;
  let sP = pdm.slice(0, n).reduce((s, x) => s + x, 0) / n;
  let sM = mdm.slice(0, n).reduce((s, x) => s + x, 0) / n;
  const dx: number[] = [];
  for (let i = n; i < tr.length; i++) {
    if (i > n) {
      sTr = (sTr * (n - 1) + tr[i]!) / n;
      sP = (sP * (n - 1) + pdm[i]!) / n;
      sM = (sM * (n - 1) + mdm[i]!) / n;
    }
    const pdi = sTr > 0 ? (100 * sP) / sTr : 0;
    const mdi = sTr > 0 ? (100 * sM) / sTr : 0;
    dx.push(pdi + mdi > 0 ? (100 * Math.abs(pdi - mdi)) / (pdi + mdi) : 0);
    atr.push(sTr);
  }
  let a = dx.slice(0, n).reduce((s, x) => s + x, 0) / n;
  for (let i = 0; i < dx.length; i++) {
    if (i === n - 1) adx.push(a);
    else if (i >= n) {
      a = (a * (n - 1) + dx[i]!) / n;
      adx.push(a);
    }
  }
  return { adx, atr };
}

/** Regime with 3-candle confirmation over the ADX series; starts unknown. */
export function classify(adx: readonly number[]): "range" | "trend" | "unknown" {
  let current: "range" | "trend" | "unknown" = "unknown";
  let pending: "range" | "trend" | null = null;
  let count = 0;
  for (const x of adx) {
    const raw: "range" | "trend" | "unknown" = x < RANGE_BELOW ? "range" : x > TREND_ABOVE ? "trend" : current;
    if (raw === current || raw === "unknown") {
      pending = null;
      count = 0;
      continue;
    }
    if (raw === pending) count += 1;
    else {
      pending = raw;
      count = 1;
    }
    if (count >= CONFIRM) {
      current = raw;
      pending = null;
      count = 0;
    }
  }
  return current;
}

async function readRegime(a: DemoAgent, now: number) {
  const raw = await deps().candles4h(a.market);
  const complete = raw.filter((b) => b.time * 1000 + BUCKET <= now - 120_000);
  const { adx, atr } = adxAtr(complete.map((b) => ({ time: b.time, high: b.high, low: b.low, close: b.close })));
  return { regime: adx.length ? classify(adx) : ("unknown" as const), adx: adx.at(-1) ?? null, atr: atr.at(-1) ?? null, bucket: complete.at(-1) ? complete.at(-1)!.time * 1000 : null };
}

function gridLeg(a: DemoAgent, s: DemoState, q: Quotes, atr: number, amount: number): GridSim | string {
  const quote = q[a.market];
  if (!quote) return "Phoenix price is stale. Retrying.";
  if (amount < 10) return "Equity is below 10 USDC. Grid cannot start.";
  const halfWidthBps = Math.min(2500, Math.max(300, Math.round(((12 * atr) / quote.mark) * 10_000)));
  for (let n = 10; n >= 1; n--) {
    const step = (quote.mark * halfWidthBps) / (10_000 * n);
    const lower = quote.mark - n * step;
    const upper = quote.mark + n * step;
    const plan = planGrid({ lower, upper, G: 2 * n, stopLower: lower - 2 * step, stopUpper: upper + 2 * step, leverage: 1, amount }, quote.mark, quote.lotDecimals);
    if (typeof plan !== "string") return { ...plan, leg: true };
    if (!/lot|step/.test(plan)) return "The grid could not be built at this price.";
  }
  return "The amount is below one lot per order.";
}

function switchTo(a: DemoAgent, sim: RegimeSim, to: RegimeSim["mode"], price: number | null, now: number) {
  sim.lastSwitch = { at: iso(now), from: sim.mode, to, price: price === null ? null : fmtPrice(price) };
  sim.mode = to;
}

async function startTarget(s: DemoState, a: DemoAgent, sim: RegimeSim, q: Quotes, now: number, target: "grid" | "carry") {
  const quote = q[a.market];
  if (target === "grid") {
    if (sim.atr === null) {
      sim.reason = "No usable ATR yet.";
      return;
    }
    if (now - sim.lastGridStopMs < HOUR && Math.floor(now / HOUR) === Math.floor(sim.lastGridStopMs / HOUR)) {
      sim.reason = "Grid stopped out. Next start after the hour.";
      return;
    }
    const amount = Math.min(valuation(a.account, q).equity, a.amountUsdc);
    const leg = gridLeg(a, s, q, sim.atr, Math.floor(amount * 1e6) / 1e6);
    if (typeof leg === "string") {
      sim.reason = leg;
      return;
    }
    a.sim.grid = leg;
    sim.legPhase = "running";
    switchTo(a, sim, "grid", quote?.mark ?? null, now);
    log(a, "regime_switch", "Grid started: " + fmtPrice(leg.lower) + " to " + fmtPrice(leg.upper) + ", " + leg.G + " grids of " + dec(leg.lots, 6) + " " + a.market + ". " + (sim.reason ?? ""), now);
    return;
  }
  // Arbitrage offer: the owner signs the swap within 30 minutes.
  const carry = carryStart(a, now, true);
  a.sim.carry = carry;
  sim.legPhase = "starting";
  a.state = "held";
  a.heldReason = "swap_in_pending";
  log(a, "regime_switch", (sim.reason ?? "") + " Sign the swap to start Arbitrage (30 minutes).", now);
}

export function regimeSwapIn(a: DemoAgent, base: number, now: number) {
  const sim = a.sim.regime as RegimeSim;
  carrySwapIn(a, base, 0, now);
  a.activity.pop();
  switchTo(a, sim, "carry", null, now);
  sim.legPhase = "running";
  sim.carryEnteredAt = now;
  log(a, "regime_switch", "Swap landed. Arbitrage started.", now);
}

export function regimeSwapOut(a: DemoAgent, sold: number, now: number, spotLeft: number) {
  carrySwapOut(a, sold, now, spotLeft);
}

export async function stepRegime(s: DemoState, a: DemoAgent, q: Quotes, now: number) {
  const sim = a.sim.regime as RegimeSim | undefined;
  if (!sim) return;
  const request = a.request;
  a.request = "none";
  const ownerStop = a.state === "stopping" && !(a.sim.switchExit as boolean | undefined);
  // Grid leg.
  const grid = a.sim.grid as GridSim | undefined;
  if (sim.mode === "grid" && grid) {
    const legRequest = ownerStop || sim.legPhase === "exiting" ? "stop" : a.state === "paused" ? "pause" : request === "resume" ? "resume" : "none";
    if (legRequest === "stop" && grid.phase !== "stopping" && grid.phase !== "stopped" && grid.phase !== "stopped_out") grid.stopReason = ownerStop ? "user_stop" : "user_stop";
    if (a.state !== "paused" && grid.phase === "paused") grid.phase = "running";
    const done = await tickGrid(s, a, grid, q, now, legRequest);
    if (done) {
      const rangeStop = grid.phase === "stopped_out" && sim.legPhase !== "exiting" && !ownerStop;
      if (rangeStop) sim.lastGridStopMs = now;
      a.sim.grid = undefined;
      switchTo(a, sim, "flat", q[a.market]?.mark ?? null, now);
      sim.legPhase = "idle";
      if (ownerStop) {
        log(a, "regime_switch", "Grid closed for Stop.", now);
        finishAgent(s, a, q, now, "Smart Switch stopped. The account is flat in USDC.");
        return;
      }
      log(a, "regime_switch", rangeStop ? "Grid stopped out. Waiting in USDC." : sim.pendingTarget === "carry" ? "Grid closed. Arbitrage leg not active yet: waiting in USDC." : "Grid closed. Waiting in USDC.", now);
    }
    if (sim.mode === "grid") return;
  }
  // Arbitrage leg (offer, hedge, exit through the owner's swap back).
  const carry = a.sim.carry as CarrySim | undefined;
  if (carry && carry.phase !== "done") {
    const exiting = ownerStop || !!(a.sim.switchExit as boolean | undefined);
    const r = await tickCarry(s, a, carry, q, now, exiting && a.state === "stopping");
    if (r === "expired") {
      a.sim.carry = undefined;
      sim.legPhase = "idle";
      a.state = "running";
      a.heldReason = null;
      log(a, "regime_switch", "The swap was not signed in time. Waiting in USDC.", now);
    } else if (r === "done") {
      a.sim.carry = undefined;
      sim.legPhase = "idle";
      if (sim.mode === "carry") switchTo(a, sim, "flat", q[a.market]?.mark ?? null, now);
      if (ownerStop || a.state === "stopping" && !(a.sim.switchExit as boolean | undefined)) {
        finishAgent(s, a, q, now, "Smart Switch stopped. The account is flat in USDC.");
        return;
      }
      a.sim.switchExit = false;
      a.state = "running";
      a.heldReason = null;
      log(a, "regime_switch", "Arbitrage closed. Waiting in USDC.", now);
    } else if (carry.phase === "hedged" && a.heldReason === "exit_needs_owner" && !(a.sim.switchExit as boolean | undefined)) {
      // The leg cannot exit by itself: Smart Switch asks the owner to sign the swap back.
      a.sim.switchExit = true;
      sim.legPhase = "exiting";
      a.state = "stopping";
      a.heldReason = null;
      log(a, "regime_switch", "Switching to USDC: Funding turned negative. Sign the swap back.", now);
    }
    if (a.sim.carry) return;
  }
  if (ownerStop) {
    finishAgent(s, a, q, now, "Smart Switch stopped. The account is flat in USDC.");
    return;
  }
  if (a.state === "paused") {
    sim.reason = "Paused. No new mode starts.";
    return;
  }
  if (now - sim.lastEvalAt < EVAL_MS) return;
  sim.lastEvalAt = now;
  let r;
  try {
    r = await readRegime(a, now);
  } catch {
    sim.reason = "Phoenix data unavailable. Retrying.";
    return;
  }
  const w = await fundingWindows(a.market, now);
  const quote = q[a.market];
  sim.regime = r.regime;
  sim.adx = r.adx;
  sim.atr = r.atr;
  sim.fundingApr7d = w?.d7 ?? null;
  sim.decidedAt = now;
  const hour = Math.floor(now / HOUR) * HOUR;
  sim.nextCheckAt = sim.mode === "flat" ? hour + HOUR + 120_000 : (r.bucket ?? hour) + 2 * BUCKET + 120_000;
  const d = w ? decideFunding(w, false, now, null, null, quote ? aprFromHourly(quote.fundingRate1h) : null) : null;
  const carryOk = !!d && d.action === "enter" && (w!.h24 === null || w!.h24 >= RULES.panic24h);
  sim.reason = r.regime === "unknown" ? "Waiting for 3 confirming candles." : r.regime === "range" ? "Range: ADX " + (r.adx ?? 0).toFixed(1) + " below 25." : carryOk ? "Trend: ADX " + (r.adx ?? 0).toFixed(1) + ", funding high enough." : "Trend: ADX " + (r.adx ?? 0).toFixed(1) + ", funding too low.";
  if (sim.lastHour === null) {
    sim.lastHour = hour;
    sim.lastBucket = r.bucket;
    sim.target = "hold";
    sim.reason = "First check done. Next check within the hour.";
    return;
  }
  const boundary = sim.mode === "flat" ? hour !== sim.lastHour : r.bucket !== sim.lastBucket;
  if (!boundary) return;
  sim.lastHour = hour;
  sim.lastBucket = r.bucket;
  if (r.regime === "unknown") {
    sim.target = "hold";
    return;
  }
  let target: "grid" | "carry" | "flat";
  if (sim.mode === "carry") target = r.regime === "range" && sim.carryEnteredAt !== null && now - sim.carryEnteredAt >= 168 * HOUR ? "grid" : "carry";
  else target = r.regime === "range" ? "grid" : carryOk ? "carry" : "flat";
  sim.target = target;
  if (target === sim.mode) return;
  if (sim.mode === "grid") {
    sim.legPhase = "exiting";
    sim.pendingTarget = target;
    log(a, "regime_switch", "Switching to " + NAME[target] + ": " + sim.reason + " Closing the grid.", now);
    return;
  }
  if (sim.mode === "carry") {
    a.sim.switchExit = true;
    sim.legPhase = "exiting";
    a.state = "stopping";
    log(a, "regime_switch", "Switching to " + NAME[target] + ": " + sim.reason + " Sign the swap back.", now);
    return;
  }
  if (target === "grid" || target === "carry") await startTarget(s, a, sim, q, now, target);
}

export function regimeView(a: DemoAgent, _now: number) {
  const sim = a.sim.regime as RegimeSim | undefined;
  if (!sim) return null;
  const g = a.sim.grid as GridSim | undefined;
  return {
    mode: sim.mode, legPhase: sim.legPhase, regime: sim.regime, adx: sim.adx === null ? null : Math.round(sim.adx * 10) / 10, fundingApr7d: sim.fundingApr7d === null ? null : sim.fundingApr7d.toFixed(4),
    target: sim.target, reason: sim.reason, source: "rules", testMode: false, decidedAt: sim.decidedAt === null ? null : iso(sim.decidedAt), nextCheckAt: sim.nextCheckAt === null ? null : iso(sim.nextCheckAt),
    lastSwitch: sim.lastSwitch,
    grid: g ? { lowerPrice: fmtPrice(g.lower), upperPrice: fmtPrice(g.upper), gridCount: g.G, stopLowerPrice: fmtPrice(g.stopLower), stopUpperPrice: fmtPrice(g.stopUpper), qtyPerOrder: dec(g.lots, 6) } : null,
    carry: a.sim.carry ? "active" : "not_active",
  };
}

export { agentEquity };
