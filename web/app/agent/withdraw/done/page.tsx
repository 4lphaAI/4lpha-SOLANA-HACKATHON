export const metadata = { title: "Withdrawn" };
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
                <span>{"Withdrawn"}</span>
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
          <div
            className={"fl-modal__body"}
            style={{
              alignItems: "center",
              textAlign: "center",
              gap: "14px",
              paddingTop: "12px",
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
              {"100.04 USDC is back in your wallet"}
            </span>
            <span
              style={{
                maxWidth: "40ch",
                fontSize: "14px",
                lineHeight: "1.5",
                color: "var(--ink-2)",
              }}
            >
              <span>
                {
                  "The agent key no longer has any rights on your Phoenix account."
                }
              </span>
            </span>
            <a
              className={"fl-activity__link fl-num"}
              href={"https://solscan.io"}
              style={{ fontSize: "13px" }}
            >
              {"7pXe…3mNa"}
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
          <div className={"fl-modal__foot"}>
            <a
              className={"fl-btn fl-btn--primary fl-btn--lg fl-btn--block"}
              href={"/"}
              style={{ textDecoration: "none" }}
            >
              {"Back to marketplace"}
            </a>
          </div>
        </div>
      </div>
    </>
  );
}
