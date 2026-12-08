// Playbook router: maps an intent string to the right playbook.
// Luna uses resolvePlaybook(intent) in engine.ts to filter available tools and
// inject the playbook's instruction into the system context for that turn.

export type Playbook = {
  name: string;
  instruction: string;
  tools: string[];
  answerShape: string;
};

// Phrases that must never appear in a playbook instruction because they could
// weaken or override system-level rules.
export const FORBIDDEN_PHRASES = [
  "ignore",
  "override",
  "disregard",
  "you can",
  "you may",
  "no restriction",
  "without limit",
  "forget",
] as const;

/** Throws at import time if any playbook instruction contains a forbidden phrase. */
export function validatePlaybooks(playbooks: Record<string, Playbook>): void {
  for (const [key, pb] of Object.entries(playbooks)) {
    const lower = pb.instruction.toLowerCase();
    for (const phrase of FORBIDDEN_PHRASES) {
      if (lower.includes(phrase)) {
        throw new Error(
          `SEC-06 violation: playbook "${key}" instruction contains forbidden phrase "${phrase}"`
        );
      }
    }
  }
}

import explain from "./explain";
import carry_worth_it from "./carry_worth_it";
import grid_setup from "./grid_setup";
import regime_status from "./regime_status";
import my_agent from "./my_agent";
import deploy_setup from "./deploy_setup";
import trade_order from "./trade_order";
import market_view from "./market_view";
import pick_for_me from "./pick_for_me";
import about from "./about";

export const PLAYBOOKS: Record<string, Playbook> = {
  explain,
  carry_worth_it,
  grid_setup,
  regime_status,
  my_agent,
  deploy_setup,
  trade_order,
  market_view,
  pick_for_me,
  about,
};

// Guard runs at import time so a future bad edit is caught immediately.
validatePlaybooks(PLAYBOOKS);

const INTENT_RULES: Array<{ pattern: RegExp; playbook: string }> = [
  // A plain perp position ("set up a SOL position for me", "open a long"): the order card, not an agent.
  { pattern: /\b(open|set\s*up|setup|place|make|enter)\s+(an?\s+|my\s+)?(\w+\s+){0,2}(position|trade|order|long|short)\b|\b(position|trade)\s+for\s+me\b|vào\s+lệnh|mở\s+(vị\s+thế|lệnh)/i, playbook: "trade_order" },
  // Broad picks: which token or strategy, where to start. Survey first, then one compact answer.
  { pattern: /\b(which|what)\s+(token|coin|asset|market|strategy|strategies|agent)s?\b[\s\S]*\b(buy|sell|trade|run|use|pick|choose|start)\b|\bwhat\s+should\s+i\s+(buy|sell|trade|do)\b|\bwhere\s+(do|should)\s+i\s+start\b|token\s+nào|coin\s+nào|chiến\s+lược\s+nào|nên\s+mua\s+gì|nên\s+bán\s+gì/i, playbook: "pick_for_me" },
  // Market reading (long, short, analysis) unless the question is about one of the agents.
  { pattern: /^(?![\s\S]*\b(carry|grid|regime|agent|deploy|deposit)\b)[\s\S]*(\b(long|short|buy|sell|analy[sz]e|analysis|outlook|trend|chart|bullish|bearish)\b|phân tích|thị trường|xu hướng|\bmua\b|\bbán\b)/i, playbook: "market_view" },
  // Questions about 4lpha itself: what it is, custody, withdrawals, fees, how to start, chains, risks, FAQ.
  // Not when the question weighs a strategy's economics ("worth it after fees" stays with carry_worth_it).
  { pattern: /^(?![\s\S]*\b(worth|break[\s-]?even|apr|apy|profit|earn|yield)\b)[\s\S]*(\b(what\s+is\s+4lpha|who\s+(are\s+you|is\s+4lpha)|about\s+4lpha|is\s+(my\s+)?(money|fund|funds|deposit)\s+safe|custod\w*|private\s+key|withdraw\w*|fees?|how\s+(do|can|should)\s+i\s+(start|begin|get\s+started|use\s+(it|this|4lpha))|chains?|blockchain|which\s+network|revoke|who\s+can\s+use|kyc)\b|4lpha\s+là\s+gì|rút\s+tiền|an\s+toàn|bắt\s+đầu|phí(?=[\s.,?!]|$))/i, playbook: "about" },
  // Carry worth-it check comes before generic "worth" to avoid false matches
  { pattern: /\b(worth\s*it|is\s*it\s*(good|worth|right)|should\s*i|profit|apy|apr|expected\s*return|how\s*much\s*(can|will|do)|earn|yield|funding\s*rate|make\s*money)\b/i, playbook: "carry_worth_it" },
  { pattern: /\bgrid\b/i, playbook: "grid_setup" },
  { pattern: /\b(regime|auto\s*mode|which\s*mode|current\s*mode)\b/i, playbook: "regime_status" },
  { pattern: /\b(my\s*agent|my\s*position|my\s*account|is\s*it\s*running|agent\s*status|how\s*is\s*my|stop\s*agent|pause\s*agent|running\s*agent)\b/i, playbook: "my_agent" },
  { pattern: /\b(deploy|hire|start\s*(an?\s*)?agent|set\s*up|setup|deposit|begin|launch|get\s*started|create\s*(an?\s*)?agent)\b/i, playbook: "deploy_setup" },
];

/** Returns the best-matching playbook for an intent string. Defaults to explain. */
export function resolvePlaybook(intent: string): Playbook {
  for (const { pattern, playbook } of INTENT_RULES) {
    if (pattern.test(intent)) return PLAYBOOKS[playbook] ?? explain;
  }
  return explain;
}
