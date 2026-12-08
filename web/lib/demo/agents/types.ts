// A demo agent: the live strategy rules on a virtual account of its own. Demo Mode allows several agents per owner and
// manual trading beside them: each agent trades only in its own account (docs/specs/demo-mode.md, "Agents"), which live
// does not (one agent in the main account, ruling 7).
import type { Account, Symbol } from "../exchange";

export type DemoStrategy = "grid" | "neutral-carry" | "futures-dca" | "regime";
export const DEMO_STRATEGIES: readonly DemoStrategy[] = ["grid", "neutral-carry", "futures-dca", "regime"];
export const isDemoStrategy = (s: unknown): s is DemoStrategy => typeof s === "string" && (DEMO_STRATEGIES as readonly string[]).includes(s);

export type DemoAgentState = "preparing" | "running" | "paused" | "held" | "stopping" | "stopped";

export interface DemoActivity {
  t: string;
  kind: string;
  text: string;
  signature: string | null;
}

export interface DemoAgent {
  agentId: string;
  agentKey: string;
  strategyId: DemoStrategy;
  market: Symbol;
  preset: string | null;
  /** The plane's normalized draft, as validated by the live plane (deploy/prepare body). */
  normalized: Record<string, unknown>;
  state: DemoAgentState;
  heldReason: string | null;
  createdAt: number;
  startedAt: number | null;
  stoppedAt: number | null;
  /** USDC the agent was started with (its amount). */
  amountUsdc: number;
  /** The agent's own virtual account: funded at the start, emptied by Withdraw or Revoke. */
  account: Account;
  /** Equity at the last valuation and when (frozen at stop). */
  equityUsdc: number | null;
  valuationAt: number | null;
  finalEquity: boolean;
  activity: DemoActivity[];
  withdrawn: boolean;
  revoked: boolean;
  /** Strategy-private simulation state (grid ladder, carry phase, DCA round, Smart Switch mode). */
  sim: Record<string, unknown>;
  /** Pending owner request handled at the next tick. */
  request: "none" | "pause" | "resume" | "stop";
}

export const MAX_ACTIVITY = 300;

export function log(a: DemoAgent, kind: string, text: string, nowMs: number, signature: string | null = null) {
  a.activity.push({ t: new Date(nowMs).toISOString(), kind, text, signature });
  if (a.activity.length > MAX_ACTIVITY) a.activity.splice(0, a.activity.length - MAX_ACTIVITY);
}
