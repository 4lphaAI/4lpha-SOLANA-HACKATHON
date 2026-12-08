"use client";
// Phoenix hourly funding over the last 30 days, annualised, as bars around zero.
import { useEffect, useRef, useState } from "react";
import { ColorType, HistogramSeries, createChart, type ISeriesApi, type UTCTimestamp } from "lightweight-charts";
import type { ApiEnvelope, FundingResponse, Market } from "../../lib/market/types";
import { CHART_BASE, resolveColor, withAlpha } from "./chartUtil";

export default function FundingChart({ symbol }: { readonly symbol: Market }) {
  const boxRef = useRef<HTMLDivElement>(null);
  const seriesRef = useRef<ISeriesApi<"Histogram"> | null>(null);
  const colors = useRef({ up: "#2fd48c", down: "#e5484d" });
  const [state, setState] = useState<{ key: Market; ok: boolean } | null>(null);

  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    colors.current = { up: resolveColor(el, "var(--profit)"), down: resolveColor(el, "var(--loss)") };
    const chart = createChart(el, {
      ...CHART_BASE,
      layout: { background: { type: ColorType.Solid, color: "transparent" }, textColor: resolveColor(el, "var(--ink-3)"), fontFamily: getComputedStyle(el).fontFamily, fontSize: 10, attributionLogo: false },
    });
    seriesRef.current = chart.addSeries(HistogramSeries, {
      priceFormat: { type: "custom", formatter: (v: number) => (v > 0 ? "+" : "") + v.toFixed(1) + "%", minMove: 0.1 },
      priceLineVisible: false,
    });
    return () => chart.remove();
  }, []);

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const res = await fetch("/api/market/funding/" + symbol, { cache: "no-store" });
        const body = (await res.json()) as ApiEnvelope<FundingResponse>;
        if (!alive) return;
        if (!res.ok || !body.data) throw new Error("unavailable");
        const { up, down } = colors.current;
        seriesRef.current?.setData(body.data.points.map((p) => ({ time: p.time as UTCTimestamp, value: p.aprPct, color: withAlpha(p.aprPct >= 0 ? up : down, 0.75) })));
        setState({ key: symbol, ok: true });
      } catch {
        if (alive) setState({ key: symbol, ok: false });
      }
    })();
    return () => {
      alive = false;
    };
  }, [symbol]);

  const ready = state?.key === symbol;
  return (
    <div style={{ position: "relative", flex: 1, minHeight: 0 }}>
      <div ref={boxRef} style={{ position: "absolute", inset: 0 }} />
      {!ready || !state.ok ? (
        <div style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center", font: "400 12px/1 var(--font-sans)", color: "var(--ink-3)", pointerEvents: "none" }}>
          {!ready ? "Loading Phoenix funding…" : "Phoenix funding history is unavailable right now."}
        </div>
      ) : null}
    </div>
  );
}
