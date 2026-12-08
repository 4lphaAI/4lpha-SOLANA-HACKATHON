"use client";
// sigma.setup@1: the chat's answer to "Set up <agent> on <market>", in the marketplace Ask AI card's layout
// (components/design/DcaDetail.jsx): title and leverage, the backtest figure, Details (closed by default), and
// "Use this setup", which opens the marketplace page with that setup. Every figure comes from code (the saved
// 2026 replay); the model only picked the setup and wrote the read. Nothing is signed here.
import { useState } from "react";
import type { Candidate } from "@/lib/copilot/analyze";
import type { SetupBlockData } from "@/lib/copilot/setupChat";

const GREEN = "var(--profit)";
const RED = "var(--loss)";
const tone = (v: string | undefined) => (v && v.startsWith("-") ? RED : GREEN);

function sideOf(c: Candidate): { label: string; color: string; bg: string } | null {
  if (c.side === "long") return { label: "Long", color: GREEN, bg: "rgb(47 212 140 / 0.14)" };
  if (c.side === "short") return { label: "Short", color: RED, bg: "rgb(229 72 77 / 0.16)" };
  return null;
}

export function SetupPickCard({ data }: { data: SetupBlockData }) {
  const [shown, setShown] = useState<Candidate>(data.pick);
  const [open, setOpen] = useState(false);
  const [until] = useState(() => new Date(Date.now() + data.expiresInMs).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }));
  const isPick = shown.id === data.pick.id;
  const others = [data.pick, ...data.alternatives].filter((c) => c.id !== shown.id).slice(0, 2);
  const side = sideOf(shown);
  const b = shown.backtest;
  const right = b["Mean 30-day PnL"] ? { label: "Mean 30-day PnL", value: b["Mean 30-day PnL"] } : { label: "Max drawdown", value: b["Max drawdown"] };
  const dist = [
    ["Made money", b["Share of 30-day windows that made money"]],
    ["Median 30d", b["Median 30-day result"]],
    ["Worst 10%", b["Worst 10 % of 30-day windows"]],
  ].filter((x): x is [string, string] => typeof x[1] === "string");
  const rows = [
    ["Net over 330 days", b["Net over 330 days"]],
    ["Max drawdown", b["Max drawdown"]],
    ["Leverage", `${shown.leverage}x`],
  ].filter((x): x is [string, string] => typeof x[1] === "string");
  const useBg = side ? side.color : "var(--brand)";

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "14px", maxWidth: "460px" }}>
      <div style={{ display: "flex", flexDirection: "column", gap: "14px", padding: "16px", border: "1px solid var(--line-2)", borderRadius: "12px", background: "var(--raised)" }}>
        <span style={{ fontSize: "11px", color: "var(--ink-3)" }}>{`${data.strategyName} · ${data.market}`}</span>
        <div style={{ display: "flex", alignItems: "center", gap: "8px", marginTop: "-6px" }}>
          <span style={{ font: "700 15px/1.2 var(--font-sans)" }}>{shown.title}</span>
          <span className="sol-tag" style={{ height: "18px", padding: "0 6px", fontSize: "10px", background: side ? side.bg : "rgb(134 220 87 / 0.14)", color: side ? side.color : "#86dc57" }}>
            {(side ? side.label + " " : "") + shown.leverage + "x"}
          </span>
          <span style={{ flex: "1" }} />
          {isPick ? (
            <span className="sol-tag" style={{ height: "18px", padding: "0 6px", fontSize: "10px", background: "rgb(134 220 87 / 0.14)", color: "#86dc57" }}>
              AI pick
            </span>
          ) : null}
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
          <span style={{ font: "600 13px/1 var(--font-sans)" }}>Backtest</span>
          <div style={{ display: "flex", alignItems: "flex-end", justifyContent: "space-between", gap: "8px" }}>
            <span style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
              <span style={{ fontSize: "11px", color: "var(--ink-3)" }}>Backtest APR</span>
              <span style={{ font: "700 26px/1 var(--font-sans)", color: tone(b["Backtest APR"]) }}>{b["Backtest APR"]}</span>
            </span>
            <span style={{ display: "flex", flexDirection: "column", gap: "8px", alignItems: "flex-end" }}>
              <span style={{ fontSize: "11px", color: "var(--ink-3)" }}>{right.label}</span>
              <span style={{ font: "600 15px/1 var(--font-sans)" }}>{right.value}</span>
            </span>
          </div>
        </div>
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: 0, border: "none", background: "none", cursor: "pointer", color: "var(--ink-1)", font: "600 13px/1 var(--font-sans)" }}
        >
          Details
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ transform: open ? "rotate(180deg)" : undefined }}>
            <path d="M7 10l5 5 5-5" />
          </svg>
        </button>
        {open ? (
          <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
            {isPick ? (
              <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                <p style={{ margin: 0, fontSize: "13px", lineHeight: 1.5, color: "var(--ink-1)" }}>{data.read}</p>
                <span style={{ fontSize: "11px", color: "var(--ink-3)" }}>{`AI read, valid until ${until}.`}</span>
              </div>
            ) : null}
            {dist.length ? (
              <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: "8px", padding: "12px", borderRadius: "8px", background: "var(--raised-2)" }}>
                {dist.map(([label, value]) => (
                  <span key={label} style={{ display: "flex", flexDirection: "column", gap: "7px" }}>
                    <span style={{ fontSize: "11px", color: "var(--ink-3)" }}>{label}</span>
                    <span style={{ font: "600 14px/1 var(--font-sans)", color: label === "Made money" ? "var(--ink-1)" : tone(value) }}>{value}</span>
                  </span>
                ))}
              </div>
            ) : null}
            <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
              {rows.map(([label, value]) => (
                <div key={label} style={{ display: "flex", justifyContent: "space-between", gap: "8px", fontSize: "12px" }}>
                  <span style={{ color: "var(--ink-3)" }}>{label}</span>
                  <span style={{ fontWeight: 600 }}>{value}</span>
                </div>
              ))}
            </div>
          </div>
        ) : null}
        <a href={shown.href} className="fl-btn fl-btn--block" style={{ height: "44px", fontWeight: 600, background: useBg, color: side?.label === "Short" ? "#FFFFFF" : "var(--ink-inverse)", textDecoration: "none", display: "flex", alignItems: "center", justifyContent: "center" }}>
          Use this setup
        </a>
      </div>
      {others.length ? (
        <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
          <span style={{ fontSize: "13px", color: "var(--ink-2)" }}>Want another setup? Pick one below.</span>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "10px" }}>
            {others.map((c) => (
              <button
                key={c.id}
                type="button"
                onClick={() => {
                  setShown(c);
                  setOpen(false);
                }}
                style={{ display: "flex", flexDirection: "column", gap: "10px", padding: "14px", border: "1px solid var(--line-2)", borderRadius: "12px", background: "var(--raised)", color: "var(--ink-1)", textAlign: "left", cursor: "pointer" }}
              >
                <span style={{ font: "700 13px/1.25 var(--font-sans)" }}>{`${c.title} · ${c.leverage}x`}</span>
                <span style={{ fontSize: "12px", color: "var(--ink-3)" }}>
                  {"Backtest APR "}
                  <span style={{ color: tone(c.backtest["Backtest APR"]), fontWeight: 600 }}>{c.backtest["Backtest APR"]}</span>
                </span>
              </button>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}
