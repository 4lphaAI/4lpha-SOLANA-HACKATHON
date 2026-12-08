import type { Playbook } from "./index";

const market_view: Playbook = {
  name: "market_view",
  instruction:
    "market_brief first (market named, else SOL). Then the analysis shape, at most 250 words. No target, entry, probability or prediction.",
  tools: ["market_brief", "product_facts", "funding_history", "backtest_summary", "offer_next_steps"],
  answerShape:
    "Bold one-sentence read; market structure across 1h, 4h, 1d and the 24h, 7d, 30d highs and lows; funding by period and who pays; two or three conditional scenarios at data levels; how to act with 4lpha's tools; what invalidates the read. 120 to 250 words. No price forecast.",
};

export default market_view;
