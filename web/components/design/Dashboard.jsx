"use client";
import React from "react";
import { WallpaperButton } from "../wallpaper/Wallpaper";
import { XNavLink } from "../XNavLink";
import WalletButton from "../wallet/WalletButton";
import TickerScreen from "./Ticker";
import { AccountContent } from "../account/AccountContent";
import { ManualProvider, FundingControl } from "../manual/ManualTrading";
import { useWallet } from "../../lib/wallet/WalletProvider";
import { ReadOnlyBadge } from "../account/ReadOnlyBadge";
import { useSearchParams } from "next/navigation";
import { isAddress } from "@solana/kit";
import { useDemo } from "../../lib/demo/client";
import { looksLikeDemoAddress } from "../../lib/demo/address";
import { ShareAccount } from "../account/PublicAccount";

export default function DashboardScreen() {
  const { address } = useWallet();
  const demoOn = useDemo().status !== "off";
  const ghosts = useSearchParams().getAll('ghost');
  const publicView = ghosts.length > 0;
  const owner = publicView ? (ghosts.length === 1 && isAddress(ghosts[0]) ? ghosts[0] : null) : address;
  return (
<>
<style dangerouslySetInnerHTML={{ __html: "\nbody{margin:0;background:#15191d}\na:not(.fl-btn){color:#86dc57}a:not(.fl-btn):hover{color:#9ce676}\n.fl-btn{transition:background-color 140ms,box-shadow 160ms,transform 160ms,filter 140ms,color 140ms}\na.fl-btn--primary,a.fl-btn--primary:hover,a.fl-btn--primary:visited{color:var(--action-primary-fg)}\n.fl-btn--primary:hover:not(:disabled){background:#9ce676;box-shadow:0 0 0 3px rgb(134 220 87 / 0.18),0 8px 22px -8px rgb(134 220 87 / 0.65);transform:translateY(-1px)}\n.fl-btn--lg.fl-btn--block:not(.fl-btn--primary):not(.fl-btn--secondary):hover:not(:disabled){filter:brightness(1.1);box-shadow:0 8px 22px -10px rgb(0 0 0 / 0.7);transform:translateY(-1px)}\n.fl-btn:active:not(:disabled){transform:none;box-shadow:none;filter:none}\n.fl-btn--secondary:hover:not(:disabled){border-color:var(--ink-3)}\n.ac-card{border:1px solid var(--line-1);border-radius:12px;background:var(--raised)}\n.ac-row{cursor:pointer;transition:background-color 120ms}\n.ac-row:hover{background:rgb(255 255 255 / 0.025)}\n.ac-th{padding:10px 12px;font-weight:500;text-align:left;white-space:nowrap}\n.ac-td{padding:14px 12px;white-space:nowrap}\n@media (max-width:960px){.ac-top{grid-template-columns:1fr !important}.ac-split{grid-template-columns:1fr !important}}\n" }} />
{" "}
{" "}
<div className="account-page sol-agent-root" style={{ minHeight: "100vh", display: "flex", flexDirection: "column", background: "var(--void)", color: "var(--ink-1)", fontFamily: "var(--font-sans)" }}>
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
<a href="/" className="fl-navlink" style={{ display: "flex", alignItems: "center", height: "28px", padding: "0 10px", borderRadius: "6px", font: "500 13px/1 var(--font-sans)", color: "var(--text-muted)", textDecoration: "none" }}>
{"Marketplace"}
</a>
{" "}
<a href="/trade/sol" className="fl-navlink" style={{ display: "flex", alignItems: "center", height: "28px", padding: "0 10px", borderRadius: "6px", font: "500 13px/1 var(--font-sans)", color: "var(--text-muted)", textDecoration: "none" }}>
{"Trade"}
</a>
{" "}
<a href="/agent" className="fl-navlink fl-navlink--active" style={{ display: "flex", alignItems: "center", height: "28px", padding: "0 10px", borderRadius: "6px", font: "500 13px/1 var(--font-sans)", color: "var(--brand)", textDecoration: "none" }}>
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
{!publicView && <button type="button" className="fl-netbtn" aria-label="Network: Solana">
<img src="/assets/design/coin-sol.svg" alt="" width="16" height="16" />
<span>
{"SOLANA"}
</span>
<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
<path d="M7 10l5 5 5-5" />
</svg>
</button>}
{" "}
<WallpaperButton />
{!publicView && <WalletButton />}
{" "}
</div>
{" "}
</header>
{" "}
<main style={{ width: "100%", maxWidth: "1240px", margin: "0 auto", padding: "28px 24px 72px", boxSizing: "border-box", display: "flex", flexDirection: "column", gap: "20px" }}>
{" "}
<div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: "12px" }}>
{" "}
<div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
{" "}
<h1 style={{ margin: "0", font: "700 26px/1.1 var(--font-sans)", letterSpacing: "-0.02em" }}>
{"Account"}
</h1>
{" "}
{publicView ? <ReadOnlyBadge owner={owner} /> :
  <span className="sol-tag" style={{ height: "22px", padding: "0 8px", fontSize: "11px", color: "#FFFFFF", backgroundColor: "#3A3F43" }}>Main Phoenix account</span>}
{" "}
</div>
{" "}
<div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "8px" }}>
{!publicView && <ManualProvider fundingOnly><FundingControl accountEntry /></ManualProvider>}
{/* Demo Mode: no public link for a demo account (its results are not real). */}
{owner && !demoOn && <ShareAccount key={owner} owner={owner}/>}
{/* Demo Mode: a demo address has no Phoenix account to open. */}
{!(demoOn || (owner && looksLikeDemoAddress(owner))) && <a className="fl-btn fl-btn--secondary fl-btn--sm account-phoenix" href={'https://www.phoenix.trade/portfolio/value/1w' + (owner ? '?ghost=' + encodeURIComponent(owner) : '')} target="_blank" rel="noopener noreferrer">
<img src="/assets/design/phoenix.png" width="18" height="18" alt=""/>
{"Open on Phoenix"}
<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
<path d="M13.6 4.6h5.8v5.8M19.4 4.6 11 13" />
<path d="M18 13.6v4.4a1.5 1.5 0 0 1-1.5 1.5H6a1.5 1.5 0 0 1-1.5-1.5V7.5A1.5 1.5 0 0 1 6 6h4.4" />
</svg>
</a>}
</div>
{" "}
</div>
{" "}
{publicView && !owner ? <p role="alert">Invalid wallet address.</p>
  : <AccountContent key={(publicView ? 'public-' : 'owner-') + owner} owner={owner} readOnly={publicView}/>}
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
