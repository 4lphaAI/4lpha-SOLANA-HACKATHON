"use client";
// One leg of the Neutral Carry terminal: Phoenix perp (mark) or the collateral's spot
// price from CoinGecko. Fills its parent's height. Read-only polling of /api/market.
import CoinGeckoCredit from "./CoinGeckoCredit";
import PhoenixMarkCredit from "./PhoenixMarkCredit";
import { useEffect, useMemo, useRef, useState } from "react";
import { CandlestickSeries, ColorType, CrosshairMode, LineStyle, createChart, type IChartApi, type ISeriesApi, type UTCTimestamp } from "lightweight-charts";
import type { ApiEnvelope, Bar, CandlesResponse, Market, SpotSeries, Timeframe } from "../../lib/market/types";
import { CHART_BASE, fmtNum, resolveColor } from "./chartUtil";
import { mergeBar, subscribeLiveCandle } from "../../lib/market/live";
import { positionBadge } from "./positionLabel";
import { spotBadge, type SpotLeg } from "../../lib/agent/carrySpot";

// Perp history refreshes slowly (its open candle streams live); spot polls CoinGecko.
const POLL_MS: Record<Timeframe, number> = { "1m": 30000, "5m": 30000, "15m": 60000, "1h": 60000, "4h": 120000, "1d": 120000, "1w": 120000 };

export interface LegTimeframe {
  readonly label: string;
  readonly pick: () => void;
  readonly on: boolean;
}

export interface LegChartProps {
  readonly symbol: Market;
  readonly kind: "perp" | "spot";
  readonly timeframe: Timeframe;
  readonly title: string;
  readonly timeframes: readonly LegTimeframe[];
  readonly border?: boolean;
  /** Reports the latest close, so the screen can show the same price elsewhere. */
  readonly onLast?: (close: number | null) => void;
  /** Arbitrage: the agent's spot leg, drawn as an entry line with its PnL at this chart's price. */
  readonly position?: SpotLeg | null;
}

export default function LegChart({ symbol, kind, timeframe, title, timeframes, border, onLast, position }: LegChartProps) {
  const boxRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const barsRef = useRef<readonly Bar[]>([]);
  const onLastRef = useRef(onLast);
  const [hover, setHover] = useState<Bar | null>(null);
  const [bars, setBars] = useState<readonly Bar[]>([]);
  const [note, setNote] = useState<{ key: string; text: string } | null>(null);
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const key = kind + ":" + symbol + ":" + timeframe;

  useEffect(() => {
    onLastRef.current = onLast;
  }, [onLast]);

  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const up = resolveColor(el, "var(--profit)");
    const down = resolveColor(el, "var(--loss)");
    const chart = createChart(el, {
      ...CHART_BASE,
      layout: { background: { type: ColorType.Solid, color: "transparent" }, textColor: resolveColor(el, "var(--ink-3)"), fontFamily: getComputedStyle(el).fontFamily, fontSize: 10, attributionLogo: false },
      crosshair: { mode: CrosshairMode.Normal },
    });
    const series = chart.addSeries(CandlestickSeries, { upColor: up, downColor: down, wickUpColor: up, wickDownColor: down, borderVisible: false, priceLineStyle: LineStyle.Dotted });
    chart.subscribeCrosshairMove((p) => {
      setHover(p.time ? barsRef.current.find((b) => b.time === (p.time as number)) ?? null : null);
    });
    chartRef.current = chart;
    seriesRef.current = series;
    return () => {
      chart.remove();
      chartRef.current = null;
    };
  }, []);

  useEffect(() => {
    let alive = true;
    let first = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const k = kind + ":" + symbol + ":" + timeframe;
    const url = (kind === "perp" ? "/api/market/candles/" : "/api/market/spot/") + symbol + "?tf=" + timeframe;
    const load = async () => {
      try {
        const res = await fetch(url, { cache: "no-store" });
        const body = (await res.json()) as ApiEnvelope<CandlesResponse | SpotSeries>;
        if (!alive) return;
        if (!res.ok || !body.data) {
          setNote({ key: k, text: body.error?.message ?? "Market data is unavailable right now." });
          onLastRef.current?.(null);
        } else {
          const next = body.data.bars;
          barsRef.current = next;
          setBars(next);
          seriesRef.current?.setData(next.map((b) => ({ time: b.time as UTCTimestamp, open: b.open, high: b.high, low: b.low, close: b.close })));
          if (first) chartRef.current?.timeScale().fitContent();
          first = false;
          setNote(null);
          setLoadedKey(k);
          onLastRef.current?.(next[next.length - 1]?.close ?? null);
        }
      } catch {
        if (alive) { setNote({ key: k, text: "Market data is unavailable right now." }); onLastRef.current?.(null); }
      }
      if (alive) timer = setTimeout(load, POLL_MS[timeframe]);
    };
    void load();
    const unLive = kind === "perp" ? subscribeLiveCandle(symbol, timeframe, (bar) => {
      if (!alive || !barsRef.current.length) return;
      const merged = mergeBar(barsRef.current, bar);
      if (merged === barsRef.current) return;
      barsRef.current = merged;
      setBars(merged);
      seriesRef.current?.update({ time: bar.time as UTCTimestamp, open: bar.open, high: bar.high, low: bar.low, close: bar.close });
      onLastRef.current?.(bar.close);
    }) : () => {};
    return () => {
      alive = false;
      unLive();
      if (timer) clearTimeout(timer);
    };
  }, [kind, symbol, timeframe]);

  const ready = loadedKey === key;
  const shown = ready ? bars : [];
  const last = shown[shown.length - 1];
  const lastClose = last ? last.close : null;
  const badge = useMemo(() => (position ? spotBadge(position, lastClose) : null), [position, lastClose]);

  // The spot leg: an entry line in the leg's colour and a badge with its PnL, as the perp chart draws the short.
  useEffect(() => {
    const series = seriesRef.current, chart = chartRef.current, el = boxRef.current;
    if (!series || !chart || !el || !badge || !ready) return;
    const up = resolveColor(el, "var(--profit)"), down = resolveColor(el, "var(--loss)");
    const line = series.createPriceLine({ price: badge.entry, color: up, lineWidth: 2, lineStyle: LineStyle.Solid, axisLabelVisible: true, title: "" });
    const prim = positionBadge(series, badge, { side: up, pnl: badge.pnl == null || badge.pnl === 0 ? resolveColor(el, "var(--ink-2)") : badge.pnl > 0 ? up : down,
      background: resolveColor(el, "var(--raised)"), border: resolveColor(el, "var(--line-2)") });
    series.attachPrimitive(prim);
    return () => {
      if (chartRef.current !== chart) return;
      series.detachPrimitive(prim);
      series.removePriceLine(line);
    };
  }, [badge, ready]);
  // Close 24 hours before the latest bar (the bar at or just before that time).
  const prevDay = last ? [...shown].reverse().find((b) => b.time <= last.time - 86400) : undefined;
  const bar = hover ?? last;
  const change = last && prevDay && prevDay.close > 0 ? ((last.close - prevDay.close) / prevDay.close) * 100 : null;
  const tone = bar && bar.close >= bar.open ? "var(--profit)" : "var(--loss)";
  const noteText = note && note.key === key ? note.text : null;
  const btn = (on: boolean) => ({ height: "24px", padding: "0 7px", border: "none", borderRadius: "4px", cursor: "pointer", font: "600 11px/1 var(--font-sans)", background: on ? "var(--raised-3)" : "transparent", color: on ? "var(--ink-1)" : "var(--ink-3)" });
  return (
    <div style={{ display: "flex", flexDirection: "column", minWidth: 0, minHeight: 0, ...(border ? { borderLeft: "1px solid var(--line-1)" } : {}) }}>
      <div style={{ display: "flex", alignItems: "center", gap: "4px", padding: "8px 12px" }}>
        {timeframes.map((t) => (
          <button key={t.label} type="button" onClick={t.pick} style={btn(t.on)}>
            {t.label}
          </button>
        ))}
        <span style={{ flex: 1 }} />
        <span style={{ font: "600 12px/1 var(--font-sans)" }}>{title}</span>
        <span style={{ font: "600 12px/1 var(--font-sans)", marginLeft: "6px" }}>{last ? fmtNum(last.close) : "-"}</span>
        {change !== null ? (
          <span style={{ font: "600 12px/1 var(--font-sans)", marginLeft: "6px", color: change < 0 ? "var(--loss)" : "var(--profit)" }}>
            {(change >= 0 ? "+" : "") + change.toFixed(2) + "%"}
          </span>
        ) : null}
      </div>
      <div style={{ padding: "0 12px 4px", fontSize: "11px", color: "var(--ink-3)" }}>
        {"O "}<span style={{ color: tone }}>{bar ? fmtNum(bar.open) : "-"}</span>
        {" H "}<span style={{ color: tone }}>{bar ? fmtNum(bar.high) : "-"}</span>
        {" L "}<span style={{ color: tone }}>{bar ? fmtNum(bar.low) : "-"}</span>
        {" C "}<span style={{ color: tone }}>{bar ? fmtNum(bar.close) : "-"}</span>
      </div>
      <div style={{ position: "relative", flex: 1, minHeight: 0 }}>
        <div ref={boxRef} role="img" aria-label={title + " chart" + (badge && ready ? ". " + badge.label + ", " + badge.pnlText : "")} style={{ position: "absolute", inset: 0 }} />
        {!ready || noteText ? (
          <div style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center", padding: "0 24px", textAlign: "center", font: "400 12px/1.4 var(--font-sans)", color: "var(--ink-3)", pointerEvents: "none", background: ready ? "transparent" : "var(--void)" }}>
            {noteText ?? (kind === "perp" ? "Loading Phoenix candles…" : "Loading CoinGecko spot…")}
          </div>
        ) : null}
      </div>
      <div style={{ padding: "4px 12px 6px", font: "400 10px/1.3 var(--font-sans)", color: "var(--ink-3)" }}>
        {kind === "perp" ? <PhoenixMarkCredit /> : (
          <>
            {"Spot: "}
            <CoinGeckoCredit />
            {" on-chain pool"}
          </>
        )}
      </div>
    </div>
  );
}
