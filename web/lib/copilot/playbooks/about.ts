import type { Playbook } from "./index";

const about: Playbook = {
  name: "about",
  instruction:
    "about_4lpha first (pass the user's question). Answer from its entries in plain words, quoting them where they fit; two to five sentences, links only as the tool gives them. Solana and Phoenix only: no other chain, wallet or product.",
  tools: ["about_4lpha", "product_facts", "offer_next_steps"],
  answerShape: "Direct answer in two to five sentences from the knowledge entries, then one next step.",
};

export default about;
