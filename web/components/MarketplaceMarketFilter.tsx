"use client";

import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { MARKETS } from "../lib/market/types";
import styles from "./MarketplaceMarketFilter.module.css";

const options = ["", ...MARKETS];

function Logo({ symbol }: { symbol: string }) {
  return symbol ? <img width="18" height="18" alt="" src={"/assets/design/coin-" + symbol.toLowerCase() + ".svg"} /> : null;
}

export default function MarketplaceMarketFilter({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const [mode, setMode] = useState<"hover" | "focus" | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const items = useRef<(HTMLButtonElement | null)[]>([]);
  const listId = useId();

  useEffect(() => {
    if (!mode) return;
    if (mode === "focus") items.current[options.indexOf(value)]?.focus();
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !box.current?.contains(event.target)) setMode(null);
    }
    function escape(event: globalThis.KeyboardEvent) {
      if (event.key !== "Escape") return;
      if (box.current?.contains(document.activeElement)) trigger.current?.focus();
      setMode(null);
    }
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [mode, value]);

  function navigate(event: KeyboardEvent, index: number) {
    let next = index;
    switch (event.key) {
      case "ArrowDown": next = (index + 1) % options.length; break;
      case "ArrowUp": next = (index + options.length - 1) % options.length; break;
      case "Home": next = 0; break;
      case "End": next = options.length - 1; break;
      default: return;
    }
    event.preventDefault();
    items.current[next]?.focus();
  }

  return <div ref={box} className={styles.filter}
    onPointerEnter={e => { if (e.pointerType === "mouse") setMode(previous => previous ?? "hover"); }}
    onPointerLeave={() => { if (mode === "hover") setMode(null); }}
    onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setMode(null); }}>
    <button type="button" ref={trigger} className={styles.trigger} aria-label={"Filter by market: " + (value || "All markets")}
      aria-haspopup="listbox" aria-expanded={!!mode} aria-controls={mode ? listId : undefined}
      onClick={() => setMode(mode === "focus" ? null : "focus")}
      onKeyDown={e => { if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); setMode("focus"); } }}>
      <Logo symbol={value} />{value || "All markets"}
      <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><path d="m6 9 6 6 6-6" /></svg>
    </button>
    {mode && <div className={styles.bridge}><div id={listId} role="listbox" aria-label="Market" className={styles.list}>
      {options.map((market, i) => <button key={market} ref={el => { items.current[i] = el; }}
        type="button" role="option" tabIndex={-1} aria-selected={value === market} onKeyDown={e => navigate(e,i)}
        onClick={() => { trigger.current?.focus(); setMode(null); if (value !== market) onChange(market); }}>
        <Logo symbol={market} />{market || "All markets"}{value === market && <span aria-hidden="true">✓</span>}
      </button>)}
    </div></div>}
  </div>;
}
