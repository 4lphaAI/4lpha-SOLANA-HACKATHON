import { Hire3ConfirmHeading } from "../../../components/Hire3ConfirmHeading";
export const metadata = {
  title: "Hire step 3: Transaction mismatch",
};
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
          <div className={"fl-modal__body"}>
            <div aria-label={"Step 3 of 3"} className={"fl-steps"}>
              <div className={"fl-steps__item"}>
                <span className={"fl-steps__dot fl-steps__dot--done"}>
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
                <span className={"fl-steps__label"}>{"Fund"}</span>
              </div>
              <span className={"fl-steps__bar"} />
              <div className={"fl-steps__item"}>
                <span className={"fl-steps__dot fl-steps__dot--done"}>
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
                <span className={"fl-steps__label"}>{"Permissions"}</span>
              </div>
              <span className={"fl-steps__bar"} />
              <div className={"fl-steps__item"}>
                <span className={"fl-steps__dot fl-steps__dot--active"}>
                  {"3"}
                </span>
                <span className={"fl-steps__label fl-steps__label--active"}>
                  {"Confirm"}
                </span>
              </div>
            </div>
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                gap: "10px",
                padding: "16px",
                border: "1px solid rgba(229, 72, 77, 0.32)",
                borderRadius: "10px",
                background: "var(--danger-tint)",
              }}
            >
              <span
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: "10px",
                  color: "var(--danger)",
                }}
              >
                <svg
                  aria-hidden={"true"}
                  fill={"none"}
                  height={"18"}
                  stroke={"currentColor"}
                  strokeLinecap={"round"}
                  strokeLinejoin={"round"}
                  strokeWidth={"1.75"}
                  viewBox={"0 0 24 24"}
                  width={"18"}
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
                <span
                  style={{
                    font: "600 14px/1.3 var(--font-sans)",
                    color: "var(--ink-1)",
                  }}
                >
                  {
                    "This transaction does not match what you approved. Nothing was signed."
                  }
                </span>
              </span>
              <span
                style={{
                  fontSize: "13px",
                  lineHeight: "1.45",
                  color: "var(--ink-2)",
                }}
              >
                {
                  "It would send USDC to an account that is neither yours nor Phoenix's. We logged a report. Close this and start again, or ask Copilot what happened."
                }
              </span>
            </div>
          </div>
          <div className={"fl-modal__foot"}>
            <a
              className={"fl-btn fl-btn--ghost fl-btn--lg"}
              href={"/hire/permissions"}
              style={{ textDecoration: "none" }}
            >
              {"Back"}
            </a>
            <a
              className={"fl-btn fl-btn--secondary fl-btn--lg"}
              href={"/copilot"}
              style={{ flex: "1 1 0%", textDecoration: "none" }}
            >
              {"Ask Copilot"}
            </a>
          </div>
        </div>
      </div>
    </>
  );
}
