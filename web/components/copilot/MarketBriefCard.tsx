"use client";

import { Icon } from "@/components/ds/Icon";
import type { BriefBlockData } from "@/lib/copilot/brief";
import type { CopilotAction } from "@/lib/types";
import { Sparkline } from "./MiniChart";

const COIN: Record<string, string> = {
  BTC: "/assets/design/coin-btc.svg",
  ETH: "/assets/design/coin-eth.svg",
  SOL: "/assets/design/coin-sol.svg",
  HYPE: "/assets/design/coin-hype.svg",
};

const TREND_CLS: Record<string, string> = { up: "mb-pill--up", down: "mb-pill--down", range: "mb-pill--flat", unclear: "mb-pill--flat", unknown: "mb-pill--flat" };
const CARRY_CLS: Record<string, string> = { met: "mb-pill--up", not_met: "mb-pill--flat", unknown: "mb-pill--flat" };

function toneCls(t?: string): string {
  return t === "profit" ? "fl-num fl-num--profit" : t === "loss" ? "fl-num fl-num--loss" : "fl-num";
}

function shortTime(iso: string | null): string {
  if (!iso) return "unknown";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "unknown" : d.toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
}

function shortDay(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

/** sigma.brief@1: price, chart, trend and funding for one market. Every figure is built by code. */
export function MarketBriefCard({ data, disabled, onAction }: { data: BriefBlockData; disabled?: boolean; onAction: (a: CopilotAction) => void }) {
  const coin = COIN[data.symbol];
  return (
    <div className="mb">
      <div className="mb__head">
        {coin ? <img src={coin} alt="" width={28} height={28} className="mb__coin" /> : <span className="mb__coin mb__coin--txt">{data.symbol.slice(0, 1)}</span>}
        <div className="mb__id">
          <div className="mb__sym">
            {data.symbol}-PERP <span className="mb__venue">Phoenix</span>
          </div>
          <div className="mb__price">
            <span className="fl-num">{data.price ? `$${data.price}` : "unknown"}</span>
            {data.change24h && <span className={toneCls(data.change24h.tone)}>{data.change24h.value} 24h</span>}
            {data.change7d && <span className={toneCls(data.change7d.tone)}>{data.change7d.value} 7d</span>}
          </div>
        </div>
        <div className="mb__pills">
          <span className={`mb-pill ${TREND_CLS[data.trend.state] ?? "mb-pill--flat"}`}>{data.trend.label}</span>
          <span className={`mb-pill ${CARRY_CLS[data.carry.state] ?? "mb-pill--flat"}`}>{data.carry.label}</span>
        </div>
      </div>

      <div className="mb__chart">
        <Sparkline points={data.chart.points} tone={data.change7d?.tone} />
        <div className="mb__axis">
          <span>{shortDay(data.chart.from)}</span>
          <span>
            {data.chart.high && <>H {data.chart.high}</>}
            {data.chart.low && <> · L {data.chart.low}</>}
          </span>
          <span>{shortDay(data.chart.to)}</span>
        </div>
      </div>

      <table className="mb__table">
        <tbody>
          {data.rows.map((r) => (
            <tr key={r.label}>
              <td>{r.label}</td>
              <td className={toneCls(r.tone)}>{r.value}</td>
            </tr>
          ))}
        </tbody>
      </table>

      {data.actions.length > 0 && (
        <div className="mb__actions">
          {data.actions.map((a) => (
            <button key={a.id} type="button" className={`fl-btn fl-btn--sm ${a.primary ? "fl-btn--primary" : "fl-btn--secondary"}`} disabled={disabled} onClick={() => onAction(a)}>
              {a.label}
            </button>
          ))}
        </div>
      )}

      <details className="mb__foot">
        <summary>
          <Icon name="info" size={12} />
          {data.live ? "Phoenix live data" : "Sample data, not live"} · {data.chart.interval} candles · as of {shortTime(data.asOf)} · not a forecast
        </summary>
        <p>{data.rule}</p>
      </details>
    </div>
  );
}
