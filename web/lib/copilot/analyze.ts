// Analyze: one-shot reads for the Trade screen and the strategy pages' Ask AI (operator request, 2026-12-07).
//
// Code builds every number. Trade: entry at the mark, stop at 2 x ATR(14) of 4h bars kept inside liquidation at
// the ticket's default leverage, target at 2 x the stop distance. Strategy pages: the backtest figures of each
// setup the page can show. The model reads the same market brief Sigma uses, under Sigma's system prompt, and
// only picks one option from a fixed list plus a short read. A reply that breaks a rule is retried once, then
// the screen says the analysis is unavailable: there is no fallback pick.
//
// Results are shared by every caller for 30 minutes per market (or strategy and market), so the model is called
// at most once per key per 30 minutes, whatever the traffic.
import type { ChatMessage, LlmClient, ToolSpec } from "../llm";
import type { Strategy } from "../types";
import { SYSTEM_PROMPT } from "./prompt";
import { briefForModel, buildBrief, type BriefBlockData } from "./brief";
import { toBars, volatility } from "./analysis";
import { findMarket, withUniverseMarkets } from "./markets";
import { carryOnRegistry, universeOf, type PlaneReads } from "./engine";
import { outputViolation } from "./security";
import type { Bar } from "./trend";
import { pct } from "../backtests";
import { ANALYZE_TTL_MS, PICK_MARKETS, PICK_NAMES, positiveSetups, setupHref, setupId, setupSide, setupTitle, type PickSide, type PickStrategy } from "../strategyPicks";

export class AnalyzeError extends Error {
  override name = "AnalyzeError";
}

// ---------------------------------------------------------------- trade levels (code only)

export const RR = 2;
const ATR_MULT = 2;
const MIN_STOP = 0.02;
const MIN_PULLBACK = 0.01;
const MAX_PULLBACK = 0.05;
const MAX_STOP = 0.12;
/** The manual ticket's default leverage: the lower of 5x and the market maximum (ruling 11). */
const DEFAULT_LEVERAGE = 5;
/** Phoenix maintenance margin is 50 % of initial margin. */
const MAINTENANCE_SHARE = 0.5;
/** The stop stays within 80 % of the move that would liquidate at the default leverage. */
const LIQ_SAFETY = 0.8;
/** The manual ticket opens these markets only. */
export const MANUAL_MARKETS = ["SOL", "BTC", "ETH", "HYPE"];

export type Side = "long" | "short";
export type Levels = { side: Side; entry: string; stop: string; target: string; rr: string };
export type LevelSet = { long: Levels; short: Levels; leverage: number; stopPct: number; pullback: number };

/** Display decimals for a price: about five significant digits, at least two. The plane rounds to the tick. */
export function priceDecimals(price: number): number {
  return Math.max(2, Math.min(8, 4 - Math.floor(Math.log10(price))));
}

/** Medium-term levels for both sides, or null without a price or a 4h ATR (no fixed-percent fallback). */
export function mediumTermLevels(mark: number, atrPct: number | null, maxLeverage: number): LevelSet | null {
  if (!Number.isFinite(mark) || mark <= 0 || atrPct === null || !Number.isFinite(atrPct) || atrPct <= 0) return null;
  const leverage = Math.min(DEFAULT_LEVERAGE, Number.isFinite(maxLeverage) && maxLeverage > 0 ? maxLeverage : DEFAULT_LEVERAGE);
  // Liquidation comes when the loss eats initial minus maintenance margin: a price move of 0.5 / leverage.
  const cap = Math.min(MAX_STOP, (MAINTENANCE_SHARE / leverage) * LIQ_SAFETY);
  const stopPct = Math.min(cap, Math.max(MIN_STOP, ATR_MULT * atrPct));
  const dp = priceDecimals(mark);
  const round = (x: number) => Number(x.toFixed(dp));
  // Entry waits for a pullback (operator, 2026-12-07): a long rests below the mark, a short above it,
  // 1 x the 4h ATR away, between 1 % and 5 %. Stop and target are measured from that entry.
  const pullback = Math.min(MAX_PULLBACK, Math.max(MIN_PULLBACK, atrPct));
  const make = (side: Side): Levels => {
    const dir = side === "long" ? 1 : -1;
    const entryRaw = mark * (1 - dir * pullback);
    const entry = round(entryRaw);
    const stop = round(entryRaw * (1 - dir * stopPct));
    const target = round(entryRaw * (1 + dir * RR * stopPct));
    const rr = Math.abs(target - entry) / Math.abs(entry - stop);
    return { side, entry: entry.toFixed(dp), stop: stop.toFixed(dp), target: target.toFixed(dp), rr: Number.isFinite(rr) ? rr.toFixed(1) : "unknown" };
  };
  return { long: make("long"), short: make("short"), leverage, stopPct, pullback };
}

/** True once the mark has reached the idea's stop or target: the idea is spent. */
export function levelsHit(levels: Levels, mark: number): boolean {
  if (!Number.isFinite(mark) || mark <= 0) return false;
  const stop = Number(levels.stop), target = Number(levels.target);
  return levels.side === "long" ? mark <= stop || mark >= target : mark >= stop || mark <= target;
}

// ---------------------------------------------------------------- the model's reply

const MAX_READ_WORDS = 70;
const MAX_READ_CHARS = 480;

/** Figures in a text, as written and without thousands separators. */
function figures(text: string): string[] {
  return (text.match(/\d[\d,]*(?:\.\d+)?/g) ?? []).map((n) => n.replace(/,+$/, "").replace(/,(?=\d{3}\b)/g, ""));
}

/**
 * The read the card shows: plain text, short, filtered like every Sigma answer, and every figure in it
 * present in the data the model was given. Returns the reason when it is not usable.
 */
export function cleanRead(raw: unknown, dataText: string): { read: string } | { error: string } {
  if (typeof raw !== "string") return { error: "no read" };
  const read = raw.replace(/—/g, ", ").replace(/[*#`]/g, "").replace(/\s+/g, " ").trim();
  if (!read) return { error: "empty read" };
  if (read.length > MAX_READ_CHARS || read.split(" ").length > MAX_READ_WORDS) return { error: "read too long" };
  if (/financial advice|not advice/i.test(read)) return { error: "advice line" };
  // A data key in the read (camelCase or snake_case) means the model copied the JSON instead of explaining it.
  // (Market symbols such as kBONK stay allowed: a lowercase letter must follow the capital.)
  if (/\b[a-z]+[A-Z][a-z]+[A-Za-z0-9]*\b|\b[a-z]+\d+[a-z]+\b|\b[a-z0-9]+_[a-z0-9_]+\b/.test(read)) return { error: "a data key" };
  if (outputViolation(read, SYSTEM_PROMPT, dataText)) return { error: "filtered" };
  const plain = dataText.replace(/,(?=\d{3}\b)/g, "");
  if (figures(read).some((n) => !plain.includes(n))) return { error: "a figure not in the data" };
  return { read };
}

/** The tool call's arguments, or a JSON object in the text when the model answered in plain content. */
export function replyArgs(res: { content: string; toolCalls: Array<{ name: string; arguments: string }> }, tool: string): unknown {
  const call = res.toolCalls.find((c) => c.name === tool);
  const text = call ? call.arguments : (res.content ?? "").replace(/^```(?:json)?|```$/gm, "");
  const start = text.indexOf("{"), end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  try {
    return JSON.parse(text.slice(start, end + 1)) as unknown;
  } catch {
    return undefined;
  }
}

async function askModel<T>(client: LlmClient, messages: ChatMessage[], tool: ToolSpec, parse: (args: unknown) => T | string): Promise<T> {
  let msgs = messages;
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await client.chat(msgs, [tool]);
    const args = replyArgs(res, tool.name);
    const out = args === undefined ? "no reply in the required form" : parse(args);
    if (typeof out !== "string") return out;
    console.warn(`[analyze] reply refused: ${out}`);
    msgs = [...messages, { role: "system", content: `Your last reply was not usable (${out}). Call ${tool.name} once, following the analyze mode rules exactly.` }];
  }
  throw new AnalyzeError("The analysis is unavailable right now. Try again in a minute.");
}

// ---------------------------------------------------------------- shared cache

type Expiring = { expiresAt: number };
type Slot = { value?: Expiring; pending?: Promise<Expiring> };
const g = globalThis as typeof globalThis & { __sigmaAnalyzeCache?: Map<string, Slot> };
const cache: Map<string, Slot> = (g.__sigmaAnalyzeCache ??= new Map());

/**
 * One result per key until it expires, shared by every caller; concurrent callers share one computation.
 * `spent` may drop a cached result early. Failures are not cached.
 */
export async function shared<T extends Expiring>(key: string, compute: () => Promise<T>, spent?: (v: T) => Promise<boolean>, now = Date.now): Promise<T> {
  const hit = cache.get(key);
  if (hit?.pending) return hit.pending as Promise<T>;
  if (hit?.value && hit.value.expiresAt > now() && !(spent && (await spent(hit.value as T)))) return hit.value as T;
  const pending = compute().then(
    (value) => {
      cache.set(key, { value });
      return value;
    },
    (err: unknown) => {
      cache.delete(key);
      throw err;
    },
  );
  cache.set(key, { pending });
  return pending;
}

export function clearAnalyzeCacheForTest(): void {
  cache.clear();
}

// ---------------------------------------------------------------- market data

type MarketRead = { symbol: string; mark: number; maxLeverage: number; brief: BriefBlockData; atrPct: number | null };

function bars4h(raw: unknown, symbol: string): Bar[] {
  const s = raw as { symbol?: string; interval?: string; bars?: Bar[] } | null;
  if (!s || !Array.isArray(s.bars) || (s.symbol && s.symbol !== symbol) || (s.interval && s.interval !== "4h")) return [];
  return s.bars;
}

/** The market brief (the same figures Sigma's market_brief reads) and the 4h ATR, live only. */
async function readMarket(plane: PlaneReads, asked: string): Promise<MarketRead> {
  const u = await universeOf(plane);
  const found = findMarket(u, asked);
  if (!found) throw new AnalyzeError(`${asked} is not an active market on Phoenix.`);
  const live = !plane.sample || !!plane.liveMarkets;
  if (!live || u.source === "fixture") throw new AnalyzeError("Live market data is not available right now. Try again in a minute.");
  const symbol = found.symbol;
  const candlesOf = (sym: string, tf: "1h" | "4h" | "1d") => (plane.candles ? plane.candles(sym, tf).catch(() => null) : Promise.resolve(null));
  const [markets, c4h, c1h, c1d, btc, funding, strategies] = await Promise.all([
    plane.markets().then((l) => withUniverseMarkets(l, u)).catch(() => withUniverseMarkets([], u)),
    candlesOf(symbol, "4h"),
    candlesOf(symbol, "1h"),
    candlesOf(symbol, "1d"),
    symbol === "BTC" ? Promise.resolve(null) : candlesOf("BTC", "4h"),
    plane.funding(symbol, "phoenix").catch(() => null),
    plane.strategies().catch(() => [] as Strategy[]),
  ]);
  const carry = carryOnRegistry(strategies.find((x) => x.id === "neutral-carry"), u);
  const brief = buildBrief({ symbol, markets, candles: c4h, candles1h: c1h, candles1d: c1d, btcCandles: btc, indexPrice: found.indexPrice ?? null, funding, carry, live: true });
  return { symbol, mark: found.price, maxLeverage: found.maxLeverage, brief, atrPct: volatility(toBars(bars4h(c4h, symbol))).atrPct };
}

/** The brief as the model reads it, without its chat answer-shape note. */
function briefData(b: BriefBlockData): Record<string, unknown> {
  const { note: _note, ...rest } = briefForModel(b);
  return rest;
}

const ANALYZE_COMMON = `Analyze mode. For this one reply these rules replace the answer shapes, next steps, the not-advice line and every tool rule above:
- No greeting, no headings, no markdown, no tables. English only.
- read: 2 or 3 short sentences, at most 60 words.
- Every figure you write appears exactly as written in the data. Never write a price, entry, stop, target, probability, win rate or expected return of your own; you may name a level from the data (for example the 7-day high).
- Name each figure in plain words (for example "the median 30-day result"); never write a data key, a camelCase or underscored name, or JSON.
- Never mention tools, Sigma, 4lpha's rules or financial advice.
- Reply only by calling the one tool you are given, once.`;

// ---------------------------------------------------------------- Trade: a medium-term idea

export type TradeIdea = {
  kind: "trade";
  symbol: string;
  side: Side | "wait";
  /** Code-built levels for the chosen side; null when the model said wait. */
  levels: Levels | null;
  leverage: number;
  horizon: "medium term";
  read: string;
  createdAt: number;
  expiresAt: number;
  /** The manual ticket opens this market. */
  manual: boolean;
  /** Code-read market state on 4h and 1d, and the 4lpha agent that fits it (operator, 2026-12-07). */
  regime: Regime;
  agent: AgentFit;
};

export type Regime = { kind: "trend-up" | "trend-down" | "range" | "mixed"; trend4h: string; trend1d: string; carryOn: boolean };
export type AgentFit = { id: "neutral-carry" | "regime" | "futures-dca" | "grid"; name: string; why: string; alsoCarry: boolean };

const AGENT_NAMES = { "neutral-carry": "Arbitrage", regime: "Smart Switch", "futures-dca": "Futures DCA", grid: "Grid" } as const;

/** Trend on 4h and 1d (code) to market state, and the agent for it. Carry is offered too when its entry rule is met. */
export function regimeOf(trend4h: string, trend1d: string, carryOn: boolean): Regime {
  const kind = trend4h === "up" && trend1d === "up" ? "trend-up" : trend4h === "down" && trend1d === "down" ? "trend-down" : trend4h === "sideways" ? "range" : "mixed";
  return { kind, trend4h, trend1d, carryOn };
}

export function agentFor(r: Regime): AgentFit {
  const tf = `4h ${r.trend4h}, 1d ${r.trend1d}`;
  const fit = (id: AgentFit["id"], why: string): AgentFit => ({ id, name: AGENT_NAMES[id], why, alsoCarry: r.carryOn && id !== "neutral-carry" });
  if (r.kind === "range") return fit("grid", `${tf}: price is ranging, so a Grid collects the swings between its lines.`);
  if (r.kind === "trend-up" || r.kind === "trend-down") {
    const side = r.kind === "trend-up" ? "long" : "short";
    return fit("futures-dca", `${tf}: a clear trend, so a ${side} Futures DCA adds in steps on pullbacks with the trend.`);
  }
  if (r.carryOn) return fit("neutral-carry", `${tf}: no clean direction, while funding meets the carry rule, so Arbitrage earns funding without taking a side.`);
  return fit("regime", `${tf}: the timeframes disagree, so Smart Switch moves between Grid and carry by itself as the market settles.`);
}

const SUBMIT_TRADE: ToolSpec = {
  name: "submit_trade_idea",
  description: "Give the medium-term read for the market: long or short, and why.",
  parameters: {
    type: "object",
    properties: {
      side: { type: "string", enum: ["long", "short"] },
      read: { type: "string", description: "2 or 3 short sentences, at most 60 words: why this side, and what would invalidate it." },
    },
    required: ["side", "read"],
  },
};

export async function tradeIdea(plane: PlaneReads, client: LlmClient, asked: string, now = Date.now): Promise<TradeIdea> {
  const symbol = asked.replace(/[^A-Za-z0-9]/g, "").slice(0, 12).toUpperCase();
  if (!symbol) throw new AnalyzeError("Pick a market.");
  return shared(
    `trade3:${symbol}`,
    async () => {
      const m = await readMarket(plane, symbol);
      const levels = mediumTermLevels(m.mark, m.atrPct, m.maxLeverage);
      if (!levels) throw new AnalyzeError(`Not enough 4h history on ${m.symbol} to set medium-term levels.`);
      const data = {
        market: briefData(m.brief),
        codeBuiltSetups: {
          horizon: "medium term, held for days",
          rule: "Entry is a resting limit away from the mark (a long below, a short above) by 1 x ATR(14) of 4h bars, between 1 % and 5 %; stop at 2 x that ATR from the entry, kept inside liquidation at the default leverage; target at 2 x the stop distance.",
          defaultLeverage: `${levels.leverage}x`,
          long: levels.long,
          short: levels.short,
        },
      };
      const dataText = JSON.stringify(data);
      const messages: ChatMessage[] = [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: `Analyze ${m.symbol} for a medium-term trade. Data:\n${dataText}` },
        {
          role: "system",
          content: `${ANALYZE_COMMON}
- The user pressed Analyze on the Trade screen. Choose long or short for a trade held for days (always one of them; there is no wait), from the 4h and 1d trend, where price sits against the 7-day and 30-day highs and lows, the volatility state and funding (who pays). When the timeframes conflict, pick the side of the 4h and 1d trend: the entry is a resting limit away from the price, so it fills only on a pullback.
- Code already built the entry, stop and target for each side; the user sees them on the card. Your read says why this side and what would invalidate it.`,
        },
      ];
      const pick = await askModel<{ side: Side | "wait"; read: string }>(client, messages, SUBMIT_TRADE, (args) => {
        const a = args as { side?: unknown; read?: unknown } | null;
        const side = a?.side;
        if (side !== "long" && side !== "short") return "side not allowed";
        const r = cleanRead(a?.read, dataText);
        return "error" in r ? r.error : { side, read: r.read };
      });
      const createdAt = now();
      return {
        kind: "trade",
        symbol: m.symbol,
        side: pick.side,
        levels: pick.side === "wait" ? null : levels[pick.side],
        leverage: levels.leverage,
        horizon: "medium term",
        read: pick.read,
        createdAt,
        expiresAt: createdAt + ANALYZE_TTL_MS,
        manual: MANUAL_MARKETS.includes(m.symbol),
        ...(() => {
          const t = (tf: "4h" | "1d") => m.brief.analysis?.trends.find((x) => x.timeframe === tf)?.trend ?? m.brief.trend.state;
          const regime = regimeOf(t("4h"), t("1d"), m.brief.carry.state === "met");
          return { regime, agent: agentFor(regime) };
        })(),
      };
    },
    async (idea) => {
      if (!idea.levels) return false;
      const u = await universeOf(plane).catch(() => null);
      const mark = u ? findMarket(u, idea.symbol)?.price : undefined;
      return mark !== undefined && levelsHit(idea.levels, mark);
    },
    now,
  );
}

// ---------------------------------------------------------------- strategy pages: pick a setup

export type { PickStrategy };

export type Candidate = {
  /** `preset@leverage`. */
  id: string;
  title: string;
  preset: string;
  leverage: number;
  /** Futures DCA only. */
  side?: PickSide;
  /** The card's backtest figures, formatted as the card shows them. */
  backtest: Record<string, string>;
  /** Where "Use this setup" goes: the marketplace card's page and query for this row. */
  href: string;
};

export type StrategyPick = {
  kind: "strategy";
  strategy: PickStrategy;
  /** The name users see (Arbitrage, Grid, Smart Switch, Futures DCA). */
  strategyName: string;
  market: string;
  pick: Candidate;
  /** The next positive setups for the "Want another setup?" row (code-ordered, not picked by the model). */
  alternatives: Candidate[];
  read: string;
  createdAt: number;
  expiresAt: number;
};

const sideName = (s: PickSide) => (s === "long" ? "Long" : "Short");

/** Option letters the model picks from (at most PICK_POOL setups). */
const OPTION_KEYS = ["A", "B", "C", "D", "E", "F", "G", "H"];

/**
 * The setups Ask AI offers for this market: only those whose saved 2026 replay came out positive
 * (lib/strategyPicks.ts), with the figures their cards show. `allowed` (preset ids) narrows them to what the
 * page can deploy now, for example the Grid ranges whose minimum fits the server's maximum amount.
 */
export function candidatesFor(strategy: PickStrategy, market: string, allowed?: readonly string[]): Candidate[] {
  const rows = allowed ? positiveSetups(strategy, market, 100).filter((r) => allowed.includes(r.preset)).slice(0, OPTION_KEYS.length) : positiveSetups(strategy, market);
  return rows.map((r) => {
    const w = r.windows;
    const side = strategy === "futures-dca" ? setupSide(r) : undefined;
    return {
      id: setupId(r),
      title: side ? `${sideName(side)} · ${setupTitle(r)}` : setupTitle(r),
      preset: r.preset,
      leverage: r.leverage,
      ...(side ? { side } : {}),
      // Keyed by the labels the card shows, so the read names each figure in plain words. Arbitrage and Smart
      // Switch rows have no 30-day windows: only their run figures.
      backtest: {
        "Backtest APR": pct(r.apr, true),
        "Net over 330 days": pct(r.netReturn, true),
        "Max drawdown": pct(r.maxDrawdown),
        // Arbitrage: its yearly history too, so a pick made from that history (no positive 2026 level) is grounded.
        ...(strategy === "neutral-carry" ? Object.fromEntries(Object.entries(r.annualHistory ?? {}).map(([y, v]) => [`APR ${y}`, pct(v, true)])) : {}),
        ...(w
          ? {
              "Mean 30-day PnL": pct(w.mean, true),
              "Median 30-day result": pct(w.median, true),
              "Share of 30-day windows that made money": pct(w.winRate),
              "Worst 10 % of 30-day windows": pct(w.p10, true),
              "Worst 30-day window": pct(w.worst, true),
            }
          : {}),
      },
      href: setupHref(r),
    };
  });
}

const STRATEGY_RULES: Record<PickStrategy, string> = {
  "neutral-carry":
    "Arbitrage holds spot collateral and an equal short perp and earns funding while it is positive; the setups differ by the USDC buffer kept against Phoenix's automatic collateral conversion (more buffer is safer, less earns on more of the deposit). Every setup listed had a positive 2026 backtest or, when none did on this market, a positive average over its yearly history (APR by year given); then say 2026 has been negative so far. Weigh funding now and its averages, who pays, and volatility; name the main risk (funding turning negative, a fast rise eating the buffer).",
  regime:
    "Smart Switch runs Grid when the market ranges and Arbitrage when it trends with positive funding, else waits in USDC; the setups differ by the USDC buffer of its Arbitrage leg. Every setup listed had a positive 2026 backtest. Weigh the trend on 4h and 1d (ranging or trending), funding now and volatility; name the main risk.",
  "futures-dca":
    "Futures DCA adds to a position in steps as price moves against it and takes profit per round; long adds on drops, short adds on rises. Every setup listed had a positive 2026 backtest; they may all be on one side. Weigh each setup's 30-day window results (median, worst 10 %, share of windows that made money, max drawdown) against the trend on 4h and 1d and the volatility now, and name the main risk for this side in the current trend.",
  grid: "Grid places buy and sell lines across a price range at 1x with stops outside it. Every range listed had a positive median 30-day result in the 2026 backtest; its backtest APR can still be negative, and if you mention the result, give both. Tighter ranges suit calm, ranging markets; wider ranges suit volatile or trending ones. Weigh each range's 30-day window results (median, worst 10 %, share of windows that made money) against the trend on 4h and 1d and the volatility now.",
};

export async function strategyPick(plane: PlaneReads, client: LlmClient, strategy: PickStrategy, asked: string, now = Date.now, allowed?: readonly string[]): Promise<StrategyPick> {
  const market = asked.toUpperCase();
  if (!(PICK_MARKETS as readonly string[]).includes(market)) throw new AnalyzeError("Pick SOL, BTC, ETH or HYPE.");
  // The cache key is the setups actually offered, never the caller's list: unknown or repeated ids in `allowed`
  // cannot force a fresh model call.
  const candidates = candidatesFor(strategy, market, allowed);
  const name = PICK_NAMES[strategy];
  if (!candidates.length) {
    throw new AnalyzeError(allowed
      ? `No ${strategy === "grid" ? "Grid range" : `${name} setup`} with a positive 2026 backtest fits the amount limits on ${market}.`
      : `No ${name} setup on ${market} had a positive 2026 backtest.`);
  }
  const scope = allowed ? candidates.map((c) => c.id).join(",") : "all";
  return shared(
    // v4: candidates are the positive setups the page can deploy; the model sees option letters, never preset ids.
    // v5: four agents, alternatives and links in the result. v6: keyed by the offered setups.
    // v7: Arbitrage rows carry their yearly history (history pick when no 2026 level is positive).
    `strategy:v7:${strategy}:${market}:${scope}`,
    async () => {
      const m = await readMarket(plane, market);
      // Opaque option keys, so the read names a setup by the title the card shows.
      const options = candidates.map((c, i) => ({ option: OPTION_KEYS[i]!, c }));
      const data = {
        market: briefData(m.brief),
        setups: options.map(({ option, c }) => ({ option, title: c.title, leverage: `${c.leverage}x`, backtest2026: c.backtest })),
        backtestNote: "2026 replay, 11 consecutive 30-day campaigns from 2026-01-02 to 2026-11-28. History, never an expected return.",
      };
      const dataText = JSON.stringify(data);
      const tool: ToolSpec = {
        name: "submit_setup_pick",
        description: "Pick the one setup that fits the market now, and say why.",
        parameters: {
          type: "object",
          properties: {
            setup: { type: "string", enum: options.map((o) => o.option), description: "The option letter of the setup." },
            read: { type: "string", description: "2 or 3 short sentences, at most 60 words: why this setup now, and its main risk." },
          },
          required: ["setup", "read"],
        },
      };
      const messages: ChatMessage[] = [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: `Which ${name} setup fits ${market} now? Data:\n${dataText}` },
        {
          role: "system",
          content: `${ANALYZE_COMMON}
- The user asked for a ${name} setup on ${market} (Analyze on its page, or "Set up ${name}" in chat). Pick exactly one setup by its option letter. In the read, call it by its title (and leverage), never by its option letter. ${STRATEGY_RULES[strategy]}
- Backtest figures are history; quote them only as given, never as a return to expect.`,
        },
      ];
      const pick = await askModel(client, messages, tool, (args) => {
        const a = args as { setup?: unknown; read?: unknown } | null;
        const chosen = options.find((o) => o.option === a?.setup)?.c;
        if (!chosen) return "setup not in the list";
        const r = cleanRead(a?.read, dataText);
        if ("error" in r) return r.error;
        if (/\boption\s+[A-H]\b|\br2-|\bmanual-\d|@\d/i.test(r.read)) return "an option key or preset id in the read";
        return { chosen, read: r.read };
      });
      const createdAt = now();
      const alternatives = candidates.filter((c) => c.id !== pick.chosen.id).slice(0, 2);
      return { kind: "strategy", strategy, strategyName: name, market, pick: pick.chosen, alternatives, read: pick.read, createdAt, expiresAt: createdAt + ANALYZE_TTL_MS };
    },
    undefined,
    now,
  );
}
