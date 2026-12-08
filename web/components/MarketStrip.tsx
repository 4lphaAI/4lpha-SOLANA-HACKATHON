export function MarketStrip() {
  return (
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
          style={{ font: "500 13px/1 var(--font-mono)", color: "var(--ink-1)" }}
        >
          <span>{"71.06"}</span>
        </span>
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: "5px" }}>
        <span style={{ fontSize: "11px", color: "var(--ink-3)" }}>
          <span>{"Index price"}</span>
        </span>
        <span
          style={{ font: "500 13px/1 var(--font-mono)", color: "var(--ink-1)" }}
        >
          <span>{"71.09"}</span>
        </span>
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: "5px" }}>
        <span style={{ fontSize: "11px", color: "var(--ink-3)" }}>
          <span>{"24h change"}</span>
        </span>
        <span
          style={{ font: "500 13px/1 var(--font-mono)", color: "var(--loss)" }}
        >
          <span>{"-10.42%"}</span>
        </span>
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: "5px" }}>
        <span style={{ fontSize: "11px", color: "var(--ink-3)" }}>
          <span>{"24h volume"}</span>
        </span>
        <span
          style={{ font: "500 13px/1 var(--font-mono)", color: "var(--ink-1)" }}
        >
          <span>{"$2.07M"}</span>
        </span>
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: "5px" }}>
        <span style={{ fontSize: "11px", color: "var(--ink-3)" }}>
          <span>{"Open interest"}</span>
        </span>
        <span
          style={{ font: "500 13px/1 var(--font-mono)", color: "var(--ink-1)" }}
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
      <span
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: "10px",
          fontSize: "13px",
          color: "var(--ink-2)",
        }}
      >
        <span className={"fl-status fl-status--paused"}>
          <span className={"fl-status__dot"} />
        </span>
        {"No agent running"}
        <a
          className={"fl-btn fl-btn--secondary fl-btn--sm"}
          href={"/"}
          style={{ textDecoration: "none" }}
        >
          {"Hire one"}
        </a>
      </span>
    </div>
  );
}
