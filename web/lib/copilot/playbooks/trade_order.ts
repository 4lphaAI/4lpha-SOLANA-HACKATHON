import type { Playbook } from "./index";

// "Set up a position for me", "open a SOL long": a plain perp order, not an agent (operator, 2026-12-07).
// Code builds the order card and asks for whatever is missing (ruling 11); the model only maps words to fields.
const trade_order: Playbook = {
  name: "trade_order",
  instruction:
    "The user wants a plain perp position on Phoenix, not an agent. Call draft_order once: the market the user named, else the market on the screen, plus only what the user said (side, amount, leverage, stop loss, take profit), each number copied from their words. Code shows the order card and marks what is missing. Then write one short sentence asking for what the card still needs, usually the amount, leverage and stop loss, with an example such as \"short $50 at 3x, stop loss 8%\".",
  tools: ["draft_order"],
  answerShape: "The order card, then one short sentence asking for the missing amount, leverage and stop loss, with one example.",
};

export default trade_order;
