"use client";

import { Icon } from "@/components/ds/Icon";
import type { ScanBlockData } from "@/lib/copilot/survey";

const COIN: Record<string, string> = {
  BTC: "/assets/design/coin-btc.svg",
  ETH: "/assets/design/coin-eth.svg",
  SOL: "/assets/design/coin-sol.svg",
  HYPE: "/assets/design/coin-hype.svg",
};
const TREND_CLS: Record<string, string> = { up: "mb-pill--up", down: "mb-pill--down" };

function shortTime(iso: string | null): string {
  if (!iso) return "unknown";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "unknown" : d.toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
}

/** sigma.scan@1: the most traded Phoenix markets (plus any the user named) in one table. Every figure is built by code from plane data. */
export function ScanCard({ data }: { data: ScanBlockData }) {
  return (
    <div className="mb scan">
      <div className="mb__head mb__head--tight">
        <div className="mb__id">
          <span className="fl-eyebrow">Market scan</span>
          <div className="mb__title">Most traded markets on Phoenix</div>
        </div>
      </div>
      <div className="scan__wrap">
        <table className="scan__table">
          <thead>
            <tr>
              <th>Market</th>
              <th>Price</th>
              <th>7d</th>
              <th>Trend 4h</th>
              <th>Funding now</th>
              <th>Carry rule</th>
            </tr>
          </thead>
          <tbody>
            {data.rows.map((r) => (
              <tr key={r.symbol}>
                <td>
                  <span className="scan__sym">
                    {COIN[r.symbol] ? <img src={COIN[r.symbol]} alt="" width={16} height={16} /> : null}
                    {r.symbol}
                  </span>
                </td>
                <td className="fl-num">{r.price ? `$${r.price}` : "unknown"}</td>
                <td className={`fl-num${r.change7d ? ` fl-num--${r.change7d.tone}` : ""}`}>{r.change7d?.value ?? "unknown"}</td>
                <td>
                  <span className={`mb-pill ${TREND_CLS[r.trend.state] ?? ""}`}>{r.trend.label}</span>
                </td>
                <td className="fl-num" title={`7-day average: ${r.funding7d} a year`}>{r.fundingNow}</td>
                <td>
                  <span className={`mb-pill ${r.carry.state === "met" ? "mb-pill--up" : ""}`}>{r.carry.state === "met" ? "On" : r.carry.state === "not_met" ? "Off" : "Unknown"}</span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <details className="mb__foot">
        <summary>
          <Icon name="info" size={12} />
          {data.live ? "Phoenix live data" : "Sample data, not live"} · funding a year · as of {shortTime(data.asOf)} · not a forecast
        </summary>
        <p>{data.rule}</p>
      </details>
    </div>
  );
}
