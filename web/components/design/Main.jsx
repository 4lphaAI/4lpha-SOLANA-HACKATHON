"use client";
// Generated from the Claude Design export "Main.dc.html" (2026-12-05) by dc2jsx.
// The cards and Copilot share the same report lookup.
/* eslint-disable */
import { MarketplaceGrid } from "./MarketplaceGrid";
import MarketplaceMarketFilter from "../MarketplaceMarketFilter";
import { MarketplacePager } from "../MarketplacePager";
import React from "react";
import { DCLogic } from "./runtime";
import { marketplaceCardPages } from "../../lib/backtestCards";
import { readRunningCounts, runningDirectory } from "../../lib/marketplaceRunning";
import { marketplacePageSize } from "../../lib/marketplacePages";
import { PublicRunCard } from "../PublicRunCard";
import { WallpaperButton } from "../wallpaper/Wallpaper";
import { XNavLink } from "../XNavLink";
import WalletButton from "../wallet/WalletButton";
import TickerScreen from "./Ticker";

export default class MainScreen extends DCLogic {
  constructor(props) {
    super(props);
    this.state = { filter: 'all', market: '', page: 1, counts: undefined, countError: false };
  }
  componentDidMount() {
    this.syncLocation = () => {
      const p = new URLSearchParams(window.location.search);
      const family = p.get('family'), market = p.get('market');
      this.setState({ filter: ['running','carry','grid','regime','dca'].includes(family) ? family : 'all',
        market: ['SOL','BTC','ETH','HYPE'].includes(market) ? market : '',
        page: Math.max(1, Number.parseInt(p.get('page') || '1',10) || 1) });
    };
    this.syncLocation();
    window.addEventListener('popstate',this.syncLocation);
    const controller = new AbortController();
    this.countRequest = controller;
    const refresh = async () => {
      try {
        const res = await fetch('/api/agent/plane/marketplace/running', {
          cache: 'no-store', credentials: 'omit', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]),
        });
        if (!res.ok) throw Error('Counts unavailable');
        const rows = (await res.json()).data;
        const counts = readRunningCounts(rows);
        const runs = runningDirectory(rows);
        if (!controller.signal.aborted) this.setState({counts, runs, countError: false});
      } catch {
        if (!controller.signal.aborted) this.setState({counts: undefined, runs: undefined, countError: true});
      } finally {
        if (!controller.signal.aborted) this.countTimer = setTimeout(refresh,15000);
      }
    };
    refresh();
  }
  componentWillUnmount() {
    window.removeEventListener('popstate',this.syncLocation);
    this.countRequest.abort();
    clearTimeout(this.countTimer);
  }
  filterBy(filter,market) {
    const url = new URL(window.location.href);
    url.searchParams.delete('page');
    if (filter === 'all') url.searchParams.delete('family'); else url.searchParams.set('family',filter);
    if (!market) url.searchParams.delete('market'); else url.searchParams.set('market',market);
    window.history.pushState(null,'',url);
    this.setState({filter,market,page:1});
  }
  renderVals() {
    const f = this.state.filter;
    const running = f === 'running';
    const pages = running ? [] : marketplaceCardPages(f,this.state.market,this.state.counts);
    const runs = (this.state.runs ?? []).filter(r => !this.state.market || r.market === this.state.market);
    const pageCount = running ? Math.max(1,Math.ceil(runs.length / marketplacePageSize)) : pages.length;
    const page = Math.min(this.state.page,pageCount);
    const cards = running ? runs.slice((page - 1) * marketplacePageSize,page * marketplacePageSize) : pages[page-1];
    const defs = [['all', 'All'], ['running', 'Running'], ['carry', 'Arbitrage'], ['grid', 'Grid'], ['regime', 'Smart Switch'], ['dca', 'Futures DCA']];
    const chips = defs.map(([id, label]) => ({
      id, label,
      cls: 'sol-pill' + (f === id ? ' sol-pill--on' : ''), on: f === id ? 'true' : 'false',
      pick: () => this.filterBy(id,this.state.market)
    }));
    return { cards, chips, page, pages:pageCount };
  }

  render() {
    const v = (this.renderVals ? this.renderVals() : null) || {};
    return (
<>
<style dangerouslySetInnerHTML={{ __html: "\nbody{margin:0;background:#15191d}\na:not(.fl-btn){color:#86dc57}a:not(.fl-btn):hover{color:#9ce676}\n.fl-btn{transition:background-color 140ms,box-shadow 160ms,transform 160ms,filter 140ms,color 140ms}\na.fl-btn--primary,a.fl-btn--primary:hover,a.fl-btn--primary:visited{color:var(--action-primary-fg)}\n.fl-btn--primary:hover:not(:disabled){background:#9ce676;box-shadow:0 0 0 3px rgb(134 220 87 / 0.18),0 8px 22px -8px rgb(134 220 87 / 0.65);transform:translateY(-1px)}\n.fl-btn--lg.fl-btn--block:not(.fl-btn--primary):not(.fl-btn--secondary):hover:not(:disabled){filter:brightness(1.1);box-shadow:0 8px 22px -10px rgb(0 0 0 / 0.7);transform:translateY(-1px)}\n.fl-btn:active:not(:disabled){transform:none;box-shadow:none;filter:none}\n.fl-btn--secondary:hover:not(:disabled){border-color:var(--ink-3)}\n" }} />
{" "}
{" "}
<div className="wallpaper-page" style={{ minHeight: "100vh", display: "flex", flexDirection: "column", background: "var(--void)", color: "var(--ink-1)", fontFamily: "var(--font-sans)" }}>
{" "}
<header className="fl-header">
{" "}
<a href="/" aria-label="4lpha home" style={{ display: "flex", alignItems: "center", textDecoration: "none" }}>
<img src="/assets/design/logo-wordmark.png" alt="4lpha" style={{ height: "24px", width: "auto", display: "block" }} />
</a>
{" "}
<nav className="sol-hide-sm" style={{ display: "flex", alignItems: "center", gap: "2px" }}>
{" "}
<a href="/chat" className="fl-navlink" style={{ display: "flex", alignItems: "center", height: "28px", padding: "0 10px", borderRadius: "6px", font: "500 13px/1 var(--font-sans)", color: "var(--text-muted)", textDecoration: "none" }}>
{"Chat"}
</a>
{" "}
<a href="/" className="fl-navlink fl-navlink--active" style={{ display: "flex", alignItems: "center", height: "28px", padding: "0 10px", borderRadius: "6px", font: "500 13px/1 var(--font-sans)", color: "var(--brand)", textDecoration: "none" }}>
{"Marketplace"}
</a>
{" "}
<a href="/trade/sol" className="fl-navlink" style={{ display: "flex", alignItems: "center", height: "28px", padding: "0 10px", borderRadius: "6px", font: "500 13px/1 var(--font-sans)", color: "var(--text-muted)", textDecoration: "none" }}>
{"Trade"}
</a>
{" "}
<a href="/agent" className="fl-navlink" style={{ display: "flex", alignItems: "center", height: "28px", padding: "0 10px", borderRadius: "6px", font: "500 13px/1 var(--font-sans)", color: "var(--text-muted)", textDecoration: "none" }}>
{"Account"}
</a>
{" "}
<XNavLink />
<a href="https://docs.4lpha.tech/sol" target="_blank" rel="noopener noreferrer" className="fl-navlink" style={{ display: "flex", alignItems: "center", gap: "6px", height: "28px", padding: "0 10px", borderRadius: "6px", font: "500 13px/1 var(--font-sans)", color: "var(--text-muted)", textDecoration: "none" }}>
{"Docs"}
<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
<path d="M13.6 4.6h5.8v5.8M19.4 4.6 11 13" />
<path d="M18 13.6v4.4a1.5 1.5 0 0 1-1.5 1.5H6a1.5 1.5 0 0 1-1.5-1.5V7.5A1.5 1.5 0 0 1 6 6h4.4" />
</svg>
</a>
{" "}
</nav>
{" "}
<div style={{ display: "flex", alignItems: "center", gap: "8px", marginLeft: "auto" }}>
{" "}
<button type="button" className="fl-netbtn" aria-label="Network: Solana">
<img src="/assets/design/coin-sol.svg" alt="" width="16" height="16" />
<span>
{"SOLANA"}
</span>
<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
<path d="M7 10l5 5 5-5" />
</svg>
</button>
{" "}
<WallpaperButton />
<WalletButton />
{" "}
</div>
{" "}
</header>
{" "}
<main style={{ flex: "1" }}>
{" "}
<div className="marketplace-content">
{" "}
<section style={{ display: "flex", flexWrap: "wrap", alignItems: "flex-end", justifyContent: "space-between", gap: "16px" }}>
{" "}
<div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
{" "}
<h1 style={{ margin: "0", font: "600 28px/1.15 var(--font-sans)", letterSpacing: "-0.02em" }}>
{"Marketplace"}
</h1>
{" "}
<p style={{ margin: "0", fontSize: "14px", color: "var(--ink-2)" }}>
{"Agents that trade Phoenix perpetuals on Solana"}
</p>
{" "}
</div>
{" "}
</section>
{" "}
<div style={{ display: "flex", alignItems: "center", gap: "4px", flexWrap: "wrap", margin: "24px 0 20px" }}>
{" "}
{(v.chips || []).map((chip, __i0) => (<React.Fragment key={__i0}>
{" "}
<button type="button" className={chip.cls} aria-pressed={chip.on} onClick={chip.pick}>
{chip.id === 'running' && <span aria-hidden="true" className="fl-chip__dot run-dot live-dot" data-live={!!this.state.counts?.size} />}
{chip.label}
</button>
{" "}
</React.Fragment>))}
{" "}
<MarketplaceMarketFilter value={this.state.market} onChange={market => this.filterBy(this.state.filter,market)} />
{" "}
</div>
{" "}
{this.state.filter !== 'running' ? <MarketplaceGrid cards={v.cards} /> : v.cards.length
  ? <div className="marketplace-grid">{v.cards.map(run => <PublicRunCard key={run.id} id={run.id} />)}</div>
  : <p role="status">{this.state.runs ? 'No running agents in this market selection.' : this.state.countError || this.state.counts ? 'Running agents are unavailable.' : 'Loading running agents...'}</p>}
<MarketplacePager page={v.page} count={v.pages} family={this.state.filter} market={this.state.market} />
{" "}
</div>
{" "}
</main>
{" "}
<div className="sol-ticker">
<TickerScreen />
</div>
{" "}
</div>
{" "}
</>
    );
  }
}
