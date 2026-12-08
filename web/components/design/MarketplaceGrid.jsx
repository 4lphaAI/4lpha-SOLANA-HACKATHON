"use client";
import React from "react";
import { MarketplaceStrategyIcon } from "../MarketplaceStrategyIcon";
import { TokenMark } from "../market/MarketPicker";
import { MarketplaceMetric } from "../MarketplaceMetric";
import { css } from "./runtime";
import { askSigma } from "../copilot/AskSigmaButton";

/** The question "Ask Copilot" sends for a card: history, risks and the reading now. */
function copilotQuestion(item) {
  const m = item.market;
  if (item.kind === "carry") return "Give me an overview of " + m + " Arbitrage: history by year, funding now and the main risks.";
  if (item.kind === "grid") return "Explain " + m + " Grid: how it works, its risks and its outcome distribution.";
  if (item.kind === "regime") return "How is " + m + " Smart Switch reading the market now, and how did it do against Arbitrage?";
  return "Explain " + item.name + ": how it works and its main risks.";
}

function paintEdgeLight(card, angle) {
  const x = Math.cos(angle), y = Math.sin(angle);
  const scale = Math.max(Math.abs(x), Math.abs(y));
  card.style.setProperty("--edge-spot", `${50 + 50 * x / scale}% ${50 + 50 * y / scale}%`);
}

export function MarketplaceGrid({cards}) {
  const trail = React.useRef(null);
  function stopTracking() {
    if (trail.current) cancelAnimationFrame(trail.current.frame);
    trail.current = null;
  }
  React.useEffect(() => stopTracking, []);

  function trackEdgeLight(event) {
    if (event.pointerType !== "mouse") return;
    const card = event.currentTarget;
    const rect = card.getBoundingClientRect();
    const x = (event.clientX - rect.left) / rect.width * 2 - 1;
    const y = (event.clientY - rect.top) / rect.height * 2 - 1;
    if (Math.hypot(x, y) < 0.2) return;
    const target = Math.atan2(y, x);
    if (trail.current?.card !== card) {
      stopTracking();
      if (!window.matchMedia("(hover: hover) and (pointer: fine) and (prefers-reduced-motion: no-preference)").matches) return;
      trail.current = { card, angle: target, target, frame: 0, lastTime: 0 };
      paintEdgeLight(card, target);
      return;
    }
    const state = trail.current;
    state.target = target;
    if (state.frame) return;
    state.lastTime = performance.now();
    function advance(now) {
      const dt = Math.min(40, now - state.lastTime);
      state.lastTime = now;
      const diff = state.target - state.angle;
      const arc = Math.atan2(Math.sin(diff), Math.cos(diff));
      if (Math.abs(arc) < 0.002) {
        state.angle = state.target;
        state.frame = 0;
      } else {
        // Ease to rest and cap angular speed when crossing to the opposite edge.
        state.angle += Math.sign(arc) * Math.min(Math.abs(arc) * -Math.expm1(-dt / 145), dt * 0.006);
        state.frame = requestAnimationFrame(advance);
      }
      paintEdgeLight(card, state.angle);
    }
    state.frame = requestAnimationFrame(advance);
  }
  if (!cards.length) return <p>No matching presets.</p>;
  return (
<div className="marketplace-grid">
{" "}
{cards.map((item, __i0) => (<React.Fragment key={item.detail}>
{" "}
<article className="sol-mcard" data-marketplace-card={item.kind} onPointerEnter={trackEdgeLight} onPointerMove={trackEdgeLight} onPointerLeave={stopTracking} style={{ position: "relative", cursor: "pointer" }}>
{" "}
<a href={item.href} aria-label={`Open ${item.name}`} style={{ position: "absolute", inset: "0", zIndex: "1", borderRadius: "10px" }} />
{" "}
<div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: "12px" }}>
{" "}
<div style={{ display: "flex", flexDirection: "column", gap: "8px", minWidth: "0" }}>
{" "}
<div style={{ display: "flex", alignItems: "center", gap: "8px", minWidth: "0" }}>
{" "}
<MarketplaceStrategyIcon strategy={item.setup.strategy} />
{" "}
<span style={{ font: "600 16px/1.2 var(--font-sans)", letterSpacing: "-0.01em" }}>
<span className="market-card-symbol">{item.market}</span> {item.cat}
</span>
{" "}
</div>
{" "}
<div style={{ display: "flex", flexWrap: "wrap", gap: "5px" }}>
{" "}
<span className="sol-tag market-strategy-tag">
{item.cat}
</span>
<span className="sol-tag">{item.presetLabel}</span>
{" "}
{item.hasSide ? (<>
<span className="sol-tag" style={{ background: item.sideBg, color: item.sideColor }}>
{item.side}
</span>
</>) : null}
{" "}
<span className="sol-tag" style={css(item.levStyle)}>
{item.t3}
</span>
{" "}
</div>
{" "}
</div>
{" "}
<TokenMark symbol={item.market} logo={item.coin} size={32} />
{" "}
</div>
{" "}
<div style={{ height: "1px", background: "var(--line-1)" }} />
{" "}
<div style={{ display: "grid", gridTemplateColumns: "minmax(max-content, 1fr) minmax(0, min(40%, 140px))", gap: "12px", alignItems: "end" }}>
{" "}
<div style={{ display: "flex", flexDirection: "column", gap: "8px", minWidth: "0" }}>
<span style={{ fontSize: "12px" }}>
<MarketplaceMetric label={item.metric} />
<font color="rgba(0, 0, 0, 0)">
{" "}
</font>
<font color="#4b545c">
<br />
</font>
</span>
{" "}
<span style={{ font: "700 28px/1 var(--font-sans)", letterSpacing: "-0.02em", color: item.aprColor }}>
{item.apr}
</span>
{" "}
</div>
{" "}
<div style={{ position: "relative", height: "60px" }}>
{" "}
{item.hasChart ? (<>
{" "}
<svg viewBox="0 0 640 150" preserveAspectRatio="none" aria-hidden="true" style={{ display: "block", width: "100%", height: "60px" }}>
<polygon points={item.area} fill={item.areaFill} />
<polyline points={item.poly} fill="none" stroke={item.line} strokeWidth="1.5" vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
</svg>
{" "}
</>) : null}
{" "}
{item.noChart ? (<>
{" "}
<div style={{ position: "absolute", inset: "0", display: "flex", alignItems: "center", justifyContent: "center", border: "1px dashed var(--line-2)", borderRadius: "6px", font: "500 10px/1 var(--font-sans)", letterSpacing: "0.06em", color: "var(--ink-4)" }}>
{item.isGrid ? "30-DAY WINDOWS" : "NO DATA"}
</div>
{" "}
</>) : null}
{" "}
</div>
{" "}
</div>
{" "}
<div style={{ display: "grid", gridTemplateColumns: "repeat(3, minmax(0, 1fr))", gap: "12px" }}>
{" "}
{(item.stats || []).map((s, __i1) => (<React.Fragment key={__i1}>
{" "}
<div style={{ display: "flex", flexDirection: "column", gap: "5px", minWidth: "0" }}>
{" "}
<MarketplaceMetric label={s.label} small align={["start","middle","end"][__i1]} />
{" "}
<span style={{ font: "600 13px/1.2 var(--font-sans)", color: s.color, whiteSpace: "nowrap" }}>
{s.value}
</span>
{" "}
</div>
{" "}
</React.Fragment>))}
{" "}
</div>
{" "}
<div style={{ display: "flex", gap: "8px" }}>
{" "}
<button type="button" className="fl-btn fl-btn--secondary fl-btn--lg" onClick={() => askSigma(copilotQuestion(item))} style={{ position: "relative", zIndex: "2", flex: "1", gap: "6px" }}>
<svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3c.4 3.2 1.4 5.6 3 7.2 1.6 1.6 4 2.6 7.2 3-3.2.4-5.6 1.4-7.2 3-1.6 1.6-2.6 4-3 7.2-.4-3.2-1.4-5.6-3-7.2-1.6-1.6-4-2.6-7.2-3 3.2-.4 5.6-1.4 7.2-3 1.6-1.6 2.6-4 3-7.2z" fill="currentColor" /></svg>
{"Ask Copilot"}
</button>
<a href={item.href} className="fl-btn fl-btn--primary fl-btn--lg" style={{ position: "relative", zIndex: "2", flex: "1", textDecoration: "none" }}>
{"Hire Now"}
</a>
{" "}
</div>
{" "}
</article>
{" "}
</React.Fragment>))}
{" "}
</div>
  );
}
