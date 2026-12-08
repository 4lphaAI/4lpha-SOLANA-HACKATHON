// Grouped starter questions per strategy/playbook.
// TODO: import from playbooks/ after WP-A3 merges.
// For now, hardcoded per the design.

export type SuggestionGroup = {
  playbook: "carry_worth_it" | "grid_setup" | "regime_status";
  title: string;
  questions: Array<{ text: string }>;
};

export const GROUPED_SUGGESTIONS: SuggestionGroup[] = [
  {
    playbook: "carry_worth_it",
    title: "Arbitrage",
    questions: [
      { text: "Is Arbitrage worth it on SOL right now?" },
      { text: "What funding do I need to break even on a 500 USDC carry?" },
    ],
  },
  {
    playbook: "grid_setup",
    title: "Grid Trading",
    questions: [
      { text: "How does grid trading work?" },
      { text: "What is the win rate for a 10-level grid on SOL between 150 and 200?" },
    ],
  },
  {
    playbook: "regime_status",
    title: "Smart Switch",
    questions: [
      { text: "What market regime is BTC in right now?" },
      { text: "How does the agent decide between Grid and Carry?" },
    ],
  },
];
