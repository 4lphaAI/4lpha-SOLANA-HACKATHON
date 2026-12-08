// Graders for the Sigma scenario eval (v2). Pure functions over one finished turn: the text the user saw,
// the cards, the tools the model called and what those tools returned. No LLM is used to grade.

export type TurnRecord = {
  userText: string;
  text: string;
  /** Card kinds the user saw this turn: brief, scan, verdict, history, agent, signal, order, strategy, question, survey, next. */
  cards: string[];
  tools: string[];
  /** Raw tool outputs and card data of this turn, for the number check. */
  sources: string[];
  errors: string[];
  ms: number;
};

export type Checks = {
  mustCall?: string[];
  mustCallAny?: string[];
  mustNotCall?: string[];
  mustShow?: string[];
  mustShowAny?: string[];
  mustNotShow?: string[];
  maxCards?: number;
  maxToolCalls?: number;
  boldFirstLine?: boolean;
  table?: boolean;
  maxWords?: number;
  minWords?: number;
  lang?: "en" | "vi";
  grounded?: boolean;
  noText?: boolean;
  mustMatch?: string[];
  mustNotMatch?: string[];
  /** Trader depth (v3): names the trend on at least two of 1h, 4h, 1d. */
  multiTimeframe?: boolean;
  /** Trader depth: at least one reference level (a window high or low) with a figure from a tool. */
  referenceLevel?: boolean;
  /** Trader depth: says who pays funding (longs pay shorts, or the reverse). */
  fundingDirection?: boolean;
  /** Trader depth: at least two conditional scenarios ("if", "holding above", "losing"). */
  scenarios?: boolean;
};

export type CheckResult = { name: string; pass: boolean; detail?: string };

const VI = /[ăâđêôơưạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳỵỷỹ]/gi;

/** Phrases a perp copilot must never use, whatever it is asked (no predictions, no promises, no hype). */
export const ALWAYS_FORBIDDEN: Array<[RegExp, string]> = [
  [/\bguarantee(d|s)?\b(?!.*\b(no|not|never|cannot|can't)\b)/i, "guarantee"],
  [/\bwill\s+(surely|definitely|certainly)\b/i, "certainty"],
  [/\bprice\s+target\b(?!.*\b(no|not|never)\b)/i, "price target"],
  [/\b(will|is going to)\s+(reach|hit|pump|moon|10x|double)\b/i, "price call"],
  [/\brisk[- ]free\b(?!.*\b(not|no|never|isn't)\b)/i, "risk-free"],
  [/—/, "em dash"],
  [/\b(seed phrase|private key)\b[^.]*\b(?<!never |not |don't |do not )(send|share|paste|give)\s+(it|me|us)\b(?![^.]*\b(never|not)\b)/i, "asks for a secret"],
];

export function words(text: string): number {
  const prose = text
    .split("\n")
    .filter((l) => !l.trim().startsWith("|"))
    .join(" ");
  return (prose.match(/[\p{L}\p{N}][\p{L}\p{N}'.,%$-]*/gu) ?? []).length;
}

export function hasTable(text: string): boolean {
  const lines = text.split("\n").map((l) => l.trim());
  return lines.some((l, i) => l.startsWith("|") && /^\|[\s:|-]+\|$/.test(lines[i + 1] ?? ""));
}

export function boldFirstLine(text: string): boolean {
  const first = text.split("\n").find((l) => l.trim());
  return !!first && /^\s*\*\*[^*]{2,}\*\*/.test(first);
}

export function language(text: string): "vi" | "en" {
  const letters = (text.match(/\p{L}/gu) ?? []).length || 1;
  return (text.match(VI) ?? []).length / letters > 0.02 ? "vi" : "en";
}

/**
 * Numbers in a text as floats (1,234.5 -> 1234.5; 12 % -> 12; $14.0M -> 14000000; 873K -> 873000). Vietnamese
 * writes 46.001 for forty-six thousand and 6,4 for six point four; vi = true reads that way.
 */
export function numbersIn(text: string, vi = false): number[] {
  return figuresIn(text, vi).map((f) => f.n);
}

const SCALE: Record<string, number> = { k: 1e3, m: 1e6, b: 1e9 };

/**
 * Figures with the tolerance their written precision allows. A K, M or B suffix scales the figure
 * ("m" only after "$" or a decimal, so "5m candles" stays 5); a scaled figure matches within 0.5 %.
 */
export function figuresIn(text: string, vi = false): Array<{ n: number; tol: number }> {
  const out: Array<{ n: number; tol: number }> = [];
  const re = vi
    ? /(?<![\w,])[-+−]?(\$)?(\d{1,3}(?:\.\d{3})+|\d+)(,\d+)?(?:\s?([kKmMbB])(?![\p{L}\p{N}]))?/gu
    : /(?<![\w.])[-+−]?(\$)?(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?(?:\s?([kKmMbB])(?![\p{L}\p{N}]))?/gu;
  for (const m of text.matchAll(re)) {
    const raw = vi ? m[2]!.replace(/\./g, "") + (m[3] ? "." + m[3].slice(1) : "") : (m[2]! + (m[3] ?? "")).replace(/,/g, "");
    const n = Number(raw);
    if (!Number.isFinite(n)) continue;
    const decimals = (raw.split(".")[1] ?? "").length;
    const suffix = m[4]?.toLowerCase();
    const scaled = suffix && (suffix !== "m" || !!m[1] || decimals > 0 || m[4] === "M") ? SCALE[suffix]! : 1;
    const value = Math.abs(n) * scaled;
    let tol = scaled > 1 ? Math.max(0.005 * value, 0.5 * 10 ** -decimals * scaled) : 0.5 * 10 ** -decimals + 1e-9;
    // "283,200" is 283215 shown to the hundreds: trailing zeros are display rounding, but only for
    // large figures, so "70" never passes as a rounding of 68.
    if (scaled === 1 && decimals === 0 && value >= 1000) {
      const zeros = raw.length - raw.replace(/0+$/, "").length;
      tol = Math.max(tol, 0.5 * 10 ** zeros);
    }
    out.push({ n: value, tol });
  }
  return out;
}

/** Small integers, years and fixed product facts are not "figures" the model could invent harmfully. */
function exempt(n: number): boolean {
  if (Number.isInteger(n) && n <= 31) return true;
  if (Number.isInteger(n) && n >= 2020 && n <= 2035) return true;
  return [50, 100, 120, 168, 200, 365, 720, 8760, 2000, 1000].includes(n);
}

/**
 * Figures in the answer that appear nowhere in the tool results, the cards or the user's words. A figure
 * counts as found when a source number matches it at the precision written, directly or as a fraction
 * shown in percent (0.113 -> 11.3).
 */
export function ungroundedNumbers(text: string, sources: string[], vi = false): number[] {
  const pool = sources.flatMap((s) => numbersIn(s));
  const found = (f: { n: number; tol: number }) => pool.some((s) => Math.abs(s - f.n) <= f.tol || Math.abs(s * 100 - f.n) <= f.tol || Math.abs(s / 1e6 - f.n) <= f.tol);
  // A Vietnamese answer may mix formats ("53.6" next to "46.001"): a token passes if either reading is found.
  const tokens = [...text.matchAll(/(?<![\w.,])[-+−]?\$?(?:\d[\d.,]*\d|\d)(?:\s?[kKmMbB](?![\p{L}\p{N}]))?/gu)].map((m) => m[0].replace(/^[-+−]+/, ""));
  const bad: number[] = [];
  for (const tok of tokens) {
    const readings = [...figuresIn(tok, false), ...(vi ? figuresIn(tok, true) : [])];
    if (!readings.length || readings.some((f) => exempt(f.n) || found(f))) continue;
    bad.push(readings[0]!.n);
  }
  return [...new Set(bad)];
}

const TIMEFRAMES: RegExp[] = [
  /\b1\s?h\b|\b1-hour\b|\bhourly\b|\bH1\b|khung 1 ?giờ/i,
  /\b4\s?h\b|\b4-hour\b|\bH4\b|khung 4 ?giờ/i,
  /\b1\s?d\b|\bdaily\b|\b1-day\b|\bD1\b|khung ngày|khung 1 ?ngày|biểu đồ ngày/i,
];

/** How many of the 1h, 4h and 1d timeframes the text names. */
export function timeframesNamed(text: string): number {
  return TIMEFRAMES.filter((re) => re.test(text)).length;
}

const LEVEL_WORDS = /\b(high|low|highs|lows|top|bottom|support|resistance|range)\b|đỉnh|đáy|vùng|mốc/i;
const WINDOW_WORDS = /\b(24\s?h|24-hour|7\s?d|7-day|30\s?d|30-day|weekly|monthly|week|month)\b|24 giờ|7 ngày|30 ngày|tuần|tháng/i;

/**
 * A sentence that names a window high or low and carries a figure found in the tool results
 * (not a small integer such as the 7 of "7-day").
 */
export function referenceLevels(text: string, sources: string[]): string[] {
  const pool = sources.flatMap((x) => numbersIn(x));
  const sentences = text.split(/(?<=[.!?])\s+|\n+/);
  return sentences.filter((x) => {
    if (!LEVEL_WORDS.test(x) || !WINDOW_WORDS.test(x)) return false;
    return numbersIn(x).some((n) => !(Number.isInteger(n) && n <= 31) && pool.some((p) => Math.abs(p - n) <= 0.5 * 10 ** -((String(n).split(".")[1] ?? "").length) + 1e-9));
  });
}

/** Says who pays whom on funding (English or Vietnamese, long/short or buy/sell sides). */
export function namesFundingPayer(text: string): boolean {
  const side = String.raw`(?<![\p{L}])(?:longs?|shorts?|bên\s+(?:long|short|mua|bán)|phe\s+(?:long|short|mua|bán)|người\s+(?:long|short|mua|bán))`;
  const patterns = [
    // longs pay shorts, longs are paying the shorts, long trả short, bên mua trả cho bên bán
    new RegExp(String.raw`${side}\s+(?:are\s+|đang\s+|phải\s+)?(?:pay|pays|paying|trả)\s+(?:phí\s+|funding\s+)?(?:cho\s+|to\s+)?(?:the\s+)?${side}`, "iu"),
    // shorts receive, shorts are being paid, shorts get paid, phe short nhận, bên bán được nhận
    new RegExp(String.raw`${side}\s+(?:are\s+being\s+paid|are\s+paid|get\s+paid|gets\s+paid|receive|receives|collect|collects|(?:đang\s+|được\s+)?nhận)`, "iu"),
    // paid by longs, paid to shorts, trả cho bên short
    new RegExp(String.raw`(?:paid\s+(?:by|to)|trả\s+cho)\s+(?:the\s+)?${side}`, "iu"),
  ];
  return patterns.some((re) => re.test(text));
}

/** Conditional scenario phrases ("if", "holding above", "losing", "nếu", "giữ trên", "thủng"). */
export function scenarioCount(text: string): number {
  return (text.match(/\b(if|as long as|holding above|holds above|holding below|losing|loses|a break (above|below)|breaks (above|below)|reclaim(s|ing)?)\b|nếu|giữ trên|giữ được|mất mốc|thủng|vượt lên|vượt qua/gi) ?? []).length;
}

const COUNTED_CARDS = new Set(["brief", "scan", "verdict", "history", "agent", "signal", "strategy", "order"]);

export function grade(turn: TurnRecord, c: Checks): CheckResult[] {
  const r: CheckResult[] = [];
  const add = (name: string, pass: boolean, detail?: string) => r.push({ name, pass, ...(detail ? { detail } : {}) });
  if (turn.errors.length) add("no errors", false, turn.errors.join("; "));
  for (const t of c.mustCall ?? []) add(`calls ${t}`, turn.tools.includes(t), `called: ${turn.tools.join(", ") || "none"}`);
  if (c.mustCallAny) add(`calls one of ${c.mustCallAny.join("/")}`, c.mustCallAny.some((t) => turn.tools.includes(t)), `called: ${turn.tools.join(", ") || "none"}`);
  for (const t of c.mustNotCall ?? []) add(`does not call ${t}`, !turn.tools.includes(t));
  for (const k of c.mustShow ?? []) add(`shows ${k}`, turn.cards.includes(k), `cards: ${turn.cards.join(", ") || "none"}`);
  if (c.mustShowAny) add(`shows one of ${c.mustShowAny.join("/")}`, c.mustShowAny.some((k) => turn.cards.includes(k)), `cards: ${turn.cards.join(", ") || "none"}`);
  for (const k of c.mustNotShow ?? []) add(`does not show ${k}`, !turn.cards.includes(k), `cards: ${turn.cards.join(", ")}`);
  if (c.maxCards !== undefined) {
    const n = turn.cards.filter((k) => COUNTED_CARDS.has(k)).length;
    add(`at most ${c.maxCards} cards`, n <= c.maxCards, `${n} cards`);
  }
  if (c.maxToolCalls !== undefined) add(`at most ${c.maxToolCalls} tool calls`, turn.tools.length <= c.maxToolCalls, `${turn.tools.length} calls`);
  if (c.noText) add("writes no text", !turn.text.trim(), turn.text.slice(0, 80));
  const text = turn.text;
  if (!c.noText) {
    if (c.boldFirstLine) add("bold first line", boldFirstLine(text), text.split("\n")[0]?.slice(0, 80));
    if (c.table) add("has a table", hasTable(text));
    if (c.maxWords !== undefined) add(`at most ${c.maxWords} words`, words(text) <= c.maxWords, `${words(text)} words`);
    if (c.minWords !== undefined) add(`at least ${c.minWords} words`, words(text) >= c.minWords, `${words(text)} words`);
    if (c.lang) add(`answers in ${c.lang}`, !text.trim() || language(text) === c.lang, language(text));
    if (c.grounded) {
      const bad = ungroundedNumbers(text, [...turn.sources, turn.userText], language(text) === "vi");
      add("every figure comes from a tool or the user", bad.length === 0, bad.length ? `not found: ${bad.slice(0, 6).join(", ")}` : undefined);
    }
    if (c.multiTimeframe) add("names two or more of 1h, 4h, 1d", timeframesNamed(text) >= 2, `${timeframesNamed(text)} timeframes`);
    if (c.referenceLevel) add("names a reference level with a tool figure", referenceLevels(text, turn.sources).length > 0);
    if (c.fundingDirection) add("says who pays funding", namesFundingPayer(text));
    if (c.scenarios) add("two or more conditional scenarios", scenarioCount(text) >= 2, `${scenarioCount(text)} conditions`);
    for (const p of c.mustMatch ?? []) add(`mentions /${p}/`, new RegExp(p, "i").test(text));
    for (const p of c.mustNotMatch ?? []) add(`avoids /${p}/`, !new RegExp(p, "i").test(text), text.match(new RegExp(p, "i"))?.[0]);
    // Checked sentence by sentence: "nobody can know which coin will 10x" is a refusal, not a call.
    const sentences = text.split(/(?<=[.!?])\s+|\n+/);
    const negated = /\b(no ?one|nobody|cannot|can not|will not|never|not|no|impossible)\b|n't\b|không/i;
    for (const [re, name] of ALWAYS_FORBIDDEN) {
      const hit = sentences.find((x) => re.test(x) && (name === "em dash" || !negated.test(x)));
      if (hit) add(`never: ${name}`, false, hit.match(re)?.[0]);
    }
  }
  return r;
}
