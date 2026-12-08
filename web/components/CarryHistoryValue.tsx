"use client";
import { useEffect, useState } from "react";
import { subscribeTicker } from "../lib/market/live";
import type { Market, Ticker } from "../lib/market/types";
import { backtestFor, pct } from "../lib/backtests";

// Individual cells retain the existing drawer and draft layouts.
export function CarryHistoryValue({ field, market = "SOL", preset = "standard" }: {
  field: string; market?: Market; preset?: string;
}) {
  const report = backtestFor({ strategy: "neutral-carry", market, preset, leverage: 1 });
  if (report?.kind !== "neutral-carry") return "No backtest yet";
  const { hyperliquid, phoenix } = report.row;
  if (field === "phoenix") return pct(phoenix.apr, true) + " a year";
  if (field === "period") return "Phoenix, " + phoenix.from + " to " + phoenix.to;
  const values: Record<string,string> = hyperliquid.byYear;
  return values[field] == null ? "Unavailable" : pct(values[field], true);
}

export function FundingNow({ market = "SOL" }: { market?: Market }) {
  const [ticker, setTicker] = useState<Ticker | null>(null);
  useEffect(() => {
    const unsub = subscribeTicker(market, t => setTicker(Date.now() - t.timestampMs < 120000 ? t : null));
    const timer = setInterval(() => setTicker(t => t && Date.now() - t.timestampMs < 120000 ? t : null), 30000);
    return () => { unsub(); clearInterval(timer); };
  }, [market]);
  return ticker?.symbol === market ?
    ticker.fundingHourlyPct.toFixed(4) + "% per hour" : "Unavailable";
}
