// Money helpers. USDC has 6 decimals; amounts travel as strings of integer micro-USDC.

const MICRO = 1_000_000n;

/**
 * Parses a USDC amount a user typed ("150", "1,250.5", "200 usdc", "$75") into micro-USDC.
 * Returns null for anything that is not one clear non-negative amount with at most 6 decimals.
 */
export function parseUsdcToMicro(input: string): string | null {
  const cleaned = input
    .trim()
    .toLowerCase()
    .replace(/^\$\s*/, "")
    .replace(/\s*(usdc|usd|\$)$/, "")
    .replace(/(\d),(?=\d{3}(\D|$))/g, "$1")
    .trim();
  const m = /^(\d{1,12})(?:\.(\d{1,6}))?$/.exec(cleaned);
  if (!m) return null;
  const whole = BigInt(m[1] ?? "0");
  const frac = BigInt((m[2] ?? "").padEnd(6, "0"));
  return (whole * MICRO + frac).toString();
}

/** "100420000" -> "100.42", trimming trailing zeros but keeping two decimals when there is a fraction. */
export function formatMicro(micro: string, opts: { decimals?: number } = {}): string {
  const v = BigInt(micro);
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const whole = abs / MICRO;
  const frac = abs % MICRO;
  const wholeStr = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const decimals = opts.decimals;
  let fracStr = frac.toString().padStart(6, "0");
  if (decimals !== undefined) fracStr = fracStr.slice(0, decimals);
  else fracStr = fracStr.replace(/0+$/, "");
  if (fracStr.length === 1) fracStr += "0";
  return `${neg ? "-" : ""}${wholeStr}${fracStr ? "." + fracStr : ""}`;
}

export function microFromWhole(usdc: number): string {
  return (BigInt(Math.round(usdc)) * MICRO).toString();
}

/** "0.109" -> "10.9 %" (one decimal). Null stays "unknown". */
export function formatRatePct(rate: string | null | undefined): string {
  if (rate === null || rate === undefined) return "unknown";
  const n = Number(rate);
  if (!Number.isFinite(n)) return "unknown";
  return `${(n * 100).toFixed(1)} %`;
}
