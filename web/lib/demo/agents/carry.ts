// Demo Neutral Carry ("Arbitrage"), the live path with owner-signed swaps (src/workers/neutral-carry-live.ts actOwner,
// src/strategies/neutral-carry/swap-phase.ts): after the start the agent waits up to 30 minutes for the owner's swap
// into spot collateral (entry rule checked at the swap), then shorts the same size with a buy-back stop at 1.5 x the
// mark, re-anchored when the mark passes 0.8 x or falls under 8/15 of the trigger. The funding rule runs on Phoenix's
// hourly history; an exit holds "exit_needs_owner" (only the owner's swap back can exit). Stop: the owner signs the swap
// back, then the agent closes the short. Phoenix's automatic collateral sale (USDC debt above half the discounted spot)
// sells spot and the agent trims the short to match.
import { addTrigger, closePosition, floorTo, placeOrder, position, SPOT_DISCOUNT, swapSpot, type Quotes, type Symbol } from "../exchange";
import { dec, iso } from "../format";
import type { DemoState } from "../store";
import { SWAP_ASSETS, type SwapMarket } from "../../agent/swap";
import { aprFromHourly, decideFunding, fundingWindows } from "./funding";
import { finishAgent } from "./grid";
import { log, type DemoAgent } from "./types";

export const SWAP_IN_DEADLINE_MS = 30 * 60_000;
const STOP_MULT = 1.5;
const EVAL_MS = 60_000;

export interface CarrySim {
  phase: "awaiting_swap_in" | "hedging" | "hedged" | "awaiting_swap_out" | "closing" | "done";
  bufferBps: number;
  owned: number;
  remaining: number;
  unattributed: number;
  hedgeIncompleteSince: number | null;
  swapInDeadline: number | null;
  landedAt: number | null;
  enteredAt: number | null;
  lastEvalAt: number;
  lastEvaluableAt: number | null;
  exitHeld: boolean;
  regimeLeg: boolean;
}

export const HOLD_TEXT: Record<string, string> = {
  swap_in_pending: "Waiting for you to sign the swap into spot collateral.",
  swap_out_pending: "Waiting for you to sign the swap back to USDC.",
  exit_needs_owner: "Funding turned negative. Press Stop to exit; until then the position pays funding.",
  spot_residual: "A small spot balance is left after the swap back. Sign the swap for the rest, or sell it on phoenix.trade.",
  hedge_lost: "The short no longer covers your spot collateral (its stop fired, or Phoenix reduced it). Your spot is unhedged: press Stop to swap it back.",
  venue_unavailable: "Waiting for usable venue data or verified fills.",
};

function hold(a: DemoAgent, reason: string, now: number, state: DemoAgent["state"] = "held") {
  if (a.state === state && a.heldReason === reason) return;
  a.state = state;
  a.heldReason = reason;
  log(a, "held", HOLD_TEXT[reason] ?? reason.replace(/_/g, " "), now);
}

export function carryStart(a: DemoAgent, now: number, regimeLeg: boolean): CarrySim {
  const params = a.normalized.params as { bufferBps?: number } | undefined;
  return {
    phase: "awaiting_swap_in", bufferBps: Number(params?.bufferBps ?? 2000), owned: 0, remaining: 0, unattributed: 0, hedgeIncompleteSince: null,
    swapInDeadline: now + SWAP_IN_DEADLINE_MS, landedAt: null, enteredAt: null, lastEvalAt: 0, lastEvaluableAt: null, exitHeld: false, regimeLeg,
  };
}

export function carryView(sim: CarrySim | undefined) {
  if (!sim) return null;
  return {
    phase: sim.phase, owned: dec(sim.owned, 9), remaining: dec(sim.remaining, 9), unattributed: dec(sim.unattributed, 9), receiptMismatch: false,
    hedgeIncompleteSince: sim.hedgeIncompleteSince === null ? null : iso(sim.hedgeIncompleteSince), swapInDeadline: sim.swapInDeadline === null ? null : iso(sim.swapInDeadline),
  };
}

export async function carryEntryEligible(market: Symbol): Promise<boolean> {
  const w = await fundingWindows(market, Date.now());
  return !!w && decideFunding(w, false, Date.now(), null, null, null).action === "enter";
}

export function carrySwapIn(a: DemoAgent, base: number, usdcIn: number, now: number) {
  const sim = a.sim.carry as CarrySim;
  sim.owned = base;
  sim.remaining = base;
  sim.phase = "hedging";
  sim.landedAt = now;
  sim.swapInDeadline = null;
  a.state = "running";
  a.heldReason = null;
  log(a, "swapped", "Swapped " + dec(usdcIn, 2) + " USDC for " + dec(base, 6) + " " + SWAP_ASSETS[a.market as SwapMarket].symbol + " of spot collateral. The agent now opens the short.", now);
}

export function carrySwapOut(a: DemoAgent, sold: number, now: number, spotLeft: number) {
  const sim = a.sim.carry as CarrySim;
  sim.remaining = Math.max(0, sim.remaining - sold);
  if (spotLeft <= 1e-9) {
    sim.phase = "closing";
    a.heldReason = null;
    log(a, "swapped", "Swapped " + dec(sold, 6) + " " + SWAP_ASSETS[a.market as SwapMarket].symbol + " back to USDC. The agent now closes the short.", now);
  } else {
    a.heldReason = "spot_residual";
    log(a, "error", dec(spotLeft, 6) + " is still in your account after the swap back.", now);
  }
}

/** One carry tick for a standalone agent or a Smart Switch leg. Returns "done" once the leg is flat in USDC. */
export async function tickCarry(s: DemoState, a: DemoAgent, sim: CarrySim, q: Quotes, now: number, stopping: boolean): Promise<"running" | "done" | "expired"> {
  const acct = a.account;
  const quote = q[a.market];
  const spot = acct.spot[a.market] ?? 0;
  const p = position(acct, a.market);
  const short = p && p.size < 0 ? -p.size : 0;
  if (sim.phase === "done") return "done";
  if (sim.phase === "awaiting_swap_in") {
    if (stopping) {
      sim.phase = "done";
      return "done";
    }
    if (sim.swapInDeadline !== null && now > sim.swapInDeadline) {
      sim.phase = "done";
      return "expired";
    }
    return "running";
  }
  if (!quote) {
    if (a.state === "running") hold(a, "venue_unavailable", now);
    return "running";
  }
  // Phoenix's automatic collateral sale: USDC debt above half the discounted spot value.
  const discounted = spot * quote.mark * (1 - SPOT_DISCOUNT[a.market]);
  // USDC debt counts the short's unrealized loss, as Phoenix settles it against the USDC balance.
  const debt = -(acct.collateral + (p ? p.size * (quote.mark - p.entry) : 0));
  if (debt > 0 && debt * 2 > discounted && spot > 0) {
    const sell = Math.min(spot, (debt * 1.05) / quote.mark);
    swapSpot(acct, q, a.market, "sell", sell, now, "manual");
    sim.remaining = Math.max(0, sim.remaining - sell);
    const keep = floorTo(acct.spot[a.market] ?? 0, quote.lotDecimals);
    if (short > keep + 1e-9) placeOrder(acct, q, { symbol: a.market, side: "buy", type: "market", size: short - keep, leverage: quote.maxLeverage, reduceOnly: true, source: a.agentId }, now);
    log(a, "rebalanced", "Automatic sale of " + dec(sell, 6) + " " + a.market + " collateral by Phoenix. The agent trimmed the short to match.", now);
  }
  if (stopping && (sim.phase === "hedging" || sim.phase === "hedged")) {
    if ((acct.spot[a.market] ?? 0) > 1e-9) {
      sim.phase = "awaiting_swap_out";
      hold(a, "swap_out_pending", now, "stopping");
    } else sim.phase = "closing";
  }
  if (sim.phase === "hedging") {
    const target = floorTo(Math.min(sim.remaining, spot), quote.lotDecimals);
    const residual = floorTo(target - short, quote.lotDecimals);
    if (residual > 0) {
      if (sim.landedAt !== null && now - sim.landedAt > 120_000 && sim.hedgeIncompleteSince === null) {
        sim.hedgeIncompleteSince = now;
        log(a, "error", "The hedge is not complete yet: " + dec(residual, 6) + " " + a.market + " still to short. The agent keeps trying.", now);
      }
      try {
        placeOrder(acct, q, { symbol: a.market, side: "sell", type: "market", size: residual, leverage: quote.maxLeverage, slippageBps: 100, source: a.agentId }, now);
      } catch {
        return "running";
      }
    }
    const now2 = position(acct, a.market);
    const shortNow = now2 && now2.size < 0 ? -now2.size : 0;
    if (shortNow + 1e-9 >= target && target > 0) {
      addTrigger(acct, a.market, "stop_loss", quote.mark * STOP_MULT, now, a.agentId);
      sim.phase = "hedged";
      sim.enteredAt = now;
      sim.hedgeIncompleteSince = null;
      log(a, "opened", "Hedged: short " + dec(shortNow, 6) + " " + a.market + " against the spot collateral you bought.", now);
    }
    return "running";
  }
  if (sim.phase === "hedged") {
    const stop = acct.triggers.find((t) => t.symbol === a.market && t.kind === "stop_loss");
    if (short > 0 && (!stop || quote.mark > 0.8 * stop.price || quote.mark < (8 / 15) * stop.price)) {
      addTrigger(acct, a.market, "stop_loss", quote.mark * STOP_MULT, now, a.agentId);
      log(a, "rebalanced", "Placed a protective buy-back stop.", now);
    }
    const spotLots = floorTo(acct.spot[a.market] ?? 0, quote.lotDecimals);
    if (short + 1e-9 < spotLots - Math.pow(10, -quote.lotDecimals)) {
      if (a.heldReason !== "hedge_lost") hold(a, "hedge_lost", now);
      return "running";
    }
    if (a.state === "paused") return "running";
    if (now - sim.lastEvalAt >= EVAL_MS) {
      sim.lastEvalAt = now;
      const w = await fundingWindows(a.market, now);
      if (w) {
        const d = decideFunding(w, true, now, sim.enteredAt, sim.lastEvaluableAt, aprFromHourly(quote.fundingRate1h));
        if (!w.stale && w.d7 !== null && w.h24 !== null) sim.lastEvaluableAt = now;
        if (d.action === "exit" || d.action === "exit_now") {
          sim.exitHeld = true;
          hold(a, "exit_needs_owner", now);
        } else if (sim.exitHeld && d.action === "hold" && d.reason === "rules_met") {
          sim.exitHeld = false;
          a.state = "running";
          a.heldReason = null;
          log(a, "resumed", "Funding meets the rules again. The agent keeps the position.", now);
        }
      }
    }
    if (a.state === "held" && (a.heldReason === "venue_unavailable")) {
      a.state = "running";
      a.heldReason = null;
    }
    return "running";
  }
  if (sim.phase === "awaiting_swap_out") {
    if ((acct.spot[a.market] ?? 0) <= 1e-9) sim.phase = "closing";
    else {
      // Keep the short no larger than the spot it hedges while the owner signs.
      const spotLots = floorTo(acct.spot[a.market] ?? 0, quote.lotDecimals);
      if (short > spotLots + 1e-9) {
        try {
          placeOrder(acct, q, { symbol: a.market, side: "buy", type: "market", size: short - spotLots, leverage: quote.maxLeverage, reduceOnly: true, source: a.agentId }, now);
        } catch {
          // retry next tick
        }
      }
      return "running";
    }
  }
  if (sim.phase === "closing") {
    if (position(acct, a.market)) closePosition(acct, q, a.market, now, a.agentId, "close", 100);
    acct.triggers = acct.triggers.filter((t) => t.symbol !== a.market);
    sim.phase = "done";
    return "done";
  }
  return "running";
}

export async function stepCarry(s: DemoState, a: DemoAgent, q: Quotes, now: number) {
  const sim = a.sim.carry as CarrySim | undefined;
  if (!sim) return;
  a.request = "none";
  const stopping = a.state === "stopping";
  const before = sim.phase;
  const r = await tickCarry(s, a, sim, q, now, stopping);
  if (r === "expired") finishAgent(s, a, q, now, "The swap was not signed in time. The agent stopped; your USDC stays in your Phoenix account.");
  else if (r === "done") finishAgent(s, a, q, now, before === "awaiting_swap_in" ? "Stopped before the swap. Your USDC stays in your Phoenix account: withdraw it." : "Stopped in USDC.");
}
