"use client";
// Generated from the Claude Design export "StopWithdraw.dc.html" (2026-12-05) by dc2jsx.
// Every number here is design placeholder data; no API is wired yet.
// Hand-edited after generation: the 640px artboard frame became a full-screen scrim (app/overlay.css).
/* eslint-disable */
import React from "react";
import { DCLogic, css } from "./runtime";
import { WalletAddress } from "../wallet/WalletButton";

export default class StopWithdrawScreen extends DCLogic {
  constructor(props) {
    super(props);
    this.state = { phase: null, tick: 0, revoke: true };
  }
  componentDidMount() {
    this.timer = setInterval(() => {
      const phase = this.state.phase || this.props.state || 'stopping';
      if (phase !== 'stopping') return;
      if (this.state.tick >= 3) { this.setState({ phase: 'ready' }); return; }
      this.setState({ tick: this.state.tick + 1 });
    }, 1300);
  }
  componentWillUnmount() { clearInterval(this.timer); clearTimeout(this.t); }
  renderVals() {
    const phase = this.state.phase || this.props.state || 'stopping';
    const k = phase === 'stopping' ? this.state.tick : 3;
    const defs = [
      ['Closed the 1.12 SOL short', 'Bought back at 71.10 on Phoenix.', '0.028 fee'],
      ['Swapped 1.12 SOL back to USDC', 'Inside your Phoenix account.', '0.02%'],
      ['Cancelled open orders and stops', 'Nothing is left resting on Phoenix.', ''],
      ['Agent stopped', 'Your account holds only USDC now.', '']
    ];
    const steps = defs.map((d, i) => {
      const done = i < k || (i === 3 && k >= 3);
      const active = i === k && !done;
      return {
        title: d[0], detail: d[1], aside: done ? d[2] : (active ? 'working' : ''),
        node: 'fl-activity__node' + (done ? ' fl-activity__node--live' : (active ? ' fl-activity__node--warning' : '')),
        color: done || active ? 'var(--ink-1)' : 'var(--ink-3)'
      };
    });
    return {
      title: phase === 'stopping' ? 'Stopping your agent' : (phase === 'done' ? 'Withdrawn' : 'Withdraw to your wallet'),
      steps,
      notDone: phase !== 'done', isDone: phase === 'done',
      isStopping: phase === 'stopping', canWithdraw: phase === 'ready', isSigning: phase === 'signing',
      revokeCls: 'fl-check' + (this.state.revoke ? ' fl-check--checked' : ''),
      toggleRevoke: () => this.setState({ revoke: !this.state.revoke }),
      doneBody: this.state.revoke ? 'The agent key no longer has any rights on your Phoenix account.' : 'The agent key still has trading rights on an empty account. You can revoke them from Account.',
      withdraw: () => { this.setState({ phase: 'signing' }); this.t = setTimeout(() => this.setState({ phase: 'done' }), 2200); }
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
<div className="fl-modal" role="dialog" aria-labelledby="sw-title">
{" "}
<div className="fl-modal__head">
{" "}
<div>
{" "}
<div id="sw-title" className="fl-modal__title">
{v.title}
</div>
{" "}
<div style={{ marginTop: "2px", fontSize: "12px", color: "var(--ink-3)" }}>
{"SOL Arbitrage · your main Phoenix account"}
</div>
{" "}
</div>
{" "}
<a href="/agent" className="fl-iconbtn" aria-label="Close">
<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
<path d="M6.5 6.5l11 11M17.5 6.5l-11 11" />
</svg>
</a>
{" "}
</div>
{" "}
{v.notDone ? (<>
{" "}
<div className="fl-modal__body">
{" "}
<div style={{ display: "flex", flexDirection: "column", border: "1px solid var(--line-1)", borderRadius: "10px" }}>
{" "}
{(v.steps || []).map((s, __i0) => (<React.Fragment key={__i0}>
{" "}
<div className="fl-activity fl-activity--timeline" style={{ padding: "12px 14px" }}>
{" "}
<span className="fl-activity__rail">
<span className={s.node} />
</span>
{" "}
<div style={{ minWidth: "0" }}>
{" "}
<div className="fl-activity__title" style={{ color: s.color }}>
{s.title}
</div>
{" "}
<div className="fl-activity__detail">
{s.detail}
</div>
{" "}
</div>
{" "}
<span className="fl-activity__aside">
{s.aside}
</span>
{" "}
</div>
{" "}
</React.Fragment>))}
{" "}
</div>
{" "}
{v.isStopping ? (<>
{" "}
<span style={{ fontSize: "13px", lineHeight: "1.45", color: "var(--ink-2)" }}>
{"The agent is closing everything to USDC. This usually takes under a minute. You can close this window; it keeps going."}
</span>
{" "}
</>) : null}
{" "}
{v.canWithdraw ? (<>
{" "}
<div style={{ display: "flex", flexDirection: "column", gap: "6px", padding: "16px", border: "1px solid var(--line-1)", borderRadius: "10px", background: "var(--surface-sunken)" }}>
{" "}
<span className="fl-eyebrow">
{"Ready to withdraw"}
</span>
{" "}
<span style={{ font: "600 28px/1.1 var(--font-mono)" }}>
{"100.04 "}
<span style={{ fontSize: "14px", color: "var(--ink-3)" }}>
{"USDC"}
</span>
</span>
{" "}
<span style={{ fontSize: "12px", color: "var(--ink-3)" }}>
{"Deposited 100.00 · funding +0.17 · fees -0.13"}
</span>
{" "}
</div>
{" "}
<button type="button" className={v.revokeCls} onClick={v.toggleRevoke} style={{ background: "none", border: "none", padding: "0", textAlign: "left" }}>
{" "}
<span className="fl-check__box">
<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
<path d="M6.5 12.5l3.5 3.5 7.5-8" />
</svg>
</span>
{" "}
<span style={{ display: "flex", flexDirection: "column", gap: "3px" }}>
<span>
{"Also take back the agent's trading rights"}
</span>
<span style={{ fontSize: "12px", color: "var(--ink-3)" }}>
{"Recommended. Nothing stays delegated after you leave."}
</span>
</span>
{" "}
</button>
{" "}
<div style={{ display: "flex", flexDirection: "column", gap: "8px", fontSize: "13px", lineHeight: "1.45", color: "var(--ink-2)" }}>
{" "}
<span>
{"Your wallet signs one transaction. The USDC goes to "}
<span className="fl-num" style={{ color: "var(--ink-1)" }}>
<WalletAddress />
</span>
{", the wallet that owns the account."}
</span>
{" "}
</div>
{" "}
</>) : null}
{" "}
{v.isSigning ? (<>
{" "}
<div style={{ display: "flex", alignItems: "center", gap: "12px", padding: "14px", border: "1px solid var(--line-2)", borderRadius: "10px", background: "var(--surface-sunken)" }}>
{" "}
<span className="fl-status fl-status--warning">
<span className="fl-status__dot" />
</span>
{" "}
<span style={{ fontSize: "13px" }}>
{"Checked. Approve the withdrawal in your wallet."}
</span>
{" "}
</div>
{" "}
</>) : null}
{" "}
</div>
{" "}
<div className="fl-modal__foot">
{" "}
<a href="/agent" className="fl-btn fl-btn--ghost fl-btn--lg" style={{ textDecoration: "none" }}>
{"Close"}
</a>
{" "}
{v.isStopping ? (<>
{" "}
<button type="button" className="fl-btn fl-btn--primary fl-btn--lg" style={{ flex: "1" }} disabled>
{"Closing positions"}
</button>
{" "}
</>) : null}
{" "}
{v.canWithdraw ? (<>
{" "}
<button type="button" className="fl-btn fl-btn--primary fl-btn--lg" style={{ flex: "1" }} onClick={v.withdraw}>
{"Withdraw 100.04 USDC"}
</button>
{" "}
</>) : null}
{" "}
{v.isSigning ? (<>
{" "}
<button type="button" className="fl-btn fl-btn--primary fl-btn--lg" style={{ flex: "1" }} disabled>
{"Waiting for your wallet"}
</button>
{" "}
</>) : null}
{" "}
</div>
{" "}
</>) : null}
{" "}
{v.isDone ? (<>
{" "}
<div className="fl-modal__body" style={{ alignItems: "center", textAlign: "center", gap: "14px", paddingTop: "12px" }}>
{" "}
<span style={{ display: "flex", alignItems: "center", justifyContent: "center", width: "48px", height: "48px", borderRadius: "10px", background: "var(--live-tint)", color: "var(--live)" }}>
<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
<circle cx="12" cy="12" r="8.6" />
<path d="M8.3 12.2l2.7 2.7 4.9-5.6" />
</svg>
</span>
{" "}
<span style={{ font: "600 18px/1.3 var(--font-sans)", letterSpacing: "-0.02em" }}>
{"100.04 USDC is back in your wallet"}
</span>
{" "}
<span style={{ maxWidth: "40ch", fontSize: "14px", lineHeight: "1.5", color: "var(--ink-2)" }}>
{v.doneBody}
</span>
{" "}
<a href="https://solscan.io" className="fl-activity__link fl-num" style={{ fontSize: "13px" }}>
{"7pXe…3mNa"}
<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
<path d="M13.6 4.6h5.8v5.8M19.4 4.6 11 13" />
<path d="M18 13.6v4.4a1.5 1.5 0 0 1-1.5 1.5H6a1.5 1.5 0 0 1-1.5-1.5V7.5A1.5 1.5 0 0 1 6 6h4.4" />
</svg>
</a>
{" "}
</div>
{" "}
<div className="fl-modal__foot">
{" "}
<a href="/" className="fl-btn fl-btn--primary fl-btn--lg fl-btn--block" style={{ textDecoration: "none" }}>
{"Back to marketplace"}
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
