import type { Playbook } from "./index";

const explain: Playbook = {
  name: "explain",
  instruction:
    "Direct answer, 2 to 4 sentences. History, numbers or market: backtest_summary or market_brief, then the answer shape. Then offer_next_steps.",
  tools: ["product_facts", "market_snapshot", "funding_history", "backtest_summary", "offer_next_steps"],
  answerShape:
    "Two to four sentences, or the answer shape when figures are involved, then offer_next_steps with up to 3 relevant action ids.",
};

export default explain;
