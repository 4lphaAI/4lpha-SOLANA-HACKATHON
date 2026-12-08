"use client";
// Footer ticker, rewritten by hand from the Claude Design export "Ticker.dc.html" (2026-12-05).
// Live Phoenix stats for the four agent markets (shared stream), token logos from Phoenix's CDN,
// and status dots for the Phoenix feed, Helius RPC and the CoinGecko API.
/* eslint-disable react/no-did-mount-set-state -- the setState calls run later, in subscription callbacks */
import React from "react";
import { TokenMark } from "../market/MarketPicker";
import { subscribeTickers, subscribeTradeMarkets, fmtPrice } from "../../lib/market/live";
import { MARKETS } from "../../lib/market/types";

const LOCAL_LOGO = { SOL: "/assets/design/coin-sol.svg", BTC: "/assets/design/coin-btc.svg", ETH: "/assets/design/coin-eth.svg", HYPE: "/assets/design/coin-hype.svg" };
const FRESH_MS = 30000;

function Dot({ on, label, logo, title }) {
  return (
    <span title={title} style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "11px", color: "var(--ink-2)" }}>
      <img src={logo} alt="" width={14} height={14} style={{ objectFit: "contain" }} />
      {label}
      <span aria-hidden="true" className="live-dot" data-live={on === true} style={{ width: "6px", height: "6px", borderRadius: "999px", background: on ? "var(--live)" : on === false ? "var(--warning, #f5a524)" : "var(--ink-4)" }} />
    </span>
  );
}

export default class TickerScreen extends React.Component {
  constructor(props) {
    super(props);
    this.state = { tickers: [], markets: [], rpc: null, now: Date.now() };
  }
  componentDidMount() {
    this.unT = subscribeTickers((tickers) => this.setState({ tickers, now: Date.now() }));
    this.unM = subscribeTradeMarkets((markets) => this.setState({ markets }));
    this.checkRpc();
    this.geckoRequest = new AbortController();
    this.checkCoinGecko();
    this.geckoTimer = setInterval(() => this.checkCoinGecko(), 60000);
    this.rpcTimer = setInterval(() => this.checkRpc(), 30000);
    this.clock = setInterval(() => this.setState({ now: Date.now() }), 5000);
  }
  componentWillUnmount() {
    if (this.unT) this.unT();
    if (this.unM) this.unM();
    clearInterval(this.rpcTimer);
    clearInterval(this.geckoTimer);
    this.geckoRequest.abort();
    clearInterval(this.clock);
  }
  async checkCoinGecko() {
    const signal = this.geckoRequest.signal;
    try {
      const res = await fetch('/api/market/coingecko/health', { cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]) });
      if (!res.ok) throw Error('Health check unavailable');
      const {data} = await res.json();
      if (!signal.aborted) this.setState({ gecko: data });
    } catch {
      if (!signal.aborted) this.setState({ gecko: { configured: true, ok: false } });
    }
  }
  async checkRpc() {
    try {
      const res = await fetch("/api/rpc/health", { cache: "no-store" });
      const body = await res.json();
      this.setState({ rpc: body.data || { configured: false, ok: false } });
    } catch {
      this.setState({ rpc: { configured: true, ok: false } });
    }
  }
  render() {
    const { tickers, markets, rpc, now } = this.state;
    const seenAt = Math.max(0, ...tickers.map(t => t.timestampMs));
    const logo = (sym) => (markets.find((m) => m.symbol === sym) || {}).logo || LOCAL_LOGO[sym] || null;
    const phoenixOn = seenAt ? now - seenAt < FRESH_MS : null;
    const rpcOn = rpc ? (rpc.configured ? rpc.ok : null) : null;
    const gecko = this.state.gecko;
    const geckoOn = gecko?.configured ? gecko.ok === true && now - gecko.checkedAt < 360000 : null;
    const geckoTitle = !gecko ? "Checking CoinGecko API" : !gecko.configured ? "CoinGecko API is not configured" :
      geckoOn ? "CoinGecko API responded at " + new Date(gecko.checkedAt).toLocaleTimeString() : "CoinGecko API health check unavailable";
    const rpcTitle = !rpc ? "Checking the Solana RPC" : !rpc.configured ? "Add WEB_SOLANA_RPC_URL to the root .env" : rpc.ok ? "Helius RPC is healthy" : "Helius RPC is not answering";
    return (
      <footer aria-label="Market prices" style={{ display: "flex", alignItems: "center", gap: "22px", height: "34px", padding: "0 20px", borderTop: "1px solid var(--line-1)", background: "rgb(21 25 29 / 0.94)", backdropFilter: "saturate(1.1) blur(12px)", color: "var(--ink-1)", overflowX: "auto", whiteSpace: "nowrap" }}>
        <span style={{ display: "inline-flex", alignItems: "center", gap: "14px", flexShrink: 0 }}>
          <Dot logo="/assets/design/phoenix.png" on={phoenixOn} label="Phoenix" title={phoenixOn ? "Live Phoenix data" : "Waiting for Phoenix data"} />
          <Dot logo="/assets/helius.png" on={rpcOn} label="Helius RPC" title={rpcTitle} />
          <Dot logo="/assets/coingecko.svg" on={geckoOn} label="CoinGecko" title={geckoTitle} />
        </span>
        <span aria-hidden="true" style={{ color: "var(--ink-3)" }}>|</span>
        {MARKETS.map((symbol) => {
          const t = tickers.find(ticker => ticker.symbol === symbol);
          const up = t && t.change24hPct >= 0;
          return (
            <a key={symbol} href={"/trade/" + symbol.toLowerCase()} onClick={(event) => {
              if (!this.props.onPickMarket || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
              event.preventDefault();
              this.props.onPickMarket(symbol);
            }} style={{ display: "inline-flex", alignItems: "center", gap: "7px", fontSize: "12px", color: "var(--ink-1)", textDecoration: "none" }}>
              <TokenMark symbol={symbol} logo={logo(symbol)} fallbackLogo={LOCAL_LOGO[symbol]} size={18} />
              <span style={{ fontWeight: 600 }}>{symbol}</span>
              <span>{t ? fmtPrice(t.markPrice) : "--"}</span>
              {t && <span style={{ display: "inline-flex", alignItems: "center", gap: "2px", color: up ? "var(--profit)" : "var(--loss)" }}>
                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d={up ? "M7 14l5-5 5 5" : "M7 10l5 5 5-5"} />
                </svg>
                {(up ? "+" : "") + t.change24hPct.toFixed(2) + "%"}
              </span>}
            </a>
          );
        })}
      </footer>
    );
  }
}
