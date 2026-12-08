export function Hire3ConfirmHeading() {
  return (
    <div className={"fl-modal__head"}>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: "12px",
          minWidth: "0px",
        }}
      >
        <span
          className={"fl-card__glyph"}
          style={{
            width: "32px",
            height: "32px",
            color: "var(--cat-lp)",
            borderColor: "var(--cat-lp)",
            background: "var(--cat-lp-tint)",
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
        <div>
          <div className={"fl-modal__title"} id={"conf-title"}>
            {"Hire Arbitrage"}
          </div>
          <div
            style={{
              marginTop: "2px",
              fontSize: "12px",
              color: "var(--ink-3)",
            }}
          >
            <span className={"fl-num"}>{"SOL"}</span>
            {" · "}
            <span className={"fl-num"}>{"100 USDC"}</span>
            {" · Standard"}
          </div>
        </div>
      </div>
      <a aria-label={"Close"} className={"fl-iconbtn"} href={"/"}>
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
  );
}
