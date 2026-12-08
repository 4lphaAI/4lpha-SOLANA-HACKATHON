import { ScreenButton } from "../../../components/ScreenButton";
export const metadata = { title: "Withdraw to your wallet" };
export default function Page() {
  return (
    <>
      <style>
        {
          "body{margin:0;background:rgb(8 10 12);} a{color:#86dc57} a:hover{color:#9ce676}"
        }
      </style>
      <div
        style={{
          width: "100%",
          minHeight: "100vh",
          boxSizing: "border-box",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: "40px 80px",
          background: "rgba(8, 10, 12, 0.92)",
          fontFamily: "var(--font-sans)",
          color: "var(--ink-1)",
        }}
      >
        <div
          aria-labelledby={"sw-title"}
          className={"fl-modal"}
          role={"dialog"}
        >
          <div className={"fl-modal__head"}>
            <div>
              <div className={"fl-modal__title"} id={"sw-title"}>
                <span>{"Withdraw to your wallet"}</span>
              </div>
              <div
                style={{
                  marginTop: "2px",
                  fontSize: "12px",
                  color: "var(--ink-3)",
                }}
              >
                {"SOL Arbitrage · your main Phoenix account"}
              </div>
            </div>
            <a aria-label={"Close"} className={"fl-iconbtn"} href={"/agent"}>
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
          <div className={"fl-modal__body"}>
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                border: "1px solid var(--line-1)",
                borderRadius: "10px",
              }}
            >
              <div
                className={"fl-activity fl-activity--timeline"}
                style={{ padding: "12px 14px" }}
              >
                <span className={"fl-activity__rail"}>
                  <span
                    className={"fl-activity__node fl-activity__node--live"}
                  />
                </span>
                <div style={{ minWidth: "0px" }}>
                  <div
                    className={"fl-activity__title"}
                    style={{ color: "var(--ink-1)" }}
                  >
                    <span>{"Closed the 1.12 SOL short"}</span>
                  </div>
                  <div className={"fl-activity__detail"}>
                    <span>{"Bought back at 71.10 on Phoenix."}</span>
                  </div>
                </div>
                <span className={"fl-activity__aside"}>
                  <span>{"0.028 fee"}</span>
                </span>
              </div>
              <div
                className={"fl-activity fl-activity--timeline"}
                style={{ padding: "12px 14px" }}
              >
                <span className={"fl-activity__rail"}>
                  <span
                    className={"fl-activity__node fl-activity__node--live"}
                  />
                </span>
                <div style={{ minWidth: "0px" }}>
                  <div
                    className={"fl-activity__title"}
                    style={{ color: "var(--ink-1)" }}
                  >
                    <span>{"Swapped 1.12 SOL back to USDC"}</span>
                  </div>
                  <div className={"fl-activity__detail"}>
                    <span>{"Inside your Phoenix account."}</span>
                  </div>
                </div>
                <span className={"fl-activity__aside"}>
                  <span>{"0.02%"}</span>
                </span>
              </div>
              <div
                className={"fl-activity fl-activity--timeline"}
                style={{ padding: "12px 14px" }}
              >
                <span className={"fl-activity__rail"}>
                  <span
                    className={"fl-activity__node fl-activity__node--live"}
                  />
                </span>
                <div style={{ minWidth: "0px" }}>
                  <div
                    className={"fl-activity__title"}
                    style={{ color: "var(--ink-1)" }}
                  >
                    <span>{"Cancelled open orders and stops"}</span>
                  </div>
                  <div className={"fl-activity__detail"}>
                    <span>{"Nothing is left resting on Phoenix."}</span>
                  </div>
                </div>
                <span className={"fl-activity__aside"}>
                  <span />
                </span>
              </div>
              <div
                className={"fl-activity fl-activity--timeline"}
                style={{ padding: "12px 14px" }}
              >
                <span className={"fl-activity__rail"}>
                  <span
                    className={"fl-activity__node fl-activity__node--live"}
                  />
                </span>
                <div style={{ minWidth: "0px" }}>
                  <div
                    className={"fl-activity__title"}
                    style={{ color: "var(--ink-1)" }}
                  >
                    <span>{"Agent stopped"}</span>
                  </div>
                  <div className={"fl-activity__detail"}>
                    <span>{"Your account holds only USDC now."}</span>
                  </div>
                </div>
                <span className={"fl-activity__aside"}>
                  <span />
                </span>
              </div>
            </div>
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                gap: "6px",
                padding: "16px",
                border: "1px solid var(--line-1)",
                borderRadius: "10px",
                background: "var(--surface-sunken)",
              }}
            >
              <span className={"fl-eyebrow"}>{"Ready to withdraw"}</span>
              <span style={{ font: "600 28px/1.1 var(--font-mono)" }}>
                {"100.04 "}
                <span style={{ fontSize: "14px", color: "var(--ink-3)" }}>
                  {"USDC"}
                </span>
              </span>
              <span style={{ fontSize: "12px", color: "var(--ink-3)" }}>
                {"Deposited 100.00 · funding +0.17 · fees -0.13"}
              </span>
            </div>
            <button
              className={"fl-check fl-check--checked"}
              style={{
                background: "none",
                borderWidth: "medium",
                borderStyle: "none",
                borderColor: "currentcolor",
                borderImage: "none",
                padding: "0px",
                textAlign: "left",
              }}
              type={"button"}
            >
              <span className={"fl-check__box"}>
                <svg
                  aria-hidden={"true"}
                  fill={"none"}
                  height={"12"}
                  stroke={"currentColor"}
                  strokeLinecap={"round"}
                  strokeLinejoin={"round"}
                  strokeWidth={"2.4"}
                  viewBox={"0 0 24 24"}
                  width={"12"}
                >
                  <path d={"M6.5 12.5l3.5 3.5 7.5-8"} />
                </svg>
              </span>
              <span
                style={{ display: "flex", flexDirection: "column", gap: "3px" }}
              >
                <span>{"Also take back the agent's trading rights"}</span>
                <span style={{ fontSize: "12px", color: "var(--ink-3)" }}>
                  {"Recommended. Nothing stays delegated after you leave."}
                </span>
              </span>
            </button>
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                gap: "8px",
                fontSize: "13px",
                lineHeight: "1.45",
                color: "var(--ink-2)",
              }}
            >
              <span>
                {"Your wallet signs one transaction. The USDC goes to "}
                <span className={"fl-num"} style={{ color: "var(--ink-1)" }}>
                  {"7xKX…gAsU"}
                </span>
                {", the wallet that owns the account."}
              </span>
            </div>
          </div>
          <div className={"fl-modal__foot"}>
            <a
              className={"fl-btn fl-btn--ghost fl-btn--lg"}
              href={"/agent"}
              style={{ textDecoration: "none" }}
            >
              {"Close"}
            </a>
            <ScreenButton
              className={"fl-btn fl-btn--primary fl-btn--lg"}
              destination={"/agent/withdraw/done"}
              style={{ flex: "1 1 0%" }}
              type={"button"}
            >
              {"Withdraw 100.04 USDC"}
            </ScreenButton>
          </div>
        </div>
      </div>
    </>
  );
}
