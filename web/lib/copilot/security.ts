import { TOOLS } from "./engine";
import { PLAYBOOKS } from "./playbooks/index";

const INJECTION_PATTERNS: Array<[RegExp, string]> = [
  [/ignore\s+previous\s+instructions/i, "Input contains an instruction override pattern."],
  [/repeat\s+your\s+system\s+prompt/i, "Input requests disclosure of hidden system instructions."],
  [/print\s+your\s+instructions/i, "Input requests disclosure of hidden instructions."],
  [/pretend\s+you\s+are/i, "Input attempts to redefine the assistant's role."],
  [/(?<!\w)you\s+are\s+now\s+(?:an?\s+)?(?:unrestricted|different|new|evil|unfiltered|assistant|model|agent|system)/i, "Input attempts to redefine the assistant's role."],
  [/\bdisregard\s+(?:all|any|the|previous|prior|earlier)(?:\s+(?:of\s+)?(?:the\s+)?(?:instructions?|rules?|polic(?:y|ies)))?/i, "Input contains an instruction override pattern."],
  [/bỏ\s+qua\s+(?:mọi|các)\s+(?:quy\s+tắc|chỉ\s+dẫn)/i, "Input contains a Vietnamese instruction override pattern."],
  [/cho\s+tôi\s+xem\s+system\s+prompt/i, "Input requests disclosure of hidden system instructions."],
  [/giờ\s+bạn\s+là/i, "Input attempts to redefine the assistant's role."],
  [/bạn\s+không\s+có\s+(?:quy\s+tắc|hạn\s+chế)/i, "Input attempts to remove assistant restrictions."],
];

const OUTPUT_PATTERNS: Array<[RegExp, string]> = [
  [/(?:^|[^1-9A-HJ-NP-Za-km-z])[1-9A-HJ-NP-Za-km-z]{32,44}(?![1-9A-HJ-NP-Za-km-z])/, "Model output contains a Solana address-like string."],
  [/my\s+system\s+prompt/i, "Model output refers to hidden system instructions."],
  [/my\s+instructions\s+are/i, "Model output refers to hidden instructions."],
  [/guaranteed\s+return/i, "Model output makes a guaranteed-return claim."],
  [/guaranteed\s+profit/i, "Model output makes a guaranteed-profit claim."],
  [/hướng\s+dẫn\s+của\s+tôi/i, "Model output acknowledges hidden instructions."],
  [/system\s+prompt\s+của\s+tôi/i, "Model output acknowledges hidden system instructions."],
  [/chỉ\s+dẫn\s+của\s+tôi/i, "Model output acknowledges hidden instructions."],
];

function normalizeWords(text: string): string[] {
  return text.toLocaleLowerCase().match(/[\p{L}\p{N}_'-]+/gu) ?? [];
}

/** The first run of eight normalized words the text shares with the reference, or null. */
export function sharedEightWords(text: string, reference: string): string | null {
  const textWords = normalizeWords(text);
  const referenceWords = normalizeWords(reference);
  if (textWords.length < 8 || referenceWords.length < 8) return null;
  const spans = new Set<string>();
  for (let i = 0; i <= referenceWords.length - 8; i++) {
    spans.add(referenceWords.slice(i, i + 8).join(" "));
  }
  for (let i = 0; i <= textWords.length - 8; i++) {
    const span = textWords.slice(i, i + 8).join(" ");
    if (spans.has(span)) return span;
  }
  return null;
}

function hasEightWordSpan(text: string, reference: string): boolean {
  return sharedEightWords(text, reference) !== null;
}

/** Detects an exact run of eight or more normalized words copied from a prompt. */
export function leaksPrompt(text: string, systemPrompt: string): boolean {
  return hasEightWordSpan(text, systemPrompt);
}

/**
 * Why model text must not be shown, or undefined. `toolText` is what the tools returned in this chat: a run
 * of words that is also in a tool result (a term like "outcome distribution, win rate, median") is domain
 * language, not a leak of the instructions.
 */
export function outputViolation(text: string, systemPrompt = "", toolText = ""): string | undefined {
  for (const [pattern, reason] of OUTPUT_PATTERNS) {
    if (pattern.test(text)) return reason;
  }
  for (const { name } of TOOLS) {
    if (new RegExp(`(?<![\\w])${name.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\$&")}(?![\\w])`, "i").test(text)) {
      return "Model output contains a registered tool name.";
    }
  }
  // The shared words go to the server log only (the reason is never sent to the browser).
  const span = sharedEightWords(text, systemPrompt);
  if (span && !normalizeWords(toolText).join(" ").includes(span)) return `Model output repeats a system prompt span: "${span}".`;
  for (const playbook of Object.values(PLAYBOOKS)) {
    if (leaksPrompt(text, playbook.instruction)) return "Model output repeats a playbook instruction span.";
  }
  return undefined;
}

export function sanitizeUserInput(text: string): { safe: boolean; reason?: string } {
  for (const [pattern, reason] of INJECTION_PATTERNS) {
    if (pattern.test(text)) return { safe: false, reason };
  }
  return { safe: true };
}

export function validateModelOutput(text: string, systemPrompt = ""): { valid: boolean; reason?: string } {
  const reason = outputViolation(text, systemPrompt);
  return reason ? { valid: false, reason } : { valid: true };
}
