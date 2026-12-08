import candles from "../fixtures/candles.json";
import volumes from "../fixtures/volumes.json";
export function PriceChart() {
  return (
    <section
      aria-label={"Price chart"}
      style={{ display: "flex", flexDirection: "column", minWidth: "0px" }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: "4px",
          padding: "8px 14px",
          borderBottom: "1px solid var(--line-1)",
        }}
      >
        <button
          style={{
            height: "26px",
            padding: "0px 8px",
            borderWidth: "medium",
            borderStyle: "none",
            borderColor: "currentcolor",
            borderImage: "none",
            borderRadius: "4px",
            cursor: "pointer",
            font: "500 12px/1 var(--font-mono)",
            background: "transparent",
            color: "var(--ink-3)",
          }}
          type={"button"}
        >
          <span>{"1m"}</span>
        </button>
        <button
          style={{
            height: "26px",
            padding: "0px 8px",
            borderWidth: "medium",
            borderStyle: "none",
            borderColor: "currentcolor",
            borderImage: "none",
            borderRadius: "4px",
            cursor: "pointer",
            font: "500 12px/1 var(--font-mono)",
            background: "transparent",
            color: "var(--ink-3)",
          }}
          type={"button"}
        >
          <span>{"5m"}</span>
        </button>
        <button
          style={{
            height: "26px",
            padding: "0px 8px",
            borderWidth: "medium",
            borderStyle: "none",
            borderColor: "currentcolor",
            borderImage: "none",
            borderRadius: "4px",
            cursor: "pointer",
            font: "500 12px/1 var(--font-mono)",
            background: "transparent",
            color: "var(--ink-3)",
          }}
          type={"button"}
        >
          <span>{"15m"}</span>
        </button>
        <button
          style={{
            height: "26px",
            padding: "0px 8px",
            borderWidth: "medium",
            borderStyle: "none",
            borderColor: "currentcolor",
            borderImage: "none",
            borderRadius: "4px",
            cursor: "pointer",
            font: "500 12px/1 var(--font-mono)",
            background: "var(--raised-3)",
            color: "var(--ink-1)",
          }}
          type={"button"}
        >
          <span>{"1h"}</span>
        </button>
        <button
          style={{
            height: "26px",
            padding: "0px 8px",
            borderWidth: "medium",
            borderStyle: "none",
            borderColor: "currentcolor",
            borderImage: "none",
            borderRadius: "4px",
            cursor: "pointer",
            font: "500 12px/1 var(--font-mono)",
            background: "transparent",
            color: "var(--ink-3)",
          }}
          type={"button"}
        >
          <span>{"4h"}</span>
        </button>
        <button
          style={{
            height: "26px",
            padding: "0px 8px",
            borderWidth: "medium",
            borderStyle: "none",
            borderColor: "currentcolor",
            borderImage: "none",
            borderRadius: "4px",
            cursor: "pointer",
            font: "500 12px/1 var(--font-mono)",
            background: "transparent",
            color: "var(--ink-3)",
          }}
          type={"button"}
        >
          <span>{"1D"}</span>
        </button>
        <span style={{ flex: "1 1 0%" }} />
        <span
          style={{ font: "400 11px/1 var(--font-mono)", color: "var(--ink-3)" }}
        >
          {"MARK PRICE · PHOENIX"}
        </span>
      </div>
      <div
        style={{
          display: "flex",
          gap: "14px",
          padding: "10px 14px 0px",
          font: "400 11px/1 var(--font-mono)",
          color: "var(--ink-3)",
        }}
      >
        <span style={{ color: "var(--ink-1)" }}>
          {"SOL-PERP · "}
          <span>{"1h"}</span>
        </span>
        <span>
          {"O "}
          <span style={{ color: "var(--profit)" }}>
            <span>{"70.46"}</span>
          </span>
        </span>
        <span>
          {"H "}
          <span style={{ color: "var(--profit)" }}>
            <span>{"71.43"}</span>
          </span>
        </span>
        <span>
          {"L "}
          <span style={{ color: "var(--profit)" }}>
            <span>{"70.05"}</span>
          </span>
        </span>
        <span>
          {"C "}
          <span style={{ color: "var(--profit)" }}>
            <span>{"71.06"}</span>
          </span>
        </span>
      </div>
      <div
        style={{ position: "relative", height: "480px", margin: "6px 0px 0px" }}
      >
        <div
          style={{
            position: "absolute",
            left: "10px",
            right: "66px",
            height: "1px",
            background: "rgba(255, 255, 255, 0.05)",
            top: "8px",
          }}
        />
        <span
          style={{
            position: "absolute",
            right: "10px",
            font: "400 10px/1 var(--font-mono)",
            color: "var(--ink-3)",
            top: "3px",
          }}
        >
          <span>{"77.07"}</span>
        </span>
        <div
          style={{
            position: "absolute",
            left: "10px",
            right: "66px",
            height: "1px",
            background: "rgba(255, 255, 255, 0.05)",
            top: "80px",
          }}
        />
        <span
          style={{
            position: "absolute",
            right: "10px",
            font: "400 10px/1 var(--font-mono)",
            color: "var(--ink-3)",
            top: "75px",
          }}
        >
          <span>{"74.20"}</span>
        </span>
        <div
          style={{
            position: "absolute",
            left: "10px",
            right: "66px",
            height: "1px",
            background: "rgba(255, 255, 255, 0.05)",
            top: "152px",
          }}
        />
        <span
          style={{
            position: "absolute",
            right: "10px",
            font: "400 10px/1 var(--font-mono)",
            color: "var(--ink-3)",
            top: "147px",
          }}
        >
          <span>{"71.33"}</span>
        </span>
        <div
          style={{
            position: "absolute",
            left: "10px",
            right: "66px",
            height: "1px",
            background: "rgba(255, 255, 255, 0.05)",
            top: "224px",
          }}
        />
        <span
          style={{
            position: "absolute",
            right: "10px",
            font: "400 10px/1 var(--font-mono)",
            color: "var(--ink-3)",
            top: "219px",
          }}
        >
          <span>{"68.47"}</span>
        </span>
        <div
          style={{
            position: "absolute",
            left: "10px",
            right: "66px",
            height: "1px",
            background: "rgba(255, 255, 255, 0.05)",
            top: "296px",
          }}
        />
        <span
          style={{
            position: "absolute",
            right: "10px",
            font: "400 10px/1 var(--font-mono)",
            color: "var(--ink-3)",
            top: "291px",
          }}
        >
          <span>{"65.60"}</span>
        </span>
        <div
          style={{
            position: "absolute",
            left: "10px",
            right: "66px",
            height: "1px",
            background: "rgba(255, 255, 255, 0.05)",
            top: "368px",
          }}
        />
        <span
          style={{
            position: "absolute",
            right: "10px",
            font: "400 10px/1 var(--font-mono)",
            color: "var(--ink-3)",
            top: "363px",
          }}
        >
          <span>{"62.73"}</span>
        </span>
        <div
          style={{
            position: "absolute",
            left: "10px",
            right: "66px",
            top: "8px",
            height: "360px",
            display: "flex",
            gap: "2px",
          }}
        >
          {candles.map((bar) => (
            <div
              key={bar.slot}
              style={{ position: "relative", flex: "1 1 0%", minWidth: "0px" }}
            >
              <div
                style={{
                  position: "absolute",
                  left: "50%",
                  width: "1px",
                  marginLeft: "-0.5px",
                  background: bar.color,
                  top: bar.wickTop,
                  height: bar.wickHeight,
                }}
              />
              <div
                style={{
                  position: "absolute",
                  left: "12%",
                  right: "12%",
                  borderRadius: "1px",
                  background: bar.color,
                  top: bar.bodyTop,
                  height: bar.bodyHeight,
                }}
              />
            </div>
          ))}
        </div>
        <div
          style={{
            position: "absolute",
            left: "10px",
            right: "66px",
            top: "384px",
            height: "64px",
            display: "flex",
            gap: "2px",
            alignItems: "flex-end",
          }}
        >
          {volumes.map((bar) => (
            <div
              key={bar.slot}
              style={{
                flex: "1 1 0%",
                minWidth: "0px",
                borderRadius: "1px 1px 0px 0px",
                background: bar.color,
                height: bar.height,
              }}
            />
          ))}
        </div>
        <div
          style={{
            position: "absolute",
            left: "10px",
            right: "66px",
            height: "0px",
            borderTop: "1px dashed var(--profit)",
            top: "158.8px",
          }}
        />
        <span
          style={{
            position: "absolute",
            right: "4px",
            padding: "3px 5px",
            borderRadius: "3px",
            font: "500 10px/1 var(--font-mono)",
            color: "var(--ink-inverse)",
            background: "var(--profit)",
            top: "150.8px",
          }}
        >
          <span>{"71.06"}</span>
        </span>
        <div
          style={{
            position: "absolute",
            left: "10px",
            right: "66px",
            bottom: "6px",
            display: "flex",
            justifyContent: "space-between",
            font: "400 10px/1 var(--font-mono)",
            color: "var(--ink-3)",
          }}
        >
          <span>{"Nov 29"}</span>
          <span>{"Nov 30"}</span>
          <span>{"Dec 1"}</span>
          <span>{"Dec 2"}</span>
          <span>{"Dec 3"}</span>
        </div>
      </div>
    </section>
  );
}
