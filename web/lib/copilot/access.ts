// Sigma access mode: "manual" (default) or "full-access".
//
// Full access works like a coding agent's "bypass permissions" mode, inside 4lpha's hard rules
// (Vulcan's auto_execute: approve once, then run without asking per step):
// - an order the user typed is placed at once: on the paper account, or, in live full access
//   (ruling 12), on Phoenix by the plane with the user's Sigma key, inside code caps;
// - Sigma takes the next code-built setup step without a click (pick the suggested agent,
//   continue a code-checked choice, open the validated plan in the deploy flow).
// It never answers a question card for the user (choices and amounts stay the user's), never
// follows an external link (for example the trend card's Phoenix long/short button), and never
// signs: every transaction is still signed in the user's own wallet, and orders are placed only
// by the hosted agent after that signature, with code-built numbers.
import type { AgentCardEvent, CopilotAction, NextStepsEvent, StrategyCardEvent } from "@/lib/types";

export type AccessMode = "manual" | "full-access";

/** Fail closed: anything that is not exactly "full-access" is manual. */
export const DEFAULT_ACCESS: AccessMode = "manual";

/** Kept in sessionStorage, so a new tab or a new browser session starts in manual. */
export const ACCESS_KEY = "sigma.access.v1";

/**
 * Set (localStorage) when the user ticks "Don't show this again" on the full access popup. It only
 * skips the popup: the mode itself still lives in sessionStorage and starts as manual in a new tab.
 */
export const ACCESS_SKIP_CONFIRM_KEY = "sigma.access.skipConfirm.v1";

/**
 * A message that asks rather than tells ("should I long or short BTC?", "có nên long SOL không"). It gets an
 * answer, never an automatic step: Full access must not set up an agent or leave the page for a question.
 */
export function readsAsQuestion(text: string): boolean {
  return /\?|\b(should|would|could|is it|is now|why|what|how|when|worth|có nên|nên không|nên\s+\w+\s+không|không nhỉ|thế nào|tại sao)\b/i.test(text);
}

/** Automatic steps allowed after one message from the user. Each step is one copilot turn. */
export const MAX_AUTO_STEPS = 3;

export function parseAccessMode(raw: unknown): AccessMode {
  return raw === "full-access" ? "full-access" : DEFAULT_ACCESS;
}

/** The subset of chat items that can carry an automatic step. */
export type AutoSource =
  | { kind: "agent"; card: AgentCardEvent }
  | { kind: "next"; card: NextStepsEvent }
  | { kind: "card"; card: StrategyCardEvent }
  | { kind: "block"; blockType: string; version: number; data: unknown };

export type AutoStep =
  | { kind: "send"; text: string; select?: { strategyId: string; market: string } }
  | { kind: "navigate"; href: string }
  | { kind: "open_deploy"; card: StrategyCardEvent }
  | { kind: "execute_order"; orderId: string };

/** Same-origin path only: "/x", never "//host" or a scheme. */
export function isInternalHref(href: string): boolean {
  return href.startsWith("/") && !href.startsWith("//") && !href.includes("\\");
}

/**
 * A next-step button is taken automatically only when it advances setup:
 * a code-checked strategy and market choice, or an internal page. Plain follow-up
 * questions stay buttons (they would only spend the user's turns).
 */
export function autoNextAction(actions: CopilotAction[]): AutoStep | null {
  const ordered = [...actions.filter((a) => a.primary), ...actions.filter((a) => !a.primary)];
  for (const a of ordered) {
    if (a.send?.select) return { kind: "send", text: a.send.text, select: a.send.select };
    if (a.href && isInternalHref(a.href)) return { kind: "navigate", href: a.href };
  }
  return null;
}

function agentStep(card: AgentCardEvent): AutoStep | null {
  if (!card.market || !card.markets.includes(card.market)) return null;
  return { kind: "send", text: `Set up ${card.name} on ${card.market}`, select: { strategyId: card.strategyId, market: card.market } };
}

function isAgentCard(x: unknown): x is AgentCardEvent {
  const c = x as Partial<AgentCardEvent> | null;
  return !!c && typeof c.name === "string" && typeof c.strategyId === "string" && typeof c.market === "string" && Array.isArray(c.markets);
}

function isNextSteps(x: unknown): x is NextStepsEvent {
  const c = x as Partial<NextStepsEvent> | null;
  return !!c && Array.isArray(c.actions);
}

function isStrategyCard(x: unknown): x is StrategyCardEvent {
  const c = x as Partial<StrategyCardEvent> | null;
  return !!c && typeof c.draftId === "string" && !!c.normalized && typeof c.normalized.strategyId === "string";
}

export type AutoOptions = {
  /** True only while the plane reports the owner's account delegated to their Sigma key (ruling 12). */
  live?: boolean;
};

/** An order draft the user typed: valid, not yet placed. Live drafts run only in live full access. */
function orderStep(x: unknown, opts: AutoOptions): AutoStep | null {
  const d = x as { orderId?: unknown; status?: unknown; execution?: unknown; errors?: unknown } | null;
  if (!d || typeof d.orderId !== "string" || !/^ord_[A-Za-z0-9-]{8,64}$/.test(d.orderId)) return null;
  if (d.status !== "draft" || (Array.isArray(d.errors) && d.errors.length > 0)) return null;
  if (d.execution === "paper") return { kind: "execute_order", orderId: d.orderId };
  if (d.execution === "live" && opts.live === true) return { kind: "execute_order", orderId: d.orderId };
  return null;
}

/** The automatic step for one item, or null. Manual mode and a spent budget always give null. */
export function pickAutoStep(source: AutoSource, mode: AccessMode, stepsTaken: number, opts: AutoOptions = {}): AutoStep | null {
  if (mode !== "full-access" || stepsTaken >= MAX_AUTO_STEPS) return null;
  switch (source.kind) {
    case "agent":
      return agentStep(source.card);
    case "next":
      return autoNextAction(source.card.actions);
    case "card":
      return { kind: "open_deploy", card: source.card };
    case "block": {
      const key = `${source.blockType}@${source.version}`;
      if (key === "agent@1" && isAgentCard(source.data)) return agentStep(source.data);
      if (key === "next_steps@1" && isNextSteps(source.data)) return autoNextAction(source.data.actions);
      if (key === "strategy@1" && isStrategyCard(source.data)) return { kind: "open_deploy", card: source.data };
      if (key === "order@1") return orderStep(source.data, opts);
      // Signal, verdict, history, deploy status, question panels: never automatic.
      return null;
    }
  }
}
