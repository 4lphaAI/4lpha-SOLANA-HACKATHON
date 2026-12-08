// Smart Switch (plane id `regime`, docs/specs/regime-switch-worker.md) in the web app: the safety levels as guides, the
// draft the plane validates, and display helpers. The plane picks the mode, builds the grid and sizes every leg; the web
// never builds a number that reaches a transaction. No fixture is imported here: the agents table uses this module on
// every agent screen (the history lives in regime-history.ts).
import { microFromInput, usdcText } from './draft';
import type { AgentView, RegimeDraftInput, RegimeGridView, RegimeValidation } from './types';

type RegimeOk = Extract<RegimeValidation, { ok: true }>;

/** The plane's limits (docs/specs/regime-switch-worker.md section 1); the plane stays the authority. */
export const SWITCH_MIN_USDC = 10;
/** Opens at 20 USDC on SOL, Standard (spec section 1), or at the plane's maximum when that is lower. */
export const SWITCH_DEFAULT = { market: 'SOL', level: 'standard', amount: '20' } as const;

export interface SwitchLevel {
  /** The bare level: conservative, standard or efficient. */
  readonly level: string;
  /** The plane's preset id (HYPE adds "-hype"). */
  readonly preset: string;
  readonly label: string;
  readonly bufferBps: number;
}

/** Neutral Carry's safety levels by market (ruling 8; HYPE proposed), the fallback until the plane's catalog answers. */
export function switchLevels(market: string): SwitchLevel[] {
  const rows: [string, string, number][] = market === 'HYPE'
    ? [['conservative', 'Conservative', 3500], ['standard', 'Standard', 2500]]
    : [['conservative', 'Conservative', 3000], ['standard', 'Standard', 2000], ['efficient', 'Efficient', 1200]];
  return rows.map(([level, label, bufferBps]) => ({ level, preset: switchPreset(level, market), label, bufferBps }));
}
/** The plane's preset id for a level on a market. */
export function switchPreset(level: string, market: string): string {
  return market === 'HYPE' ? level + '-hype' : level;
}
/** The bare level of a preset id, a Marketplace replay preset ("adx-4h-standard-hype") or null (the archived "adx-4h"). */
export function levelOfPreset(preset: string): string | null {
  const bare = preset.replace(/^adx-4h-/, '').replace(/-hype$/, '');
  return ['conservative', 'standard', 'efficient'].includes(bare) ? bare : null;
}

/** The draft the plane validates: market, safety level and amount, nothing else. Null when the amount does not parse. */
export function regimeDraft(f: { readonly market: string; readonly level: string; readonly amount: string }): RegimeDraftInput | null {
  const amountMicro = microFromInput(f.amount);
  if (!amountMicro || !/^[A-Z]{2,10}$/.test(f.market) || !switchLevels(f.market).some((l) => l.level === f.level)) return null;
  return { strategyId: 'regime', market: f.market, preset: switchPreset(f.level, f.market), amountMicro };
}

/** "Grid", "Arbitrage", "USDC" (the Marketplace names of the three modes). */
export function modeLabel(mode: string | null | undefined): string {
  if (mode === 'grid') return 'Grid';
  if (mode === 'carry') return 'Arbitrage';
  if (mode === 'flat') return 'USDC';
  return '--';
}
/**
 * Stage 2 (plane spec docs/specs/regime-switch-worker.md section 7): the Arbitrage leg runs. The owner signs each swap;
 * the wallet opens by itself while the app is open.
 */
export const ARBITRAGE_LEG_ACTIVE = true;
/** The mode the rules pick now, as the agent acts on it: "Arbitrage, not active yet" while stage 1 runs. */
export function modeNowLabel(mode: string | null | undefined): string {
  return mode === 'carry' && !ARBITRAGE_LEG_ACTIVE ? 'Arbitrage, not active yet' : modeLabel(mode);
}
/** "Range", "Trend", "Undecided". */
export function regimeLabel(regime: string | null | undefined): string {
  if (regime === 'range') return 'Range';
  if (regime === 'trend') return 'Trend';
  if (regime === 'unknown') return 'Undecided';
  return '--';
}
/** The plane's annualised funding fraction ("0.075") as "+7.5%"; "--" when missing. History, never a return. */
export function fundingFracText(frac: string | null | undefined): string {
  const v = Number(frac);
  if (typeof frac !== 'string' || frac.trim() === '' || !Number.isFinite(v)) return '--';
  return (v > 0 ? '+' : '') + (v * 100).toFixed(1) + '%';
}
/** The web's own funding average, already in percent (7.5), as "+7.5%"; "--" when missing. */
export function fundingPctText(pct: number | null | undefined): string {
  if (typeof pct !== 'number' || !Number.isFinite(pct)) return '--';
  return (pct > 0 ? '+' : '') + pct.toFixed(1) + '%';
}
/** "+25%" from the plane's bufferCoversRise ("0.25"). */
export function coverText(rise: string | null | undefined): string {
  const n = Number(rise);
  return typeof rise === 'string' && rise.trim() !== '' && Number.isFinite(n) ? '+' + Math.round(n * 100) + '%' : '--';
}

/** The estimate rows from the plane's answer (display only; the plane rebuilds every leg when it starts). */
export function regimeRows(ok: RegimeOk): [string, string, string?][] {
  const e = ok.estimate, n = ok.normalized, g = e.grid, c = e.carry;
  const rows: [string, string, string?][] = [
    ['Mode now', modeNowLabel(e.now.mode)],
    ['Why', e.now.reason || '--'],
  ];
  if (g) {
    rows.push(
      ['Grid range', g.lowerPrice + ' to ' + g.upperPrice],
      ['Grids', String(g.gridCount)],
      ['Size per order', g.qtyPerOrder + ' ' + n.market],
      ['Stops', g.stopLowerPrice + ' / ' + g.stopUpperPrice, 'grid-loss'],
      ['Loss at stop', usdcText(g.worstLossMicro) + ' USDC', 'grid-loss'],
    );
  } else rows.push(['Grid range', '--']);
  if (c) {
    rows.push(
      ['Arbitrage spot', usdcText(c.spotNotionalMicro) + ' USDC of ' + c.collateralSymbol],
      ['Arbitrage short', c.baseQty + ' ' + n.market],
      ['Buffer', usdcText(c.bufferMicro) + ' USDC'],
    );
  } else rows.push(['Arbitrage spot', '--']);
  return rows;
}

/** The smallest amount the plane accepts for this setting, from its answer, or null. */
export function regimeMinimum(v: RegimeValidation | null): string | null {
  if (!v) return null;
  if (v.ok) return v.minimums.amountMicro;
  return v.errors.find((e) => e.field === 'amountMicro' && e.nearestValid)?.nearestValid ?? null;
}

/** The account tab next to History: Positions in Arbitrage mode, Open orders otherwise (README section 5). */
export function switchAccountTab(mode: string | null | undefined): 'orders' | 'positions' {
  return mode === 'carry' ? 'positions' : 'orders';
}

/** The owner's agent of this strategy that is live (not stopped, not still starting), newest first in the plane's list. */
export function activeRegime(agents: readonly AgentView[], owner: string): AgentView | null {
  return agents.find((a) => a.owner === owner && a.strategyId === 'regime' && a.state !== 'stopped' && a.state !== 'preparing') ?? null;
}
/** A Smart Switch agent in Grid mode with its grid known: the table's two-sided estimate and the chart lines apply. */
export function regimeGridMode(a: Pick<AgentView, 'strategyId' | 'regime'>): boolean {
  return a.strategyId === 'regime' && a.regime?.mode === 'grid' && !!a.regime.grid;
}

export interface ChartLevel { readonly price: number; readonly title?: string; readonly color: string }

/**
 * The chart's lines for an agent's active grid: each grid line (arithmetic: lower + k x step, as the plane's plan), buys
 * below the mark, sells above, and the two stops. Display only.
 */
export function regimeGridLevels(g: RegimeGridView | null | undefined, mark: number): ChartLevel[] {
  if (!g) return [];
  const lo = Number(g.lowerPrice), hi = Number(g.upperPrice), n = g.gridCount;
  if (!(lo > 0) || !(hi > lo) || !Number.isInteger(n) || n < 1 || n > 200) return [];
  const step = (hi - lo) / n;
  const out: ChartLevel[] = [];
  for (let k = 0; k <= n; k++) {
    const price = lo + k * step;
    out.push({ price, color: mark > 0 ? (price < mark ? '#358763' : '#a3545b') : '#7a8288' });
  }
  for (const s of [g.stopLowerPrice, g.stopUpperPrice]) if (Number(s) > 0) out.push({ price: Number(s), title: 'SL', color: '#e5484d' });
  return out;
}

/** The short switch rules shown read-only on the form (spec v0.3 via docs/specs/regime-switch-worker.md). */
export const SWITCH_RULES: readonly string[] = [
  'Reads ADX(14) on closed 4h candles.',
  'Below 20 is a range: it runs Grid.',
  'Above 25 is a trend: Arbitrage if 7d funding is above 5%, else USDC.',
  'Switches after 3 candles agree, and closes one mode before the next.',
  'Arbitrage needs your signature for each swap. Your wallet opens by itself while this page is open.',
  'Unsigned after 30 minutes: it waits in USDC and asks again after the next 4h close.',
];
/** The honest line (CLAUDE.md ruling 4), on the screen and in the review. */
export const SWITCH_HONEST = 'Over 2023 to 2026 it returned less than Arbitrage alone.';
/** Stage 1: the replay includes Arbitrage mode, which this agent cannot enter yet. */
export const SWITCH_STAGE_NOTE = ARBITRAGE_LEG_ACTIVE ? '' : 'Includes Arbitrage mode, which is not active yet. Now: Grid or USDC only.';

/** Display only: "+5.73%" from a fraction (0.0573). */
export function signedPct(v: number | null | undefined): string {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '--';
  return (v > 0 ? '+' : '') + (v * 100).toFixed(2) + '%';
}
