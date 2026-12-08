"use client";
// /demo: a link for judges and visitors. One click starts a demo session (1,000 virtual USDC in the Phoenix account, live prices). The page
// never starts it by itself, so a link from another site cannot switch a browser into Demo Mode.
import { useEffect } from "react";
import { useDemo } from "../../lib/demo/client";

export default function DemoStart() {
  const { status, start, busy, error } = useDemo();
  useEffect(() => {
    if (status === "on") location.replace("/");
  }, [status]);
  return (
    <main style={{ minHeight: "60vh", display: "grid", placeItems: "center", fontFamily: "var(--font-sans)", color: "var(--ink-1)" }}>
      <div style={{ maxWidth: 440, textAlign: "center", display: "grid", gap: 12, justifyItems: "center" }}>
        <strong style={{ fontSize: 18 }}>{"Try the 4lpha demo"}</strong>
        <span style={{ fontSize: 13, lineHeight: 1.5, color: "var(--ink-2)" }}>
          {"1,000 virtual USDC already in your demo Phoenix account, on live Phoenix prices. Deposit adds more when it runs out. Every screen works as it does with a real wallet. Nothing is signed or sent, and results are not real."}
        </span>
        <button type="button" className="fl-btn fl-btn--primary" disabled={busy || status === "loading"} onClick={() => void start("/")}>
          {"Start the demo"}
        </button>
        {error ? <span role="alert" style={{ fontSize: 13, color: "var(--loss)" }}>{error}</span> : null}
      </div>
    </main>
  );
}
