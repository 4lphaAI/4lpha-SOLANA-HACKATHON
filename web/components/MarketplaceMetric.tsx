"use client";

import { useEffect, useId, useRef, useState } from "react";
import styles from "./MarketplaceMetric.module.css";

const tips = {
  "Backtest APR": "Backtest return expressed as a yearly rate.",
  "330D Return": "Total gain or loss over 330 days.",
  "Max Drawdown": "Largest drop from a previous peak, measured hourly.",
  "Sharpe Ratio": "Return earned per unit of volatility.",
  "Running": "Agents currently running this strategy on this market, across all wallets and presets.",
};
type Props = { label: keyof typeof tips; align?: "start" | "middle" | "end"; small?: boolean };

export function MarketplaceMetric({label, align = "start", small = false}: Props) {
  const id = useId();
  const ref = useRef<HTMLSpanElement>(null);
  const [open,setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const dismiss = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    const outside = (e: PointerEvent) => { if (e.target instanceof Node && !ref.current?.contains(e.target)) setOpen(false); };
    document.addEventListener("keydown",dismiss);
    document.addEventListener("pointerdown",outside);
    return () => {
      document.removeEventListener("keydown",dismiss);
      document.removeEventListener("pointerdown",outside);
    };
  },[open]);
  return <span ref={ref} className={styles.wrap} data-align={align} data-small={small || undefined}
    onPointerEnter={e => { if (e.pointerType !== "touch") setOpen(true); }}
    onPointerLeave={e => { if (e.pointerType !== "touch") setOpen(false); }}>
    <button type="button" className={"sol-dotted "+styles.trigger} aria-describedby={id}
      onFocus={()=>setOpen(true)} onBlur={()=>setOpen(false)} onClick={()=>setOpen(true)}>{label}</button>
    <span role="tooltip" id={id} hidden={!open} className={styles.tip}>{tips[label]}</span>
  </span>;
}
