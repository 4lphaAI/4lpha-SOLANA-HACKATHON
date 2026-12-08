"use client";
// Trade market picker: the current market (token logo with a Phoenix badge, max leverage)
// and a searchable table of the most traded crypto perps on Phoenix. Read-only.
import { useEffect, useMemo, useRef, useState } from "react";
import type { TradeMarket } from "../../lib/market/types";
import { fmtPct, fmtPrice, subscribeTradeMarkets } from "../../lib/market/live";

function usd(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return "-";
  return "$" + Math.round(v).toLocaleString("en-US");
}

function compactUsd(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return "-";
  if (v >= 1e12) return "$" + (v / 1e12).toFixed(2) + "T";
  if (v >= 1e9) return "$" + (v / 1e9).toFixed(2) + "B";
  if (v >= 1e6) return "$" + (v / 1e6).toFixed(2) + "M";
  return "$" + Math.round(v).toLocaleString("en-US");
}

export function hrefFor(symbol: string): string {
  return "/trade/" + symbol.toLowerCase();
}

/** Token logo from Phoenix's CDN with a small Phoenix badge: this market trades on Phoenix. */
export function TokenMark({ symbol, logo, size = 28, badge = true, fallbackLogo }: { symbol: string; logo: string | null; size?: number; badge?: boolean; fallbackLogo?: string | null }) {
  const [failed, setFailed] = useState<string[]>([]);
  const src = [logo, fallbackLogo].find(url => url && !failed.includes(url));
  const b = Math.max(13, Math.round(size * 0.56));
  return (
    <span style={{ position: "relative", display: "inline-flex", flex: "0 0 auto", width: size + "px", height: size + "px" }}>
      {src ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={src} alt="" width={size} height={size} onError={() => setFailed(prev => [...prev, src])} style={{ width: size + "px", height: size + "px", borderRadius: "999px", display: "block" }} />
      ) : (
        <span style={{ display: "flex", alignItems: "center", justifyContent: "center", width: size + "px", height: size + "px", borderRadius: "999px", background: "var(--raised-3)", font: "600 " + Math.round(size * 0.34) + "px/1 var(--font-sans)", color: "var(--ink-1)" }}>
          {symbol.slice(0, 3)}
        </span>
      )}
      {badge ? (
        <span title="Trades on Phoenix" style={{ position: "absolute", right: -Math.round(b * 0.3) + "px", bottom: -Math.round(b * 0.3) + "px", display: "flex", alignItems: "center", justifyContent: "center", width: b + "px", height: b + "px", borderRadius: "999px", background: "var(--void)", border: "1px solid var(--line-2)" }}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/assets/design/phoenix.png" alt="Phoenix" style={{ width: Math.round(b * 0.7) + "px", height: Math.round(b * 0.7) + "px", display: "block" }} />
        </span>
      ) : null}
    </span>
  );
}

const localTokens: Record<string, string> = {
  SOL: '/assets/design/coin-sol.svg', ETH: '/assets/design/coin-eth.svg', BTC: '/assets/design/coin-btc.svg',
  HYPE: '/assets/design/coin-hype.svg', USDC: '/assets/usdc.svg',
};
const collateralMarkets: Record<string, string> = { WETH: 'ETH', CBBTC: 'BTC', WHYPE: 'HYPE' };
export function MarketTokenMark({ symbol, size = 22 }: { symbol: string; size?: number }) {
  const base = symbol.replace(/-PERP$/i, '').toUpperCase();
  const market = collateralMarkets[base] ?? base;
  const [markets, setMarkets] = useState<readonly TradeMarket[]>([]);
  useEffect(() => subscribeTradeMarkets(setMarkets), []);
  return <TokenMark key={market} symbol={base} size={size}
    logo={markets.find(m => m.symbol.toUpperCase() === market)?.logo ?? null} fallbackLogo={localTokens[market]} />;
}

type SortKey = "symbol" | "maxLeverage" | "price" | "change24hPct" | "volume24hUsd" | "openInterestUsd" | "marketCapUsd" | "fundingHourlyPct";

const COLUMNS: { key: SortKey; label: string; align: "left" | "right" | "center" }[] = [
  { key: "symbol", label: "Market", align: "left" },
  { key: "maxLeverage", label: "Max leverage", align: "center" },
  { key: "price", label: "Price", align: "right" },
  { key: "change24hPct", label: "24h change", align: "right" },
  { key: "volume24hUsd", label: "24h volume", align: "right" },
  { key: "openInterestUsd", label: "Open interest", align: "right" },
  { key: "marketCapUsd", label: "Market cap", align: "right" },
  { key: "fundingHourlyPct", label: "1h funding", align: "right" },
];

const GRID = "minmax(128px, 1.5fr) 64px 0.9fr 0.9fr 1fr 1fr 0.9fr 0.8fr";

export interface MarketPickerProps {
  readonly current: string;
  readonly markets: readonly TradeMarket[];
  readonly onPick: (symbol: string) => void;
}

export default function MarketPicker({ current, markets, onPick }: MarketPickerProps) {
  const [mode, setMode] = useState<"hover" | "click" | null>(null);
  const open = mode !== null;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>({ key: "volume24hUsd", dir: -1 });
  const [active, setActive] = useState(-1);
  const listRef = useRef<HTMLDivElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const cur = markets.find((m) => m.symbol === current);

  useEffect(() => {
    if (!open) return;
    if (mode === "click") searchRef.current?.focus();
    const onDown = (e: PointerEvent) => {
      if (boxRef.current && e.target instanceof Node && !boxRef.current.contains(e.target)) setMode(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (boxRef.current?.contains(document.activeElement)) triggerRef.current?.focus();
        setMode(null);
      }
    };
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open, mode]);

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = markets.filter((m) => !q || m.symbol.toLowerCase().includes(q) || m.name.toLowerCase().includes(q));
    return [...list].sort((a, b) => {
      if (sort.key === "symbol") return a.symbol.localeCompare(b.symbol) * sort.dir;
      const av = a[sort.key] ?? -Infinity, bv = b[sort.key] ?? -Infinity;
      return ((av as number) - (bv as number)) * sort.dir;
    });
  }, [markets, query, sort]);

  const pick = (symbol: string) => {
    setMode(null);
    setQuery("");
    setActive(-1);
    triggerRef.current?.focus();
    if (symbol !== current) onPick(symbol);
  };

  const chip = (lev: number, small = false) => (
    <span style={{ display: "inline-flex", alignItems: "center", height: small ? "18px" : "22px", padding: small ? "0 5px" : "0 7px", borderRadius: "5px", background: "var(--raised-3)", font: (small ? "600 11px/1 " : "600 12px/1 ") + "var(--font-sans)", color: "var(--ink-1)" }}>
      {Number.isFinite(lev) ? lev + "x" : "-"}
    </span>
  );

  return (
    <div ref={boxRef} style={{ position: "relative", flex: "0 0 auto" }}
      onPointerEnter={(e) => { if (e.pointerType === "mouse") setMode((previous) => previous ?? "hover"); }}
      onPointerLeave={(e) => { if (e.pointerType === "mouse" && mode === "hover") setMode(null); }}
      onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setMode(null); }}
    >
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={"Market: " + current + " perpetual on Phoenix. Change market"}
        ref={triggerRef}
        onClick={() => setMode(mode === "click" ? null : "click")}
        style={{ display: "flex", alignItems: "center", gap: "10px", height: "44px", padding: "0 12px 0 10px", border: "1px solid " + (open ? "var(--line-3)" : "var(--line-2)"), borderRadius: "10px", background: open ? "var(--raised-2)" : "var(--raised)", color: "var(--ink-1)", cursor: "pointer" }}
      >
        <TokenMark key={current} symbol={current} logo={cur?.logo ?? null} size={26} />
        <span style={{ font: "600 17px/1 var(--font-sans)", letterSpacing: "-0.01em" }}>{current}</span>
        {cur ? chip(cur.maxLeverage) : null}
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ color: "var(--ink-3)", transform: open ? "rotate(180deg)" : "none", transition: "transform 140ms" }}>
          <path d="M7 10l5 5 5-5" />
        </svg>
      </button>
      {open ? (
        <div style={{ position: "absolute", top: "100%", left: 0, paddingTop: "6px", zIndex: 80 }}>
        <div
          role="dialog"
          aria-label="Choose a market"
          style={{ width: "min(760px, calc(100vw - 32px))", maxHeight: "min(500px, calc(100vh - 150px))", display: "flex", flexDirection: "column", border: "1px solid var(--line-2)", borderRadius: "12px", background: "var(--raised)", boxShadow: "var(--shadow-modal)", overflow: "hidden" }}
        >
          <div style={{ padding: "10px 10px 6px" }}>
            <label style={{ display: "flex", alignItems: "center", gap: "8px", height: "32px", padding: "0 10px", border: "1px solid var(--line-2)", borderRadius: "7px", background: "var(--surface-sunken, var(--base))" }}>
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" aria-hidden="true" style={{ color: "var(--ink-3)" }}>
                <circle cx="10.8" cy="10.8" r="6.3" />
                <path d="M15.4 15.4 20.5 20.5" />
              </svg>
              <input
                ref={searchRef}
                onFocus={() => setMode("click")}
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setActive(0);
                }}
                onKeyDown={(e) => {
                  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                    e.preventDefault();
                    const n = rows.length;
                    if (!n) return;
                    const next = active < 0 ? (e.key === "ArrowDown" ? 0 : n - 1) : (active + (e.key === "ArrowDown" ? 1 : -1) + n) % n;
                    setActive(next);
                    listRef.current?.children[next + 1]?.scrollIntoView({ block: "nearest" });
                  } else if (e.key === "Enter") {
                    const m = rows[active < 0 ? 0 : active];
                    if (m) pick(m.symbol);
                  }
                }}
                placeholder="Search markets"
                aria-label="Search markets"
                style={{ flex: 1, minWidth: 0, border: "none", outline: "none", background: "transparent", color: "var(--ink-1)", font: "400 13px/1 var(--font-sans)" }}
              />
            </label>
            <div style={{ display: "flex", alignItems: "center", gap: "18px", marginTop: "8px", borderBottom: "1px solid var(--line-1)" }}>
              <span className="sol-tab sol-tab--on" style={{ height: "28px", fontSize: "12px" }}>{"Crypto"}</span>
              <span style={{ marginLeft: "auto", font: "400 11px/1 var(--font-sans)", color: "var(--ink-3)" }}>{"Top " + markets.length + " by 24h volume on Phoenix"}</span>
            </div>
          </div>
          <div role="row" style={{ display: "grid", gridTemplateColumns: GRID, gap: "6px", padding: "4px 18px 6px", font: "500 11px/1 var(--font-sans)", color: "var(--ink-3)" }}>
            {COLUMNS.map((c) => (
              <button
                key={c.key}
                type="button"
                onClick={() => setSort((s) => ({ key: c.key, dir: s.key === c.key ? (s.dir === 1 ? -1 : 1) : c.key === "symbol" ? 1 : -1 }))}
                style={{ display: "flex", alignItems: "center", justifyContent: c.align === "left" ? "flex-start" : c.align === "center" ? "center" : "flex-end", gap: "4px", padding: 0, border: "none", background: "transparent", color: sort.key === c.key ? "var(--ink-1)" : "var(--ink-3)", font: "inherit", cursor: "pointer", whiteSpace: "nowrap" }}
              >
                {sort.key === c.key ? (sort.dir === -1 ? "↓ " : "↑ ") : null}
                {c.label}
              </button>
            ))}
          </div>
          <div ref={listRef} style={{ overflowY: "auto", padding: "0 6px 6px" }}>
            {rows.length === 0 ? (
              <div style={{ padding: "28px", textAlign: "center", font: "400 13px/1.4 var(--font-sans)", color: "var(--ink-3)" }}>{"No market matches “" + query + "”."}</div>
            ) : null}
            {rows.map((m, index) => {
              const on = m.symbol === current;
              const hot = index === active;
              const up = m.change24hPct >= 0;
              return (
                <button
                  key={m.symbol}
                  type="button"
                  onClick={() => pick(m.symbol)}
                  className="sol-mkrow"
                  aria-current={on ? "true" : undefined}
                  onMouseEnter={() => setActive(index)}
                  style={{ display: "grid", gridTemplateColumns: GRID, gap: "6px", alignItems: "center", width: "100%", minHeight: "42px", padding: "5px 12px", border: on ? "1px solid rgb(134 220 87 / 0.24)" : "1px solid transparent", borderRadius: "8px", background: on ? "var(--brand-tint)" : hot ? "var(--raised-2)" : "transparent", color: "var(--ink-1)", font: "500 12px/1.2 var(--font-sans)", textAlign: "right", cursor: "pointer" }}
                >
                  <span style={{ display: "flex", alignItems: "center", gap: "10px", minWidth: 0, textAlign: "left" }}>
                    <TokenMark symbol={m.symbol} logo={m.logo} size={22} />
                    <span style={{ display: "flex", flexDirection: "column", gap: "3px", minWidth: 0 }}>
                      <span style={{ font: "600 13px/1 var(--font-sans)" }}>{m.symbol}</span>
                      <span style={{ font: "400 11px/1 var(--font-sans)", color: "var(--ink-3)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{m.name}</span>
                    </span>
                  </span>
                  <span style={{ display: "flex", justifyContent: "center" }}>{chip(m.maxLeverage, true)}</span>
                  <span>{fmtPrice(m.price)}</span>
                  <span style={{ color: up ? "var(--profit)" : "var(--loss)" }}>{fmtPct(m.change24hPct)}</span>
                  <span>{usd(m.volume24hUsd)}</span>
                  <span>{usd(m.openInterestUsd)}</span>
                  <span>{compactUsd(m.marketCapUsd)}</span>
                  <span style={{ color: m.fundingHourlyPct < 0 ? "var(--loss)" : "var(--profit)" }}>{fmtPct(m.fundingHourlyPct, 4)}</span>
                </button>
              );
            })}
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: "14px", padding: "7px 14px", borderTop: "1px solid var(--line-1)", font: "400 11px/1 var(--font-sans)", color: "var(--ink-3)" }}>
            {[["↑↓", "Navigate"], ["Enter", "Select"], ["Esc", "Close"]].map(([k, label]) => (
              <span key={k} style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                <kbd style={{ padding: "2px 5px", border: "1px solid var(--line-2)", borderRadius: "4px", background: "var(--raised-2)", font: "600 10px/1 var(--font-sans)", color: "var(--ink-2)" }}>{k}</kbd>
                {label}
              </span>
            ))}
            <span style={{ marginLeft: "auto" }}>{"Data: Phoenix"}</span>
          </div>
        </div>
        </div>
      ) : null}
    </div>
  );
}
