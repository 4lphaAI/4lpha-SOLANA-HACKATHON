import { OrderBook } from "../../../../components/OrderBook";
import { PriceChart } from "../../../../components/PriceChart";
import { PriceTicker } from "../../../../components/PriceTicker";
import { ScreenButton } from "../../../../components/ScreenButton";
import { TradeHeader } from "../../../../components/TradeHeader";
export const metadata = {
  title: "Trade: Manual while an agent runs (blocked)",
};
export default function Page() {
  return (
    <>
      <style>
        {
          "body{margin:0;background:#15191d;} a{color:#86dc57} a:hover{color:#9ce676}"
        }
      </style>
      <div
        style={{
          minHeight: "100vh",
          display: "flex",
          flexDirection: "column",
          background: "var(--void)",
          color: "var(--ink-1)",
          fontFamily: "var(--font-sans)",
        }}
      >
        <TradeHeader />
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: "28px",
            padding: "10px 20px",
            borderBottom: "1px solid var(--line-1)",
            overflowX: "auto",
            whiteSpace: "nowrap",
          }}
        >
          <button
            aria-label={"Market: SOL perpetual"}
            className={"fl-netbtn"}
            style={{ height: "40px", gap: "10px" }}
            type={"button"}
          >
            <span
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                width: "26px",
                height: "26px",
                borderRadius: "999px",
                background: "var(--raised-3)",
                font: "600 10px/1 var(--font-mono)",
              }}
            >
              <img
                src={"/assets/solana.png"}
                alt={""}
                width={"24"}
                height={"24"}
                style={{ objectFit: "contain", flexShrink: "0" }}
              />
            </span>
            <span
              style={{
                display: "flex",
                flexDirection: "column",
                alignItems: "flex-start",
                gap: "3px",
              }}
            >
              <span style={{ font: "600 14px/1 var(--font-sans)" }}>
                {"SOL-PERP"}
              </span>
              <span
                style={{
                  font: "400 11px/1 var(--font-sans)",
                  color: "var(--ink-3)",
                }}
              >
                {"Phoenix · up to 25x"}
              </span>
            </span>
            <svg
              aria-hidden={"true"}
              fill={"none"}
              height={"14"}
              stroke={"currentColor"}
              strokeLinecap={"round"}
              strokeLinejoin={"round"}
              strokeWidth={"1.75"}
              viewBox={"0 0 24 24"}
              width={"14"}
            >
              <path d={"M7 10l5 5 5-5"} />
            </svg>
          </button>
          <div style={{ display: "flex", flexDirection: "column", gap: "5px" }}>
            <span style={{ fontSize: "11px", color: "var(--ink-3)" }}>
              <span>{"Mark price"}</span>
            </span>
            <span
              style={{
                font: "500 13px/1 var(--font-mono)",
                color: "var(--ink-1)",
              }}
            >
              <span>{"71.06"}</span>
            </span>
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: "5px" }}>
            <span style={{ fontSize: "11px", color: "var(--ink-3)" }}>
              <span>{"Index price"}</span>
            </span>
            <span
              style={{
                font: "500 13px/1 var(--font-mono)",
                color: "var(--ink-1)",
              }}
            >
              <span>{"71.09"}</span>
            </span>
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: "5px" }}>
            <span style={{ fontSize: "11px", color: "var(--ink-3)" }}>
              <span>{"24h change"}</span>
            </span>
            <span
              style={{
                font: "500 13px/1 var(--font-mono)",
                color: "var(--loss)",
              }}
            >
              <span>{"-10.42%"}</span>
            </span>
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: "5px" }}>
            <span style={{ fontSize: "11px", color: "var(--ink-3)" }}>
              <span>{"24h volume"}</span>
            </span>
            <span
              style={{
                font: "500 13px/1 var(--font-mono)",
                color: "var(--ink-1)",
              }}
            >
              <span>{"$2.07M"}</span>
            </span>
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: "5px" }}>
            <span style={{ fontSize: "11px", color: "var(--ink-3)" }}>
              <span>{"Open interest"}</span>
            </span>
            <span
              style={{
                font: "500 13px/1 var(--font-mono)",
                color: "var(--ink-1)",
              }}
            >
              <span>{"$6.40M"}</span>
            </span>
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: "5px" }}>
            <span style={{ fontSize: "11px", color: "var(--ink-3)" }}>
              <span>{"Funding / next in"}</span>
            </span>
            <span
              style={{
                font: "500 13px/1 var(--font-mono)",
                color: "var(--profit)",
              }}
            >
              <span>{"+0.0013% / 00:27:19"}</span>
            </span>
          </div>
          <span style={{ flex: "1 1 0%" }} />
          <a
            className={"fl-status fl-status--live fl-status--pill"}
            href={"/agent"}
            style={{
              height: "30px",
              padding: "0px 12px",
              textDecoration: "none",
            }}
          >
            <span className={"fl-status__dot"} />
            {"Agent running: SOL Arbitrage"}
          </a>
        </div>
        <div className={"sol-term"} style={{ flex: "1 1 0%" }}>
          <PriceChart />
          <OrderBook />
          <aside
            aria-label={"Copilot and order entry"}
            className={"sol-term__side"}
            style={{
              display: "flex",
              flexDirection: "column",
              minWidth: "0px",
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: "8px",
                padding: "12px 16px",
                borderBottom: "1px solid var(--line-1)",
              }}
            >
              <div
                style={{ display: "flex", flexDirection: "column", gap: "4px" }}
              >
                <span style={{ font: "500 13px/1 var(--font-sans)" }}>
                  {"Your Phoenix account"}
                </span>
                <span
                  style={{
                    font: "400 11px/1 var(--font-mono)",
                    color: "var(--ink-3)",
                  }}
                >
                  {"EQUITY "}
                  <span>{"100.11"}</span>
                  {" · AVAILABLE "}
                  <span>{"0.00"}</span>
                </span>
              </div>
              <button
                className={"fl-btn fl-btn--secondary fl-btn--sm"}
                type={"button"}
              >
                {"Deposit"}
              </button>
            </div>
            <div
              style={{
                display: "flex",
                gap: "20px",
                padding: "0px 16px",
                borderBottom: "1px solid var(--line-1)",
              }}
            >
              <ScreenButton
                className={"sol-tab"}
                destination={"/trade/sol"}
                type={"button"}
              >
                {"AI Copilot"}
              </ScreenButton>
              <button className={"sol-tab sol-tab--on"} type={"button"}>
                {"Manual"}
              </button>
            </div>
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                gap: "14px",
                padding: "16px",
                flex: "1 1 0%",
              }}
            >
              <div
                style={{
                  display: "flex",
                  alignItems: "flex-start",
                  gap: "10px",
                  padding: "12px",
                  borderRadius: "6px",
                  background: "var(--warn-tint)",
                }}
              >
                <span style={{ color: "var(--warn)", marginTop: "1px" }}>
                  <svg
                    aria-hidden={"true"}
                    fill={"none"}
                    height={"16"}
                    stroke={"currentColor"}
                    strokeLinecap={"round"}
                    strokeLinejoin={"round"}
                    strokeWidth={"1.75"}
                    viewBox={"0 0 24 24"}
                    width={"16"}
                  >
                    <path d={"M12 4.2 21 19.3H3z"} />
                    <path d={"M12 9.6v4.2"} />
                    <circle
                      cx={"12"}
                      cy={"16.7"}
                      fill={"currentColor"}
                      r={"1.1"}
                      stroke={"none"}
                    />
                  </svg>
                </span>
                <span style={{ fontSize: "13px", lineHeight: "1.45" }}>
                  {
                    "Your agent trades in this account. Stop it before you trade by hand, or it pauses and leaves your positions alone. "
                  }
                  <a href={"/agent"}>{"Go to my agent"}</a>
                </span>
              </div>
              <div
                aria-label={"Order type"}
                className={"fl-seg"}
                role={"radiogroup"}
                style={{ display: "grid", gridTemplateColumns: "1fr 1fr" }}
              >
                <button
                  aria-checked={"true"}
                  className={"fl-seg__opt fl-seg__opt--active"}
                  role={"radio"}
                  style={{ justifyContent: "center" }}
                  type={"button"}
                >
                  {"Market"}
                </button>
                <button
                  aria-checked={"false"}
                  className={"fl-seg__opt"}
                  role={"radio"}
                  style={{ justifyContent: "center" }}
                  type={"button"}
                >
                  {"Limit"}
                </button>
              </div>
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "1fr 1fr",
                  gap: "8px",
                }}
              >
                <button className={"sol-side sol-side--long"} type={"button"}>
                  {"Long"}
                </button>
                <button className={"sol-side"} type={"button"}>
                  {"Short"}
                </button>
              </div>
              <div className={"fl-field"}>
                <label className={"fl-field__label"} htmlFor={"sz"}>
                  {"Margin"}
                </label>
                <div className={"fl-input-wrap"}>
                  <input
                    className={"fl-input fl-input--mono fl-input--with-suffix"}
                    id={"sz"}
                    defaultValue={"100"}
                  />
                  <span className={"fl-input__affix fl-input__affix--suffix"}>
                    {"USDC"}
                  </span>
                </div>
              </div>
              <div className={"fl-field"}>
                <span className={"fl-field__label"}>{"Leverage"}</span>
                <div
                  aria-label={"Leverage"}
                  className={"fl-seg"}
                  role={"radiogroup"}
                  style={{
                    display: "grid",
                    gridTemplateColumns: "repeat(4, 1fr)",
                  }}
                >
                  <button
                    aria-checked={"true"}
                    className={"fl-seg__opt fl-seg__opt--active"}
                    role={"radio"}
                    style={{
                      justifyContent: "center",
                      fontFamily: "var(--font-mono)",
                    }}
                    type={"button"}
                  >
                    <span>{"1x"}</span>
                  </button>
                  <button
                    aria-checked={"false"}
                    className={"fl-seg__opt"}
                    role={"radio"}
                    style={{
                      justifyContent: "center",
                      fontFamily: "var(--font-mono)",
                    }}
                    type={"button"}
                  >
                    <span>{"2x"}</span>
                  </button>
                  <button
                    aria-checked={"false"}
                    className={"fl-seg__opt"}
                    role={"radio"}
                    style={{
                      justifyContent: "center",
                      fontFamily: "var(--font-mono)",
                    }}
                    type={"button"}
                  >
                    <span>{"5x"}</span>
                  </button>
                  <button
                    aria-checked={"false"}
                    className={"fl-seg__opt"}
                    role={"radio"}
                    style={{
                      justifyContent: "center",
                      fontFamily: "var(--font-mono)",
                    }}
                    type={"button"}
                  >
                    <span>{"10x"}</span>
                  </button>
                </div>
              </div>
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "1fr 1fr",
                  gap: "8px",
                }}
              >
                <div className={"fl-field"}>
                  <label className={"fl-field__label"} htmlFor={"tp"}>
                    {"Take profit"}
                  </label>
                  <input
                    className={"fl-input fl-input--mono"}
                    id={"tp"}
                    placeholder={"Optional"}
                    style={{ height: "34px" }}
                    defaultValue={""}
                  />
                </div>
                <div className={"fl-field"}>
                  <label className={"fl-field__label"} htmlFor={"sl"}>
                    {"Stop loss"}
                  </label>
                  <input
                    className={"fl-input fl-input--mono"}
                    id={"sl"}
                    placeholder={"Optional"}
                    style={{ height: "34px" }}
                    defaultValue={""}
                  />
                </div>
              </div>
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  border: "1px solid var(--line-1)",
                  borderRadius: "6px",
                }}
              >
                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    gap: "8px",
                    padding: "8px 12px",
                    borderTop: "1px solid var(--line-1)",
                    fontSize: "12px",
                  }}
                >
                  <span style={{ color: "var(--ink-3)" }}>
                    <span>{"Position size"}</span>
                  </span>
                  <span className={"fl-num"}>
                    <span>{"1.407 SOL"}</span>
                  </span>
                </div>
                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    gap: "8px",
                    padding: "8px 12px",
                    borderTop: "1px solid var(--line-1)",
                    fontSize: "12px",
                  }}
                >
                  <span style={{ color: "var(--ink-3)" }}>
                    <span>{"Notional"}</span>
                  </span>
                  <span className={"fl-num"}>
                    <span>{"100.00 USDC"}</span>
                  </span>
                </div>
                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    gap: "8px",
                    padding: "8px 12px",
                    borderTop: "1px solid var(--line-1)",
                    fontSize: "12px",
                  }}
                >
                  <span style={{ color: "var(--ink-3)" }}>
                    <span>{"Est. liquidation"}</span>
                  </span>
                  <span className={"fl-num"}>
                    <span>{"35.53"}</span>
                  </span>
                </div>
                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    gap: "8px",
                    padding: "8px 12px",
                    borderTop: "1px solid var(--line-1)",
                    fontSize: "12px",
                  }}
                >
                  <span style={{ color: "var(--ink-3)" }}>
                    <span>{"Phoenix fee"}</span>
                  </span>
                  <span className={"fl-num"}>
                    <span>{"0.0350 USDC (0.035%)"}</span>
                  </span>
                </div>
              </div>
              <div style={{ flex: "1 1 0%" }} />
              <button
                className={"fl-btn fl-btn--lg fl-btn--block fl-btn--primary"}
                disabled
                type={"button"}
              >
                <span>{"Stop your agent to trade by hand"}</span>
              </button>
              <span
                style={{
                  textAlign: "center",
                  fontSize: "11px",
                  color: "var(--ink-3)",
                }}
              >
                {"Your wallet signs each order. Stops sit on-chain on Phoenix."}
              </span>
            </div>
          </aside>
        </div>
        <section
          aria-label={"Account activity"}
          style={{ borderTop: "1px solid var(--line-1)" }}
        >
          <div
            style={{
              display: "flex",
              gap: "22px",
              padding: "0px 20px",
              borderBottom: "1px solid var(--line-1)",
              overflowX: "auto",
            }}
          >
            <button className={"sol-tab sol-tab--on"} type={"button"}>
              <span>{"Positions"}</span>
            </button>
            <button className={"sol-tab"} type={"button"}>
              <span>{"Open orders"}</span>
            </button>
            <button className={"sol-tab"} type={"button"}>
              <span>{"Trade history"}</span>
            </button>
            <button className={"sol-tab"} type={"button"}>
              <span>{"Funding history"}</span>
            </button>
            <button className={"sol-tab"} type={"button"}>
              <span>{"Order history"}</span>
            </button>
          </div>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              gap: "10px",
              height: "110px",
              fontSize: "13px",
              color: "var(--ink-3)",
            }}
          >
            <svg
              aria-hidden={"true"}
              fill={"none"}
              height={"16"}
              stroke={"currentColor"}
              strokeLinecap={"round"}
              strokeLinejoin={"round"}
              strokeWidth={"1.75"}
              viewBox={"0 0 24 24"}
              width={"16"}
            >
              <circle
                cx={"4.6"}
                cy={"7"}
                fill={"currentColor"}
                r={"1.2"}
                stroke={"none"}
              />
              <circle
                cx={"4.6"}
                cy={"12"}
                fill={"currentColor"}
                r={"1.2"}
                stroke={"none"}
              />
              <circle
                cx={"4.6"}
                cy={"17"}
                fill={"currentColor"}
                r={"1.2"}
                stroke={"none"}
              />
              <path d={"M8.2 7h12M8.2 12h9M8.2 17h11"} />
            </svg>
            <span>{"No open positions in your Phoenix account."}</span>
          </div>
        </section>
        <PriceTicker />
      </div>
    </>
  );
}
