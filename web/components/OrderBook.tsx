import orderBook from "../fixtures/orderBook.json";
export function OrderBook() {
  return (
    <section
      aria-label={"Order book"}
      className={"sol-term__book"}
      style={{ display: "flex", flexDirection: "column", minWidth: "0px" }}
    >
      <div
        style={{
          display: "flex",
          gap: "16px",
          padding: "0px 14px",
          borderBottom: "1px solid var(--line-1)",
        }}
      >
        <span className={"sol-tab sol-tab--on"}>{"Order book"}</span>
        <span className={"sol-tab"}>{"Trades"}</span>
      </div>
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "1fr 1fr 1fr",
          padding: "8px 14px",
          font: "400 10px/1 var(--font-mono)",
          color: "var(--ink-3)",
        }}
      >
        <span>{"PRICE"}</span>
        <span style={{ textAlign: "right" }}>{"SIZE SOL"}</span>
        <span style={{ textAlign: "right" }}>{"TOTAL"}</span>
      </div>
      {orderBook.asks.map((level) => (
        <div
          key={level.price}
          style={{
            position: "relative",
            display: "grid",
            gridTemplateColumns: "1fr 1fr 1fr",
            padding: "4px 14px",
            font: "400 12px/1.2 var(--font-mono)",
          }}
        >
          <span
            style={{
              position: "absolute",
              top: "1px",
              bottom: "1px",
              right: "0px",
              background: "rgba(229, 72, 77, 0.1)",
              width: level.depth,
            }}
          />
          <span style={{ position: "relative", color: "var(--loss)" }}>
            <span>{level.price}</span>
          </span>
          <span style={{ position: "relative", textAlign: "right" }}>
            <span>{level.size}</span>
          </span>
          <span
            style={{
              position: "relative",
              textAlign: "right",
              color: "var(--ink-2)",
            }}
          >
            <span>{level.total}</span>
          </span>
        </div>
      ))}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          padding: "8px 14px",
          margin: "4px 0px",
          borderTop: "1px solid var(--line-1)",
          borderBottom: "1px solid var(--line-1)",
          font: "400 11px/1 var(--font-mono)",
          color: "var(--ink-3)",
        }}
      >
        <span style={{ color: "var(--ink-1)", fontSize: "13px" }}>
          {"71.06"}
        </span>
        <span>{"SPREAD 0.01 · 0.014%"}</span>
      </div>
      {orderBook.bids.map((level) => (
        <div
          key={level.price}
          style={{
            position: "relative",
            display: "grid",
            gridTemplateColumns: "1fr 1fr 1fr",
            padding: "4px 14px",
            font: "400 12px/1.2 var(--font-mono)",
          }}
        >
          <span
            style={{
              position: "absolute",
              top: "1px",
              bottom: "1px",
              right: "0px",
              background: "rgba(47, 212, 140, 0.1)",
              width: level.depth,
            }}
          />
          <span style={{ position: "relative", color: "var(--profit)" }}>
            <span>{level.price}</span>
          </span>
          <span style={{ position: "relative", textAlign: "right" }}>
            <span>{level.size}</span>
          </span>
          <span
            style={{
              position: "relative",
              textAlign: "right",
              color: "var(--ink-2)",
            }}
          >
            <span>{level.total}</span>
          </span>
        </div>
      ))}
    </section>
  );
}
