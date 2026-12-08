// The API sends rates as decimal fractions ("0.109" is 10.9 %). Models misread them, so code converts every
// rate to a labelled percent string before a tool result reaches the model.
import { formatRatePct } from "../money";

const ANNUAL = new Set(["fundingApr", "apr", "maxDrawdown", "timeInMarket", "winRate", "median", "worst10", "worst"]);

export function percentify(value: unknown, parentKey = ""): unknown {
  if (Array.isArray(value)) return value.map((v) => percentify(v, parentKey));
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (parentKey === "byYear" && typeof v === "string") out[k] = formatRatePct(v);
    else if (ANNUAL.has(k) && typeof v === "string") out[k] = formatRatePct(v);
    else if ((k === "fundingRate1h" || k === "rate") && typeof v === "string") out[k] = `${(Number(v) * 100).toFixed(5)} % per hour`;
    else if (k === "equity") continue; // long series, not needed for an answer
    else out[k] = percentify(v, k);
  }
  return out;
}
