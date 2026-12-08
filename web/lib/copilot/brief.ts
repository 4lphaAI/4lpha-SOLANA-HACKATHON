// Market brief: one compact card for "analyze SOL", "long or short?", "how is BTC doing?".
// Code builds every figure (price, changes, trend, funding, chart points) from plane data; the model
// only writes the analysis around it. It describes what the data shows; it is not a forecast.
import { formatRatePct } from "../money";
import type { CopilotAction, Market, Strategy } from "../types";
import { buildAction } from "./cards";
import { readTrend, type Bar, type Trend } from "./trend";
import { changeOver, fundingAverages, fundingPayer, HOUR_MS, levelFrom, multiTrend, toBars, volatility, volumeChange24h, type NumBar, type VolState } from "./analysis";

export type BriefTone = "profit" | "loss" | "muted";
export type BriefRow = { label: string; value: string; tone?: BriefTone };

export type BriefBlockData = {
  symbol: string;
  asOf: string | null;
  /** True when prices and funding came from the live market, not fixtures. */
  live: boolean;
  price: string | null;
  change24h: { value: string; tone: BriefTone } | null;
  change7d: { value: string; tone: BriefTone } | null;
  /** Closing prices for the chart, oldest first (4h bars, about 7 days). */
  chart: { interval: string; points: number[]; from: string | null; to: string | null; high: string | null; low: string | null };
  trend: { state: Trend; label: string };
  carry: { state: "met" | "not_met" | "unknown"; label: string };
  rows: BriefRow[];
  actions: CopilotAction[];
  rule: string;
  /** Trader-grade figures, formatted by code. Missing figures are "unknown" or left out, never zero. */
  analysis?: BriefAnalysis;
};

export type BriefAnalysis = {
  trends: Array<{ timeframe: "1h" | "4h" | "1d"; trend: string; adx: string }>;
  volatility: { atr14Of4hBar: string; average: string; averageDays: number | null; state: VolState };
  levels: Array<{ window: "24h" | "7d" | "30d"; high: string; low: string; priceVsHigh: string; priceVsLow: string }>;
  funding: { now: string; avg24h: string; avg3d: string; avg7d: string; whoPaysNow: string; whoPays7d: string };
  /** Mark vs index (oracle) price; only when the index price is known. */
  basis?: string;
  volume24h: string;
  volumeChange24hVsPrior?: string;
  openInterest?: string;
  vsBtc7d?: { market: string; btc: string; difference: string };
};

type CandleSeries = { symbol?: string; interval?: string; bars?: Bar[] };

/** Bars of a series only when it is for this symbol and, when asked, this interval. */
function seriesBars(raw: unknown, symbol: string, interval?: string): Bar[] {
  const c = raw as CandleSeries | null;
  if (!c || !Array.isArray(c.bars) || (c.symbol && c.symbol !== symbol)) return [];
  if (interval && c.interval !== interval) return [];
  return c.bars;
}

function pctText(v: number | null, digits = 1): string {
  if (v === null || !Number.isFinite(v)) return "unknown";
  const pct = v * 100;
  return `${pct >= 0 ? "+" : ""}${pct.toFixed(digits)} %`;
}

function plainPct(v: number | null, digits = 2): string {
  return v === null || !Number.isFinite(v) ? "unknown" : `${(v * 100).toFixed(digits)} %`;
}
type FundingSeries = { symbol?: string; interval?: string; points?: Array<{ t: string; rate: string }>; apr7d?: string };

const ENTRY_APR = 0.05;
const CHART_BARS = 42; // 7 days of 4h bars
const HOURS_PER_YEAR = 24 * 365;

const TREND_LABEL: Record<Trend, string> = { up: "Uptrend", down: "Downtrend", range: "Sideways", unclear: "No clear trend", unknown: "Not enough data" };

function signed(v: number | null, digits = 1): { value: string; tone: BriefTone } | null {
  if (v === null || !Number.isFinite(v)) return null;
  const pct = v * 100;
  return { value: `${pct >= 0 ? "+" : ""}${pct.toFixed(digits)} %`, tone: pct > 0 ? "profit" : pct < 0 ? "loss" : "muted" };
}

function priceText(n: number | null): string | null {
  if (n === null || !Number.isFinite(n)) return null;
  const digits = n >= 1000 ? 0 : n >= 10 ? 2 : 4;
  return n.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

function usdCompact(raw: string | undefined): string {
  const n = Number(raw);
  if (!raw || !Number.isFinite(n)) return "unknown";
  if (n >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `$${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `$${(n / 1e3).toFixed(0)}K`;
  return `$${n.toFixed(0)}`;
}

/** Average funding over the last 7 days as a yearly fraction, from hourly or daily points. */
export function funding7dApr(f: FundingSeries | null, symbol: string): { apr: number | null; hours: number } {
  if (!f || (f.symbol && f.symbol !== symbol)) return { apr: null, hours: 0 };
  const pts = Array.isArray(f.points) ? f.points.filter((p) => Number.isFinite(Number(p.rate))) : [];
  const hourly = f.interval === "1h";
  const window = hourly ? 7 * 24 : 7;
  const last = pts.slice(-window);
  const hours = hourly ? last.length : last.length * 24;
  // At least six days of data, otherwise the average is not shown.
  if (hours < 6 * 24) return { apr: null, hours };
  const avg = last.reduce((s, p) => s + Number(p.rate), 0) / last.length;
  return { apr: avg * HOURS_PER_YEAR, hours };
}

export function buildBrief(input: {
  symbol: string;
  markets: unknown;
  candles: unknown;
  funding: unknown;
  carry?: Strategy;
  live: boolean;
  /** Extra series for the trader-grade analysis (market_brief only). */
  candles1h?: unknown;
  candles1d?: unknown;
  btcCandles?: unknown;
  /** Phoenix index (oracle) price, when the public API gave one. */
  indexPrice?: number | null;
}): BriefBlockData {
  const { symbol } = input;
  const list = Array.isArray(input.markets) ? (input.markets as Market[]) : [];
  const m = list.find((x) => x.symbol === symbol);
  const c = input.candles as CandleSeries | null;
  const bars = c && (!c.symbol || c.symbol === symbol) && Array.isArray(c.bars) ? c.bars : [];
  const closes = bars.map((b) => Number(b.c)).filter(Number.isFinite);
  const reading = readTrend(bars);

  const mark = m ? Number(m.markPrice) : NaN;
  const lastClose = closes.at(-1) ?? null;
  const price = Number.isFinite(mark) ? mark : lastClose;
  const ago = (n: number) => (closes.length > n ? closes[closes.length - 1 - n]! : null);
  const d1 = ago(6);
  const d7 = ago(42);
  const change24h = price !== null && d1 ? signed(price / d1 - 1) : null;
  const change7d = price !== null && d7 ? signed(price / d7 - 1) : null;

  const chartBars = bars.slice(-CHART_BARS);
  const points = chartBars.map((b) => Number(b.c)).filter(Number.isFinite);
  const highs = chartBars.map((b) => Number(b.h)).filter(Number.isFinite);
  const lows = chartBars.map((b) => Number(b.l)).filter(Number.isFinite);

  const f7 = funding7dApr(input.funding as FundingSeries | null, symbol);
  const nowApr = m ? Number(m.fundingApr) : NaN;
  const carryMarket = input.carry?.markets.includes(symbol) ?? false;
  const carryState: BriefBlockData["carry"]["state"] = !carryMarket || f7.apr === null ? "unknown" : f7.apr >= ENTRY_APR ? "met" : "not_met";
  const carryLabel = !carryMarket ? "No Arbitrage market" : carryState === "met" ? "Arbitrage entry on" : carryState === "not_met" ? "Arbitrage entry off" : "Arbitrage: not enough data";

  const tone = (v: number): BriefTone | undefined => (v > 0 ? "profit" : v < 0 ? "loss" : undefined);
  const analysis = input.candles1h !== undefined || input.candles1d !== undefined || input.btcCandles !== undefined
    ? buildAnalysis({ symbol, market: m, bars4h: bars, price, input, nowApr })
    : undefined;
  const rows: BriefRow[] = [
    { label: "Trend (4h)", value: TREND_LABEL[reading.trend] },
    { label: "ADX (14, 4h)", value: reading.adx === null || !Number.isFinite(reading.adx) ? "unknown" : reading.adx.toFixed(1) },
    { label: "EMA 20 vs EMA 50", value: reading.ema20 === null || reading.ema50 === null ? "unknown" : reading.ema20 > reading.ema50 ? "Above" : "Below" },
    { label: "Funding now, a year", value: Number.isFinite(nowApr) ? formatRatePct(String(nowApr)) : "unknown", tone: Number.isFinite(nowApr) ? tone(nowApr) : undefined },
    { label: "Funding 7-day avg, a year", value: f7.apr === null ? "unknown" : formatRatePct(String(f7.apr)), tone: f7.apr === null ? undefined : tone(f7.apr) },
    { label: "Volume 24h", value: usdCompact(m?.dayVolumeUsd) },
    { label: "Open interest", value: usdCompact(m?.openInterestUsd) },
  ];
  if (analysis) {
    const tf = analysis.trends.map((t) => t.trend).join(" · ");
    const level7d = analysis.levels.find((l) => l.window === "7d");
    rows.splice(1, 0, { label: "Trend 1h · 4h · 1d", value: tf });
    rows.push(
      { label: "Funding direction now", value: analysis.funding.whoPaysNow },
      { label: "Volatility (ATR 14, 4h)", value: analysis.volatility.atr14Of4hBar === "unknown" ? "unknown" : `${analysis.volatility.atr14Of4hBar}, ${analysis.volatility.state}` },
      { label: "7-day high / low", value: level7d ? `${level7d.high} / ${level7d.low}` : "unknown" },
    );
  }

  const actions: CopilotAction[] = [];
  if (input.carry && carryMarket) {
    actions.push(carryState === "met" ? buildAction("set_up", input.carry.id, symbol) : { ...buildAction("history", input.carry.id, symbol), primary: true });
    actions.push(carryState === "met" ? buildAction("history", input.carry.id, symbol) : { ...buildAction("how_it_works", input.carry.id, symbol), primary: false });
  }

  return {
    symbol,
    asOf: m?.asOf ?? chartBars.at(-1)?.t ?? null,
    live: input.live,
    price: priceText(price),
    change24h,
    change7d,
    chart: {
      interval: c?.interval ?? "4h",
      points,
      from: chartBars[0]?.t ?? null,
      to: chartBars.at(-1)?.t ?? null,
      high: highs.length ? priceText(Math.max(...highs)) : null,
      low: lows.length ? priceText(Math.min(...lows)) : null,
    },
    trend: { state: reading.trend, label: TREND_LABEL[reading.trend] },
    carry: { state: carryState, label: carryLabel },
    rows,
    actions,
    rule: "Trend: ADX(14) above 25 with EMA 20 above EMA 50 is up, below is down; under 20 is sideways (same rule on 1h, 4h and 1d). Volatility: ATR(14, 4h) against its own average; more than 15 % above is expanding, below is compressing. Carry entry: 7-day average funding at or above 5 % a year.",
    ...(analysis ? { analysis } : {}),
  };
}

const TREND_WORD: Record<Trend, string> = { up: "up", down: "down", range: "sideways", unclear: "unclear", unknown: "unknown" };

function buildAnalysis(a: {
  symbol: string;
  market: Market | undefined;
  bars4h: Bar[];
  price: number | null;
  input: Parameters<typeof buildBrief>[0];
  nowApr: number;
}): BriefAnalysis {
  const { symbol, input } = a;
  const raw1h = seriesBars(input.candles1h, symbol, "1h");
  const raw1d = seriesBars(input.candles1d, symbol, "1d");
  const b1h = toBars(raw1h);
  const b4h = toBars(a.bars4h);
  const b1d = toBars(raw1d);
  const price = a.price ?? NaN;

  const trends = multiTrend({ "1h": raw1h, "4h": a.bars4h, "1d": raw1d }).map((t) => ({
    timeframe: t.tf,
    trend: TREND_WORD[t.trend],
    adx: t.adx === null ? "unknown" : t.adx.toFixed(1),
  }));

  const vol = volatility(b4h);
  const windows: Array<["24h" | "7d" | "30d", number, NumBar[][]]> = [
    ["24h", 24 * HOUR_MS, [b1h, b4h]],
    ["7d", 7 * 24 * HOUR_MS, [b1h, b4h, b1d]],
    ["30d", 30 * 24 * HOUR_MS, [b4h, b1d]],
  ];
  const levels = windows.flatMap(([window, ms, series]) => {
    const l = levelFrom(series, ms, price);
    return l ? [{ window, high: priceText(l.high)!, low: priceText(l.low)!, priceVsHigh: pctText(l.fromHigh), priceVsLow: pctText(l.fromLow) }] : [];
  });

  const f = input.funding as FundingSeries | null;
  const fSeries = f && (!f.symbol || f.symbol === symbol) ? f : null;
  const avgs = fundingAverages(fSeries?.points, fSeries?.interval);
  const nowApr = Number.isFinite(a.nowApr) ? a.nowApr : null;
  const funding = {
    now: nowApr === null ? "unknown" : formatRatePct(String(nowApr)),
    avg24h: avgs.avg24h === null ? "unknown" : formatRatePct(String(avgs.avg24h)),
    avg3d: avgs.avg3d === null ? "unknown" : formatRatePct(String(avgs.avg3d)),
    avg7d: avgs.avg7d === null ? "unknown" : formatRatePct(String(avgs.avg7d)),
    whoPaysNow: fundingPayer(nowApr) ?? "unknown",
    whoPays7d: fundingPayer(avgs.avg7d) ?? "unknown",
  };

  const index = input.indexPrice;
  const basis = index && Number.isFinite(index) && index > 0 && Number.isFinite(price) ? pctText(price / index - 1, 3) : undefined;
  const volChange = volumeChange24h(b1h);
  const oi = Number(a.market?.openInterestUsd);
  const out: BriefAnalysis = {
    trends,
    volatility: { atr14Of4hBar: plainPct(vol.atrPct), average: plainPct(vol.avgAtrPct), averageDays: vol.avgDays, state: vol.state },
    levels,
    funding,
    volume24h: usdCompact(a.market?.dayVolumeUsd),
    ...(basis ? { basis } : {}),
    ...(volChange !== null ? { volumeChange24hVsPrior: pctText(volChange) } : {}),
    ...(a.market?.openInterestUsd && Number.isFinite(oi) && oi > 0 ? { openInterest: usdCompact(a.market.openInterestUsd) } : {}),
  };
  if (symbol !== "BTC") {
    const mine = changeOver(b4h, 7 * 24 * HOUR_MS);
    const btc = changeOver(toBars(seriesBars(input.btcCandles, "BTC", "4h")), 7 * 24 * HOUR_MS);
    if (mine !== null && btc !== null) out.vsBtc7d = { market: pctText(mine), btc: pctText(btc), difference: `${pctText(mine - btc)} points` };
  }
  return out;
}

/** What the model sees: the same figures, labelled, so it can write the analysis without inventing any. */
export function briefForModel(b: BriefBlockData): Record<string, unknown> {
  return {
    symbol: b.symbol,
    asOf: b.asOf,
    dataSource: b.live ? "live Phoenix market data" : "sample",
    price: b.price,
    change24h: b.change24h?.value ?? "unknown",
    change7d: b.change7d?.value ?? "unknown",
    range7d: { high: b.chart.high, low: b.chart.low },
    trend: b.trend.label,
    carryEntryRule: b.carry.label,
    figures: Object.fromEntries(b.rows.map((r) => [r.label, r.value])),
    ...(b.analysis ? { analysis: b.analysis } : {}),
    note:
      "The user sees a card with the price chart, the trend and carry pills and the main figures. Do not repeat the card as a table. Write the analysis in the analysis answer shape: bold one-sentence read; market structure (trend on 1h, 4h, 1d, where price sits against the 24h, 7d and 30d highs and lows, volatility state); flows (funding now and its averages and who pays, volume, open interest when given); two or three scenarios tied to levels from these figures, with no probabilities, entries or targets; how to act with 4lpha's tools; the risk that would invalidate the read. Never predict a price or give a target or entry; levels are past highs and lows, not forecasts. Every number from these figures. Rates are the rate now or a past average, never an expected return.",
  };
}
