// Runs demo agents each tick and answers the questions every route needs: which agent is active, and its valuation.
import { valuation, type Quotes } from "../exchange";
import { allSessions, type DemoState } from "../store";
import type { DemoAgent } from "./types";
import { stepGrid } from "./grid";
import { stepCarry } from "./carry";
import { stepDca } from "./dca";
import { stepRegime } from "./regime";
import { recordDaily } from "../account";

/** The owner's agents that are not stopped (several at a time in Demo Mode). */
export function activeAgents(s: DemoState): DemoAgent[] {
  return s.agents.filter((a) => a.state !== "stopped");
}

/** At most this many agents run at once per demo owner (the tick steps every one of them every 3 s). */
export const MAX_ACTIVE_AGENTS = 10;

export function agentById(agentId: string): { session: DemoState; agent: DemoAgent } | null {
  for (const s of allSessions()) {
    const a = s.agents.find((x) => x.agentId === agentId);
    if (a) return { session: s, agent: a };
  }
  return null;
}

/** Agent equity: the equity of its own account. */
export function agentEquity(_s: DemoState, a: DemoAgent, q: Quotes): number {
  return valuation(a.account, q).equity;
}

export async function stepAgents(s: DemoState, q: Quotes, now: number) {
  recordDaily(s, q, now);
  for (const a of s.agents) {
    if (a.state === "stopped" || a.state === "preparing") continue;
    switch (a.strategyId) {
      case "grid":
        await stepGrid(s, a, q, now);
        break;
      case "neutral-carry":
        await stepCarry(s, a, q, now);
        break;
      case "futures-dca":
        await stepDca(s, a, q, now);
        break;
      case "regime":
        await stepRegime(s, a, q, now);
        break;
    }
    if ((a.state as string) !== "stopped") {
      a.equityUsdc = agentEquity(s, a, q);
      a.valuationAt = now;
    }
  }
}
