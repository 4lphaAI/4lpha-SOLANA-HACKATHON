import type { Playbook } from "./index";

const my_agent: Playbook = {
  name: "my_agent",
  instruction:
    "agent_status first. One short paragraph (cover: status; market; positions; buffer; margin; strategy). If no active agent exists, say so and suggest set_up.",
  tools: ["agent_status", "offer_next_steps"],
  answerShape:
    "One short paragraph (status; market; positions; buffer; margin; strategy). If no agent: one sentence saying so, then offer_next_steps with set_up.",
};

export default my_agent;
