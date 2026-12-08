// "Set up <agent> on <market>" in chat (operator request, 2026-12-07): instead of the step-by-step questions
// (buffer level, then amount), Sigma answers like Analyze on the marketplace pages. Code offers only the setups
// whose saved 2026 replay came out positive, the model picks one and writes the read (lib/copilot/analyze.ts),
// and the chat shows one card whose "Use this setup" opens the marketplace page with that setup. Nothing is
// signed here; the page asks for the amount and the signature.
import type { LlmClient } from "../llm";
import type { Emit, PlaneReads, Session } from "./engine";
import { AnalyzeError, strategyPick, type StrategyPick } from "./analyze";
import { AGENT_MARKETS, knownSymbols } from "./markets";
import { PICK_MARKETS, PICK_NAMES, bestMarketFor, type PickStrategy } from "../strategyPicks";

export type SetupIntent = { strategy: PickStrategy; market: string | null };

/** The card the chat shows: the pick, two alternatives, the read, and the time it is valid for. */
export type SetupBlockData = StrategyPick & { expiresInMs: number };

/** Agent names in a message, current and old (the old ones still appear in typed text). */
const AGENT_WORDS: Array<[RegExp, PickStrategy]> = [
  [/\b(?:arbitrage|neutral\s+carry|cash[-\s]and[-\s]carry)\b/i, "neutral-carry"],
  [/\bgrid\b/i, "grid"],
  [/\b(?:smart\s+switch|regime\s+switch)\b/i, "regime"],
  [/\b(?:futures\s+dca|dca)\b/i, "futures-dca"],
];

/** A request to start an agent, not a question about one ("How does Smart Switch choose what to run?" is not). */
const SETUP_START =
  /^(?:please\s+)?(?:set\s?up|start|deploy|hire|launch)\b|^i\s*(?:'d|\s+would)?\s*(?:want|like|wanna)\s+to\s+(?:set\s?up|start|deploy|hire|run|deposit\s+and\s+run|launch)\b|^(?:tạo|cài đặt|cài|chạy|thuê|bật)\s/i;

/** The strategy and market a setup request names, or null when the message is not one. */
export function setupIntent(text: string, select?: { strategyId: string; market: string }): SetupIntent | null {
  const ids = Object.keys(PICK_NAMES) as PickStrategy[];
  if (select && ids.includes(select.strategyId as PickStrategy)) {
    return { strategy: select.strategyId as PickStrategy, market: select.market ? select.market.toUpperCase() : null };
  }
  const t = text.trim();
  if (!SETUP_START.test(t)) return null;
  const named = [...new Set(AGENT_WORDS.filter(([re]) => re.test(t)).map(([, s]) => s))];
  if (named.length !== 1) return null;
  return { strategy: named[0]!, market: marketIn(t) };
}

/**
 * A market named after "on" or "for" (or any of the four agent markets): a known symbol, or a ticker typed in
 * capitals, so "for me" is not one.
 */
function marketIn(t: string): string | null {
  const known = new Set([...knownSymbols(), ...PICK_MARKETS]);
  for (const m of t.matchAll(/\b(?:on|for|trên|cho)\s+\$?([A-Za-z0-9]{2,12})\b/gi)) {
    const typed = m[1]!, s = typed.toUpperCase();
    if (known.has(s) || /^[A-Z0-9]{2,12}$/.test(typed)) return s;
  }
  const four = /\b(BTC|ETH|SOL|HYPE)\b/i.exec(t);
  return four ? four[1]!.toUpperCase() : null;
}

/**
 * Answers a setup request with the setup card. Returns false when the message is not a setup request, so the
 * normal chat turn runs.
 */
export async function trySetupPick(session: Session, text: string, select: { strategyId: string; market: string } | undefined, client: LlmClient, plane: PlaneReads, emit: Emit): Promise<boolean> {
  const intent = setupIntent(text, select);
  if (!intent) return false;
  const name = PICK_NAMES[intent.strategy];
  const pageMarket = session.page?.market?.toUpperCase();
  const market = intent.market ?? (pageMarket && (PICK_MARKETS as readonly string[]).includes(pageMarket) ? pageMarket : null) ?? bestMarketFor(intent.strategy);
  const say = (t: string) => {
    emit({ type: "text_delta", text: t });
    session.messages.push({ role: "assistant", content: t });
  };
  if (!market) {
    say(`No ${name} setup had a positive 2026 backtest on BTC, ETH, SOL or HYPE yet.`);
    return true;
  }
  if (!AGENT_MARKETS.includes(market)) {
    say(`${name} runs on BTC, ETH, SOL and HYPE only. ${market} is on the Trade screen: trade it there with a plain long or short order you place and sign.`);
    return true;
  }
  const toolId = `setup_${crypto.randomUUID()}`;
  const started = Date.now();
  emit({
    type: "tool_start",
    toolId,
    tool: "setup_pick",
    activity: { action: "analyze", domains: ["strategy", "market"], visibility: "primary", label: { running: `Reading ${name} backtests and ${market}`, done: `Read ${name} backtests and ${market}` } },
    startedAt: new Date(started).toISOString(),
  });
  try {
    const pick = await strategyPick(plane, client, intent.strategy, market);
    emit({ type: "tool_result", toolId, tool: "setup_pick", ok: true, durationMs: Date.now() - started, sources: [] });
    const data: SetupBlockData = { ...pick, expiresInMs: Math.max(0, pick.expiresAt - Date.now()) };
    emit({ type: "block", namespace: "sigma", blockType: "setup", version: 1, data });
    // Context for follow-ups; the card itself is on screen.
    session.messages.push({
      role: "assistant",
      content: `[Setup card shown: ${name} on ${market}, ${pick.pick.title} at ${pick.pick.leverage}x, backtest APR ${pick.pick.backtest["Backtest APR"]} (2026 history). ${pick.read}]`,
    });
  } catch (err) {
    emit({ type: "tool_result", toolId, tool: "setup_pick", ok: false, durationMs: Date.now() - started, sources: [] });
    say(err instanceof AnalyzeError ? err.message : "The analysis is unavailable right now. Try again in a minute.");
  }
  return true;
}
