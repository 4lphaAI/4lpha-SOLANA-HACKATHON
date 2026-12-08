"use client";

import { useState } from "react";
import { Button } from "@/components/ds/Button";
import { Icon } from "@/components/ds/Icon";
import type { QuestionEvent } from "@/lib/types";

export type AnswerPayload = { optionIds: string[]; otherText?: string; skip?: boolean; shown: string };

/** Question widget: header, question, options with label and description, Other, Skip. */
export function QuestionCard({ q, answered, disabled, onAnswer }: { q: QuestionEvent; answered?: string; disabled?: boolean; onAnswer: (a: AnswerPayload) => void }) {
  const [picked, setPicked] = useState<string[]>([]);
  const [other, setOther] = useState("");
  const [useOther, setUseOther] = useState(false);

  if (answered) {
    return (
      <div className="qc qc--done">
        <span className="fl-eyebrow">{q.header}</span>
        <span className="qc__answer">{answered}</span>
      </div>
    );
  }

  const toggle = (id: string) => {
    setUseOther(false);
    setPicked((p) => (q.multiSelect ? (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]) : [id]));
  };

  const canSubmit = useOther ? other.trim().length > 0 : picked.length > 0;
  const submit = () => {
    if (!canSubmit) return;
    if (useOther) onAnswer({ optionIds: [], otherText: other.trim(), shown: other.trim() });
    else onAnswer({ optionIds: picked, shown: q.options.filter((o) => picked.includes(o.id)).map((o) => o.label).join(", ") });
  };

  return (
    <div className="qc" role="group" aria-label={q.header}>
      <span className="fl-eyebrow">{q.header}</span>
      <p className="qc__q">{q.question}</p>
      <div className="qc__opts" role={q.multiSelect ? "group" : "radiogroup"}>
        {q.options.map((o) => {
          const on = picked.includes(o.id) && !useOther;
          return (
            <button
              key={o.id}
              type="button"
              role={q.multiSelect ? "checkbox" : "radio"}
              aria-checked={on}
              className={`qc__opt${on ? " qc__opt--on" : ""}`}
              onClick={() => toggle(o.id)}
              disabled={disabled}
            >
              <span className="qc__mark">{on && <Icon name="success" size={14} />}</span>
              <span className="qc__text">
                <span className="qc__label">{o.label}</span>
                {o.description && <span className="qc__desc">{o.description}</span>}
              </span>
            </button>
          );
        })}
        {q.allowOther && (
          <label className={`qc__opt qc__opt--other${useOther ? " qc__opt--on" : ""}`}>
            <span className="qc__mark">{useOther && <Icon name="success" size={14} />}</span>
            <input
              className="qc__other"
              inputMode="decimal"
              value={other}
              placeholder={q.otherPlaceholder ?? "Other"}
              onFocus={() => setUseOther(true)}
              onChange={(e) => {
                setUseOther(true);
                setOther(e.target.value);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  submit();
                }
              }}
              disabled={disabled}
              maxLength={40}
            />
          </label>
        )}
      </div>
      <div className="qc__actions">
        <Button variant="ghost" size="sm" disabled={disabled} onClick={() => onAnswer({ optionIds: [], skip: true, shown: "Skipped" })}>
          Skip
        </Button>
        <Button variant="secondary" size="sm" disabled={disabled || !canSubmit} onClick={submit}>
          Continue
        </Button>
      </div>
    </div>
  );
}
