// Number formatting for demo responses, in the plane's string conventions (micro-USDC integer strings, decimal
// strings with trailing zeros trimmed).
export function micro(usdc: number): string {
  if (!Number.isFinite(usdc)) return "0";
  return String(Math.round(usdc * 1e6));
}

export function microPos(usdc: number): string {
  return micro(Math.max(0, usdc));
}

export function fromMicro(m: string | number | bigint): number {
  return Number(m) / 1e6;
}

export function dec(x: number, decimals = 6): string {
  if (!Number.isFinite(x)) return "0";
  const s = x.toFixed(decimals);
  return s.includes(".") ? s.replace(/0+$/, "").replace(/\.$/, "") : s;
}

/** Price string with enough precision for small prices (up to 8 significant decimals below 1). */
export function price(x: number): string {
  if (!Number.isFinite(x) || x <= 0) return "0";
  const decimals = x >= 1000 ? 2 : x >= 1 ? 4 : 8;
  return dec(x, decimals);
}

export function iso(ms: number): string {
  return new Date(ms).toISOString();
}

const USDC_RE = /^(0|[1-9]\d{0,13})(\.\d{1,6})?$/;
/** A USDC decimal string ("12.5") as a number, or null. */
export function parseUsdc(s: unknown): number | null {
  if (typeof s !== "string" || !USDC_RE.test(s)) return null;
  return Number(s);
}

export function parseMicro(s: unknown): number | null {
  if (typeof s !== "string" || !/^(0|[1-9]\d{0,19})$/.test(s)) return null;
  return Number(s) / 1e6;
}

export function parsePrice(s: unknown): number | null {
  if (s === null || s === undefined || s === "") return null;
  if (typeof s !== "string" || !/^\d{1,12}(\.\d{1,12})?$/.test(s)) return NaN;
  const n = Number(s);
  return n > 0 ? n : NaN;
}
