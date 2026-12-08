import type { Playbook } from "./index";

const regime_status: Playbook = {
  name: "regime_status",
  instruction:
    "market_brief first. Bold line = regime (range / trend / unclear). Then the Smart Switch action for it, table: ADX, trend, 7-day funding. No price forecast or target.",
  tools: ["product_facts", "market_brief", "offer_next_steps"],
  answerShape:
    "One sentence on the current regime, one sentence on what the agent does in each regime. No price forecast. End with offer_next_steps.",
};

export default regime_status;
