// Hyperliquid public funding history: the long-history proxy shown next to Phoenix's own (backtest and
// "history" labels only; Hyperliquid is not a trading venue for 4lpha SOL). Public API, no key.
import { VenueError, type FundingPoint } from '../phoenix/types.ts';
import { numberToPlain } from '../../lib/decimal.ts';

const PAGE_LIMIT = 500; // Hyperliquid returns at most 500 rows per request
const MAX_PAGES = 24;

export interface HyperliquidFundingReader {
  fundingHistory(coin: string, fromMs: number, toMs: number): Promise<readonly FundingPoint[]>;
}

interface RawRow {
  readonly fundingRate: string;
  readonly time: number;
}

function isRawRow(v: unknown): v is RawRow {
  if (typeof v !== 'object' || v === null) return false;
  const r = v as Record<string, unknown>;
  return typeof r.fundingRate === 'string' && typeof r.time === 'number';
}

/** Hyperliquid's fundingRate is already a decimal fraction per hour; it is normalised to a plain decimal. */
export function mapHyperliquidRows(rows: readonly unknown[]): FundingPoint[] {
  const out: FundingPoint[] = [];
  for (const row of rows) {
    if (!isRawRow(row)) continue;
    const n = Number(row.fundingRate);
    if (!Number.isFinite(n)) continue;
    out.push({ t: Math.floor(row.time / 3_600_000) * 3600, rate1h: numberToPlain(n) });
  }
  return out;
}

export function createHyperliquidFundingReader(apiUrl: string, timeoutMs = 8000): HyperliquidFundingReader {
  return {
    async fundingHistory(coin, fromMs, toMs) {
      const byHour = new Map<number, FundingPoint>();
      let start = fromMs;
      try {
        for (let i = 0; i < MAX_PAGES && start < toMs; i++) {
          const res = await fetch(`${apiUrl}/info`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ type: 'fundingHistory', coin, startTime: start, endTime: toMs }),
            signal: AbortSignal.timeout(timeoutMs),
          });
          if (!res.ok) throw new Error(`status ${res.status}`);
          const body: unknown = await res.json();
          if (!Array.isArray(body)) throw new Error('unexpected body');
          const points = mapHyperliquidRows(body);
          for (const p of points) byHour.set(p.t, p);
          if (body.length < PAGE_LIMIT) break;
          const last = body[body.length - 1];
          if (!isRawRow(last) || last.time + 1 <= start) break;
          start = last.time + 1;
        }
      } catch (err) {
        throw new VenueError('hyperliquid', 'fundingHistory', err);
      }
      return [...byHour.values()].sort((a, b) => a.t - b.t);
    },
  };
}
