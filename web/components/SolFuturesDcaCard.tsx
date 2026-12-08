import { cardFacts } from "../lib/backtestCards";
export function SolFuturesDcaCard() {
  const report = cardFacts({strategy:"futures-dca",market:"SOL",preset:"long",leverage:2});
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
              <span>{"SOL Futures DCA"}</span>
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
              <span className={"sol-tag"} style={{ color: "var(--profit)" }}>
                <span>{"Long"}</span>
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
          <span>{"SOL"}</span>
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
            <span>{"Adds each order"}</span>
          </span>
          <span
            style={{
              font: "600 26px/1 var(--font-mono)",
              letterSpacing: "-0.01em",
              color: "var(--ink-1)",
            }}
          >
            <span>{"10 USDC"}</span>
          </span>
          <span
            style={{
              font: "400 12px/1.35 var(--font-mono)",
              color: "var(--ink-2)",
            }}
          >
            <span>{"Every 4 hours, up to 8 orders"}</span>
          </span>
        </div>
        <div style={{ position: "relative", height: "60px" }}>
          <div
            style={{
              position: "absolute",
              inset: "0px",
              display: "flex",
              gap: "4px",
            }}
          >
            <div style={{ position: "relative", flex: "1 1 0%" }}>
              <div
                style={{
                  position: "absolute",
                  left: "1px",
                  right: "1px",
                  bottom: "0px",
                  borderRadius: "2px",
                  background: "oklch(0.7 0.1 305 / 0.45)",
                  height: "14px",
                }}
              />
            </div>
            <div style={{ position: "relative", flex: "1 1 0%" }}>
              <div
                style={{
                  position: "absolute",
                  left: "1px",
                  right: "1px",
                  bottom: "0px",
                  borderRadius: "2px",
                  background: "oklch(0.7 0.1 305 / 0.45)",
                  height: "21px",
                }}
              />
            </div>
            <div style={{ position: "relative", flex: "1 1 0%" }}>
              <div
                style={{
                  position: "absolute",
                  left: "1px",
                  right: "1px",
                  bottom: "0px",
                  borderRadius: "2px",
                  background: "oklch(0.7 0.1 305 / 0.45)",
                  height: "27px",
                }}
              />
            </div>
            <div style={{ position: "relative", flex: "1 1 0%" }}>
              <div
                style={{
                  position: "absolute",
                  left: "1px",
                  right: "1px",
                  bottom: "0px",
                  borderRadius: "2px",
                  background: "oklch(0.7 0.1 305 / 0.45)",
                  height: "33px",
                }}
              />
            </div>
            <div style={{ position: "relative", flex: "1 1 0%" }}>
              <div
                style={{
                  position: "absolute",
                  left: "1px",
                  right: "1px",
                  bottom: "0px",
                  borderRadius: "2px",
                  background: "oklch(0.7 0.1 305 / 0.45)",
                  height: "39px",
                }}
              />
            </div>
            <div style={{ position: "relative", flex: "1 1 0%" }}>
              <div
                style={{
                  position: "absolute",
                  left: "1px",
                  right: "1px",
                  bottom: "0px",
                  borderRadius: "2px",
                  background: "oklch(0.7 0.1 305 / 0.45)",
                  height: "46px",
                }}
              />
            </div>
            <div style={{ position: "relative", flex: "1 1 0%" }}>
              <div
                style={{
                  position: "absolute",
                  left: "1px",
                  right: "1px",
                  bottom: "0px",
                  borderRadius: "2px",
                  background: "oklch(0.7 0.1 305 / 0.45)",
                  height: "52px",
                }}
              />
            </div>
            <div style={{ position: "relative", flex: "1 1 0%" }}>
              <div
                style={{
                  position: "absolute",
                  left: "1px",
                  right: "1px",
                  bottom: "0px",
                  borderRadius: "2px",
                  background: "var(--cat-yield)",
                  height: "58px",
                }}
              />
            </div>
          </div>
          <div
            style={{
              position: "absolute",
              left: "0px",
              right: "0px",
              bottom: "0px",
              height: "1px",
              background: "var(--line-2)",
            }}
          />
        </div>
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
            <span>{"Take profit"}</span>
          </span>
          <span
            style={{
              font: "500 13px/1.2 var(--font-mono)",
              color: "var(--ink-1)",
              whiteSpace: "nowrap",
            }}
          >
            <span>{"+3%"}</span>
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
            <span>{"Stop loss"}</span>
          </span>
          <span
            style={{
              font: "500 13px/1.2 var(--font-mono)",
              color: "var(--ink-1)",
              whiteSpace: "nowrap",
            }}
          >
            <span>{"-12%"}</span>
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
            <span>{report.metric}</span>
          </span>
          <span
            style={{
              font: "500 13px/1.2 var(--font-mono)",
              color: "var(--ink-1)",
              whiteSpace: "nowrap",
            }}
          >
            <span title={report.note}>{report.value}</span>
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
          {"Phoenix · owner is your wallet"}
        </span>
        <span className={"fl-num"}>{"Min 50 USDC"}</span>
      </div>
      <div style={{ display: "flex", gap: "8px" }}>
        <a
          className={"fl-btn fl-btn--secondary fl-btn--lg"}
          href={"/trade/sol"}
          style={{ textDecoration: "none" }}
        >
          {"Details"}
        </a>
        <a
          className={"fl-btn fl-btn--primary fl-btn--lg"}
          href={"/hire/fund"}
          style={{ flex: "1 1 0%", textDecoration: "none" }}
        >
          {"Hire Now"}
        </a>
      </div>
    </article>
  );
}
