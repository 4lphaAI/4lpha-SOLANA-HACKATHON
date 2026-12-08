import { DashboardHeader } from "../../../components/DashboardHeader";
import { PriceTicker } from "../../../components/PriceTicker";
import { ScreenButton } from "../../../components/ScreenButton";
export const metadata = { title: "Dashboard: paused" };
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
          background: "var(--void)",
          color: "var(--ink-1)",
          fontFamily: "var(--font-sans)",
        }}
      >
        <DashboardHeader />
        <main className={"sol-wrap"}>
          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              alignItems: "flex-end",
              justifyContent: "space-between",
              gap: "12px",
            }}
          >
            <div
              style={{ display: "flex", flexDirection: "column", gap: "6px" }}
            >
              <h1
                style={{
                  margin: "0px",
                  font: "600 28px/1.15 var(--font-sans)",
                  letterSpacing: "-0.02em",
                }}
              >
                {"My agent"}
              </h1>
              <p
                style={{
                  margin: "0px",
                  fontSize: "14px",
                  color: "var(--ink-2)",
                }}
              >
                {
                  "One agent per wallet. To switch strategy, stop this one and deploy again."
                }
              </p>
            </div>
            <span
              style={{
                display: "flex",
                alignItems: "center",
                gap: "6px",
                font: "400 11px/1 var(--font-mono)",
                color: "var(--ink-3)",
              }}
            >
              <svg
                aria-hidden={"true"}
                fill={"none"}
                height={"13"}
                stroke={"currentColor"}
                strokeLinecap={"round"}
                strokeLinejoin={"round"}
                strokeWidth={"1.75"}
                viewBox={"0 0 24 24"}
                width={"13"}
              >
                <circle cx={"12"} cy={"12"} r={"8.6"} />
                <path d={"M12 7.4V12l3.3 2"} />
              </svg>
              {"DATA AS OF DEC 12, 09:00 UTC"}
            </span>
          </div>
          <section className={"sol-panel"} style={{ marginTop: "24px" }}>
            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                alignItems: "center",
                justifyContent: "space-between",
                gap: "16px",
                padding: "20px",
              }}
            >
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: "14px",
                  minWidth: "0px",
                }}
              >
                <span
                  className={"fl-card__glyph"}
                  style={{
                    width: "40px",
                    height: "40px",
                    color: "var(--cat-lp)",
                    borderColor: "var(--cat-lp)",
                    background: "var(--cat-lp-tint)",
                  }}
                >
                  <svg
                    aria-hidden={"true"}
                    fill={"none"}
                    height={"22"}
                    stroke={"currentColor"}
                    strokeLinecap={"round"}
                    strokeLinejoin={"round"}
                    strokeWidth={"1.75"}
                    viewBox={"0 0 24 24"}
                    width={"22"}
                  >
                    <path
                      d={
                        "M12 8.4c-1.9 2.2-3.1 3.7-3.1 5.1a3.1 3.1 0 0 0 6.2 0c0-1.4-1.2-2.9-3.1-5.1z"
                      }
                    />
                    <path d={"M5.76 8.4A7.2 7.2 0 0 1 19.2 12"} />
                    <path d={"M7.84 7.2 5.76 8.4 5.76 6"} />
                    <path d={"M4.8 12a7.2 7.2 0 0 0 13.44 3.6"} />
                    <path d={"M16.16 16.8 18.24 15.6 18.24 18"} />
                  </svg>
                </span>
                <div
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: "5px",
                    minWidth: "0px",
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      flexWrap: "wrap",
                      alignItems: "center",
                      gap: "10px",
                    }}
                  >
                    <span
                      style={{
                        font: "600 18px/1.2 var(--font-sans)",
                        letterSpacing: "-0.02em",
                      }}
                    >
                      {"SOL Arbitrage"}
                    </span>
                    <span
                      className={"fl-status fl-status--paused fl-status--pill"}
                    >
                      <span className={"fl-status__dot"} />
                      <span>{"Paused"}</span>
                    </span>
                  </div>
                  <span style={{ fontSize: "12px", color: "var(--ink-3)" }}>
                    {
                      "Arbitrage · Standard, 20% buffer · started Dec 5, 03:00 UTC · your main Phoenix account"
                    }
                  </span>
                </div>
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}>
                <ScreenButton
                  className={"fl-btn fl-btn--secondary"}
                  destination={"/agent"}
                  type={"button"}
                >
                  <svg
                    aria-hidden={"true"}
                    fill={"none"}
                    height={"15"}
                    stroke={"currentColor"}
                    strokeLinecap={"round"}
                    strokeLinejoin={"round"}
                    strokeWidth={"1.75"}
                    viewBox={"0 0 24 24"}
                    width={"15"}
                  >
                    <path d={"M12 3.6v6.2"} />
                    <path d={"M6.9 7.6a7.4 7.4 0 1 0 10.2 0"} />
                  </svg>
                  <span>{"Resume"}</span>
                </ScreenButton>
                <a
                  className={"fl-btn fl-btn--secondary"}
                  href={"/agent/stop"}
                  style={{ textDecoration: "none" }}
                >
                  {"Stop and withdraw"}
                </a>
                <button className={"fl-btn fl-btn--danger"} type={"button"}>
                  <svg
                    aria-hidden={"true"}
                    fill={"none"}
                    height={"15"}
                    stroke={"currentColor"}
                    strokeLinecap={"round"}
                    strokeLinejoin={"round"}
                    strokeWidth={"1.75"}
                    viewBox={"0 0 24 24"}
                    width={"15"}
                  >
                    <circle cx={"12"} cy={"12"} r={"8.6"} />
                    <path d={"M6.4 17.6 17.6 6.4"} />
                  </svg>
                  {"Revoke"}
                </button>
              </div>
            </div>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: "8px",
                padding: "10px 20px",
                borderTop: "1px solid var(--line-1)",
                background: "var(--paused-tint)",
                fontSize: "13px",
                color: "var(--ink-2)",
              }}
            >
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
                <path d={"M12 11.2v5.4"} />
                <circle
                  cx={"12"}
                  cy={"8.2"}
                  fill={"currentColor"}
                  r={"1.1"}
                  stroke={"none"}
                />
              </svg>
              {
                "Paused. Positions and their on-chain stops stay open; the agent stops rebalancing until you resume."
              }
            </div>
          </section>
          <div className={"sol-tiles"} style={{ marginTop: "16px" }}>
            <div className={"fl-metric"}>
              <div className={"fl-metric__label"}>{"Equity"}</div>
              <div className={"fl-metric__value"}>
                {"100.11 "}
                <span style={{ fontSize: "13px", color: "var(--ink-3)" }}>
                  {"USDC"}
                </span>
              </div>
              <div className={"fl-metric__foot"}>
                <span className={"fl-num fl-num--profit"}>{"+0.11"}</span>
                {" since start · deposited 100.00"}
              </div>
            </div>
            <div className={"fl-metric"}>
              <div className={"fl-metric__label"}>{"Funding earned"}</div>
              <div className={"fl-metric__value fl-num--profit"}>
                {"+0.17 "}
                <span style={{ fontSize: "13px", color: "var(--ink-3)" }}>
                  {"USDC"}
                </span>
              </div>
              <div className={"fl-metric__foot"}>
                {"7 days, paid to your short hourly"}
              </div>
            </div>
            <div className={"fl-metric"}>
              <div className={"fl-metric__label"}>{"Fees paid"}</div>
              <div className={"fl-metric__value"}>
                {"0.06 "}
                <span style={{ fontSize: "13px", color: "var(--ink-3)" }}>
                  {"USDC"}
                </span>
              </div>
              <div className={"fl-metric__foot"}>
                {"Phoenix fees and swap slippage"}
              </div>
            </div>
            <div className={"fl-metric"}>
              <div className={"fl-metric__label"}>{"USDC buffer"}</div>
              <div className={"fl-metric__value"}>
                {"19.40 "}
                <span style={{ fontSize: "13px", color: "var(--ink-3)" }}>
                  {"USDC"}
                </span>
              </div>
              <div className={"fl-metric__foot"}>
                <span className={"fl-status fl-status--live"}>
                  <span className={"fl-status__dot"} />
                  {"Margin ok"}
                </span>
                {" target 20.00"}
              </div>
            </div>
          </div>
          <div
            className={"sol-cols sol-cols--wide"}
            style={{ marginTop: "24px" }}
          >
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                gap: "24px",
                minWidth: "0px",
              }}
            >
              <section className={"sol-panel"}>
                <div className={"sol-panel__head"}>
                  <span className={"fl-chart__title"}>{"Positions"}</span>
                  <span
                    style={{
                      font: "400 11px/1 var(--font-mono)",
                      color: "var(--ink-3)",
                    }}
                  >
                    {"NET SOL EXPOSURE 0.00"}
                  </span>
                </div>
                <div className={"sol-tablebox"}>
                  <table className={"sol-table"}>
                    <thead>
                      <tr>
                        <th scope={"col"}>{"Leg"}</th>
                        <th scope={"col"}>{"Side"}</th>
                        <th scope={"col"}>{"Size"}</th>
                        <th scope={"col"}>{"Entry"}</th>
                        <th scope={"col"}>{"Mark"}</th>
                        <th scope={"col"}>{"Unrealized"}</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr>
                        <td
                          style={{
                            fontFamily: "var(--font-sans)",
                            fontWeight: "500",
                          }}
                        >
                          {"SOL perpetual"}
                        </td>
                        <td
                          style={{
                            color: "var(--warn)",
                            fontFamily: "var(--font-sans)",
                          }}
                        >
                          {"Short"}
                        </td>
                        <td>{"1.12 SOL"}</td>
                        <td>{"71.40"}</td>
                        <td>{"71.06"}</td>
                        <td style={{ color: "var(--profit)" }}>{"+0.38"}</td>
                      </tr>
                      <tr>
                        <td
                          style={{
                            fontFamily: "var(--font-sans)",
                            fontWeight: "500",
                          }}
                        >
                          {"SOL collateral"}
                        </td>
                        <td
                          style={{
                            color: "var(--cat-lp)",
                            fontFamily: "var(--font-sans)",
                          }}
                        >
                          {"Long spot"}
                        </td>
                        <td>{"1.12 SOL"}</td>
                        <td>{"71.40"}</td>
                        <td>{"71.06"}</td>
                        <td style={{ color: "var(--loss)" }}>{"-0.38"}</td>
                      </tr>
                      <tr>
                        <td
                          style={{
                            fontFamily: "var(--font-sans)",
                            fontWeight: "500",
                          }}
                        >
                          {"USDC buffer"}
                        </td>
                        <td
                          style={{
                            color: "var(--ink-3)",
                            fontFamily: "var(--font-sans)",
                          }}
                        >
                          {"Cash"}
                        </td>
                        <td>{"19.40 USDC"}</td>
                        <td style={{ color: "var(--ink-3)" }}>{"n/a"}</td>
                        <td style={{ color: "var(--ink-3)" }}>{"n/a"}</td>
                        <td style={{ color: "var(--flat)" }}>{"0.00"}</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
                <p
                  style={{
                    margin: "0px",
                    padding: "12px 20px",
                    borderTop: "1px solid var(--line-1)",
                    fontSize: "12px",
                    lineHeight: "1.45",
                    color: "var(--ink-3)",
                  }}
                >
                  {
                    "The two SOL legs cancel out, so a price move barely changes equity. Funding is what moves it. Phoenix sells collateral on its own only if USDC debt passes half the discounted spot value; the agent rebalances well before that."
                  }
                </p>
              </section>
              <section className={"sol-panel"}>
                <div className={"sol-panel__head"}>
                  <span className={"fl-chart__title"}>{"Activity"}</span>
                  <span className={"fl-eyebrow"}>{"Newest first"}</span>
                </div>
                <div>
                  <div className={"fl-activity"}>
                    <span className={"fl-activity__icon"}>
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
                        <path d={"M12 3.6v6.2"} />
                        <path d={"M6.9 7.6a7.4 7.4 0 1 0 10.2 0"} />
                      </svg>
                    </span>
                    <div style={{ minWidth: "0px" }}>
                      <div className={"fl-activity__title"}>
                        <span>{"Paused by you"}</span>
                      </div>
                      <div className={"fl-activity__detail"}>
                        <span>
                          {"Positions stay open with their on-chain stops."}
                        </span>
                      </div>
                    </div>
                    <div className={"fl-activity__aside"}>
                      <span>
                        <span>{"now"}</span>
                      </span>
                    </div>
                  </div>
                  <div className={"fl-activity"}>
                    <span className={"fl-activity__icon"}>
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
                        <path d={"M12 7.2v9.6M9.4 10.1h5.2M9.4 13.9h5.2"} />
                      </svg>
                    </span>
                    <div style={{ minWidth: "0px" }}>
                      <div className={"fl-activity__title"}>
                        <span>{"Received funding"}</span>
                      </div>
                      <div className={"fl-activity__detail"}>
                        <span>
                          {
                            "+0.024 USDC over the last 24 hours. Longs paid shorts."
                          }
                        </span>
                      </div>
                    </div>
                    <div className={"fl-activity__aside"}>
                      <span>
                        <span>{"Dec 12"}</span>
                      </span>
                    </div>
                  </div>
                  <div className={"fl-activity"}>
                    <span className={"fl-activity__icon"}>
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
                        <path d={"M12 7.2v9.6M9.4 10.1h5.2M9.4 13.9h5.2"} />
                      </svg>
                    </span>
                    <div style={{ minWidth: "0px" }}>
                      <div className={"fl-activity__title"}>
                        <span>{"Received funding"}</span>
                      </div>
                      <div className={"fl-activity__detail"}>
                        <span>{"+0.025 USDC over the day before."}</span>
                      </div>
                    </div>
                    <div className={"fl-activity__aside"}>
                      <span>
                        <span>{"Dec 11"}</span>
                      </span>
                    </div>
                  </div>
                  <div className={"fl-activity"}>
                    <span className={"fl-activity__icon"}>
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
                        <path d={"M4.5 12h15M14 6.5l5.5 5.5-5.5 5.5"} />
                      </svg>
                    </span>
                    <div style={{ minWidth: "0px" }}>
                      <div className={"fl-activity__title"}>
                        <span>{"Opened a 1.12 SOL short to stay neutral"}</span>
                      </div>
                      <div className={"fl-activity__detail"}>
                        <span>
                          {"Sold at 71.40 on Phoenix. Fee 0.028 USDC."}
                        </span>
                      </div>
                    </div>
                    <div className={"fl-activity__aside"}>
                      <span>
                        <span>{"Dec 5"}</span>
                      </span>
                      <a
                        className={"fl-activity__link"}
                        href={"https://solscan.io"}
                      >
                        <span>{"5Qm4…x9Lt"}</span>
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
                          <path d={"M13.6 4.6h5.8v5.8M19.4 4.6 11 13"} />
                          <path
                            d={
                              "M18 13.6v4.4a1.5 1.5 0 0 1-1.5 1.5H6a1.5 1.5 0 0 1-1.5-1.5V7.5A1.5 1.5 0 0 1 6 6h4.4"
                            }
                          />
                        </svg>
                      </a>
                    </div>
                  </div>
                  <div className={"fl-activity"}>
                    <span className={"fl-activity__icon"}>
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
                        <path d={"M4.5 12h15M14 6.5l5.5 5.5-5.5 5.5"} />
                      </svg>
                    </span>
                    <div style={{ minWidth: "0px" }}>
                      <div className={"fl-activity__title"}>
                        <span>{"Swapped 80.00 USDC to 1.12 SOL"}</span>
                      </div>
                      <div className={"fl-activity__detail"}>
                        <span>
                          {
                            "Inside your Phoenix account. Slippage 0.02%, under the 0.30% limit."
                          }
                        </span>
                      </div>
                    </div>
                    <div className={"fl-activity__aside"}>
                      <span>
                        <span>{"Dec 5"}</span>
                      </span>
                      <a
                        className={"fl-activity__link"}
                        href={"https://solscan.io"}
                      >
                        <span>{"3hTa…pR2c"}</span>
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
                          <path d={"M13.6 4.6h5.8v5.8M19.4 4.6 11 13"} />
                          <path
                            d={
                              "M18 13.6v4.4a1.5 1.5 0 0 1-1.5 1.5H6a1.5 1.5 0 0 1-1.5-1.5V7.5A1.5 1.5 0 0 1 6 6h4.4"
                            }
                          />
                        </svg>
                      </a>
                    </div>
                  </div>
                  <div className={"fl-activity"}>
                    <span className={"fl-activity__icon"}>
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
                        <path d={"M12 3.6v6.2"} />
                        <path d={"M6.9 7.6a7.4 7.4 0 1 0 10.2 0"} />
                      </svg>
                    </span>
                    <div style={{ minWidth: "0px" }}>
                      <div className={"fl-activity__title"}>
                        <span>{"Agent deployed"}</span>
                      </div>
                      <div className={"fl-activity__detail"}>
                        <span>
                          {
                            "You deposited 100.00 USDC and gave trading rights to 4dfE…9pQ2."
                          }
                        </span>
                      </div>
                    </div>
                    <div className={"fl-activity__aside"}>
                      <span>
                        <span>{"Dec 5"}</span>
                      </span>
                      <a
                        className={"fl-activity__link"}
                        href={"https://solscan.io"}
                      >
                        <span>{"2Kd8…Wq7e"}</span>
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
                          <path d={"M13.6 4.6h5.8v5.8M19.4 4.6 11 13"} />
                          <path
                            d={
                              "M18 13.6v4.4a1.5 1.5 0 0 1-1.5 1.5H6a1.5 1.5 0 0 1-1.5-1.5V7.5A1.5 1.5 0 0 1 6 6h4.4"
                            }
                          />
                        </svg>
                      </a>
                    </div>
                  </div>
                </div>
              </section>
            </div>
            <aside
              style={{
                display: "flex",
                flexDirection: "column",
                gap: "16px",
                minWidth: "0px",
              }}
            >
              <section className={"sol-panel"}>
                <div className={"sol-panel__head"}>
                  <span className={"fl-chart__title"}>
                    {"Who controls what"}
                  </span>
                </div>
                <div style={{ display: "flex", flexDirection: "column" }}>
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      gap: "12px",
                      padding: "12px 20px",
                      fontSize: "13px",
                    }}
                  >
                    <span style={{ color: "var(--ink-2)" }}>{"Owner"}</span>
                    <span className={"fl-num"}>
                      {"7xKX…gAsU "}
                      <span style={{ color: "var(--ink-3)" }}>{"(you)"}</span>
                    </span>
                  </div>
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      gap: "12px",
                      padding: "12px 20px",
                      borderTop: "1px solid var(--line-1)",
                      fontSize: "13px",
                    }}
                  >
                    <span style={{ color: "var(--ink-2)" }}>{"Agent key"}</span>
                    <span className={"fl-num"}>{"4dfE…9pQ2"}</span>
                  </div>
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      gap: "12px",
                      padding: "12px 20px",
                      borderTop: "1px solid var(--line-1)",
                      fontSize: "13px",
                    }}
                  >
                    <span style={{ color: "var(--ink-2)" }}>{"Agent can"}</span>
                    <span>{"Trade and swap"}</span>
                  </div>
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      gap: "12px",
                      padding: "12px 20px",
                      borderTop: "1px solid var(--line-1)",
                      fontSize: "13px",
                    }}
                  >
                    <span style={{ color: "var(--ink-2)" }}>{"Withdraw"}</span>
                    <span>{"Only your wallet"}</span>
                  </div>
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      gap: "12px",
                      padding: "12px 20px",
                      borderTop: "1px solid var(--line-1)",
                      fontSize: "13px",
                    }}
                  >
                    <span style={{ color: "var(--ink-2)" }}>{"Account"}</span>
                    <a
                      href={"https://phoenix.trade"}
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "4px",
                      }}
                    >
                      {"Open on phoenix.trade"}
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
                        <path d={"M13.6 4.6h5.8v5.8M19.4 4.6 11 13"} />
                        <path
                          d={
                            "M18 13.6v4.4a1.5 1.5 0 0 1-1.5 1.5H6a1.5 1.5 0 0 1-1.5-1.5V7.5A1.5 1.5 0 0 1 6 6h4.4"
                          }
                        />
                      </svg>
                    </a>
                  </div>
                </div>
                <p
                  style={{
                    margin: "0px",
                    padding: "12px 20px",
                    borderTop: "1px solid var(--line-1)",
                    fontSize: "12px",
                    lineHeight: "1.45",
                    color: "var(--ink-3)",
                  }}
                >
                  {
                    "If 4lpha goes away, open phoenix.trade with this wallet. You keep full control."
                  }
                </p>
              </section>
              <section className={"sol-panel"}>
                <div className={"sol-panel__head"}>
                  <span className={"fl-chart__title"}>{"Funding filter"}</span>
                  <span className={"fl-status fl-status--live"}>
                    <span className={"fl-status__dot"} />
                    {"In market"}
                  </span>
                </div>
                <div
                  className={"sol-panel__body"}
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: "10px",
                    fontSize: "13px",
                    lineHeight: "1.45",
                    color: "var(--ink-2)",
                  }}
                >
                  <span>
                    {"Entered because the 7-day average funding was above "}
                    <span
                      className={"fl-num"}
                      style={{ color: "var(--ink-1)" }}
                    >
                      {"5%"}
                    </span>
                    {" a year."}
                  </span>
                  <span>
                    {"Exits when it falls below "}
                    <span
                      className={"fl-num"}
                      style={{ color: "var(--ink-1)" }}
                    >
                      {"0%"}
                    </span>
                    {" after a week, or at once below "}
                    <span
                      className={"fl-num"}
                      style={{ color: "var(--ink-1)" }}
                    >
                      {"-30%"}
                    </span>
                    {" over 24 hours."}
                  </span>
                  <span
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      gap: "8px",
                      paddingTop: "10px",
                      borderTop: "1px solid var(--line-1)",
                    }}
                  >
                    <span>
                      {"Funding now "}
                      <span
                        className={"fl-tier fl-tier--registry"}
                        style={{ height: "16px", fontSize: "10px" }}
                      >
                        {"Now"}
                      </span>
                    </span>
                    <span
                      className={"fl-num"}
                      style={{ color: "var(--ink-1)" }}
                    >
                      {"+10.9% a year"}
                    </span>
                  </span>
                </div>
              </section>
              <section className={"sol-panel"}>
                <div className={"sol-panel__head"}>
                  <span className={"fl-chart__title"}>{"Past agents"}</span>
                  <span className={"fl-eyebrow"}>{"30 days"}</span>
                </div>
                <p
                  className={"sol-panel__body"}
                  style={{
                    margin: "0px",
                    fontSize: "13px",
                    lineHeight: "1.45",
                    color: "var(--ink-3)",
                  }}
                >
                  {
                    "No stopped agents yet. When you stop one, its result and withdrawal show here."
                  }
                </p>
              </section>
            </aside>
          </div>
        </main>
        <a
          className={"fl-btn fl-btn--secondary fl-btn--lg"}
          href={"/copilot"}
          style={{
            position: "fixed",
            right: "24px",
            bottom: "56px",
            zIndex: "50",
            gap: "8px",
            borderRadius: "999px",
            boxShadow: "var(--shadow-pop)",
            textDecoration: "none",
          }}
        >
          <svg
            aria-hidden={"true"}
            height={"16"}
            style={{ color: "var(--brand)" }}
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
          {"\nAsk Copilot"}
        </a>
        <PriceTicker />
      </div>
    </>
  );
}
