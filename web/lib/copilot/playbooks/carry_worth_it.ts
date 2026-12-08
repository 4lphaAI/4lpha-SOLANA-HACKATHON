import type { Playbook } from "./index";

const carry_worth_it: Playbook = {
  name: "carry_worth_it",
  instruction:
    "Future APR or return asked (what will it pay or give): always call backtest_summary first; state that no future figure exists, then quote the by-year history as history. Worth-it asked: carry_economics first (verdict card), bold line = card state (worth_it_by_rule / not_now / unknown). Figures only from the card or tools.",
  tools: ["product_facts", "funding_history", "backtest_summary", "carry_economics", "offer_next_steps"],
  answerShape:
    "Bold verdict line, a 3 to 5 row table, two or three sentences of why, up to three risk bullets, one next step. No figures outside the card and tools.",
};

export default carry_worth_it;
