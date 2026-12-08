import { Hire3ConfirmHeading } from "../../../components/Hire3ConfirmHeading";
export const metadata = { title: "Hire: agent running" };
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
          aria-labelledby={"conf-title"}
          className={"fl-modal"}
          role={"dialog"}
        >
          <Hire3ConfirmHeading />
          <div
            className={"fl-modal__body"}
            style={{
              alignItems: "center",
              textAlign: "center",
              paddingTop: "12px",
              gap: "14px",
            }}
          >
            <span
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                width: "48px",
                height: "48px",
                borderRadius: "10px",
                background: "var(--live-tint)",
                color: "var(--live)",
              }}
            >
              <svg
                aria-hidden={"true"}
                fill={"none"}
                height={"26"}
                stroke={"currentColor"}
                strokeLinecap={"round"}
                strokeLinejoin={"round"}
                strokeWidth={"1.75"}
                viewBox={"0 0 24 24"}
                width={"26"}
              >
                <circle cx={"12"} cy={"12"} r={"8.6"} />
                <path d={"M8.3 12.2l2.7 2.7 4.9-5.6"} />
              </svg>
            </span>
            <span
              style={{
                font: "600 18px/1.3 var(--font-sans)",
                letterSpacing: "-0.02em",
              }}
            >
              {"Your agent is running"}
            </span>
            <span
              style={{
                maxWidth: "38ch",
                fontSize: "14px",
                lineHeight: "1.5",
                color: "var(--ink-2)",
              }}
            >
              {
                "It opens its first position when SOL funding passes its entry rule. You can revoke it at any time."
              }
            </span>
            <div
              style={{
                width: "100%",
                display: "flex",
                flexDirection: "column",
                border: "1px solid var(--line-1)",
                borderRadius: "10px",
                textAlign: "left",
              }}
            >
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  gap: "12px",
                  padding: "12px 14px",
                  fontSize: "13px",
                }}
              >
                <span style={{ color: "var(--ink-2)" }}>{"Deposited"}</span>
                <span className={"fl-num"}>{"100.00 USDC"}</span>
              </div>
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  gap: "12px",
                  padding: "12px 14px",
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
                  padding: "12px 14px",
                  borderTop: "1px solid var(--line-1)",
                  fontSize: "13px",
                }}
              >
                <span style={{ color: "var(--ink-2)" }}>{"Transaction"}</span>
                <a
                  className={"fl-activity__link fl-num"}
                  href={"https://solscan.io"}
                  style={{ fontSize: "13px" }}
                >
                  {"5Qm4…x9Lt"}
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
          <div className={"fl-modal__foot"}>
            <a
              className={"fl-btn fl-btn--primary fl-btn--lg fl-btn--block"}
              href={"/agent"}
              style={{ textDecoration: "none" }}
            >
              {"Go to my agent"}
            </a>
          </div>
        </div>
      </div>
    </>
  );
}
