"use client";

import { Icon } from "@/components/ds/Icon";
import type { CopilotAction, NextStepsEvent } from "@/lib/types";

/** Follow-up chips under an answer. Labels and messages come from code, never from the model. */
export function NextSteps({ card, disabled, onAction }: { card: NextStepsEvent; disabled?: boolean; onAction: (a: CopilotAction) => void }) {
  return (
    <div className="ns" aria-label={card.title}>
      {card.actions.map((a) => (
        <button key={a.id} type="button" className={`ns__chip${a.primary ? " ns__chip--primary" : ""}`} disabled={disabled} onClick={() => onAction(a)}>
          {a.label}
          <Icon name="arrow-right" size={12} />
        </button>
      ))}
    </div>
  );
}
