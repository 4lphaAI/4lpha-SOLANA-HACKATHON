"use client";
// The Grid screen's chart: Phoenix candles with the grid lines, plus a B or S marker on every fill of the connected
// wallet's main account in this market (the agent trades there, ruling 7). Fills come from the plane's account
// history (GET /v1/owners/:owner/fills), the same source as the Trade screen's trade history. Display only.
import { useEffect, useState } from "react";
import PerpChart, { type FillMark, type PerpChartProps } from "../market/PerpChart";
import { api } from "../../lib/manual/client";
import { useWallet } from "../../lib/wallet/WalletProvider";

interface FillRow {
  readonly symbol?: unknown;
  readonly time?: unknown;
  readonly fields?: Readonly<Record<string, unknown>>;
}

const sameMarket = (symbol: unknown, market: string) =>
  typeof symbol === "string" && symbol.replace(/-PERP$/i, "").toUpperCase() === market.toUpperCase();

/** Seconds since the epoch from the plane's time (seconds, milliseconds or ISO text), or NaN. */
function seconds(t: unknown): number {
  if (typeof t === "number") return t < 1e12 ? t : Math.floor(t / 1000);
  if (typeof t === "string" && t.trim()) {
    const n = Number(t);
    if (Number.isFinite(n)) return n < 1e12 ? n : Math.floor(n / 1000);
    const ms = Date.parse(t);
    return Number.isFinite(ms) ? Math.floor(ms / 1000) : NaN;
  }
  return NaN;
}

/** The fills of one market as chart marks. */
export function fillMarks(items: readonly FillRow[], market: string): FillMark[] {
  return items.flatMap((r) => {
    if (!sameMarket(r.symbol, market)) return [];
    const side = String(r.fields?.side ?? "").toLowerCase();
    const s = /^(buy|long|bid)/.test(side) ? "buy" : /^(sell|short|ask)/.test(side) ? "sell" : null;
    const price = Number(r.fields?.price), time = seconds(r.time);
    return s && price > 0 && Number.isFinite(time) ? [{ time, side: s, price } as FillMark] : [];
  });
}

/** Polls the newest fills every 20 s while the page is visible; nothing when signed out. */
function useFillMarks(owner: string | null, market: string): readonly FillMark[] {
  const [state, setState] = useState<{ key: string; marks: readonly FillMark[] } | null>(null);
  const key = (owner ?? "") + ":" + market;
  useEffect(() => {
    if (!owner) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ctl = new AbortController();
    const tick = async () => {
      if (!live) return;
      if (document.visibilityState === "visible") {
        try {
          const page = await api<{ items?: readonly FillRow[] }>("owners/" + owner + "/fills", undefined, ctl.signal);
          if (live) setState({ key, marks: fillMarks(Array.isArray(page?.items) ? page.items : [], market) });
        } catch {
          // Signed out or a busy read: keep the last marks; the next tick retries.
        }
      }
      if (live) timer = setTimeout(tick, 20_000);
    };
    void tick();
    return () => {
      live = false;
      ctl.abort();
      clearTimeout(timer);
    };
  }, [owner, market, key]);
  return state && state.key === key ? state.marks : [];
}

export default function GridChart(props: Omit<PerpChartProps, "marks">) {
  const { address } = useWallet();
  const marks = useFillMarks(address, props.symbol);
  return <PerpChart {...props} marks={marks} />;
}
