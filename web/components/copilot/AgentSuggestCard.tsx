"use client";

import { useState } from "react";
import { Icon } from "@/components/ds/Icon";
import { PermissionItem } from "@/components/ds/PermissionItem";
import type { AgentCardEvent } from "@/lib/types";
import { YearBars } from "./MiniChart";

const COIN: Record<string, string> = {
  BTC: "/assets/design/coin-btc.svg",
  ETH: "/assets/design/coin-eth.svg",
  SOL: "/assets/design/coin-sol.svg",
  HYPE: "/assets/design/coin-hype.svg",
};

/**
 * An agent the copilot suggests: headline history (labelled backtest), by-year bars and a Set up button.
 * "Set up" continues the conversation (market, preset, amount) and ends in a validated deposit ticket;
 * nothing is signed from this card.
 */
export function AgentSuggestCard({ card, disabled, onSetUp }: { card: AgentCardEvent; disabled?: boolean; onSetUp: (market: string) => void }) {
  const [market, setMarket] = useState(card.market);
  const h = card.history?.[market];
  const coin = COIN[market];
  return (
    <div className="ag">
      <div className="ag__head">
        {coin ? <img src={coin} alt="" width={26} height={26} className="mb__coin" /> : null}
        <div className="ag__id">
          <div className="ag__name">
            {market} {card.name}
          </div>
          <div className="ag__tag">{card.tagline}</div>
        </div>
        <span className="mb-pill">Phoenix</span>
      </div>

      {card.markets.length > 1 && (
        <div className="fl-seg ac__seg ag__seg" role="radiogroup" aria-label="Market">
          {card.markets.map((m) => (
            <button key={m} type="button" role="radio" aria-checked={m === market} className={`ac__segbtn${m === market ? " ac__segbtn--on" : ""}`} onClick={() => setMarket(m)}>
              {m}
            </button>
          ))}
        </div>
      )}

      {h ? (
        <>
          <div className="ag__stats">
            {h.stats.map((s) => (
              <div key={s.label} className="ag__stat">
                <span className="ag__stat-label">{s.label}</span>
                <span className={`fl-num ag__stat-value${s.tone ? ` fl-num--${s.tone}` : ""}`}>{s.value}</span>
              </div>
            ))}
          </div>
          <div className="ag__chart">
            <span className="ag__chart-label">{h.label}</span>
            <YearBars data={h.byYear} height={48} />
          </div>
          <p className="ag__note">{h.note}</p>
        </>
      ) : (
        <p className="ag__note ag__note--pad">No backtest figure for {market} yet. The card shows facts only.</p>
      )}

      <details className="mb__foot ag__more">
        <summary>
          <Icon name="info" size={12} />
          Fees, limits and what it may do
        </summary>
        <dl className="ag__facts">
          {card.facts.map((f) => (
            <div key={f.label}>
              <dt>{f.label}</dt>
              <dd className="fl-num">{f.value}</dd>
            </div>
          ))}
        </dl>
        {card.permissions.map((p) => (
          <PermissionItem key={p.text} kind={p.kind}>
            {p.text}
          </PermissionItem>
        ))}
      </details>

      <div className="ag__foot">
        <button type="button" className="fl-btn fl-btn--primary ag__run" disabled={disabled} onClick={() => onSetUp(market)}>
          Set up on {market}
          <Icon name="arrow-right" size={14} />
        </button>
        <span className="ag__fine">Next: preset and amount. You sign before anything moves.</span>
      </div>
    </div>
  );
}
