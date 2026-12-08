"use client";
// Generated from the Claude Design export "HireConfirm.dc.html" (2026-12-05) by dc2jsx.
// Every number here is design placeholder data; no API is wired yet.
// Hand-edited after generation: the 640px artboard frame became a full-screen scrim (app/overlay.css).
/* eslint-disable */
import React from "react";
import { DCLogic, css } from "./runtime";

export default class HireConfirmScreen extends DCLogic {
  constructor(props) {
    super(props);
    this.state = { phase: null, sent: false };
  }
  componentWillUnmount() { clearTimeout(this.t1); clearTimeout(this.t2); }
  renderVals() {
    const phase = this.state.phase || this.props.state || 'checked';
    return {
      notLanded: phase !== 'landed',
      isLanded: phase === 'landed',
      isWaiting: phase === 'waiting',
      isMismatch: phase === 'mismatch',
      showChecks: phase === 'checked' || phase === 'waiting',
      canSign: phase === 'checked',
      waitTitle: this.state.sent ? 'Sent. Checking the chain.' : 'Approve the transaction in your wallet',
      waitBody: this.state.sent ? 'We never resend while the outcome is unknown.' : 'Your wallet shows the same deposit and trading-rights change.',
      checks: [
        { text: 'Calls only Phoenix, its deposit proxy and standard Solana programs.' },
        { text: 'Your wallet sends exactly 100.00 USDC, into your own Phoenix account.' },
        { text: 'Trading rights go to agent key 4dfE…9pQ2. Withdrawal rights stay with you.' },
        { text: 'Your wallet is the only signer and pays the network fee.' }
      ],
      approve: () => {
        this.setState({ phase: 'waiting', sent: false });
        this.t1 = setTimeout(() => this.setState({ sent: true }), 1400);
        this.t2 = setTimeout(() => this.setState({ phase: 'landed' }), 3000);
      }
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
<div className="fl-modal" role="dialog" aria-labelledby="conf-title">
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
<div id="conf-title" className="fl-modal__title">
{"Hire Arbitrage"}
</div>
{" "}
<div style={{ marginTop: "2px", fontSize: "12px", color: "var(--ink-3)" }}>
<span className="fl-num">
{"SOL"}
</span>
{" · "}
<span className="fl-num">
{"100 USDC"}
</span>
{" · Standard"}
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
{v.notLanded ? (<>
{" "}
<div className="fl-modal__body">
{" "}
<div className="fl-steps" aria-label="Step 3 of 3">
{" "}
<div className="fl-steps__item">
<span className="fl-steps__dot fl-steps__dot--done">
<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
<path d="M6.5 12.5l3.5 3.5 7.5-8" />
</svg>
</span>
<span className="fl-steps__label">
{"Fund"}
</span>
</div>
{" "}
<span className="fl-steps__bar" />
{" "}
<div className="fl-steps__item">
<span className="fl-steps__dot fl-steps__dot--done">
<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
<path d="M6.5 12.5l3.5 3.5 7.5-8" />
</svg>
</span>
<span className="fl-steps__label">
{"Permissions"}
</span>
</div>
{" "}
<span className="fl-steps__bar" />
{" "}
<div className="fl-steps__item">
<span className="fl-steps__dot fl-steps__dot--active">
{"3"}
</span>
<span className="fl-steps__label fl-steps__label--active">
{"Confirm"}
</span>
</div>
{" "}
</div>
{" "}
{v.isMismatch ? (<>
{" "}
<div style={{ display: "flex", flexDirection: "column", gap: "10px", padding: "16px", border: "1px solid rgb(229 72 77 / 0.32)", borderRadius: "10px", background: "var(--danger-tint)" }}>
{" "}
<span style={{ display: "flex", alignItems: "center", gap: "10px", color: "var(--danger)" }}>
<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
<path d="M12 4.2 21 19.3H3z" />
<path d="M12 9.6v4.2" />
<circle cx="12" cy="16.7" r="1.1" fill="currentColor" stroke="none" />
</svg>
<span style={{ font: "600 14px/1.3 var(--font-sans)", color: "var(--ink-1)" }}>
{"This transaction does not match what you approved. Nothing was signed."}
</span>
</span>
{" "}
<span style={{ fontSize: "13px", lineHeight: "1.45", color: "var(--ink-2)" }}>
{"It would send USDC to an account that is neither yours nor Phoenix's. We logged a report. Close this and start again, or ask Copilot what happened."}
</span>
{" "}
</div>
{" "}
</>) : null}
{" "}
{v.showChecks ? (<>
{" "}
<div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
{" "}
<span style={{ font: "600 16px/1.35 var(--font-sans)", letterSpacing: "-0.02em" }}>
{"Checked before you sign"}
</span>
{" "}
<span style={{ fontSize: "13px", color: "var(--ink-2)" }}>
{"We simulated the transaction on our own read-only connection."}
</span>
{" "}
</div>
{" "}
<div style={{ display: "flex", flexDirection: "column", border: "1px solid var(--line-1)", borderRadius: "10px", overflow: "hidden" }}>
{" "}
{(v.checks || []).map((c, __i0) => (<React.Fragment key={__i0}>
{" "}
<div style={{ display: "flex", alignItems: "flex-start", gap: "10px", padding: "12px 14px", borderTop: "1px solid var(--line-1)" }}>
{" "}
<span style={{ color: "var(--live)", marginTop: "1px" }}>
<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
<circle cx="12" cy="12" r="8.6" />
<path d="M8.3 12.2l2.7 2.7 4.9-5.6" />
</svg>
</span>
{" "}
<span style={{ fontSize: "13px", lineHeight: "1.45" }}>
{c.text}
</span>
{" "}
</div>
{" "}
</React.Fragment>))}
{" "}
</div>
{" "}
<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "12px", fontSize: "12px", color: "var(--ink-3)" }}>
{" "}
<span style={{ display: "flex", alignItems: "center", gap: "6px" }}>
<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
<circle cx="12" cy="12" r="8.6" />
<path d="M12 7.4V12l3.3 2" />
</svg>
{"Expires in "}
<span className="fl-num" style={{ color: "var(--ink-1)" }}>
{"4:12"}
</span>
</span>
{" "}
<span>
{"1 transaction · fee about "}
<span className="fl-num" style={{ color: "var(--ink-1)" }}>
{"0.000015 SOL"}
</span>
</span>
{" "}
</div>
{" "}
</>) : null}
{" "}
{v.isWaiting ? (<>
{" "}
<div style={{ display: "flex", alignItems: "center", gap: "12px", padding: "14px", border: "1px solid var(--line-2)", borderRadius: "10px", background: "var(--surface-sunken)" }}>
{" "}
<span className="fl-status fl-status--warning">
<span className="fl-status__dot" />
</span>
{" "}
<div style={{ display: "flex", flexDirection: "column", gap: "3px" }}>
{" "}
<span style={{ font: "500 14px/1.3 var(--font-sans)" }}>
{v.waitTitle}
</span>
{" "}
<span style={{ fontSize: "12px", color: "var(--ink-3)" }}>
{v.waitBody}
</span>
{" "}
</div>
{" "}
</div>
{" "}
</>) : null}
{" "}
</div>
{" "}
<div className="fl-modal__foot">
{" "}
<a href="/hire/permissions" className="fl-btn fl-btn--ghost fl-btn--lg" style={{ textDecoration: "none" }}>
{"Back"}
</a>
{" "}
{v.canSign ? (<>
{" "}
<button type="button" className="fl-btn fl-btn--primary fl-btn--lg" style={{ flex: "1" }} onClick={v.approve}>
{"Approve in your wallet"}
</button>
{" "}
</>) : null}
{" "}
{v.isWaiting ? (<>
{" "}
<button type="button" className="fl-btn fl-btn--primary fl-btn--lg" style={{ flex: "1" }} disabled>
{"Waiting for the chain"}
</button>
{" "}
</>) : null}
{" "}
{v.isMismatch ? (<>
{" "}
<a href="/copilot" className="fl-btn fl-btn--secondary fl-btn--lg" style={{ flex: "1", textDecoration: "none" }}>
{"Ask Copilot"}
</a>
{" "}
</>) : null}
{" "}
</div>
{" "}
</>) : null}
{" "}
{v.isLanded ? (<>
{" "}
<div className="fl-modal__body" style={{ alignItems: "center", textAlign: "center", paddingTop: "12px", gap: "14px" }}>
{" "}
<span style={{ display: "flex", alignItems: "center", justifyContent: "center", width: "48px", height: "48px", borderRadius: "10px", background: "var(--live-tint)", color: "var(--live)" }}>
<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
<circle cx="12" cy="12" r="8.6" />
<path d="M8.3 12.2l2.7 2.7 4.9-5.6" />
</svg>
</span>
{" "}
<span style={{ font: "600 18px/1.3 var(--font-sans)", letterSpacing: "-0.02em" }}>
{"Your agent is running"}
</span>
{" "}
<span style={{ maxWidth: "38ch", fontSize: "14px", lineHeight: "1.5", color: "var(--ink-2)" }}>
{"It opens its first position when SOL funding passes its entry rule. You can revoke it at any time."}
</span>
{" "}
<div style={{ width: "100%", display: "flex", flexDirection: "column", border: "1px solid var(--line-1)", borderRadius: "10px", textAlign: "left" }}>
{" "}
<div style={{ display: "flex", justifyContent: "space-between", gap: "12px", padding: "12px 14px", fontSize: "13px" }}>
<span style={{ color: "var(--ink-2)" }}>
{"Deposited"}
</span>
<span className="fl-num">
{"100.00 USDC"}
</span>
</div>
{" "}
<div style={{ display: "flex", justifyContent: "space-between", gap: "12px", padding: "12px 14px", borderTop: "1px solid var(--line-1)", fontSize: "13px" }}>
<span style={{ color: "var(--ink-2)" }}>
{"Agent key"}
</span>
<span className="fl-num">
{"4dfE…9pQ2"}
</span>
</div>
{" "}
<div style={{ display: "flex", justifyContent: "space-between", gap: "12px", padding: "12px 14px", borderTop: "1px solid var(--line-1)", fontSize: "13px" }}>
<span style={{ color: "var(--ink-2)" }}>
{"Transaction"}
</span>
<a href="https://solscan.io" className="fl-activity__link fl-num" style={{ fontSize: "13px" }}>
{"5Qm4…x9Lt"}
<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
<path d="M13.6 4.6h5.8v5.8M19.4 4.6 11 13" />
<path d="M18 13.6v4.4a1.5 1.5 0 0 1-1.5 1.5H6a1.5 1.5 0 0 1-1.5-1.5V7.5A1.5 1.5 0 0 1 6 6h4.4" />
</svg>
</a>
</div>
{" "}
</div>
{" "}
</div>
{" "}
<div className="fl-modal__foot">
{" "}
<a href="/agent" className="fl-btn fl-btn--primary fl-btn--lg fl-btn--block" style={{ textDecoration: "none" }}>
{"Go to Account"}
</a>
{" "}
</div>
{" "}
</>) : null}
{" "}
</div>
{" "}
</div>
{" "}
</>
    );
  }
}
