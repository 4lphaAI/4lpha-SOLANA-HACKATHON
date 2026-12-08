"use client";
// Generated from the Claude Design export "Copilot.dc.html" (2026-12-05) by dc2jsx.
// Every number here is design placeholder data; no API is wired yet.
// Hand-edited after generation: the panel artboard became a right-side drawer (app/overlay.css).
/* eslint-disable */
import { CarryHistoryValue, FundingNow } from "../CarryHistoryValue";
import React from "react";
import { DCLogic, css } from "./runtime";

export default class CopilotScreen extends DCLogic {
  constructor(props) {
    super(props);
    this.state = { pick: null };
  }
  renderVals() {
    const defs = [
      { id: 50, label: '50 USDC', desc: 'The minimum' },
      { id: 100, label: '100 USDC', desc: 'A small first try' },
      { id: 250, label: '250 USDC', desc: 'All the USDC in your wallet' },
      { id: 'other', label: 'Other', desc: 'Type an amount' }
    ];
    const pick = this.state.pick;
    const options = defs.map((d) => ({
      label: d.label, desc: d.desc, on: d.id === pick ? 'true' : 'false',
      cls: 'sol-option' + (d.id === pick ? ' sol-option--on' : ''),
      pick: () => this.setState({ pick: d.id })
    }));
    const amt = typeof pick === 'number' ? pick : null;
    const fmt = (v) => v.toLocaleString('en-US', { maximumFractionDigits: 2 });
    const draft = amt ? [
      { text: 'Swaps about ' + fmt(amt * 0.8) + ' USDC into SOL inside your Phoenix account.' },
      { text: 'Shorts the same amount of SOL.' },
      { text: 'Keeps ' + fmt(amt * 0.2) + ' USDC as a buffer.' }
    ] : [];
    return { options, hasDraft: !!amt, draft, skip: () => this.setState({ pick: null }) };
  }

  render() {
    const v = (this.renderVals ? this.renderVals() : null) || {};
    return (
<>
<style dangerouslySetInnerHTML={{ __html: "\nbody{margin:0;background:#15191d}\na:not(.fl-btn){color:#86dc57}a:not(.fl-btn):hover{color:#9ce676}\n.fl-btn{transition:background-color 140ms,box-shadow 160ms,transform 160ms,filter 140ms,color 140ms}\na.fl-btn--primary,a.fl-btn--primary:hover,a.fl-btn--primary:visited{color:var(--action-primary-fg)}\n.fl-btn--primary:hover:not(:disabled){background:#9ce676;box-shadow:0 0 0 3px rgb(134 220 87 / 0.18),0 8px 22px -8px rgb(134 220 87 / 0.65);transform:translateY(-1px)}\n.fl-btn--lg.fl-btn--block:not(.fl-btn--primary):not(.fl-btn--secondary):hover:not(:disabled){filter:brightness(1.1);box-shadow:0 8px 22px -10px rgb(0 0 0 / 0.7);transform:translateY(-1px)}\n.fl-btn:active:not(:disabled){transform:none;box-shadow:none;filter:none}\n.fl-btn--secondary:hover:not(:disabled){border-color:var(--ink-3)}\n" }} />
{" "}
{" "}
<div className="sol-drawer">
<div className="sol-drawer__panel" role="dialog" aria-label="Copilot" style={{ boxSizing: "border-box", display: "flex", flexDirection: "column", border: "1px solid var(--line-2)", borderRadius: "14px", background: "var(--raised)", boxShadow: "var(--shadow-modal)", overflow: "hidden", fontFamily: "var(--font-sans)", color: "var(--ink-1)" }}>

{" "}
<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "12px", padding: "16px 18px", borderBottom: "1px solid var(--line-1)" }}>
{" "}
<div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
{" "}
<span style={{ display: "flex", alignItems: "center", justifyContent: "center", width: "30px", height: "30px", border: "1px solid var(--brand-line)", borderRadius: "6px", background: "var(--brand-tint)", color: "var(--brand)" }}>
<svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
<path d="M12 3c.4 3.2 1.4 5.6 3 7.2 1.6 1.6 4 2.6 7.2 3-3.2.4-5.6 1.4-7.2 3-1.6 1.6-2.6 4-3 7.2-.4-3.2-1.4-5.6-3-7.2-1.6-1.6-4-2.6-7.2-3 3.2-.4 5.6-1.4 7.2-3 1.6-1.6 2.6-4 3-7.2z" fill="currentColor" />
</svg>
</span>
{" "}
<div>
{" "}
<div style={{ font: "600 15px/1.2 var(--font-sans)" }}>
{"Copilot"}
</div>
{" "}
<div style={{ marginTop: "2px", fontSize: "12px", color: "var(--ink-3)" }}>
{"Explains and drafts. You review and sign."}
</div>
{" "}
</div>
{" "}
</div>
{" "}
<a href="/agent" className="fl-iconbtn" aria-label="Close copilot">
<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
<path d="M6.5 6.5l11 11M17.5 6.5l-11 11" />
</svg>
</a>
{" "}
</div>
{" "}
<div style={{ flex: "1", minHeight: "0", overflowY: "auto", display: "flex", flexDirection: "column", gap: "14px", padding: "18px" }}>
{" "}
<div style={{ alignSelf: "flex-end", maxWidth: "80%", padding: "10px 12px", borderRadius: "10px 10px 4px 10px", background: "var(--raised-3)", fontSize: "14px", lineHeight: "1.45" }}>
{"Is SOL carry worth it right now?"}
</div>
{" "}
<div style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "12px", color: "var(--ink-3)" }}>
<span style={{ color: "var(--live)" }}>
<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
<circle cx="12" cy="12" r="8.6" />
<path d="M8.3 12.2l2.7 2.7 4.9-5.6" />
</svg>
</span>
{"Checked SOL funding and the carry backtest"}
</div>
{" "}
<div style={{ display: "flex", flexDirection: "column", gap: "10px", fontSize: "14px", lineHeight: "1.5", color: "var(--ink-1)" }}>
{" "}
<p style={{ margin: "0" }}>
{"The historical return depends on the buffer and the funding source."}
</p>
{" "}
<p style={{ margin: "0", color: "var(--ink-2)" }}>
{"Funding is a payment between traders on a perpetual: when it trades above spot, longs pay shorts every hour. Arbitrage holds spot SOL and an equal short, so price moves cancel and you keep the funding."}
</p>
{" "}
</div>
{" "}
<div style={{ display: "flex", flexDirection: "column", border: "1px solid var(--line-1)", borderRadius: "10px", background: "var(--surface-sunken)" }}>
{" "}
<div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "10px 12px", borderBottom: "1px solid var(--line-1)" }}>
<span className="fl-eyebrow">
{"SOL Standard 1x · Hyperliquid funding proxy"}
</span>
<span className="fl-tier fl-tier--registry" style={{ height: "18px" }}>
{"Backtest"}
</span>
</div>
{" "}
<div style={{ display: "grid", gridTemplateColumns: "repeat(4, minmax(0, 1fr))" }}>
{" "}
<div style={{ display: "flex", flexDirection: "column", gap: "4px", padding: "10px 12px" }}>
<span className="fl-eyebrow">
{"2023"}
</span>
<span className="fl-num fl-num--profit" style={{ fontSize: "13px" }}>
<CarryHistoryValue field="2023" />
</span>
</div>
{" "}
<div style={{ display: "flex", flexDirection: "column", gap: "4px", padding: "10px 12px" }}>
<span className="fl-eyebrow">
{"2024"}
</span>
<span className="fl-num fl-num--profit" style={{ fontSize: "13px" }}>
<CarryHistoryValue field="2024" />
</span>
</div>
{" "}
<div style={{ display: "flex", flexDirection: "column", gap: "4px", padding: "10px 12px" }}>
<span className="fl-eyebrow">
{"2025"}
</span>
<span className="fl-num fl-num--profit" style={{ fontSize: "13px" }}>
<CarryHistoryValue field="2025" />
</span>
</div>
{" "}
<div style={{ display: "flex", flexDirection: "column", gap: "4px", padding: "10px 12px" }}>
<span className="fl-eyebrow">
{"2026"}
</span>
<span className="fl-num fl-num--profit" style={{ fontSize: "13px" }}>
<CarryHistoryValue field="2026" />
</span>
</div>
{" "}
</div>
{" "}
<div style={{ display: "flex", justifyContent: "space-between", gap: "8px", padding: "10px 12px", borderTop: "1px solid var(--line-1)", fontSize: "12px", color: "var(--ink-2)" }}>
<span>
<CarryHistoryValue field="period" />
</span>
<span className="fl-num fl-num--profit">
<CarryHistoryValue field="phoenix" />
</span>
</div>
{" "}
<div style={{ display: "flex", justifyContent: "space-between", gap: "8px", padding: "10px 12px", borderTop: "1px solid var(--line-1)", fontSize: "12px", color: "var(--ink-2)" }}>
<span>
{"Funding now, can change"}
</span>
<span className="fl-num" style={{ color: "var(--ink-1)" }}>
<FundingNow />
</span>
</div>
{" "}
</div>
{" "}
<p style={{ margin: "0", fontSize: "14px", lineHeight: "1.5", color: "var(--ink-2)" }}>
{"The 2026 figure covers the available history through 3 December."}
</p>
{" "}
<div style={{ display: "flex", flexDirection: "column", gap: "10px", padding: "14px", border: "1px solid var(--line-2)", borderRadius: "10px", background: "var(--raised-2)" }}>
{" "}
<span className="fl-eyebrow">
{"Amount"}
</span>
{" "}
<span style={{ font: "500 14px/1.35 var(--font-sans)" }}>
{"How much do you want to put in?"}
</span>
{" "}
<div role="radiogroup" aria-label="Amount" style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
{" "}
{(v.options || []).map((o, __i0) => (<React.Fragment key={__i0}>
{" "}
<button type="button" role="radio" aria-checked={o.on} className={o.cls} onClick={o.pick} style={{ padding: "9px 12px" }}>
{" "}
<span className="sol-radio" aria-hidden="true" />
{" "}
<span style={{ display: "flex", flexDirection: "column", gap: "2px" }}>
<span className="fl-num" style={{ fontSize: "13px" }}>
{o.label}
</span>
<span style={{ fontSize: "12px", color: "var(--ink-3)" }}>
{o.desc}
</span>
</span>
{" "}
</button>
{" "}
</React.Fragment>))}
{" "}
</div>
{" "}
<div style={{ display: "flex", justifyContent: "flex-end" }}>
<button type="button" className="fl-btn fl-btn--ghost fl-btn--sm" onClick={v.skip}>
{"Skip"}
</button>
</div>
{" "}
</div>
{" "}
{v.hasDraft ? (<>
{" "}
<div style={{ display: "flex", flexDirection: "column", gap: "10px", padding: "14px", border: "1px solid var(--brand-line)", borderRadius: "10px", background: "var(--surface-sunken)" }}>
{" "}
<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
{" "}
<span style={{ font: "600 14px/1.3 var(--font-sans)" }}>
{"SOL Arbitrage, Standard"}
</span>
{" "}
<span className="fl-status fl-status--live">
<span className="fl-status__dot" />
{"Checked"}
</span>
{" "}
</div>
{" "}
{(v.draft || []).map((d, __i0) => (<React.Fragment key={__i0}>
{" "}
<span style={{ display: "flex", gap: "8px", fontSize: "13px", lineHeight: "1.45", color: "var(--ink-2)" }}>
<span style={{ width: "4px", height: "4px", marginTop: "8px", borderRadius: "999px", background: "var(--ink-3)", flex: "0 0 auto" }} />
{d.text}
</span>
{" "}
</React.Fragment>))}
{" "}
<span style={{ fontSize: "12px", color: "var(--ink-3)" }}>
{"Checked against 4lpha's own rules. You still review and sign in the next step."}
</span>
{" "}
<div style={{ display: "flex", gap: "8px" }}>
{" "}
<a href="/hire/fund" className="fl-btn fl-btn--primary fl-btn--sm" style={{ textDecoration: "none" }}>
{"Open in deploy"}
</a>
{" "}
<button type="button" className="fl-btn fl-btn--secondary fl-btn--sm" onClick={v.skip}>
{"Change"}
</button>
{" "}
</div>
{" "}
</div>
{" "}
</>) : null}
{" "}
</div>
{" "}
<div style={{ display: "flex", flexDirection: "column", gap: "8px", padding: "14px 18px 16px", borderTop: "1px solid var(--line-1)" }}>
{" "}
<div style={{ display: "flex", gap: "8px", alignItems: "flex-end" }}>
{" "}
<label htmlFor="ask" style={{ position: "absolute", width: "1px", height: "1px", overflow: "hidden", clip: "rect(0 0 0 0)" }}>
{"Ask Copilot"}
</label>
{" "}
<textarea id="ask" rows="2" placeholder="Ask about an agent, a market or your account" style={{ flex: "1", resize: "none", padding: "10px 12px", border: "1px solid var(--line-2)", borderRadius: "6px", background: "var(--surface-input)", color: "var(--ink-1)", font: "400 14px/1.45 var(--font-sans)" }} />
{" "}
<button type="button" className="fl-btn fl-btn--primary" aria-label="Send" style={{ width: "40px", height: "40px", padding: "0" }}>
<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
<path d="M4.5 12h15M14 6.5l5.5 5.5-5.5 5.5" />
</svg>
</button>
{" "}
</div>
{" "}
<span style={{ display: "flex", alignItems: "center", gap: "6px", fontSize: "11px", color: "var(--ink-3)" }}>
<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
<circle cx="8.4" cy="15.6" r="3.6" />
<path d="M11 13 20 4M16.4 7.6l2.4 2.4M14.4 9.6l2 2" />
</svg>
{"Never paste a seed phrase or private key. 4lpha never needs one."}
</span>
{" "}
</div>
{" "}
</div>
{" "}
</div>
</>
    );
  }
}
