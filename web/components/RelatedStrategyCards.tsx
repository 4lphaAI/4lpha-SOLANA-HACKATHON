"use client";

import { useMemo, type MouseEvent } from "react";
import { relatedMarketplaceCards } from "../lib/backtestCards";
import type { Setup } from "../lib/backtests";
import { MarketplaceMetric } from "./MarketplaceMetric";
import { TokenMark } from "./market/MarketPicker";
import styles from "./RelatedStrategyCards.module.css";

type Props = { strategy: Setup["strategy"]; market: string; onSelect: (setup: Setup) => void };

export function RelatedStrategyCards({strategy, market, onSelect}: Props) {
  const cards = useMemo(() => relatedMarketplaceCards(strategy,market), [strategy,market]);
  if (!cards.length) return null;
  function open(event: MouseEvent<HTMLAnchorElement>, setup: Setup) {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    window.history.replaceState(window.history.state, "", event.currentTarget.href);
    onSelect(setup);
    window.scrollTo(0,0);
  }
  return <section className={styles.section} aria-label="You may be interested in">
    <h3 className={styles.heading}>You may be interested in</h3>
    <div className={styles.list}>
      {cards.map(card => <article className={styles.card} key={card.detail}>
        <div className={styles.header}>
          <TokenMark symbol={card.market} logo={card.coin} size={26} />
          <div className={styles.identity}>
            <a className={styles.title} href={card.detail} onClick={e => open(e,card.setup)}><span className="market-card-symbol">{card.market}</span> {card.cat}</a>
            <div className={styles.setup}>{card.hasSide && <span style={{color:card.sideColor}}>{card.side} · </span>}
              {card.t3} · {card.hasSide ? card.presetLabel.replace(/ (?:long|short)$/i,"") : card.presetLabel}</div>
          </div>
          <a className={"fl-btn fl-btn--primary fl-btn--sm "+styles.hire} href={card.detail}
            aria-label={"Hire "+card.name+" "+card.t3} onClick={e => open(e,card.setup)}>Hire Now</a>
        </div>
        <div className={styles.performance}>
          <div className={styles.figure}>
            <MarketplaceMetric label="Backtest APR" small />
            <strong style={{color:card.aprColor}}>{card.apr}</strong>
          </div>
          {card.hasChart && <svg viewBox="0 0 640 150" preserveAspectRatio="none" aria-hidden="true" className={styles.spark}>
            <polygon points={card.area} fill={card.areaFill} />
            <polyline points={card.poly} fill="none" stroke={card.line} strokeWidth="1.3" vectorEffect="non-scaling-stroke" />
          </svg>}
        </div>
        <div className={styles.stats}>
          {card.stats.map((s,i) => <div className={styles.figure} key={s.label}>
            <MarketplaceMetric label={s.label} small align={i === 0 ? "start" : i === 1 ? "middle" : "end"} />
            <b style={{color:s.color}}>{s.value}</b>
          </div>)}
        </div>
      </article>)}
    </div>
  </section>;
}
