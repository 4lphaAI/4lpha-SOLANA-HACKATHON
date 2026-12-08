import type { Playbook } from "./index";

const deploy_setup: Playbook = {
  name: "deploy_setup",
  instruction:
    "Walk the user through strategy, market, preset and amount in order. Use suggest_agent once a strategy and market are chosen. Call ask_user for each missing slot. After draft_strategy succeeds, say nothing except one sentence confirming what the user will sign.",
  tools: ["product_facts", "ask_user", "suggest_agent", "draft_strategy"],
  answerShape:
    "Collect missing choices one at a time (strategy, market, preset, amount). After the deposit ticket appears, one sentence confirming what the user will sign.",
};

export default deploy_setup;
