"use client";

import { Button } from "@/components/ds/Button";
import { Icon } from "@/components/ds/Icon";
import { GROUPED_SUGGESTIONS } from "@/lib/copilot/suggestions";
import type { CopilotAction } from "@/lib/types";

/**
 * Grouped starter questions shown per strategy card.
 * TODO: import suggestion text from playbooks/ after WP-A3 merges.
 * For now, hardcoded in suggestions.ts.
 */
export function GroupedSuggestions({
  playbook,
  disabled,
  onAction,
}: {
  playbook: "carry_worth_it" | "grid_setup" | "regime_status";
  disabled?: boolean;
  onAction: (action: CopilotAction) => void;
}) {
  const group = GROUPED_SUGGESTIONS.find((g) => g.playbook === playbook);
  if (!group) return null;

  return (
    <div className="gs">
      <span className="fl-eyebrow">Start with {group.title}</span>
      <div className="gs__chips">
        {group.questions.map((q, i) => (
          <Button
            key={i}
            variant="secondary"
            size="sm"
            disabled={disabled}
            onClick={() => {
              onAction({
                id: `suggest-${playbook}-${i}`,
                label: q.text,
                send: { text: q.text },
              });
            }}
            iconRight={<Icon name="arrow-right" size={12} />}
          >
            {q.text}
          </Button>
        ))}
      </div>
    </div>
  );
}
