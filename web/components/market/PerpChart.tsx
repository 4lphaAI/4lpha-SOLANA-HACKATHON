"use client";
// Phoenix mark-price candles with volume, plus CoinGecko spot (close) on the price axis when available.
// Read-only: polls the web app's own /api/market routes.
import CoinGeckoCredit from "./CoinGeckoCredit";
import PhoenixMarkCredit from "./PhoenixMarkCredit";
import { CHART_BASE } from "./chartUtil";
import { useEffect, useMemo, useRef, useState } from "react";
import { useWallet } from "../../lib/wallet/WalletProvider";
import { usePart } from "../account/usePart";
import type { Snapshot } from "../../lib/account/phoenix";
import { chartPosition, positionBadge } from "./positionLabel";
import {
  CandlestickSeries,
  ColorType,
  CrosshairMode,
  HistogramSeries,
  LineSeries,
  LineStyle,
  createChart,
  createSeriesMarkers,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type ISeriesMarkersPluginApi,
  type SeriesMarker,
  type Time,
  type UTCTimestamp,
} from "lightweight-charts";
import type { ApiEnvelope, Bar, CandlesResponse, Timeframe } from "../../lib/market/types";
import { mergeBar, subscribeLiveCandle } from "../../lib/market/live";
import { setupZoneWidth, setupZones, type AnalysisSetup } from "./setupZones";
import { switchBands, type SwitchMode } from "./switchBands";

// Lightweight Charts parses colours itself on a canvas: it cannot read CSS variables or
// lab() colours, so resolve each token to plain sRGB through a 1px canvas first.
function resolveColor(el: HTMLElement, color: string): string {
  const m = /^var\(\s*(--[\w-]+)\s*\)$/.exec(color.trim());
  const value = m ? getComputedStyle(el).getPropertyValue(m[1] ?? "").trim() : color;
  if (!value) return color;
  const canvas = document.createElement("canvas");
  canvas.width = 1;
  canvas.height = 1;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return value;
  ctx.fillStyle = value;
  ctx.fillRect(0, 0, 1, 1);
  const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
  if (r === undefined || g === undefined || b === undefined || a === undefined) return value;
  return a === 255 ? `rgb(${r}, ${g}, ${b})` : `rgba(${r}, ${g}, ${b}, ${(a / 255).toFixed(3)})`;
}

// History and the CoinGecko spot prices refresh slowly; the open candle streams live.
const POLL_MS: Record<Timeframe, number> = { "1m": 30000, "5m": 30000, "15m": 60000, "1h": 60000, "4h": 120000, "1d": 120000, "1w": 120000 };

function fmt(v: number): string {
  if (!Number.isFinite(v)) return "-";
  if (v >= 1000) return v.toLocaleString("en-US", { maximumFractionDigits: 0 });
  if (v >= 1) return v.toFixed(2);
  return v.toPrecision(4);
}

interface Legend {
  readonly bar: Bar;
  readonly spot: number | null;
}

interface PriceLevel {
  price: number;
  title?: string;
  color: string;
}

interface IndicatorPoint {
  time: number;
  value: number;
  color: string;
  mode?: SwitchMode | null;
}

/** One fill to mark on the chart: B below a buy, S above a sell, at the fill price. */
export interface FillMark {
  /** Seconds since the Unix epoch. */
  readonly time: number;
  readonly side: "buy" | "sell";
  readonly price: number;
}

/** Fills placed on the bar that contains them; one marker per bar and side, at the average fill price. */
export function fillMarkers(bars: readonly Bar[], marks: readonly FillMark[], up: string, down: string): SeriesMarker<Time>[] {
  if (!bars.length) return [];
  const groups = new Map<string, { time: number; side: "buy" | "sell"; value: number; qty: number }>();
  for (const m of marks) {
    if (!(m.price > 0) || !(m.time >= bars[0]!.time)) continue;
    let lo = 0, hi = bars.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (bars[mid]!.time <= m.time) lo = mid;
      else hi = mid - 1;
    }
    const time = bars[lo]!.time, k = time + ":" + m.side;
    const g = groups.get(k) ?? { time, side: m.side, value: 0, qty: 0 };
    g.value += m.price;
    g.qty += 1;
    groups.set(k, g);
  }
  return [...groups.values()].sort((a, b) => a.time - b.time).map((g) => ({
    time: g.time as UTCTimestamp,
    position: g.side === "buy" ? "atPriceBottom" : "atPriceTop",
    price: g.value / g.qty,
    shape: g.side === "buy" ? "arrowUp" : "arrowDown",
    color: g.side === "buy" ? up : down,
    text: g.side === "buy" ? "B" : "S",
    size: 1,
  }));
}

export interface PerpChartProps {
  readonly showLiquidation?: boolean;
  readonly setup?: AnalysisSetup;
  readonly levels?: readonly PriceLevel[];
  /** The owner's fills on this market, marked B or S. */
  readonly marks?: readonly FillMark[];
  readonly indicator?: readonly IndicatorPoint[];
  readonly symbol: string;
  readonly timeframe: Timeframe;
  readonly height?: number;
  /** Grow to fill the parent's height instead of using a fixed height. */
  readonly fill?: boolean;
}

export default function PerpChart(props: PerpChartProps) {
  const { address } = useWallet();
  const snapshot = usePart<Snapshot>(address, 'snapshot', 15000);
  return <MarketPerpChart {...props} positions={snapshot?.data?.positions} />;
}

export function MarketPerpChart({ symbol, timeframe, height = 480, fill = false, setup, levels, indicator, marks, showLiquidation = false, positions }: PerpChartProps & { positions?: Snapshot['positions'] }) {
  const position = useMemo(() => chartPosition(positions ?? [], symbol), [positions, symbol]);
  const boxRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const candleRef = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const volRef = useRef<ISeriesApi<"Histogram"> | null>(null);
  const barsRef = useRef<readonly Bar[]>([]);
  const markerRef = useRef<ISeriesMarkersPluginApi<Time> | null>(null);
  const marksRef = useRef<readonly FillMark[]>([]);
  const hoverRef = useRef(false);
  const spotMapRef = useRef<Map<number, number>>(new Map());
  const colorsRef = useRef({ up: "#2fd48c", down: "#e5484d" });
  const [legend, setLegend] = useState<Legend | null>(null);
  const key = symbol + ":" + timeframe;
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const [failedKey, setFailedKey] = useState<string | null>(null);
  const status = loadedKey === key ? "ready" : failedKey === key ? "error" : "loading";
  const [spotInfo, setSpotInfo] = useState<{ pool: string } | { missing: string } | null>(null);

  // Create the chart once.
  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const c = (t: string) => resolveColor(el, t);
    const up = c("var(--profit)");
    const down = c("var(--loss)");
    colorsRef.current = { up, down };
    const chart = createChart(el, {
      ...CHART_BASE,
      layout: {
        background: { type: ColorType.Solid, color: "transparent" },
        textColor: c("var(--ink-3)"),
        fontFamily: getComputedStyle(el).fontFamily,
        fontSize: 11,
        attributionLogo: false,
      },
      crosshair: { mode: CrosshairMode.Normal },
      rightPriceScale: { borderColor: "rgba(255, 255, 255, 0.08)", scaleMargins: { top: 0.06, bottom: 0.24 } },
      timeScale: { borderColor: "rgba(255, 255, 255, 0.08)", timeVisible: true, secondsVisible: false, rightOffset: 4 },
    });
    const candles = chart.addSeries(CandlestickSeries, {
      upColor: up,
      downColor: down,
      wickUpColor: up,
      wickDownColor: down,
      borderVisible: false,
      priceLineStyle: LineStyle.Dashed,
    });
    const vol = chart.addSeries(HistogramSeries, { priceScaleId: "vol", priceFormat: { type: "volume" }, lastValueVisible: false, priceLineVisible: false });
    chart.priceScale("vol").applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
    chart.subscribeCrosshairMove((param) => {
      hoverRef.current = !!param.time;
      const bars = barsRef.current;
      const last = bars[bars.length - 1];
      if (!param.time) {
        if (last) setLegend({ bar: last, spot: spotMapRef.current.get(last.time) ?? null });
        return;
      }
      const t = param.time as number;
      const bar = bars.find((b) => b.time === t);
      if (bar) setLegend({ bar, spot: spotMapRef.current.get(t) ?? null });
    });
    markerRef.current = createSeriesMarkers(candles, []);
    chartRef.current = chart;
    candleRef.current = candles;
    volRef.current = vol;
    return () => {
      chart.remove();
      chartRef.current = null;
      markerRef.current = null;
    };
  }, []);

  useEffect(() => {
    const chart = chartRef.current;
    const candles = candleRef.current;
    const last = barsRef.current.at(-1);
    if (!setup || !last || !chart || !candles || loadedKey !== key) return;
    const scale = chart.timeScale();
    const previousOffset = scale.options().rightOffset;
    const offset = Math.ceil(setupZoneWidth(scale.width()) / scale.options().barSpacing) + 2;
    scale.applyOptions({ rightOffset: offset });
    scale.scrollToPosition(offset, false);
    const zones = setupZones(chart, candles, setup, last.time);
    candles.attachPrimitive(zones);
    return () => {
      if (!chartRef.current) return;
      candles.detachPrimitive(zones);
      scale.applyOptions({ rightOffset: previousOffset });
    };
  }, [setup, loadedKey, key]);

  useEffect(() => {
    const series = candleRef.current;
    if (!series || !levels) return;
    const lines = levels.filter(level => Number.isFinite(level.price)).map(level =>
      series.createPriceLine({
        ...level, title: level.title ?? "", lineWidth: 1, lineStyle: LineStyle.Dashed,
        axisLabelVisible: Boolean(level.title),
      }),
    );
    return () => { if (chartRef.current) lines.forEach(line => series.removePriceLine(line)); };
  }, [levels]);

  useEffect(() => {
    const candles = candleRef.current, chart = chartRef.current, el = boxRef.current;
    if (!candles || !chart || !el || !position || loadedKey !== key) return;
    const { up, down } = colorsRef.current;
    const side = position.side === 'Long' ? up : down;
    const entry = candles.createPriceLine({ price: position.entry, color: side, lineWidth: 2, lineStyle: LineStyle.Solid, axisLabelVisible: true, title: '' });
    const liquidation = showLiquidation && position.liquidation > 0 ? candles.createPriceLine({
      price: position.liquidation, title: 'Liq', color: down, lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true,
    }) : null;
    const badge = positionBadge(candles, position, { side, pnl: position.pnl == null || position.pnl === 0 ? resolveColor(el, 'var(--ink-2)') : position.pnl > 0 ? up : down,
      background: resolveColor(el, 'var(--raised)'), border: resolveColor(el, 'var(--line-2)') });
    candles.attachPrimitive(badge);
    return () => {
      if (chartRef.current !== chart) return;
      candles.detachPrimitive(badge);
      candles.removePriceLine(entry);
      if (liquidation) candles.removePriceLine(liquidation);
    };
  }, [position, loadedKey, key, showLiquidation]);

  useEffect(() => {
    marksRef.current = marks ?? [];
    const { up, down } = colorsRef.current;
    markerRef.current?.setMarkers(fillMarkers(barsRef.current, marksRef.current, up, down));
  }, [marks, loadedKey]);

  const indicatorRef = useRef<ISeriesApi<"Line"> | null>(null);
  const bandPoints = useRef<readonly IndicatorPoint[]>([]);
  const hasIndicator = indicator !== undefined;
  useEffect(() => {
    const chart = chartRef.current;
    const candles = candleRef.current;
    if (!chart || !candles || !hasIndicator) return;
    const bands = switchBands(chart, () => bandPoints.current);
    candles.attachPrimitive(bands);
    const series = chart.addSeries(LineSeries, { title: "ADX", lineWidth: 2, priceLineVisible: false }, 1);
    chart.panes()[1]?.setStretchFactor(0.3);
    for (const price of [20, 25]) {
      series.createPriceLine({ price, color: "#7a828c", lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: "" });
    }
    indicatorRef.current = series;
    return () => {
      indicatorRef.current = null;
      if (chartRef.current === chart) {
        candles.detachPrimitive(bands);
        chart.removeSeries(series);
      }
    };
  }, [hasIndicator]);
  useEffect(() => {
    bandPoints.current = indicator ?? [];
    indicatorRef.current?.setData((indicator ?? []).map(point => ({ ...point, time: point.time as UTCTimestamp })));
  }, [indicator]);

  // Load and poll data whenever the market or timeframe changes.
  useEffect(() => {
    let alive = true;
    let first = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const k = symbol + ":" + timeframe;
    const candles = candleRef.current;
    let spotLabel: IPriceLine | undefined;
    const load = async () => {
      try {
        const res = await fetch("/api/market/candles/" + symbol + "?tf=" + timeframe, { cache: "no-store" });
        const body = (await res.json()) as ApiEnvelope<CandlesResponse>;
        if (!alive) return;
        if (!res.ok || !body.data) throw new Error(body.error?.message ?? "Market data is unavailable.");
        const { bars, spot, spotMissing } = body.data;
        const { up, down } = colorsRef.current;
        barsRef.current = bars;
        candleRef.current?.setData(bars.map((b) => ({ time: b.time as UTCTimestamp, open: b.open, high: b.high, low: b.low, close: b.close })));
        volRef.current?.setData(
          bars.map((b) => ({
            time: b.time as UTCTimestamp,
            value: b.volume,
            color: (b.close >= b.open ? up : down).replace(/^rgb\((.*)\)$/, "rgba($1, 0.35)"),
          })),
        );
        markerRef.current?.setMarkers(fillMarkers(bars, marksRef.current, up, down));
        const first0 = bars[0]?.time ?? 0;
        const spotBars = spot ? spot.bars.filter((b) => b.time >= first0) : [];
        spotMapRef.current = new Map(spotBars.map((b) => [b.time, b.close]));
        const spotPrice = spotBars.at(-1)?.close;
        if (spotPrice !== undefined && Number.isFinite(spotPrice) && spotPrice > 0) {
          if (spotLabel) spotLabel.applyOptions({ price: spotPrice });
          else spotLabel = candles?.createPriceLine({
            price: spotPrice, title: "Spot", color: "#6aa9ff",
            lineVisible: false, axisLabelVisible: true,
          });
        } else if (spotLabel) {
          candles?.removePriceLine(spotLabel);
          spotLabel = undefined;
        }
        setSpotInfo(spot ? { pool: spot.poolName } : spotMissing ? { missing: spotMissing } : null);
        const last = bars[bars.length - 1];
        if (last) setLegend({ bar: last, spot: spotMapRef.current.get(last.time) ?? null });
        if (first) {
          const scale = chartRef.current?.timeScale();
          if (hasIndicator && bars.length > 90) {
            scale?.setVisibleRange({ from: bars[bars.length - 90]!.time as UTCTimestamp, to: bars[bars.length - 1]!.time as UTCTimestamp });
          } else scale?.fitContent();
          first = false;
        }
        setLoadedKey(k);
      } catch {
        if (alive && first) setFailedKey(k);
      }
      if (alive) timer = setTimeout(load, POLL_MS[timeframe]);
    };
    void load();
    const unLive = subscribeLiveCandle(symbol, timeframe, (bar) => {
      if (!alive || !barsRef.current.length) return;
      const merged = mergeBar(barsRef.current, bar);
      if (merged === barsRef.current) return;
      barsRef.current = merged;
      const { up, down } = colorsRef.current;
      candleRef.current?.update({ time: bar.time as UTCTimestamp, open: bar.open, high: bar.high, low: bar.low, close: bar.close });
      volRef.current?.update({ time: bar.time as UTCTimestamp, value: bar.volume, color: (bar.close >= bar.open ? up : down).replace(/^rgb((.*))$/, "rgba($1, 0.35)") });
      if (!hoverRef.current) setLegend({ bar, spot: spotMapRef.current.get(bar.time) ?? null });
    });
    return () => {
      alive = false;
      if (chartRef.current && spotLabel) candles?.removePriceLine(spotLabel);
      unLive();
      if (timer) clearTimeout(timer);
    };
  }, [symbol, timeframe, hasIndicator]);

  const bar = legend?.bar;
  const tone = bar && bar.close >= bar.open ? "var(--profit)" : "var(--loss)";
  return (
    <div style={{ display: "flex", flexDirection: "column", minWidth: 0, ...(fill ? { flex: 1, minHeight: 0 } : {}) }}>
      <div style={{ display: "flex", flexWrap: "wrap", gap: "14px", padding: "10px 14px 0", font: "400 11px/1 var(--font-mono)", color: "var(--ink-3)" }}>
        <span style={{ color: "var(--ink-1)" }}>{symbol + "-PERP · " + timeframe}</span>
        <span>{"O "}<span style={{ color: tone }}>{bar ? fmt(bar.open) : "-"}</span></span>
        <span>{"H "}<span style={{ color: tone }}>{bar ? fmt(bar.high) : "-"}</span></span>
        <span>{"L "}<span style={{ color: tone }}>{bar ? fmt(bar.low) : "-"}</span></span>
        <span>{"C "}<span style={{ color: tone }}>{bar ? fmt(bar.close) : "-"}</span></span>
        {legend?.spot != null ? (
          <span>{"SPOT "}<span style={{ color: "var(--cat-info, #6aa9ff)" }}>{fmt(legend.spot)}</span></span>
        ) : null}
      </div>
      <div style={{ position: "relative", margin: "6px 0 0", ...(fill ? { flex: 1, minHeight: "200px" } : { height: height + "px" }) }}>
        <div ref={boxRef} role="img" aria-label={symbol + ' perpetual chart' + (position && status === 'ready' ? '. ' + position.label + ', ' + position.pnlText : '')} style={{ position: "absolute", inset: 0 }} />
        {status !== "ready" ? (
          <div style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center", font: "400 12px/1 var(--font-sans)", color: "var(--ink-3)", pointerEvents: "none" }}>
            {status === "loading" ? "Loading Phoenix candles…" : "Phoenix market data is unavailable right now."}
          </div>
        ) : null}
      </div>
      <div style={{ display: "flex", justifyContent: "space-between", gap: "12px", padding: "6px 14px 8px", font: "400 10px/1.3 var(--font-mono)", color: "var(--ink-3)" }}>
        <span>Candles: <PhoenixMarkCredit /></span>
        <span>
          {spotInfo && "pool" in spotInfo ? (
            <>
              {"Spot: "}
              <CoinGeckoCredit />
              {" · " + spotInfo.pool}
            </>
          ) : spotInfo && "missing" in spotInfo ? (
            <><CoinGeckoCredit /> · {spotInfo.missing}</>
          ) : null}
        </span>
      </div>
    </div>
  );
}
