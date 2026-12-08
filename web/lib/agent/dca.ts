// Futures DCA in the web app (docs/agents-ui/futures-dca.md, docs/API.md "Futures DCA"): the named shapes as guides, the
// draft the plane validates, and display helpers. Code parses every number from the user's own text into the plane's
// integer units (bps, percent, whole weights); a value that does not parse gives no draft. The plane stays the
// authority on every bound and computes every price, size and loss.
import { microFromInput } from './draft';
import type { DcaDraftInput, DcaShapeParams, DcaStatus, DcaValidation, FieldError } from './types';

export type DcaSide = 'long' | 'short';

export interface DcaShapeView extends DcaShapeParams {
  readonly id: string;
  readonly label: string;
  readonly nativeLeverage: number;
}

/** Codex's research ladders, as the plane's catalog (src/strategies/futures-dca/config.ts). Guides only. */
export const DCA_SHAPES: readonly DcaShapeView[] = [
  { id: 'steady', label: 'Steady', nativeLeverage: 1, stepBps: 150, stepScalePct: 120, adds: 6, baseWeight: 30, addWeight: 20, takeProfitBps: 150, stopLossBps: 1500 },
  { id: 'balanced', label: 'Balanced', nativeLeverage: 2, stepBps: 100, stepScalePct: 100, adds: 8, baseWeight: 30, addWeight: 15, takeProfitBps: 120, stopLossBps: 1200 },
  { id: 'active', label: 'Active', nativeLeverage: 2, stepBps: 50, stepScalePct: 110, adds: 10, baseWeight: 30, addWeight: 12, takeProfitBps: 80, stopLossBps: 800 },
  { id: 'ladder-1-3', label: '1% / 3% TP', nativeLeverage: 2, stepBps: 100, stepScalePct: 100, adds: 8, baseWeight: 20, addWeight: 15, takeProfitBps: 300, stopLossBps: 1200 },
  { id: 'ladder-1-25', label: '1% / 2.5% TP', nativeLeverage: 2, stepBps: 100, stepScalePct: 100, adds: 8, baseWeight: 20, addWeight: 15, takeProfitBps: 250, stopLossBps: 1000 },
  { id: 'ladder-2-15', label: '2% / 1.5% TP', nativeLeverage: 2, stepBps: 200, stepScalePct: 100, adds: 8, baseWeight: 20, addWeight: 15, takeProfitBps: 150, stopLossBps: 1000 },
  { id: 'ladder-3-15', label: '3% / 1.5% TP', nativeLeverage: 2, stepBps: 300, stepScalePct: 100, adds: 8, baseWeight: 20, addWeight: 15, takeProfitBps: 150, stopLossBps: 1200 },
];
/** The chips the form shows first; a ladder opened from a link joins them. */
export const DCA_QUICK_SHAPES = ['steady', 'balanced', 'active'] as const;
export const findShape = (id: string) => DCA_SHAPES.find((s) => s.id === id) ?? null;

/** The plane's bounds (spec section 2), for the form's guides. */
export const DCA_RULES = {
  stepBps: [50, 500], stepScalePct: [100, 150], adds: [1, 10], weight: [1, 100], takeProfitBps: [50, 500], stopLossBps: [300, 2500],
  leverage: [1, 2, 3], minUsdc: 10, maxUsdc: 2000,
} as const;
/** Open filled at Balanced 2x with 20 USDC and the adds cut to fit (operator, 2026-12-06). */
export const DCA_DEFAULT = { shape: 'balanced', leverage: 2, amount: '20' } as const;

/** The form's text values (what the user typed or a shape filled in). */
export interface DcaForm {
  readonly market: string;
  readonly side: DcaSide;
  readonly leverage: number;
  /** Percent strings: "1.0" is 100 bps. */
  readonly step: string;
  /** Multiplier string: "1.2" is 120 percent. */
  readonly stepScale: string;
  readonly adds: string;
  readonly baseWeight: string;
  readonly addWeight: string;
  readonly takeProfit: string;
  readonly stopLoss: string;
  readonly amount: string;
}

/** "1.25" (percent, at most two decimals) to 125 bps; null for anything else. */
export function bpsFromPct(text: string): number | null {
  const t = text.trim();
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(t)) return null;
  const [w, f = ''] = t.split('.');
  return Number(w) * 100 + Number((f + '00').slice(0, 2));
}
/** "1.2" (multiplier, at most two decimals) to 120 percent; null for anything else. */
export function pctFromMultiplier(text: string): number | null {
  return bpsFromPct(text);
}
/** A whole number from 1 to 999; null for anything else. */
export function wholeFrom(text: string): number | null {
  const t = text.trim();
  return /^[1-9]\d{0,2}$/.test(t) ? Number(t) : null;
}
const pctOf = (bps: number) => String(+(bps / 100).toFixed(2));

/** The form's values for a shape (and its multiplier as "1.2"). */
export function shapeForm(s: DcaShapeParams): Pick<DcaForm, 'step' | 'stepScale' | 'adds' | 'baseWeight' | 'addWeight' | 'takeProfit' | 'stopLoss'> {
  return { step: pctOf(s.stepBps), stepScale: (s.stepScalePct / 100).toFixed(2), adds: String(s.adds), baseWeight: String(s.baseWeight),
    addWeight: String(s.addWeight), takeProfit: pctOf(s.takeProfitBps), stopLoss: pctOf(s.stopLossBps) };
}

/** The shape fields parsed from the form, or the first field that does not parse. */
export function shapeFrom(f: DcaForm): DcaShapeParams | { readonly bad: keyof DcaForm } {
  const stepBps = bpsFromPct(f.step);
  if (stepBps === null) return { bad: 'step' };
  const stepScalePct = pctFromMultiplier(f.stepScale);
  if (stepScalePct === null) return { bad: 'stepScale' };
  const adds = wholeFrom(f.adds);
  if (adds === null) return { bad: 'adds' };
  const baseWeight = wholeFrom(f.baseWeight);
  if (baseWeight === null) return { bad: 'baseWeight' };
  const addWeight = wholeFrom(f.addWeight);
  if (addWeight === null) return { bad: 'addWeight' };
  const takeProfitBps = bpsFromPct(f.takeProfit);
  if (takeProfitBps === null) return { bad: 'takeProfit' };
  const stopLossBps = bpsFromPct(f.stopLoss);
  if (stopLossBps === null) return { bad: 'stopLoss' };
  return { stepBps, stepScalePct, adds, baseWeight, addWeight, takeProfitBps, stopLossBps };
}

/** The named shape these exact fields are, or null (a custom shape). */
export function namedShapeOf(s: DcaShapeParams): DcaShapeView | null {
  return DCA_SHAPES.find((n) => n.stepBps === s.stepBps && n.stepScalePct === s.stepScalePct && n.adds === s.adds && n.baseWeight === s.baseWeight &&
    n.addWeight === s.addWeight && n.takeProfitBps === s.takeProfitBps && n.stopLossBps === s.stopLossBps) ?? null;
}

/** One guide per problem, in field order: the plane's bounds (the plane still decides). Empty when the form fits. */
export function dcaFormHint(f: DcaForm): { readonly field: keyof DcaForm; readonly text: string } | null {
  const s = shapeFrom(f);
  const texts: Record<string, string> = {
    step: 'Step: 0.5% to 5%, at most two decimals', stepScale: 'Step scale: 1.00 to 1.50', adds: 'Add orders: 1 to 10',
    baseWeight: 'Base share: a whole number from 1 to 100', addWeight: 'Add share: a whole number from 1 to 100',
    takeProfit: 'Take profit: 0.5% to 5%, at most two decimals', stopLoss: 'Stop loss: 3% to 25%, at most two decimals',
  };
  if ('bad' in s) return { field: s.bad, text: texts[s.bad]! };
  const out = (field: keyof DcaForm, v: number, [lo, hi]: readonly [number, number]) => (v < lo || v > hi ? { field, text: texts[field]! } : null);
  return out('step', s.stepBps, DCA_RULES.stepBps) ?? out('stepScale', s.stepScalePct, DCA_RULES.stepScalePct) ?? out('adds', s.adds, DCA_RULES.adds) ??
    out('baseWeight', s.baseWeight, DCA_RULES.weight) ?? out('addWeight', s.addWeight, DCA_RULES.weight) ??
    out('takeProfit', s.takeProfitBps, DCA_RULES.takeProfitBps) ?? out('stopLoss', s.stopLossBps, DCA_RULES.stopLossBps);
}

/**
 * The draft the plane validates: a named shape by its id when the fields are exactly that shape, otherwise `custom`
 * with every field. Null when a value does not parse.
 */
export function dcaDraft(f: DcaForm): DcaDraftInput | null {
  const amountMicro = microFromInput(f.amount);
  if (!amountMicro || !/^[A-Z]{2,10}$/.test(f.market) || (f.side !== 'long' && f.side !== 'short')) return null;
  if (!(DCA_RULES.leverage as readonly number[]).includes(f.leverage)) return null;
  const s = shapeFrom(f);
  if ('bad' in s) return null;
  const named = namedShapeOf(s);
  return named
    ? { strategyId: 'futures-dca', market: f.market, side: f.side, shape: named.id, params: { leverage: f.leverage }, amountMicro }
    : { strategyId: 'futures-dca', market: f.market, side: f.side, shape: 'custom', params: { leverage: f.leverage, ...s }, amountMicro };
}

/** The most adds that fit the amount, when the plane says the ladder is too long for it (rule too_many_for_amount). */
export function addsThatFit(v: DcaValidation | null): number | null {
  if (!v || v.ok) return null;
  const e = v.errors.find((x: FieldError) => x.field === 'params.adds' && x.rule === 'too_many_for_amount');
  const n = e?.nearestValid ? Number(e.nearestValid) : NaN;
  return Number.isInteger(n) && n >= 1 ? n : null;
}

/** Display only: a fraction (0.0123) as "+1.23%". */
export function fracText(v: number | null | undefined, signed = false): string {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '--';
  return (signed && v > 0 ? '+' : '') + (v * 100).toFixed(2) + '%';
}

/** The status sub-line of a running agent: "Round 3 · TP 61.20" (no adds count, operator 2026-12-07). */
export function dcaStatusLine(s: DcaStatus | null | undefined): string | null {
  if (!s) return null;
  // a hold names itself (it read as "after the cooldown" between rounds, 2026-12-08); Pause then Resume lifts it
  if (s.phase === 'held') return 'Round ' + s.roundNo + ' · held: ' + (s.heldReason ?? 'check').replace(/_/g, ' ') + ' · Pause, then Resume to go on';
  if (s.phase === 'stopped_out') {
    const why = s.stopReason === 'equity_stop' ? 'equity floor' : s.stopReason === 'venue_event' ? 'Phoenix liquidation or settlement' : 'stop loss';
    return 'Ended at its ' + why + ' after ' + s.roundsSettled + (s.roundsSettled === 1 ? ' round' : ' rounds');
  }
  const parts = ['Round ' + s.roundNo];
  if (s.roundPhase === 'idle') parts.push(s.roundsSettled ? 'next round after the cooldown' : 'opening soon');
  else if (s.roundPhase === 'opening') parts.push('opening');
  else if (s.roundPhase === 'closing') parts.push('closing');
  if (s.roundPhase !== 'idle' && s.takeProfitPrice) parts.push('TP ' + s.takeProfitPrice);
  return parts.join(' · ');
}

/** One row of the agent's Rounds list: what the round did, its net and tone, display only. */
export interface DcaRoundLine {
  readonly roundNo: number;
  readonly result: string;
  readonly net: string;
  readonly tone: 'profit' | 'loss' | null;
  readonly openedAt: string | null;
  readonly closedAt: string | null;
  readonly openSignature: string | null;
}

/** The Rounds list under the agent row (operator, 2026-12-07): the plane's rounds, newest first. */
export function dcaRoundLines(s: DcaStatus | null | undefined): DcaRoundLine[] {
  if (!s?.rounds) return [];
  const ended = s.stopReason === 'user_stop' ? 'Stopped by you' : s.stopReason === 'equity_stop' ? 'Ended at its equity floor'
    : s.stopReason === 'venue_event' ? 'Ended by a Phoenix liquidation or settlement' : s.stopReason === 'stop_loss' ? 'Ended at its stop loss' : 'Ended';
  const open = s.roundPhase === 'opening' ? 'Opening' : s.roundPhase === 'closing' ? 'Closing'
    : s.roundPhase === 'active' ? 'Running' + (s.takeProfitPrice ? ' · TP ' + s.takeProfitPrice : '') : 'Running';
  return s.rounds.map((r) => {
    const net = r.netMicro === null ? null : BigInt(r.netMicro);
    return {
      roundNo: r.roundNo,
      result: r.result === 'take_profit' ? 'Take profit' : r.result === 'ended' ? ended : r.result === 'open' ? open : r.result.replace(/_/g, ' '),
      // a small net keeps four decimals so a few cents still read (60530 micro-USDC: +0.0605)
      net: net === null ? '--' : (net > 0n ? '+' : '') + (Number(net) / 1e6).toFixed(Math.abs(Number(net)) < 1_000_000 ? 4 : 2) + ' USDC',
      tone: net === null || net === 0n ? null : net > 0n ? 'profit' : 'loss',
      openedAt: r.openedAt, closedAt: r.closedAt, openSignature: r.openSignature,
    };
  });
}

export interface ChartLevel { readonly price: number; readonly title?: string; readonly color: string }

/**
 * The chart's price lines: the base entry (or the running average), each add on the losing side, the take profit and
 * the stop. From the plane's validation before a hire, or from the agent's status while it runs.
 */
export function dcaLevels(src: { readonly entry: string | null; readonly adds: readonly { readonly price: string; readonly filled?: boolean }[];
  readonly takeProfit: string | null; readonly stopLoss: string | null; readonly entryTitle: string }, side: DcaSide): ChartLevel[] {
  const n = (t: string | null) => (t === null ? NaN : Number(t));
  const add = side === 'long' ? '#358763' : '#a3545b';
  const out: ChartLevel[] = [];
  if (n(src.entry) > 0) out.push({ price: n(src.entry), title: src.entryTitle, color: '#d9dde1' });
  src.adds.forEach((a, i) => { if (n(a.price) > 0) out.push({ price: n(a.price), title: 'DCA ' + (i + 1), color: a.filled ? '#7a8288' : add }); });
  if (n(src.takeProfit) > 0) out.push({ price: n(src.takeProfit), title: 'TP', color: '#2fd48c' });
  if (n(src.stopLoss) > 0) out.push({ price: n(src.stopLoss), title: 'SL', color: '#e5484d' });
  return out;
}
