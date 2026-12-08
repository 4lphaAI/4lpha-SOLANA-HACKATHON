// Chat order commands (CLAUDE.md ruling 11): turn the user's own words into order fields.
// Code reads every number from the user's text; a number the user did not write is refused.
// The LLM may propose fields through draft_order, but they are checked here with the same rules.

import { knownSymbols } from "../markets";
import { parseUsdcToMicro } from "../../money";

/** A Phoenix market symbol from the live market list (lib/copilot/markets.ts). */
export type OrderSymbol = string;
export type OrderSide = "long" | "short";
export type SizeUnit = "usd_margin" | "usd_notional" | "base";
export type TriggerUnit = "pct" | "price" | "usd_loss";

export type OrderFields = {
  symbol?: OrderSymbol;
  side?: OrderSide;
  size?: { value: string; unit: SizeUnit };
  leverage?: string;
  stopLoss?: { value: string; unit: TriggerUnit };
  takeProfit?: { value: string; unit: TriggerUnit };
  orderType?: "market" | "limit";
  limitPrice?: string;
};

export type ParseResult = {
  fields: OrderFields;
  /** A market the user named that Phoenix does not list here (for example DOGE). */
  unsupportedSymbol?: string;
  /** True when the text reads as an order command (a side plus a market or a size). */
  isOrder: boolean;
};

const NUM = String.raw`(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)`;

/** Names people type for a market, used only when that market is in the live list. */
const NAME_ALIASES: Record<string, string> = {
  solana: "SOL",
  bitcoin: "BTC",
  xbt: "BTC",
  ether: "ETH",
  ethereum: "ETH",
  hyperliquid: "HYPE",
  dogecoin: "DOGE",
  ripple: "XRP",
  cardano: "ADA",
  chainlink: "LINK",
  litecoin: "LTC",
  zcash: "ZEC",
};

/**
 * Tickers that are also everyday words (English or Vietnamese). They count as a market only when
 * written in capitals or with a "$" ("NEAR", "$LINK"), so "near 150" is not read as the NEAR market.
 */
const WORD_TICKERS = new Set(["near", "link", "pump", "mega", "lit", "chip", "uni", "mon", "ore", "met", "open", "pearl", "ray", "fil", "bp", "render", "virtual", "tao", "aero", "ena", "skr", "stonk", "ansem", "drv", "pons", "op", "s", "w", "me", "ai", "one", "ban", "do", "lo", "max", "risk", "sl", "tp"]);

/** Tickers people type; named so the answer can say one is not listed on Phoenix. */
const OTHER_TICKERS = /\b(doge|pepe|bonk|wif|jup|jto|xrp|ada|avax|bnb|sui|ltc|trx|shib|arb|matic|atom|sei|inj|tia|wld|ondo|zec|bch|xlm|pengu|popcat|trump)\b/gi;

/** Capitalised words that are not tickers. */
const NOT_TICKERS = /^(USD|USDC|USDT|TP|SL|ATH|ETF|PNL|ROI|LONG|SHORT|BUY|SELL|MUA|BAN|BÁN|LIMIT|MARKET|STOP|LOSS|TAKE|PROFIT|NOW|PLEASE|ALL|MAX|AND|THE|FOR|WITH)$/i;

const escapeRe = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Words that name each market: its symbol, a name alias, and "bonk" for a "kBONK" style market. */
function symbolWords(symbols: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const sym of symbols) {
    out.set(sym.toLowerCase(), sym);
    const k = /^k([A-Z0-9]{2,})$/.exec(sym);
    if (k && !symbols.includes(k[1]!)) out.set(k[1]!.toLowerCase(), sym);
  }
  for (const [name, sym] of Object.entries(NAME_ALIASES)) if (symbols.includes(sym)) out.set(name, sym);
  return out;
}

/** "1.5" -> "1500", "2" -> "2000": times one thousand on the digits, no floating point. */
function timesThousand(raw: string): string | null {
  const n = normalizeNumber(raw);
  if (!n) return null;
  const [int, frac = ""] = n.split(".");
  const f = frac.padEnd(3, "0");
  const out = `${int}${f.slice(0, 3)}${f.length > 3 ? `.${f.slice(3)}` : ""}`.replace(/^0+(?=\d)/, "");
  return normalizeNumber(out);
}

/**
 * Money shorthand with a thousands suffix: "$1k" -> "$1000", "1.5K USDC" -> "1500 USDC". Only "k": "5m" stays
 * as written (minutes or millions cannot be told apart). The parser and the user-number check both read the
 * expanded text, so "$1k" grounds the number 1000.
 */
export function expandThousands(text: string): string {
  return text.replace(new RegExp(String.raw`(\$\s*)?${NUM}\s?[kK](?![\p{L}\p{N}])`, "gu"), (all: string, dollar: string | undefined, num: string) => {
    const v = timesThousand(num);
    return v ? `${dollar ?? ""}${v}` : all;
  });
}

/** USD words after a number: USDC, USDT, USD, "U" (the usual shorthand for USDT), "$", đô. All read as USD. */
const USD_AFTER = String.raw`(?:usdc|usdt|usd|u|\$|đô|do)(?![\p{L}\p{N}])`;

/**
 * An amount typed for a strategy (the amount question): "150", "$1.5k", "1K USDC", "200u", "300 USDT".
 * Returns micro-USDC, or null when it is not a plain amount.
 */
export function parseAmountToMicro(input: string): string | null {
  const t = expandThousands(input.trim())
    .replace(/^\$\s*/, "")
    .replace(new RegExp(String.raw`\s*${USD_AFTER}\s*$`, "iu"), "")
    .trim();
  return parseUsdcToMicro(t);
}

/** "51,935.5" -> "51935.5". Returns null for anything that is not a plain positive number. */
export function normalizeNumber(raw: string): string | null {
  const s = raw.replace(/,/g, "").trim();
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  if (/^0+(\.0+)?$/.test(s)) return null;
  return s.replace(/^0+(?=\d)/, "");
}

/** Every number the user wrote, normalized. */
export function numbersIn(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of expandThousands(text).matchAll(new RegExp(NUM, "g"))) {
    const n = normalizeNumber(m[1]!);
    if (n) {
      out.add(n);
      // "10.0" and "10" are the same number for this check.
      out.add(String(Number(n)));
    }
  }
  return out;
}

function sideOf(t: string): OrderSide | undefined {
  const long = /\b(long|buy|go long|mua)\b/i.test(t);
  const short = /\b(short|sell|go short|bán|ban khong)\b/i.test(t);
  if (long && !short) return "long";
  if (short && !long) return "short";
  return undefined;
}

function symbolOf(t: string, symbols: readonly string[]): { symbol?: OrderSymbol; unsupported?: string } {
  const words = symbolWords(symbols);
  const found: string[] = [];
  for (const m of t.matchAll(/(?<![\p{L}\d])(\$?)([A-Za-z][A-Za-z0-9]{0,11})(?![\p{L}\d])/gu)) {
    const word = m[2]!;
    const lower = word.toLowerCase();
    const sym = words.get(lower);
    if (!sym) continue;
    if (WORD_TICKERS.has(lower) && !m[1] && word !== word.toUpperCase()) continue;
    found.push(sym);
  }
  const unique = [...new Set(found)];
  if (unique.length === 1) return { symbol: unique[0] };
  if (unique.length === 0) {
    for (const m of t.matchAll(OTHER_TICKERS)) if (!words.has(m[1]!.toLowerCase())) return { unsupported: m[1]!.toUpperCase() };
    // "$FOO" or a capitalised ticker-like word the list does not have.
    for (const m of t.matchAll(/\$([A-Za-z][A-Za-z0-9]{1,9})\b|(?<![\p{L}])([A-Z][A-Z0-9]{2,9})(?![\p{L}])/gu)) {
      const word = (m[1] ?? m[2])!;
      if (!NOT_TICKERS.test(word) && !words.has(word.toLowerCase())) return { unsupported: word.toUpperCase() };
    }
  }
  return {};
}

/** Pulls one trigger (stop loss or take profit) and removes its words from the text. */
function takeTrigger(t: string, words: string): { trigger?: { value: string; unit: TriggerUnit }; rest: string } {
  // "sl 2%" (word first) wins over "5% sl", and "5% sl" may not take a number that follows another
  // trigger word: in "tp 5% sl 2%" the 5 is the take profit, not the stop.
  const patterns: Array<[RegExp, TriggerUnit, number]> = [
    [new RegExp(String.raw`(?:${words})\s*(?:of|at|=|:)?\s*${NUM}\s*%`, "i"), "pct", 1],
    [new RegExp(String.raw`(?<!(?:${TRIGGER_WORDS})\s*(?:of|at|=|:)?\s*)${NUM}\s*%\s*(?:${words})`, "i"), "pct", 1],
    [new RegExp(String.raw`(?:${words})\s*(?:of|at|=|:)?\s*\$\s*${NUM}\s*(?:loss|usd|usdc)\b`, "i"), "usd_loss", 1],
    [new RegExp(String.raw`(?:${words})\s*(?:at|@|=|:)?\s*\$?\s*${NUM}(?!\s*%)`, "i"), "price", 1],
  ];
  for (const [re, unit, group] of patterns) {
    const m = t.match(re);
    if (m) {
      const value = normalizeNumber(m[group]!);
      if (value) return { trigger: { value, unit }, rest: t.replace(m[0], " ") };
    }
  }
  return { rest: t };
}

const STOP_WORDS = String.raw`stop[\s-]*loss|stoploss|stop|sl|cắt\s*lỗ|cat\s*lo`;
const TP_WORDS = String.raw`take[\s-]*profit|takeprofit|tp|chốt\s*lời|chot\s*loi`;
const TRIGGER_WORDS = `${STOP_WORDS}|${TP_WORDS}`;

/** Orders are short. Longer text is not read as an order (it goes to the model), which also bounds regex work. */
export const MAX_ORDER_TEXT = 400;

/** Reads order fields from one message. Pure; no I/O. `symbols` is the live market list (lib/copilot/markets.ts). */
export function parseOrderText(text: string, symbols: readonly string[] = knownSymbols()): ParseResult {
  if (text.length > MAX_ORDER_TEXT) return { fields: {}, isOrder: false };
  let t = ` ${text.replace(/\s+/g, " ")} `;
  // "8 percent" / "8 pct" / "8 phần trăm" mean 8 %, never a price of 8.
  t = t.replace(/(\d)\s*(?:percent|per\s*cent|pct|phần\s*trăm|phan\s*tram)(?![\p{L}])/giu, "$1%");
  // "$1k" and "1.5K" are read as 1000 and 1500. Shorthand like "2.5m" or "1b" is not read: the number stays
  // in the user's text, so the unused-number check stops the order and the card asks.
  t = expandThousands(t);
  t = t.replace(new RegExp(String.raw`\$?\s*${NUM}\s*[mMbB](?![\p{L}])`, "gu"), " ");
  const fields: OrderFields = {};

  // "lose at most $10" / "risk $10": a USDC loss at the stop.
  const maxLoss = t.match(new RegExp(String.raw`(?:lose\s*at\s*most|max(?:imum)?\s*loss(?:\s*of)?|risk(?:ing)?)\s*\$\s*${NUM}`, "i"));
  if (maxLoss) {
    const v = normalizeNumber(maxLoss[1]!);
    if (v) fields.stopLoss = { value: v, unit: "usd_loss" };
    t = t.replace(maxLoss[0], " ");
  }
  if (!fields.stopLoss) {
    const s = takeTrigger(t, STOP_WORDS);
    if (s.trigger) fields.stopLoss = s.trigger;
    t = s.rest;
  }
  const tp = takeTrigger(t, TP_WORDS);
  if (tp.trigger) fields.takeProfit = tp.trigger;
  t = tp.rest;

  // "3x", "3 x", "x3", "x 3", "×3", "leverage 3". A letter must not touch the x ("max 3" is not leverage).
  const lev = t.match(
    new RegExp(String.raw`${NUM}\s*[x×](?![A-Za-z])|(?<![A-Za-z])[x×]\s*${NUM}|(?:leverage|lev|đòn\s*bẩy|don\s*bay)\s*(?:of|=|:)?\s*${NUM}`, "i"),
  );
  if (lev) {
    const v = normalizeNumber(lev[1] ?? lev[2] ?? lev[3]!);
    if (v) fields.leverage = v;
    t = t.replace(lev[0], " ");
  }

  const limit = t.match(new RegExp(String.raw`(?:limit(?:\s*order)?\s*(?:at|@)?|\bat\b|@)\s*\$?\s*${NUM}(?!\s*(?:x|%))`, "i"));
  if (limit) {
    const v = normalizeNumber(limit[1]!);
    if (v) {
      fields.orderType = "limit";
      fields.limitPrice = v;
    }
    t = t.replace(limit[0], " ");
  } else {
    fields.orderType = "market";
  }

  const sym = symbolOf(t, symbols);
  if (sym.symbol) fields.symbol = sym.symbol;

  // Size: "$100 position" / "$100 notional" is notional; "2 SOL" is base; "$100" or "100 usdc" alone is margin.
  const notional = t.match(new RegExp(String.raw`\$\s*${NUM}\s*(?:position|notional|size|worth)|${NUM}\s*${USD_AFTER}\s*(?:position|notional|worth)`, "iu"));
  // Not preceded by "$": "$100 SOL" is 100 USDC on SOL, not 100 SOL.
  // Base units only in the market's own symbol (or its name), never "bonk" for a kBONK market.
  const baseWords = [...symbolWords(symbols)].filter(([w, sym]) => w === sym.toLowerCase() || w in NAME_ALIASES).map(([w]) => escapeRe(w));
  const base = baseWords.length ? t.match(new RegExp(String.raw`(?<!\$\s?)(?<![\d.,])${NUM}\s*(${baseWords.join("|")})\b`, "i")) : null;
  const margin = t.match(new RegExp(String.raw`\$\s*${NUM}|${NUM}\s*${USD_AFTER}`, "iu"));
  if (notional) {
    const v = normalizeNumber(notional[1] ?? notional[2]!);
    if (v) fields.size = { value: v, unit: "usd_notional" };
  } else if (base) {
    const v = normalizeNumber(base[1]!);
    if (v) fields.size = { value: v, unit: "base" };
  } else if (margin) {
    const v = normalizeNumber(margin[1] ?? margin[2]!);
    if (v) fields.size = { value: v, unit: "usd_margin" };
  }

  const side = sideOf(t);
  if (side) fields.side = side;

  // A question about trading ("should I long SOL?", "có nên long SOL không") is not an order.
  const question = /\?|\b(should|would|could|is it|is now|why|what|how|when|worth|có nên|nên không|nên\s+\w+\s+không|không nhỉ|thế nào|tại sao)\b/i.test(text);
  const isOrder = !question && !!fields.side && (!!fields.symbol || !!sym.unsupported || !!fields.size);
  return { fields, unsupportedSymbol: sym.unsupported, isOrder };
}

/** Each number the user wrote, in order, one entry per occurrence, with its equal forms ("10.0" and "10"). */
function numberTokens(text: string): Array<Set<string>> {
  const out: Array<Set<string>> = [];
  for (const m of expandThousands(text).matchAll(new RegExp(NUM, "g"))) {
    const n = normalizeNumber(m[1]!);
    if (n) out.push(new Set([n, String(Number(n))]));
    // A zero is still a number the user wrote ("0x", "$0"): no field can take it, so the order stops.
    else out.push(new Set(["0"]));
  }
  return out;
}

/**
 * Values in fields that do not appear in the user's own text. Empty means every number came from
 * the user. Each number the user wrote fills one field only: in "long SOL 10x" the 10 is the
 * leverage and cannot also be the size.
 */
export function numbersNotFromUser(fields: OrderFields, userText: string): string[] {
  const tokens = numberTokens(userText);
  const used = new Set<number>();
  const values = [fields.size?.value, fields.leverage, fields.stopLoss?.value, fields.takeProfit?.value, fields.limitPrice].filter(
    (v): v is string => typeof v === "string",
  );
  return values.filter((v) => {
    const n = normalizeNumber(v);
    if (!n) return true;
    const forms = [n, String(Number(n))];
    const i = tokens.findIndex((t, idx) => !used.has(idx) && forms.some((f) => t.has(f)));
    if (i < 0) return true;
    used.add(i);
    return false;
  });
}

/**
 * Numbers the user wrote that no field took, in the order written. A number code could not place
 * (for example a leverage form it does not know) must stop the order, never be silently dropped:
 * dropping "x3" would place the order at the default leverage.
 */
export function unusedUserNumbers(fields: OrderFields, userText: string): string[] {
  const tokens = numberTokens(userText);
  const used = new Set<number>();
  const values = [fields.size?.value, fields.leverage, fields.stopLoss?.value, fields.takeProfit?.value, fields.limitPrice].filter(
    (v): v is string => typeof v === "string",
  );
  for (const v of values) {
    const n = normalizeNumber(v);
    if (!n) continue;
    const forms = [n, String(Number(n))];
    const i = tokens.findIndex((t, idx) => !used.has(idx) && forms.some((f) => t.has(f)));
    if (i >= 0) used.add(i);
  }
  return tokens.filter((_, idx) => !used.has(idx)).map((t) => [...t][0]!);
}

/** Coerces untrusted input (for example LLM tool arguments) into OrderFields, dropping anything malformed. */
export function coerceFields(raw: unknown, symbols: readonly string[] = knownSymbols()): OrderFields {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const out: OrderFields = {};
  const sym = typeof r.symbol === "string" ? r.symbol.trim() : "";
  const match = symbols.find((x) => x === sym) ?? symbols.find((x) => x.toUpperCase() === sym.toUpperCase());
  if (match) out.symbol = match;
  if (r.side === "long" || r.side === "short") out.side = r.side;
  const num = (v: unknown) => (typeof v === "string" || typeof v === "number" ? normalizeNumber(String(v)) : null);
  const size = r.size as Record<string, unknown> | undefined;
  if (size && ["usd_margin", "usd_notional", "base"].includes(String(size.unit))) {
    const v = num(size.value);
    if (v) out.size = { value: v, unit: size.unit as SizeUnit };
  }
  const lev = num(r.leverage);
  if (lev) out.leverage = lev;
  for (const key of ["stopLoss", "takeProfit"] as const) {
    const tr = r[key] as Record<string, unknown> | undefined;
    if (tr && ["pct", "price", "usd_loss"].includes(String(tr.unit))) {
      const v = num(tr.value);
      if (v) out[key] = { value: v, unit: tr.unit as TriggerUnit };
    }
  }
  out.orderType = r.orderType === "limit" ? "limit" : "market";
  const lp = num(r.limitPrice);
  if (out.orderType === "limit" && lp) out.limitPrice = lp;
  if (out.orderType === "limit" && !out.limitPrice) out.orderType = "market";
  return out;
}
