import type { Playbook } from "./index";

const grid_setup: Playbook = {
  name: "grid_setup",
  instruction:
    "Collect market, range preset and amount one at a time with ask_user. After draft_strategy succeeds the deposit ticket is on screen; end the turn with one sentence confirming what the user will sign.",
  tools: ["product_facts", "ask_user", "suggest_agent", "draft_strategy"],
  answerShape:
    "Ask for one missing parameter at a time (market, range preset, amount). After the deposit ticket appears, one sentence only.",
};

export default grid_setup;
