import { CarryHistoryValue, FundingNow } from "../../../components/CarryHistoryValue";
export const metadata = { title: "Copilot panel: validated draft" };
export default function Page() {
  return (
    <>
      <style>
        {
          "body{margin:0;background:#0d0f12;display:flex;justify-content:center;align-items:flex-start;padding:24px 0;} a{color:#86dc57} a:hover{color:#9ce676}"
        }
      </style>
      <div
        style={{
          width: "440px",
          height: "900px",
          boxSizing: "border-box",
          display: "flex",
          flexDirection: "column",
          border: "1px solid var(--line-2)",
          borderRadius: "14px",
          background: "var(--raised)",
          boxShadow: "var(--shadow-modal)",
          overflow: "hidden",
          fontFamily: "var(--font-sans)",
          color: "var(--ink-1)",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "12px",
            padding: "16px 18px",
            borderBottom: "1px solid var(--line-1)",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
            <span
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                width: "30px",
                height: "30px",
                border: "1px solid var(--brand-line)",
                borderRadius: "6px",
                background: "var(--brand-tint)",
                color: "var(--brand)",
              }}
            >
              <svg
                aria-hidden={"true"}
                height={"16"}
                viewBox={"0 0 24 24"}
                width={"16"}
              >
                <path
                  d={
                    "M12 3c.4 3.2 1.4 5.6 3 7.2 1.6 1.6 4 2.6 7.2 3-3.2.4-5.6 1.4-7.2 3-1.6 1.6-2.6 4-3 7.2-.4-3.2-1.4-5.6-3-7.2-1.6-1.6-4-2.6-7.2-3 3.2-.4 5.6-1.4 7.2-3 1.6-1.6 2.6-4 3-7.2z"
                  }
                  fill={"currentColor"}
                />
              </svg>
            </span>
            <div>
              <div style={{ font: "600 15px/1.2 var(--font-sans)" }}>
                {"Copilot"}
              </div>
              <div
                style={{
                  marginTop: "2px",
                  fontSize: "12px",
                  color: "var(--ink-3)",
                }}
              >
                {"Explains and drafts. You review and sign."}
              </div>
            </div>
          </div>
          <a aria-label={"Close copilot"} className={"fl-iconbtn"} href={"/"}>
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
              <path d={"M6.5 6.5l11 11M17.5 6.5l-11 11"} />
            </svg>
          </a>
        </div>
        <div
          style={{
            flex: "1 1 0%",
            minHeight: "0px",
            overflowY: "auto",
            display: "flex",
            flexDirection: "column",
            gap: "14px",
            padding: "18px",
          }}
        >
          <div
            style={{
              alignSelf: "flex-end",
              maxWidth: "80%",
              padding: "10px 12px",
              borderRadius: "10px 10px 4px",
              background: "var(--raised-3)",
              fontSize: "14px",
              lineHeight: "1.45",
            }}
          >
            {"Is SOL carry worth it right now?"}
          </div>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: "8px",
              fontSize: "12px",
              color: "var(--ink-3)",
            }}
          >
            <span style={{ color: "var(--live)" }}>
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
                <circle cx={"12"} cy={"12"} r={"8.6"} />
                <path d={"M8.3 12.2l2.7 2.7 4.9-5.6"} />
              </svg>
            </span>
            {"Checked SOL funding and the carry backtest"}
          </div>
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              gap: "10px",
              fontSize: "14px",
              lineHeight: "1.5",
              color: "var(--ink-1)",
            }}
          >
            <p style={{ margin: "0px" }}>
              {"The historical return depends on the buffer and the funding source."}
            </p>
            <p style={{ margin: "0px", color: "var(--ink-2)" }}>
              {
                "Funding is a payment between traders on a perpetual: when it trades above spot, longs pay shorts every hour. Arbitrage holds spot SOL and an equal short, so price moves cancel and you keep the funding."
              }
            </p>
          </div>
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              border: "1px solid var(--line-1)",
              borderRadius: "10px",
              background: "var(--surface-sunken)",
            }}
          >
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                padding: "10px 12px",
                borderBottom: "1px solid var(--line-1)",
              }}
            >
              <span className={"fl-eyebrow"}>
                {"SOL Standard 1x · Hyperliquid funding proxy"}
              </span>
              <span
                className={"fl-tier fl-tier--registry"}
                style={{ height: "18px" }}
              >
                {"Backtest"}
              </span>
            </div>
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(4, minmax(0px, 1fr))",
              }}
            >
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: "4px",
                  padding: "10px 12px",
                }}
              >
                <span className={"fl-eyebrow"}>{"2023"}</span>
                <span
                  className={"fl-num fl-num--profit"}
                  style={{ fontSize: "13px" }}
                >
                  <CarryHistoryValue field="2023" />
                </span>
              </div>
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: "4px",
                  padding: "10px 12px",
                }}
              >
                <span className={"fl-eyebrow"}>{"2024"}</span>
                <span
                  className={"fl-num fl-num--profit"}
                  style={{ fontSize: "13px" }}
                >
                  <CarryHistoryValue field="2024" />
                </span>
              </div>
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: "4px",
                  padding: "10px 12px",
                }}
              >
                <span className={"fl-eyebrow"}>{"2025"}</span>
                <span
                  className={"fl-num fl-num--profit"}
                  style={{ fontSize: "13px" }}
                >
                  <CarryHistoryValue field="2025" />
                </span>
              </div>
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: "4px",
                  padding: "10px 12px",
                }}
              >
                <span className={"fl-eyebrow"}>{"2026"}</span>
                <span
                  className={"fl-num fl-num--profit"}
                  style={{ fontSize: "13px" }}
                >
                  <CarryHistoryValue field="2026" />
                </span>
              </div>
            </div>
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                gap: "8px",
                padding: "10px 12px",
                borderTop: "1px solid var(--line-1)",
                fontSize: "12px",
                color: "var(--ink-2)",
              }}
            >
              <span><CarryHistoryValue field="period" /></span>
              <span className={"fl-num fl-num--profit"}><CarryHistoryValue field="phoenix" /></span>
            </div>
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                gap: "8px",
                padding: "10px 12px",
                borderTop: "1px solid var(--line-1)",
                fontSize: "12px",
                color: "var(--ink-2)",
              }}
            >
              <span>{"Funding now, can change"}</span>
              <span className={"fl-num"} style={{ color: "var(--ink-1)" }}>
                <FundingNow />
              </span>
            </div>
          </div>
          <p
            style={{
              margin: "0px",
              fontSize: "14px",
              lineHeight: "1.5",
              color: "var(--ink-2)",
            }}
          >
            {
              "The 2026 figure covers the available history through 3 December."
            }
          </p>
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              gap: "10px",
              padding: "14px",
              border: "1px solid var(--line-2)",
              borderRadius: "10px",
              background: "var(--raised-2)",
            }}
          >
            <span className={"fl-eyebrow"}>{"Amount"}</span>
            <span style={{ font: "500 14px/1.35 var(--font-sans)" }}>
              {"How much do you want to put in?"}
            </span>
            <div
              aria-label={"Amount"}
              role={"radiogroup"}
              style={{ display: "flex", flexDirection: "column", gap: "6px" }}
            >
              <button
                aria-checked={"false"}
                className={"sol-option"}
                role={"radio"}
                style={{ padding: "9px 12px" }}
                type={"button"}
              >
                <span aria-hidden={"true"} className={"sol-radio"} />
                <span
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: "2px",
                  }}
                >
                  <span className={"fl-num"} style={{ fontSize: "13px" }}>
                    <span>{"50 USDC"}</span>
                  </span>
                  <span style={{ fontSize: "12px", color: "var(--ink-3)" }}>
                    <span>{"The minimum"}</span>
                  </span>
                </span>
              </button>
              <button
                aria-checked={"true"}
                className={"sol-option sol-option--on"}
                role={"radio"}
                style={{ padding: "9px 12px" }}
                type={"button"}
              >
                <span aria-hidden={"true"} className={"sol-radio"} />
                <span
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: "2px",
                  }}
                >
                  <span className={"fl-num"} style={{ fontSize: "13px" }}>
                    <span>{"100 USDC"}</span>
                  </span>
                  <span style={{ fontSize: "12px", color: "var(--ink-3)" }}>
                    <span>{"A small first try"}</span>
                  </span>
                </span>
              </button>
              <button
                aria-checked={"false"}
                className={"sol-option"}
                role={"radio"}
                style={{ padding: "9px 12px" }}
                type={"button"}
              >
                <span aria-hidden={"true"} className={"sol-radio"} />
                <span
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: "2px",
                  }}
                >
                  <span className={"fl-num"} style={{ fontSize: "13px" }}>
                    <span>{"250 USDC"}</span>
                  </span>
                  <span style={{ fontSize: "12px", color: "var(--ink-3)" }}>
                    <span>{"All the USDC in your wallet"}</span>
                  </span>
                </span>
              </button>
              <button
                aria-checked={"false"}
                className={"sol-option"}
                role={"radio"}
                style={{ padding: "9px 12px" }}
                type={"button"}
              >
                <span aria-hidden={"true"} className={"sol-radio"} />
                <span
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: "2px",
                  }}
                >
                  <span className={"fl-num"} style={{ fontSize: "13px" }}>
                    <span>{"Other"}</span>
                  </span>
                  <span style={{ fontSize: "12px", color: "var(--ink-3)" }}>
                    <span>{"Type an amount"}</span>
                  </span>
                </span>
              </button>
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end" }}>
              <button
                className={"fl-btn fl-btn--ghost fl-btn--sm"}
                type={"button"}
              >
                {"Skip"}
              </button>
            </div>
          </div>
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              gap: "10px",
              padding: "14px",
              border: "1px solid var(--brand-line)",
              borderRadius: "10px",
              background: "var(--surface-sunken)",
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: "8px",
              }}
            >
              <span style={{ font: "600 14px/1.3 var(--font-sans)" }}>
                {"SOL Arbitrage, Standard"}
              </span>
              <span className={"fl-status fl-status--live"}>
                <span className={"fl-status__dot"} />
                {"Checked"}
              </span>
            </div>
            <span
              style={{
                display: "flex",
                gap: "8px",
                fontSize: "13px",
                lineHeight: "1.45",
                color: "var(--ink-2)",
              }}
            >
              <span
                style={{
                  width: "4px",
                  height: "4px",
                  marginTop: "8px",
                  borderRadius: "999px",
                  background: "var(--ink-3)",
                  flex: "0 0 auto",
                }}
              />
              <span>
                {"Swaps about 80 USDC into SOL inside your Phoenix account."}
              </span>
            </span>
            <span
              style={{
                display: "flex",
                gap: "8px",
                fontSize: "13px",
                lineHeight: "1.45",
                color: "var(--ink-2)",
              }}
            >
              <span
                style={{
                  width: "4px",
                  height: "4px",
                  marginTop: "8px",
                  borderRadius: "999px",
                  background: "var(--ink-3)",
                  flex: "0 0 auto",
                }}
              />
              <span>{"Shorts the same amount of SOL."}</span>
            </span>
            <span
              style={{
                display: "flex",
                gap: "8px",
                fontSize: "13px",
                lineHeight: "1.45",
                color: "var(--ink-2)",
              }}
            >
              <span
                style={{
                  width: "4px",
                  height: "4px",
                  marginTop: "8px",
                  borderRadius: "999px",
                  background: "var(--ink-3)",
                  flex: "0 0 auto",
                }}
              />
              <span>{"Keeps 20 USDC as a buffer."}</span>
            </span>
            <span style={{ fontSize: "12px", color: "var(--ink-3)" }}>
              {
                "Checked against 4lpha's own rules. You still review and sign in the next step."
              }
            </span>
            <div style={{ display: "flex", gap: "8px" }}>
              <a
                className={"fl-btn fl-btn--primary fl-btn--sm"}
                href={"/hire/fund"}
                style={{ textDecoration: "none" }}
              >
                {"Open in deploy"}
              </a>
              <button
                className={"fl-btn fl-btn--secondary fl-btn--sm"}
                type={"button"}
              >
                {"Change"}
              </button>
            </div>
          </div>
        </div>
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            gap: "8px",
            padding: "14px 18px 16px",
            borderTop: "1px solid var(--line-1)",
          }}
        >
          <div style={{ display: "flex", gap: "8px", alignItems: "flex-end" }}>
            <label
              htmlFor={"ask"}
              style={{
                position: "absolute",
                width: "1px",
                height: "1px",
                overflow: "hidden",
                clip: "rect(0px, 0px, 0px, 0px)",
              }}
            >
              {"Ask Copilot"}
            </label>
            <textarea
              id={"ask"}
              placeholder={"Ask about an agent, a market or your account"}
              rows={2}
              style={{
                flex: "1 1 0%",
                resize: "none",
                padding: "10px 12px",
                border: "1px solid var(--line-2)",
                borderRadius: "6px",
                background: "var(--surface-input)",
                color: "var(--ink-1)",
                font: "400 14px/1.45 var(--font-sans)",
              }}
            />
            <button
              aria-label={"Send"}
              className={"fl-btn fl-btn--primary"}
              style={{ width: "40px", height: "40px", padding: "0px" }}
              type={"button"}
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
                <path d={"M4.5 12h15M14 6.5l5.5 5.5-5.5 5.5"} />
              </svg>
            </button>
          </div>
          <span
            style={{
              display: "flex",
              alignItems: "center",
              gap: "6px",
              fontSize: "11px",
              color: "var(--ink-3)",
            }}
          >
            <svg
              aria-hidden={"true"}
              fill={"none"}
              height={"12"}
              stroke={"currentColor"}
              strokeLinecap={"round"}
              strokeLinejoin={"round"}
              strokeWidth={"1.75"}
              viewBox={"0 0 24 24"}
              width={"12"}
            >
              <circle cx={"8.4"} cy={"15.6"} r={"3.6"} />
              <path d={"M11 13 20 4M16.4 7.6l2.4 2.4M14.4 9.6l2 2"} />
            </svg>
            {"Never paste a seed phrase or private key. 4lpha never needs one."}
          </span>
        </div>
      </div>
    </>
  );
}
