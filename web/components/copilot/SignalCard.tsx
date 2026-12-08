"use client";

import { Icon } from "@/components/ds/Icon";
import type { CopilotAction, SignalCardEvent } from "@/lib/types";

const STATUS: Record<SignalCardEvent["state"], { cls: string; text: string }> = {
  met: { cls: "mb-pill--up", text: "Signal on" },
  not_met: { cls: "mb-pill--flat", text: "Signal off" },
  unknown: { cls: "mb-pill--flat", text: "Unknown" },
  up: { cls: "mb-pill--up", text: "Uptrend" },
  down: { cls: "mb-pill--down", text: "Downtrend" },
  range: { cls: "mb-pill--flat", text: "Sideways" },
  unclear: { cls: "mb-pill--flat", text: "Unclear" },
};

/** A strategy's entry rule checked by code, in a compact table. Not a price call. */
export function SignalCard({ card, disabled, onAction }: { card: SignalCardEvent; disabled?: boolean; onAction: (a: CopilotAction) => void }) {
  const st = STATUS[card.state];
  // The not-advice line is added once under the answer; the sample note stays visible.
  const notes = card.notes.filter((n) => !n.startsWith("Not financial advice"));
  const sample = notes.find((n) => n.startsWith("Sample data"));
  const rest = notes.filter((n) => n !== sample);
  return (
    <div className={`mb sg--${card.state}`}>
      <div className="mb__head mb__head--tight">
        <div className="mb__id">
          <span className="fl-eyebrow">{card.strategyName === "Trend" ? "Trend reading" : `${card.strategyName} rule`}</span>
          <div className="mb__title">{card.headline}</div>
        </div>
        <div className="mb__pills">
          <span className={`mb-pill ${st.cls}`}>{st.text}</span>
        </div>
      </div>
      <table className="mb__table">
        <tbody>
          {card.rows.map((r) => (
            <tr key={r.label}>
              <td>{r.label}</td>
              <td className="fl-num">{r.value}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {card.actions.length > 0 && (
        <div className="mb__actions">
          {card.actions.slice(0, 2).map((a) => (
            <button
              key={a.id}
              type="button"
              title={a.href ? "Opens Phoenix in a new tab" : undefined}
              className={`fl-btn fl-btn--sm ${a.primary ? "fl-btn--primary" : "fl-btn--secondary"}`}
              disabled={disabled}
              onClick={() => onAction(a)}
            >
              {a.label}
              {a.href && <Icon name="external" size={12} />}
            </button>
          ))}
        </div>
      )}
      <details className="mb__foot">
        <summary>
          <Icon name="info" size={12} />
          {sample ?? "How the rule works"}
        </summary>
        <p>{card.rule}</p>
        {rest.map((n) => (
          <p key={n}>{n}</p>
        ))}
      </details>
    </div>
  );
}
