"use client";
// The agent screens' "Quick guide": an icon button at the end of the Ask AI / Manual tab row that opens a small popup
// with an animated example of how the agent works on SOL. Educational only: nothing here reads the account or builds
// a transaction. Each animation loads only when its popup opens.
import "./guide.css";
import dynamic from "next/dynamic";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

export type GuideStrategy = "grid" | "dca" | "arbitrage" | "switch";

const loading = () => <div className="qg-loading" aria-hidden="true" />;
const GUIDES = {
  grid: dynamic(() => import("./GridGuide"), { ssr: false, loading }),
  dca: dynamic(() => import("./DcaGuide"), { ssr: false, loading }),
  arbitrage: dynamic(() => import("./ArbitrageGuide"), { ssr: false, loading }),
  switch: dynamic(() => import("./SwitchGuide"), { ssr: false, loading }),
} as const;
const TITLES: Record<GuideStrategy, string> = {
  grid: "Grid",
  dca: "Futures DCA",
  arbitrage: "Arbitrage",
  switch: "Smart Switch",
};

/** The guide for a plane strategy id, or null when there is none (an unknown or a future strategy). */
export function guideFor(strategyId: string): GuideStrategy | null {
  return strategyId === "grid" ? "grid" : strategyId === "futures-dca" ? "dca" : strategyId === "neutral-carry" ? "arbitrage"
    : strategyId === "regime" ? "switch" : null;
}

export function QuickGuideButton({ strategy, className = "qg-trigger" }: { strategy: GuideStrategy; className?: string }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    window.addEventListener("keydown", key);
    close.current?.focus();
    const button = trigger.current;
    return () => {
      window.removeEventListener("keydown", key);
      button?.focus();
    };
  }, [open]);
  const Guide = GUIDES[strategy];
  return (
    <>
      <button ref={trigger} type="button" className={className} aria-haspopup="dialog" aria-expanded={open}
        title={"How " + TITLES[strategy] + " works"} onClick={() => setOpen(true)}>
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="9" />
          <path d="M10.2 8.6v6.8l5.6-3.4z" fill="currentColor" stroke="none" />
        </svg>
        Quick guide
      </button>
      {open && typeof document !== "undefined" ? createPortal(
        <div className="qg-scrim" onMouseDown={(e) => { if (e.target === e.currentTarget) setOpen(false); }}>
          <div className="qg-dialog" role="dialog" aria-modal="true" aria-labelledby="qg-title">
            <header className="qg-dialog__head">
              <div>
                <span className="qg-eyebrow">QUICK GUIDE</span>
                <h2 id="qg-title">How {TITLES[strategy]} works</h2>
              </div>
              <button ref={close} type="button" className="qg-dialog__close" aria-label="Close the guide" onClick={() => setOpen(false)}>
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12" /></svg>
              </button>
            </header>
            <Guide />
            <p className="qg-dialog__note">An example with SOL prices to show the mechanics, not a forecast. Fees, funding and fills differ in real markets.</p>
          </div>
        </div>,
        document.body,
      ) : null}
    </>
  );
}
