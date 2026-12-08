import type { Playbook } from "./index";

const pick_for_me: Playbook = {
  name: "pick_for_me",
  instruction:
    "Broad pick question. No survey answers yet in this chat: survey_user, then end the turn. With answers: market_scan once, then a compact note: bold line with one market and one strategy (or wait), two or three short paragraphs with figures from the scan, one line on what would change the pick, then suggest_agent for that one pick. One card per answer, never one per market. No price targets.",
  tools: ["survey_user", "market_scan", "product_facts", "backtest_summary", "suggest_agent", "offer_next_steps"],
  answerShape:
    "Survey first. Then: bold pick line, two or three short paragraphs, what would change it, one agent card.",
};

export default pick_for_me;
