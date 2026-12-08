// Code-built cards for the copilot. Every number and label here comes from plane data, formatted by code,
// in English (UI copy rule). The model only decides when to show a card; it never writes its contents.
import { formatMicro, formatRatePct } from "../money";
import { readTrend, type Bar, type Trend } from "./trend";
import type { AgentCardEvent, AgentHistory, CopilotAction, HistoryCardEvent, Market, NextStepsEvent, SignalCardEvent, Strategy } from "../types";

type CarryMarket = {
  symbol: string;
  fundingSource: string;
  from: string;
  to: string;
  byYear: Record<string, string>;
  apr: string | null;
  maxDrawdown: string | null;
  timeInMarket: string | null;
  phoenix?: { from: string; apr: string | null } | null;
};
type CarryBacktest = { strategyId: "neutral-carry"; markets: CarryMarket[] };
type GridPreset = { id: string; label: string; symbol: string; stopRule: string; windows: number; winRate: string; median: string; worst10: string; worst: string };
type GridBacktest = { strategyId: "grid"; status?: string; stopRule?: string; note?: string; presets: GridPreset[] };


const SOURCE_NAMES: Record<string, string> = { hyperliquid: "Hyperliquid", phoenix: "Phoenix" };

function signedPct(v: string | null | undefined): string {
  const s = formatRatePct(v);
  return s !== "unknown" && !s.startsWith("-") && Number(v) > 0 ? `+${s}` : s;
}

/** Arbitrage: a by-year table for one market, Phoenix's own figure and the rate now, each labelled. */
export function carryHistoryCard(data: unknown, symbol: string, markets: Market[] | null): HistoryCardEvent | null {
  const bt = data as CarryBacktest;
  const m = bt?.markets?.find((x) => x.symbol === symbol);
  if (!m) return null;
  const source = SOURCE_NAMES[m.fundingSource] ?? m.fundingSource;
  const years = Object.keys(m.byYear).sort();
  const last = years[years.length - 1];
  const now = markets?.find((x) => x.symbol === symbol);
  return {
    cardId: `h_carry_${symbol}`,
    eyebrow: "Backtest, not a forecast",
    title: `Arbitrage on ${symbol}`,
    subtitle: `Funding from ${source}, ${m.from} to ${m.to}`,
    columns: ["Year", "Return"],
    rows: years.map((y) => ({ cells: [y === last ? `${y} (to date)` : y, signedPct(m.byYear[y])], tone: Number(m.byYear[y]) < 0.02 ? "muted" : undefined })),
    stats: [
      { label: "Whole period, per year", value: formatRatePct(m.apr) },
      { label: "Max drawdown", value: formatRatePct(m.maxDrawdown) },
      { label: "Time in market", value: formatRatePct(m.timeInMarket) },
    ],
    notes: [
      m.phoenix ? `Phoenix's own history is shorter: ${formatRatePct(m.phoenix.apr)} a year since ${m.phoenix.from}, one figure for the whole period.` : "Phoenix's own history: unknown.",
      now ? `Funding now on Phoenix: ${formatRatePct(now.fundingApr)} a year (as of ${now.asOf.slice(0, 16).replace("T", " ")} UTC). This is today's rate, not an expected return.` : "Funding now: unknown.",
      "Funding can fall or turn negative. Past figures do not predict future ones.",    ],
  };
}

/**
 * Grid: the outcome distribution per range preset, with its stop rule. Never a single return.
 * Figures are shown only from a run with the product's stop rule; until that run exists the card says so
 * and shows no figures.
 */
export function gridHistoryCard(data: unknown): HistoryCardEvent | null {
  const bt = data as GridBacktest | null;
  if (!bt || typeof bt !== "object") return null;
  const presets = Array.isArray(bt.presets) ? bt.presets : [];
  const caveat = "Grid has no stable edge in the backtests. It is a tool, not a profit claim.";
  if (bt.status === "pending" || presets.length === 0) {
    return {
      cardId: "h_grid",
      eyebrow: "Backtest pending, no figures",
      title: "Grid outcomes",
      subtitle: "The backtest with the product's stop rule has not been run yet",
      columns: ["Preset", "Windows", "Win rate", "Median", "Worst 10 %", "Worst"],
      rows: [],
      stats: [],
      notes: [
        "Outcome distribution: pending the backtest with this stop rule. No win rate, median or worst case is shown until it exists.",
        ...(bt.stopRule ? [`Stop rule: ${bt.stopRule}.`] : []),
        caveat,      ],
    };
  }
  return {
    cardId: "h_grid",
    eyebrow: "Backtest distribution, not a forecast",
    title: "Grid outcomes",
    subtitle: "Each row is many past windows run with the product's stop rule",
    columns: ["Preset", "Windows", "Win rate", "Median", "Worst 10 %", "Worst"],
    rows: presets.map((p) => ({
      cells: [`${p.symbol}, ${p.label}`, String(p.windows), formatRatePct(p.winRate), signedPct(p.median), signedPct(p.worst10), signedPct(p.worst)],
    })),
    stats: [],
    notes: [...new Set(presets.map((p) => `Stop rule: ${p.stopRule}.`)), caveat],
  };
}

/** Smart Switch: by-year table with an explicit comparison to Arbitrage. */
export function regimeHistoryCard(data: unknown): HistoryCardEvent | null {
  const bt = data as { markets?: Array<{ symbol: string; from: string; to: string; byYear: Record<string, string>; apr: string; maxDrawdown: string; timeInMarket: string; vsCarryNote?: string }> } | null;
  const m = bt?.markets?.[0];
  if (!m) return null;
  const years = Object.keys(m.byYear).sort();
  const last = years[years.length - 1];
  return {
    cardId: "h_regime",
    eyebrow: "Backtest, not a forecast",
    title: "Smart Switch history",
    subtitle: `${m.from} to ${m.to}, Hyperliquid funding proxy`,
    columns: ["Year", "Return"],
    rows: years.map((y) => ({ cells: [y === last ? `${y} (to date)` : y, signedPct(m.byYear[y])], tone: Number(m.byYear[y]) < 0.02 ? "muted" : undefined })),
    stats: [
      { label: "Whole period, per year", value: formatRatePct(m.apr) },
      { label: "Max drawdown", value: formatRatePct(m.maxDrawdown) },
      { label: "Time in market", value: formatRatePct(m.timeInMarket) },
    ],
    notes: [
      m.vsCarryNote ?? "Smart Switch ran below Arbitrage alone over 2023 to 2026, in the same backtest.",
      "The Grid periods pulled it down. Arbitrage's own funding filter already makes the useful in-or-out decision.",
      "Past figures do not predict future ones.",    ],
  };
}

/**
 * Backtest history per market for the agent card: whole-period figure, max drawdown, the latest year and
 * by-year bars. Labelled history from the plane's backtest (Arbitrage, Smart Switch); Grid has none
 * until the run with the product's stop rule exists.
 */
export function agentHistory(data: unknown, strategyId: string): Record<string, AgentHistory> | undefined {
  if (strategyId !== "neutral-carry" && strategyId !== "regime") return undefined;
  const bt = data as { markets?: Array<{ symbol: string; from: string; to: string; byYear: Record<string, string>; apr: string | null; maxDrawdown: string | null; fundingSource?: string; phoenix?: { from: string; apr: string | null } | null }> } | null;
  if (!bt || !Array.isArray(bt.markets)) return undefined;
  const out: Record<string, AgentHistory> = {};
  for (const m of bt.markets) {
    const years = Object.keys(m.byYear ?? {}).sort();
    if (!years.length) continue;
    const last = years[years.length - 1]!;
    const lastV = Number(m.byYear[last]);
    out[m.symbol] = {
      label: `Backtest ${m.from.slice(0, 4)} to ${m.to.slice(0, 4)}, history`,
      stats: [
        { label: "Avg a year", value: signedPct(m.apr), ...(Number(m.apr) > 0 ? { tone: "profit" as const } : Number(m.apr) < 0 ? { tone: "loss" as const } : {}) },
        { label: "Max drawdown", value: formatRatePct(m.maxDrawdown) },
        { label: `${last} so far`, value: signedPct(m.byYear[last]), ...(lastV > 0 ? { tone: "profit" as const } : lastV < 0 ? { tone: "loss" as const } : {}) },
      ],
      byYear: years.map((y) => ({ label: y === last ? `${y}*` : y, value: Number(m.byYear[y]), text: signedPct(m.byYear[y]) })).filter((x) => Number.isFinite(x.value)),
      note: `${strategyId === "regime" ? "Stayed below Arbitrage alone in the same test. " : ""}${m.fundingSource === "phoenix" ? "Phoenix funding" : "Hyperliquid funding as proxy"}, ${m.from} to ${m.to}. * year to date.${m.phoenix ? ` Phoenix's own history is shorter: ${signedPct(m.phoenix.apr)} a year since ${m.phoenix.from}.` : ""} Past figures do not predict future ones.`,
    };
  }
  return Object.keys(out).length ? out : undefined;
}

/** An agent the user can start setting up. Facts only from GET /v1/strategies; no return figure on the card. */
export function agentCard(s: Strategy, market?: string, history?: Record<string, AgentHistory>): AgentCardEvent {
  const mk = market && s.markets.includes(market) ? market : s.defaultMarket;
  const fee = s.fees;
  return {
    cardId: `a_${s.id}_${mk}`,
    strategyId: s.id,
    name: strategyDisplayName(s.id, s.name),
    tagline: currentNames(s.tagline),
    market: mk,
    markets: s.markets,
    facts: [
      { label: "Deposit", value: `${formatMicro(s.minAmountMicro)} to ${formatMicro(s.maxAmountMicro)} USDC` },
      { label: "Venue fees", value: `${fee.venueMakerBps} bps maker, ${fee.venueTakerBps} bps taker` },
      { label: "4lpha fee", value: fee.builderBps === null ? "Not set yet" : `${fee.builderBps} bps` },
      { label: "Presets", value: s.presets.map((p) => p.label).join(", ") },
    ],
    permissions: s.permissions,
    ...(history ? { history } : {}),
  };
}

// ---- Follow-up actions and the rule-based carry signal ----------------------------------------------

/** The fixed catalog the model picks from. Labels and messages are written here, never by the model. */
export const NEXT_STEP_IDS = ["set_up", "deposit_and_run", "history", "signal", "how_it_works", "permissions"] as const;
export type NextStepId = (typeof NEXT_STEP_IDS)[number];

/** The names users see, by strategy id (operator, 2026-12-07: Arbitrage and Smart Switch replace the old names). */
const STRATEGY_NAMES: Record<string, string> = { "neutral-carry": "Arbitrage", grid: "Grid", regime: "Smart Switch", "regime-switch": "Smart Switch", "futures-dca": "Futures DCA" };

/** Old strategy names, as a plane or a fixture may still send them, rewritten to the current ones. */
export function currentNames(text: string): string {
  return text.replace(/Neutral Carry/g, "Arbitrage").replace(/Regime Switch/g, "Smart Switch");
}

/** The name users see for a strategy: by id first, else the given name with old names rewritten. */
export function strategyDisplayName(id: string, given?: string): string {
  return STRATEGY_NAMES[id] ?? currentNames(given ?? id);
}

export function buildAction(id: NextStepId, strategyId: string, market: string): CopilotAction {
  const name = STRATEGY_NAMES[strategyId] ?? strategyId;
  const select = { strategyId, market };
  switch (id) {
    case "set_up":
      return { id, label: `Set up ${name} on ${market}`, primary: true, send: { text: `Set up ${name} on ${market}`, select } };
    case "deposit_and_run":
      return { id, label: `Deposit and run on ${market}`, primary: true, send: { text: `I want to deposit and run ${name} on ${market}`, select } };
    case "history":
      return { id, label: `${name} history on ${market}`, send: { text: `Show the ${name} history on ${market}` } };
    case "signal":
      return { id, label: `Check the Arbitrage signal on ${market}`, send: { text: `Is the Arbitrage entry signal on for ${market} now?` } };
    case "how_it_works":
      return { id, label: `How ${name} works`, send: { text: `How does ${name} work?` } };
    case "permissions":
      return { id, label: "What the agent can do with my funds", send: { text: "What can the agent do with my funds?" } };
  }
}

export function nextStepsCard(ids: NextStepId[], strategy: Strategy, market?: string): NextStepsEvent {
  const mk = market && strategy.markets.includes(market) ? market : strategy.defaultMarket;
  const uniq = [...new Set(ids)].slice(0, 3);
  const actions = uniq.map((id) => buildAction(id, strategy.id, mk)).sort((a, b) => Number(!!b.primary) - Number(!!a.primary));
  // At most one primary button, the first.
  let seen = false;
  for (const a of actions) {
    if (a.primary && seen) a.primary = false;
    if (a.primary) seen = true;
  }
  return { cardId: `n_${strategy.id}_${mk}`, title: "Next step", actions };
}

const ENTRY_APR = 0.05; // 7-day average funding above about 5 % a year (CLAUDE.md, Arbitrage starting rules)
const WINDOW_DAYS = 7;

type FundingSeries = { symbol?: string; points?: Array<{ t: string; rate: string }> };

/**
 * Arbitrage entry check, computed by code from daily funding (hourly fractions). A strategy rule, not a
 * price call: "met" means the agent would open the carry now, nothing about where the price goes.
 */
export function carrySignalCard(funding: unknown, symbol: string, strategy: Strategy): SignalCardEvent {
  const f = funding as (FundingSeries & { interval?: string }) | null;
  const pts = f && f.symbol === symbol && Array.isArray(f.points) ? f.points.filter((p) => Number.isFinite(Number(p.rate))) : [];
  // Hourly points (live Phoenix): 7 days are 168 points, at least 6 days needed. Daily points: 7 of them.
  const hourly = f?.interval === "1h";
  const last = pts.slice(hourly ? -WINDOW_DAYS * 24 : -WINDOW_DAYS);
  const enough = hourly ? last.length >= (WINDOW_DAYS - 1) * 24 : last.length >= WINDOW_DAYS;
  const daysOfData = hourly ? Math.floor(last.length / 24) : last.length;
  const avgApr = last.length ? (last.reduce((s, p) => s + Number(p.rate), 0) / last.length) * 24 * 365 : null;
  const state: SignalCardEvent["state"] = !enough || avgApr === null ? "unknown" : avgApr >= ENTRY_APR ? "met" : "not_met";
  const pct = (v: number | null) => (v === null ? "unknown" : formatRatePct(String(v)));
  const mk = strategy.markets.includes(symbol) ? symbol : strategy.defaultMarket;

  const headline =
    state === "met"
      ? `Entry condition met on ${symbol}`
      : state === "not_met"
        ? `Entry condition not met on ${symbol}`
        : `Not enough funding data for ${symbol}`;
  const actions: CopilotAction[] =
    state === "met"
      ? [buildAction("deposit_and_run", strategy.id, mk), buildAction("history", strategy.id, mk)]
      : [
          { ...buildAction("set_up", strategy.id, mk), primary: state === "not_met", label: `Set up on ${mk}, it waits for the signal` },
          buildAction("history", strategy.id, mk),
        ];
  if (state === "unknown") actions[0]!.primary = false;

  return {
    cardId: `s_carry_${symbol}`,
    strategyName: strategyDisplayName(strategy.id, strategy.name),
    market: symbol,
    state,
    headline,
    rule: "Enter when the 7-day average funding is at or above 5 % a year. Exit when it falls below zero after about a week, or at once if the 24-hour average is below -30 % a year.",
    rows: [
      { label: "7-day average funding", value: enough ? `${pct(avgApr)} a year` : "unknown" },
      { label: "Entry threshold", value: `${pct(ENTRY_APR)} a year` },
      { label: "Days of data", value: `${daysOfData} of ${WINDOW_DAYS}` },
      { label: "Source", value: hourly ? "Phoenix funding, hourly" : "Phoenix funding, daily" },
    ],
    notes: [
      "This is the agent's rule, not a buy or sell call on the price. The position is delta-neutral.",
      "Funding is a rate now, not an expected return. It can fall or turn negative.",    ],
    actions,
  };
}

// ---- Directional trend card --------------------------------------------------------------------------

const TRADE_URL = "https://phoenix.trade/";

type CandleSeries = { symbol?: string; bars?: Bar[] };

/**
 * Trend reading for one market from 4h candles, with where-to-go buttons. The copilot never places the trade:
 * "Trade on Phoenix" opens Phoenix, where the user signs their own order. Labels say what the rule saw, not
 * what the price will do.
 */
export function trendCard(candles: unknown, symbol: string, carry: Strategy | undefined): SignalCardEvent {
  const c = candles as CandleSeries | null;
  const bars = c && c.symbol === symbol && Array.isArray(c.bars) ? c.bars : [];
  const r = readTrend(bars);
  const num = (v: number | null, d = 1) => (v === null || !Number.isFinite(v) ? "unknown" : v.toFixed(d));
  const pct = (v: number | null) => (v === null ? "unknown" : `${v >= 0 ? "+" : ""}${(v * 100).toFixed(1)} %`);
  const headline: Record<Trend, string> = {
    up: `${symbol} is in an uptrend on 4h`,
    down: `${symbol} is in a downtrend on 4h`,
    range: `${symbol} is moving sideways on 4h`,
    unclear: `No clear trend on ${symbol}`,
    unknown: `Not enough price data for ${symbol}`,
  };
  const mk = carry && carry.markets.includes(symbol) ? symbol : carry?.defaultMarket ?? symbol;
  const trade: CopilotAction = { id: "trade", label: `Trade ${symbol} on Phoenix`, primary: true, href: TRADE_URL };
  const actions: CopilotAction[] = [];
  if (r.trend === "up" || r.trend === "down") {
    actions.push({ ...trade, label: r.trend === "up" ? `Go long ${symbol} on Phoenix` : `Go short ${symbol} on Phoenix` });
    if (carry) actions.push(buildAction("signal", carry.id, mk));
  } else {
    if (carry) actions.push({ ...buildAction("signal", carry.id, mk), primary: true });
    actions.push({ ...trade, primary: false });
  }
  if (carry) actions.push(buildAction("set_up", carry.id, mk));
  for (const a of actions.slice(1)) a.primary = false;

  return {
    cardId: `s_trend_${symbol}`,
    eyebrow: "Trend signal",
    strategyName: "Trend",
    market: symbol,
    state: r.trend,
    headline: headline[r.trend],
    rule: "Code reads the last 120 bars of 4h candles. ADX(14) above 25 with EMA 20 above EMA 50 is an uptrend, below is a downtrend; ADX below 20 is sideways; between is unclear.",
    rows: [
      { label: "ADX (14, 4h)", value: num(r.adx) },
      { label: "EMA 20 vs EMA 50", value: r.ema20 === null || r.ema50 === null ? "unknown" : r.ema20 > r.ema50 ? "Above" : "Below" },
      { label: "Change, last 7 days", value: pct(r.change7d) },
      { label: "Bars read", value: `${r.bars}` },
    ],
    notes: [
      "This describes the recent trend. It is not a forecast, and how often it was right has not been measured.",
      "A trade on Phoenix is yours: you choose size and leverage and sign it there. 4lpha does not manage it.",
      ...(r.trend === "range" || r.trend === "unclear" ? ["No clear direction: the Smart Switch agent takes no directional action here."] : []),    ],
    actions,
  };
}
