// Smart Switch's history for the review popup: the regime replay rows of web/fixtures/marketplace-carry-switch-replay.json
// (Binance 1h prices plus Hyperliquid funding, the plane's classifier), returns within each calendar year for one market
// and safety level. History, not an expected return. Imported only by the Smart Switch screen, so the fixture stays out
// of the other agent screens.
import replay from '../../fixtures/marketplace-carry-switch-replay.json';
import { switchPreset } from './regime';

export interface SwitchYear {
  readonly year: string;
  /** Net return within the year, a fraction (0.0573 is +5.73 %). */
  readonly ret: number;
  /** Days of data in that year (2023 starts on 12 May, HYPE on 30 May 2025, 2026 ends on 28 Nov). */
  readonly days: number;
}
export interface SwitchHistory {
  readonly from: string;
  /** End, exclusive. */
  readonly to: string;
  readonly years: readonly SwitchYear[];
}

interface Period { readonly from?: unknown; readonly to?: unknown; readonly days?: unknown; readonly netReturn?: unknown }
interface Row { readonly strategy?: unknown; readonly market?: unknown; readonly preset?: unknown; readonly hyperliquidHistory?: Readonly<Record<string, Period | null>> | null }

/** Pure: the by-year history of one regime row in a replay table, or null when there is none. */
export function switchHistoryFrom(rows: readonly Row[], market: string, preset: string): SwitchHistory | null {
  const row = rows.find((r) => r.strategy === 'regime' && r.market === market && r.preset === 'adx-4h-' + preset);
  const byYear = row?.hyperliquidHistory;
  if (!byYear) return null;
  const years: SwitchYear[] = [];
  let from = '', to = '';
  for (const year of Object.keys(byYear).sort()) {
    const p = byYear[year];
    if (!p || typeof p.netReturn !== 'number' || !Number.isFinite(p.netReturn) || typeof p.from !== 'string' || typeof p.to !== 'string') continue;
    years.push({ year, ret: p.netReturn, days: typeof p.days === 'number' ? p.days : 0 });
    if (!from) from = p.from;
    to = p.to;
  }
  return years.length ? { from, to, years } : null;
}

/** The history for a market and safety level (bare level, or the plane's preset id). */
export function switchHistory(market: string, presetOrLevel: string): SwitchHistory | null {
  const preset = presetOrLevel.endsWith('-hype') || market !== 'HYPE' ? presetOrLevel : switchPreset(presetOrLevel, market);
  return switchHistoryFrom((replay as { rows: readonly Row[] }).rows, market, preset);
}
