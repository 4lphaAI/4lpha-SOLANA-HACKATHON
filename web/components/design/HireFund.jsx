"use client";
// Generated from the Claude Design export "HireFund.dc.html" (2026-12-05) by dc2jsx.
// Every number here is design placeholder data; no API is wired yet.
// Hand-edited after generation: the 640px artboard frame became a full-screen scrim (app/overlay.css).
/* eslint-disable */
import React from "react";
import { DCLogic, css } from "./runtime";
import { backtestFor, readSetup } from "../../lib/backtests";
import { WalletAddress } from "../wallet/WalletButton";

export default class HireFundScreen extends DCLogic {
  constructor(props) {
    super(props);
    this.state = { market: 'SOL', amount: '100', level: 'standard' };
  }
  componentDidMount() {
    const setup = readSetup(new URLSearchParams(window.location.search));
    if (setup?.strategy === 'neutral-carry' && backtestFor(setup)) this.setState({ market: setup.market, level: setup.preset.replace(/-hype$/, '') });
  }
  renderVals() {
    const m = this.state.market;
    const hype = m === 'HYPE';
    const defs = hype
      ? [['conservative', 'Conservative', 0.35], ['standard', 'Standard', 0.25]]
      : [['conservative', 'Conservative', 0.30], ['standard', 'Standard', 0.20], ['efficient', 'Efficient', 0.12]];
    const level = defs.find((d) => d[0] === this.state.level) ? this.state.level : 'standard';
    const b = defs.find((d) => d[0] === level)[2];
    const levels = defs.map(([id, label, x]) => ({
      label, buffer: Math.round(x * 100) + '%', covers: '+' + Math.round(x / (1 - x) * 100) + '%',
      on: id === level ? 'true' : 'false', cls: 'sol-option' + (id === level ? ' sol-option--on' : ''),
      pick: () => this.setState({ level: id })
    }));
    const amt = parseFloat(this.state.amount);
    const ok = isFinite(amt) && amt >= 50 && amt <= 250;
    const coll = { SOL: 'SOL', BTC: 'cbBTC', ETH: 'wETH', HYPE: 'wHYPE' }[m];
    const fmt = (v) => v.toLocaleString('en-US', { maximumFractionDigits: 2 });
    let hint = 'In your wallet: 250.00 USDC. Min 50, max 2,000.';
    if (!isFinite(amt)) hint = 'Type an amount in USDC.';
    else if (amt < 50) hint = 'The minimum is 50 USDC.';
    else if (amt > 250) hint = 'You have 250.00 USDC in this wallet.';
    const summary = ok ? [
      { text: 'Swaps about ' + fmt(amt * (1 - b)) + ' USDC into ' + coll + ' inside your Phoenix account.' },
      { text: 'Shorts the same amount of ' + m + ' on the perpetual.' },
      { text: 'Keeps ' + fmt(amt * b) + ' USDC as a buffer.' }
    ] : [{ text: 'Enter a valid amount to see what the agent will do.' }];
    return {
      markets: ['SOL', 'BTC', 'ETH', 'HYPE'].map((id) => ({ id, on: id === m ? 'true' : 'false', cls: 'fl-seg__opt' + (id === m ? ' fl-seg__opt--active' : ''), pick: () => this.setState({ market: id }) })),
      levels, summary, hint,
      amount: this.state.amount,
      amountCls: 'fl-input fl-input--mono fl-input--with-suffix' + (ok ? '' : ' fl-input--invalid'),
      hintCls: 'fl-field__hint' + (ok ? '' : ' fl-field__hint--error'),
      setAmount: (e) => this.setState({ amount: e.target.value }),
      set50: () => this.setState({ amount: '50' }),
      set100: () => this.setState({ amount: '100' }),
      setMax: () => this.setState({ amount: '250' })
    };
  }

  render() {
    const v = (this.renderVals ? this.renderVals() : null) || {};
    return (
<>
<style dangerouslySetInnerHTML={{ __html: "\nbody{margin:0;background:#15191d}\na:not(.fl-btn){color:#86dc57}a:not(.fl-btn):hover{color:#9ce676}\n.fl-btn{transition:background-color 140ms,box-shadow 160ms,transform 160ms,filter 140ms,color 140ms}\na.fl-btn--primary,a.fl-btn--primary:hover,a.fl-btn--primary:visited{color:var(--action-primary-fg)}\n.fl-btn--primary:hover:not(:disabled){background:#9ce676;box-shadow:0 0 0 3px rgb(134 220 87 / 0.18),0 8px 22px -8px rgb(134 220 87 / 0.65);transform:translateY(-1px)}\n.fl-btn--lg.fl-btn--block:not(.fl-btn--primary):not(.fl-btn--secondary):hover:not(:disabled){filter:brightness(1.1);box-shadow:0 8px 22px -10px rgb(0 0 0 / 0.7);transform:translateY(-1px)}\n.fl-btn:active:not(:disabled){transform:none;box-shadow:none;filter:none}\n.fl-btn--secondary:hover:not(:disabled){border-color:var(--ink-3)}\n" }} />
{" "}
{" "}
<div className="fl-scrim sol-overlay" style={{ fontFamily: "var(--font-sans)", color: "var(--ink-1)" }}>
{" "}
<div className="fl-modal" role="dialog" aria-labelledby="hire-title">
{" "}
<div className="fl-modal__head">
{" "}
<div style={{ display: "flex", alignItems: "center", gap: "12px", minWidth: "0" }}>
{" "}
<span className="fl-card__glyph" style={{ width: "32px", height: "32px", color: "var(--ink-1)", border: "none", background: "transparent" }}>
<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
<path d="M12 8.4c-1.9 2.2-3.1 3.7-3.1 5.1a3.1 3.1 0 0 0 6.2 0c0-1.4-1.2-2.9-3.1-5.1z" />
<path d="M5.76 8.4A7.2 7.2 0 0 1 19.2 12" />
<path d="M7.84 7.2 5.76 8.4 5.76 6" />
<path d="M4.8 12a7.2 7.2 0 0 0 13.44 3.6" />
<path d="M16.16 16.8 18.24 15.6 18.24 18" />
</svg>
</span>
{" "}
<div>
{" "}
<div id="hire-title" className="fl-modal__title">
{"Hire Arbitrage"}
</div>
{" "}
<div style={{ marginTop: "2px", fontSize: "12px", color: "var(--ink-3)" }}>
{"Phoenix perpetuals, from your own account"}
</div>
{" "}
</div>
{" "}
</div>
{" "}
<a href="/" className="fl-iconbtn" aria-label="Close">
<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
<path d="M6.5 6.5l11 11M17.5 6.5l-11 11" />
</svg>
</a>
{" "}
</div>
{" "}
<div className="fl-modal__body">
{" "}
<div className="fl-steps" aria-label="Step 1 of 3">
{" "}
<div className="fl-steps__item">
<span className="fl-steps__dot fl-steps__dot--active">
{"1"}
</span>
<span className="fl-steps__label fl-steps__label--active">
{"Fund"}
</span>
</div>
{" "}
<span className="fl-steps__bar" />
{" "}
<div className="fl-steps__item">
<span className="fl-steps__dot">
{"2"}
</span>
<span className="fl-steps__label">
{"Permissions"}
</span>
</div>
{" "}
<span className="fl-steps__bar" />
{" "}
<div className="fl-steps__item">
<span className="fl-steps__dot">
{"3"}
</span>
<span className="fl-steps__label">
{"Confirm"}
</span>
</div>
{" "}
</div>
{" "}
<div style={{ display: "flex", alignItems: "center", gap: "12px", padding: "12px 14px", border: "1px solid var(--line-1)", borderRadius: "6px", background: "var(--surface-sunken)" }}>
{" "}
<span style={{ display: "flex", alignItems: "center", justifyContent: "center", width: "32px", height: "32px", border: "1px solid var(--line-2)", borderRadius: "6px", color: "var(--ink-2)" }}>
<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
<rect x="3" y="5.6" width="18" height="12.8" rx="2.4" />
<path d="M3 10.1h18" />
<circle cx="16.6" cy="14.6" r="1.3" fill="currentColor" stroke="none" />
</svg>
</span>
{" "}
<div style={{ display: "flex", flexDirection: "column", gap: "3px", flex: "1", minWidth: "0" }}>
{" "}
<span style={{ display: "flex", alignItems: "center", gap: "8px" }}>
<span style={{ font: "500 14px/1.2 var(--font-sans)" }}>
{"Your wallet"}
</span>
<span className="fl-num" style={{ fontSize: "12px", color: "var(--ink-2)" }}>
<WalletAddress />
</span>
</span>
{" "}
<span style={{ fontSize: "12px", color: "var(--ink-3)" }}>
{"Signed in with a message. It moved nothing."}
</span>
{" "}
</div>
{" "}
<span className="fl-status fl-status--live">
<span className="fl-status__dot" />
{"Signed in"}
</span>
{" "}
</div>
{" "}
<div className="fl-field">
{" "}
<span className="fl-field__label">
{"Market"}
</span>
{" "}
<div className="fl-seg" role="radiogroup" aria-label="Market" style={{ alignSelf: "flex-start" }}>
{" "}
{(v.markets || []).map((m, __i0) => (<React.Fragment key={__i0}>
{" "}
<button type="button" role="radio" aria-checked={m.on} className={m.cls} onClick={m.pick} style={{ fontFamily: "var(--font-mono)" }}>
{m.id}
</button>
{" "}
</React.Fragment>))}
{" "}
</div>
{" "}
</div>
{" "}
<div className="fl-field">
{" "}
<label className="fl-field__label" htmlFor="amt">
{"Amount"}
</label>
{" "}
<div className="fl-input-wrap">
{" "}
<input id="amt" className={v.amountCls} inputMode="decimal" value={v.amount} onChange={v.setAmount} />
{" "}
<span className="fl-input__affix fl-input__affix--suffix">
{"USDC"}
</span>
{" "}
</div>
{" "}
<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
{" "}
<span className={v.hintCls}>
{v.hint}
</span>
{" "}
<div style={{ display: "flex", gap: "6px" }}>
{" "}
<button type="button" className="fl-btn fl-btn--secondary fl-btn--sm" onClick={v.set50} style={{ fontFamily: "var(--font-mono)" }}>
{"50"}
</button>
{" "}
<button type="button" className="fl-btn fl-btn--secondary fl-btn--sm" onClick={v.set100} style={{ fontFamily: "var(--font-mono)" }}>
{"100"}
</button>
{" "}
<button type="button" className="fl-btn fl-btn--secondary fl-btn--sm" onClick={v.setMax}>
{"Max"}
</button>
{" "}
</div>
{" "}
</div>
{" "}
</div>
{" "}
<div className="fl-field">
{" "}
<span className="fl-field__label">
{"Safety level"}
</span>
{" "}
<div role="radiogroup" aria-label="Safety level" style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
{" "}
{(v.levels || []).map((l, __i0) => (<React.Fragment key={__i0}>
{" "}
<button type="button" role="radio" aria-checked={l.on} className={l.cls} onClick={l.pick} style={{ padding: "10px 14px" }}>
{" "}
<span className="sol-radio" aria-hidden="true" />
{" "}
<span style={{ display: "flex", flex: "1", alignItems: "baseline", justifyContent: "space-between", gap: "8px" }}>
{" "}
<span style={{ font: "500 13px/1.3 var(--font-sans)" }}>
{l.label}{" "}
<span className="fl-num" style={{ color: "var(--ink-3)" }}>
{l.buffer}
</span>
</span>
{" "}
<span style={{ fontSize: "12px", color: "var(--ink-3)" }}>
{"covers a "}
<span className="fl-num" style={{ color: "var(--ink-1)" }}>
{l.covers}
</span>
{" rise"}
</span>
{" "}
</span>
{" "}
</button>
{" "}
</React.Fragment>))}
{" "}
</div>
{" "}
</div>
{" "}
<div style={{ display: "flex", flexDirection: "column", gap: "6px", padding: "12px 14px", border: "1px solid var(--line-1)", borderRadius: "6px" }}>
{" "}
<span className="fl-eyebrow">
{"What the agent will do"}
</span>
{" "}
{(v.summary || []).map((s, __i0) => (<React.Fragment key={__i0}>
{" "}
<span style={{ display: "flex", gap: "8px", fontSize: "13px", lineHeight: "1.45", color: "var(--ink-2)" }}>
<span style={{ width: "4px", height: "4px", marginTop: "8px", borderRadius: "999px", background: "var(--ink-3)", flex: "0 0 auto" }} />
{s.text}
</span>
{" "}
</React.Fragment>))}
{" "}
</div>
{" "}
<span style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "12px", color: "var(--ink-3)" }}>
<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
<circle cx="12" cy="12" r="8.6" />
<path d="M12 11.2v5.4" />
<circle cx="12" cy="8.2" r="1.1" fill="currentColor" stroke="none" />
</svg>
{"The start needs "}
<span className="fl-num" style={{ color: "var(--ink-1)" }}>
{"0.02 SOL"}
</span>
{" for fees and rent. You have "}
<span className="fl-num" style={{ color: "var(--ink-1)" }}>
{"0.045 SOL"}
</span>
{"."}
</span>
{" "}
</div>
{" "}
<div className="fl-modal__foot">
{" "}
<a href="/" className="fl-btn fl-btn--ghost fl-btn--lg" style={{ textDecoration: "none" }}>
{"Cancel"}
</a>
{" "}
<a href="/hire/permissions" className="fl-btn fl-btn--primary fl-btn--lg" style={{ flex: "1", textDecoration: "none" }}>
{"Continue"}
</a>
{" "}
</div>
{" "}
</div>
{" "}
</div>
{" "}
</>
    );
  }
}
