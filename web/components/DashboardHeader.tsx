export function DashboardHeader() {
  return (
    <header className={"fl-header"}>
      <a
        aria-label={"4lpha home"}
        href={"/"}
        style={{
          display: "flex",
          alignItems: "center",
          textDecoration: "none",
        }}
      >
        <img
          alt={"4lpha"}
          src={"/assets/logo-wordmark-transparent.png"}
          style={{ height: "24px", width: "auto", display: "block" }}
        />
      </a>
      <nav
        className={"sol-hide-sm"}
        style={{ display: "flex", alignItems: "center", gap: "2px" }}
      >
        <a
          className={"fl-navlink"}
          href={"/chat"}
          style={{
            display: "flex",
            alignItems: "center",
            height: "28px",
            padding: "0px 10px",
            borderRadius: "6px",
            font: "500 13px/1 var(--font-sans)",
            color: "var(--text-muted)",
            textDecoration: "none",
          }}
        >
          {"Chat"}
        </a>
        <a
          className={"fl-navlink"}
          href={"/"}
          style={{
            display: "flex",
            alignItems: "center",
            height: "28px",
            padding: "0px 10px",
            borderRadius: "6px",
            font: "500 13px/1 var(--font-sans)",
            color: "var(--text-muted)",
            textDecoration: "none",
          }}
        >
          {"Marketplace"}
        </a>
        <a
          className={"fl-navlink"}
          href={"/trade/sol"}
          style={{
            display: "flex",
            alignItems: "center",
            height: "28px",
            padding: "0px 10px",
            borderRadius: "6px",
            font: "500 13px/1 var(--font-sans)",
            color: "var(--text-muted)",
            textDecoration: "none",
          }}
        >
          {"Trade"}
        </a>
        <a
          className={"fl-navlink fl-navlink--active"}
          href={"/agent"}
          style={{
            display: "flex",
            alignItems: "center",
            height: "28px",
            padding: "0px 10px",
            borderRadius: "6px",
            font: "500 13px/1 var(--font-sans)",
            color: "var(--brand)",
            textDecoration: "none",
          }}
        >
          {"My agent"}
        </a>
        <a
          className={"fl-navlink"}
          href={"https://docs.4lpha.tech/sol"} target={"_blank"} rel={"noopener noreferrer"}
          style={{
            display: "flex",
            alignItems: "center",
            gap: "6px",
            height: "28px",
            padding: "0px 10px",
            borderRadius: "6px",
            font: "500 13px/1 var(--font-sans)",
            color: "var(--text-muted)",
            textDecoration: "none",
          }}
        >
          {"Docs"}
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
      </nav>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: "8px",
          marginLeft: "auto",
        }}
      >
        <button
          aria-label={"Network: Solana"}
          className={"fl-netbtn"}
          type={"button"}
        >
          <img
            src={"/assets/solana.png"}
            alt={""}
            width={"12"}
            height={"12"}
            style={{ objectFit: "contain", flexShrink: "0" }}
          />
          <span>{"SOLANA"}</span>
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
        <span
          style={{
            display: "flex",
            alignItems: "center",
            gap: "8px",
            height: "34px",
            padding: "0px 12px",
            border: "1px solid var(--line-2)",
            borderRadius: "6px",
            background: "var(--raised)",
            font: "var(--type-metric-sm)",
          }}
        >
          <img
            src={"/assets/solflare.svg"}
            alt={""}
            width={"14"}
            height={"14"}
            style={{ objectFit: "contain", flexShrink: "0" }}
          />
          {"7xKX…gAsU"}
        </span>
      </div>
    </header>
  );
}
