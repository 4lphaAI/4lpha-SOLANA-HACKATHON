import { DcaReturnBars } from "./DcaReturnBars";
import { cardFacts } from "../lib/backtestCards";
import { backtestFor, pct, setupQuery, type Setup } from "../lib/backtests";

export function EthFuturesDcaShortCard({ setup }: { setup: Setup }) {
  const result = backtestFor(setup);
  if (result?.kind !== "futures-dca") return null;
  const report = cardFacts(setup), run = result.row;
  const detail = "/strategies/futures-dca?" + setupQuery(setup);
  return (
    <article className={"sol-mcard"}>
      <div
        style={{
          display: "flex",
          alignItems: "flex-start",
          justifyContent: "space-between",
          gap: "12px",
        }}
      >
        <div style={{ display: "flex", gap: "12px", minWidth: "0px" }}>
          <span
            className={"fl-card__glyph"}
            style={{
              width: "36px",
              height: "36px",
              color: "var(--cat-yield)",
              borderColor: "var(--cat-yield)",
              background: "var(--cat-yield-tint)",
            }}
          >
            <svg
              aria-hidden={"true"}
              fill={"none"}
              height={"20"}
              stroke={"currentColor"}
              strokeLinecap={"round"}
              strokeLinejoin={"round"}
              strokeWidth={"1.75"}
              viewBox={"0 0 24 24"}
              width={"20"}
            >
              <rect
                height={"4.8"}
                rx={"0.8"}
                width={"4"}
                x={"4.4"}
                y={"15.6"}
              />
              <rect height={"7.4"} rx={"0.8"} width={"4"} x={"10"} y={"13"} />
              <rect
                height={"10.4"}
                rx={"0.8"}
                width={"4"}
                x={"15.6"}
                y={"10"}
              />
              <path d={"M4.4 12.6 19.4 4.2"} />
              <path d={"M16.61 4.07 19.4 4.2 18.06 6.65"} />
            </svg>
          </span>
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              gap: "7px",
              minWidth: "0px",
            }}
          >
            <span
              style={{
                font: "600 15px/1.2 var(--font-sans)",
                letterSpacing: "-0.01em",
              }}
            >
              <span>{run.market + " Futures DCA, " + pct(run.spacing) + " steps"}</span>
            </span>
            <div style={{ display: "flex", flexWrap: "wrap", gap: "5px" }}>
              <span
                className={"sol-tag"}
                style={{
                  color: "var(--cat-yield)",
                  background: "var(--cat-yield-tint)",
                }}
              >
                <span>{"Futures DCA"}</span>
              </span>
              <span className={"sol-tag"} style={{ color: "var(--loss)" }}>
                <span>{"Short"}</span>
              </span>
              <span
                className={"sol-tag"}
                style={{ fontFamily: "var(--font-mono)" }}
              >
                <span>{"2x"}</span>
              </span>
            </div>
          </div>
        </div>
        <span
          style={{
            font: "400 11px/1.3 var(--font-mono)",
            color: "var(--ink-3)",
            whiteSpace: "nowrap",
          }}
        >
          <span>{"ETH"}</span>
          {"-PERP"}
        </span>
      </div>
      <div style={{ height: "1px", background: "var(--line-1)" }} />
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "minmax(0px, 1fr) 132px",
          gap: "12px",
          alignItems: "end",
        }}
      >
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            gap: "7px",
            minWidth: "0px",
          }}
        >
          <span
            className={"sol-dotted"}
            style={{
              alignSelf: "flex-start",
              fontSize: "12px",
              color: "var(--ink-3)",
            }}
          >
            <span>{report.metric}</span>
          </span>
          <span
            style={{
              font: "600 26px/1 var(--font-mono)",
              letterSpacing: "-0.01em",
              color: "var(--ink-1)",
            }}
          >
            <span>{report.value}</span>
          </span>
          <span
            style={{
              font: "400 12px/1.35 var(--font-mono)",
              color: "var(--ink-2)",
            }}
          >
            <span>{pct(run.spacing) + " steps · TP " + pct(run.takeProfit) + " · SL " + pct(run.stopLoss)}</span>
          </span>
        </div>
        <DcaReturnBars returns={run.returns} bins={8} />
      </div>
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(3, minmax(0px, 1fr))",
          gap: "12px",
        }}
      >
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            gap: "5px",
            minWidth: "0px",
          }}
        >
          <span
            className={"sol-dotted"}
            style={{
              alignSelf: "flex-start",
              fontSize: "11px",
              color: "var(--ink-3)",
              whiteSpace: "nowrap",
            }}
          >
            <span>{"Worst 10%"}</span>
          </span>
          <span
            style={{
              font: "500 13px/1.2 var(--font-mono)",
              color: "var(--ink-1)",
              whiteSpace: "nowrap",
            }}
          >
            <span>{pct(run.p10,true)}</span>
          </span>
        </div>
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            gap: "5px",
            minWidth: "0px",
          }}
        >
          <span
            className={"sol-dotted"}
            style={{
              alignSelf: "flex-start",
              fontSize: "11px",
              color: "var(--ink-3)",
              whiteSpace: "nowrap",
            }}
          >
            <span>{"Worst"}</span>
          </span>
          <span
            style={{
              font: "500 13px/1.2 var(--font-mono)",
              color: "var(--ink-1)",
              whiteSpace: "nowrap",
            }}
          >
            <span>{pct(run.worst,true)}</span>
          </span>
        </div>
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            gap: "5px",
            minWidth: "0px",
          }}
        >
          <span
            className={"sol-dotted"}
            style={{
              alignSelf: "flex-start",
              fontSize: "11px",
              color: "var(--ink-3)",
              whiteSpace: "nowrap",
            }}
          >
            <span>{"Mean 30-day PnL"}</span>
          </span>
          <span
            style={{
              font: "500 13px/1.2 var(--font-mono)",
              color: "var(--ink-1)",
              whiteSpace: "nowrap",
            }}
          >
            <span title={report.note}>{pct(run.meanReturn,true)}</span>
          </span>
        </div>
      </div>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "8px",
          fontSize: "12px",
          color: "var(--ink-3)",
        }}
      >
        <span
          style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}
        >
          <span
            style={{
              width: "6px",
              height: "6px",
              borderRadius: "999px",
              background: "var(--live)",
            }}
          />
          {run.windows + " test windows in 2026 · Binance / Hyperliquid"}
        </span>
        <span className={"fl-num"}>{"Min 50 USDC"}</span>
      </div>
      <div style={{ display: "flex", gap: "8px" }}>
        <a
          className={"fl-btn fl-btn--secondary fl-btn--lg"}
          href={detail}
          style={{ textDecoration: "none" }}
        >
          {"Details"}
        </a>
        <a
          className={"fl-btn fl-btn--primary fl-btn--lg"}
          href={detail}
          style={{ flex: "1 1 0%", textDecoration: "none" }}
        >
          {"Hire Now"}
        </a>
      </div>
    </article>
  );
}
