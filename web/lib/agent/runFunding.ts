// The Funding tab of an agent's page: the hourly funding payments of the owner's main Phoenix account,
// kept to the agent's market and its run window, newest first, with their sum. Public data only
// (GET /api/account?part=funding), so the owner and a read-only visitor see the same rows.

export interface FundingRow {
  symbol: string;
  text: string;
  time: string | number | null;
  signature: string | null;
  fields?: Record<string, string | number | boolean | null | undefined>;
}
export interface FundingPage { items: FundingRow[]; nextCursor: string | null }
export interface RunWindow { market: string; startedAt?: string | null; stoppedAt?: string | null }
export interface RunFunding {
  rows: FundingRow[];
  /** Sum of the payments in `rows`, USDC: positive received, negative paid. */
  total: number;
  received: number;
  paid: number;
  /** True when every payment since the run started was read; false when the page cap stopped the walk. */
  complete: boolean;
}

/** Milliseconds since the epoch: Phoenix sends ISO strings, the demo sends milliseconds; seconds are accepted too. */
export function fundingTime(value: FundingRow['time']): number {
  if (value == null || value === '') return NaN;
  const n = typeof value === 'number' ? value : /^\d+(\.\d+)?$/.test(value) ? Number(value) : NaN;
  if (Number.isFinite(n)) return n < 1e12 ? n * 1000 : n;
  return Date.parse(String(value));
}

const sameMarket = (symbol: string, market: string) => symbol.replace(/-PERP$/i, '').toUpperCase() === market.toUpperCase();

/** Whether a page reached rows older than the run's start, so older pages hold nothing for this run. */
export function pastRunStart(page: FundingPage, startedAt?: string | null): boolean {
  const start = startedAt ? Date.parse(startedAt) : NaN;
  return Number.isFinite(start) && page.items.some(r => fundingTime(r.time) < start);
}

/** The payments of this run's market inside its window, and their sum. */
export function runFunding(pages: readonly FundingPage[], run: RunWindow, complete: boolean): RunFunding {
  const start = run.startedAt ? Date.parse(run.startedAt) : -Infinity;
  const end = run.stoppedAt ? Date.parse(run.stoppedAt) : Infinity;
  const seen = new Set<string>();
  const rows: FundingRow[] = [];
  for (const page of pages) for (const r of page.items) {
    const t = fundingTime(r.time);
    if (!sameMarket(String(r.symbol ?? ''), run.market) || !Number.isFinite(t) || t < start || t > end) continue;
    const key = t + ':' + r.symbol + ':' + String(r.fields?.payment ?? r.text);
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push(r);
  }
  rows.sort((a, b) => fundingTime(b.time) - fundingTime(a.time));
  let received = 0, paid = 0;
  for (const r of rows) {
    const p = Number(r.fields?.payment);
    if (!Number.isFinite(p)) continue;
    if (p > 0) received += p; else paid += p;
  }
  return { rows, total: received + paid, received, paid, complete };
}
