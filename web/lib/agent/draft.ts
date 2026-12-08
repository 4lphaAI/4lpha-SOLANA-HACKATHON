// Builds the Grid draft the plane validates, from what the user typed. Every number is parsed by code from the
// user's own text (six decimals at most, no exponent, no float arithmetic); a value that does not parse gives no draft.
import type { GridDraftInput } from './types';

export const QUICK_PICKS = ['tight', 'standard', 'wide'] as const;

/** A decimal string with at most six decimals, as the plane's validator accepts it ("60", "60.5"). */
export function priceText(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const t = input.trim();
  if (!/^\d{1,12}(\.\d{1,6})?$/.test(t)) return null;
  return t.replace(/^0+(?=\d)/, '');
}

/** USDC typed by the user, to micro-USDC: "12.5" -> "12500000". Null for anything else. */
export function microFromInput(input: unknown): string | null {
  const t = priceText(input);
  if (t === null) return null;
  const [whole, fraction = ''] = t.split('.');
  const v = BigInt(whole!) * 1_000_000n + BigInt((fraction + '000000').slice(0, 6));
  return v > 0n ? v.toString() : null;
}

export interface GridFormInput {
  readonly mode: 'ai' | 'manual';
  readonly market: string;
  /** The quick pick (tight, standard, wide) or a replay range id. */
  readonly preset: string;
  readonly lower: string;
  readonly upper: string;
  readonly grids: string;
  readonly amount: string;
  /** Manual tab: the stop prices the user typed (both required there). */
  readonly stopLower?: string;
  readonly stopUpper?: string;
}

/**
 * AI mode with a quick pick sends the preset (the plane resolves it at its own mark); manual mode, or a replay range,
 * sends the absolute range shown in the form. Leverage is always 1 (the plane's only Grid leverage).
 */
export function gridDraft(f: GridFormInput): GridDraftInput | null {
  const amountMicro = microFromInput(f.amount);
  if (!amountMicro || !/^[A-Z]{2,10}$/.test(f.market)) return null;
  if (f.mode === 'ai' && (QUICK_PICKS as readonly string[]).includes(f.preset)) {
    return { strategyId: 'grid', market: f.market, preset: f.preset, amountMicro };
  }
  const lowerPrice = priceText(f.lower);
  const upperPrice = priceText(f.upper);
  const gridCount = /^\d{1,3}$/.test(f.grids.trim()) ? Number(f.grids.trim()) : NaN;
  if (!lowerPrice || !upperPrice || !Number.isSafeInteger(gridCount)) return null;
  const range = { lowerPrice, upperPrice, gridCount };
  if (f.mode !== 'manual') return { strategyId: 'grid', market: f.market, range, amountMicro };
  // The Manual tab always sends the user's own stops: the stop is always on and the user sets both prices.
  const stopLower = priceText(f.stopLower), stopUpper = priceText(f.stopUpper);
  if (!stopLower || !stopUpper) return null;
  return { strategyId: 'grid', market: f.market, range, stops: { lowerPrice: stopLower, upperPrice: stopUpper }, amountMicro };
}

/** Display only: micro-USDC to "12.50". */
export function usdcText(micro: string | null | undefined): string {
  if (typeof micro !== 'string' || !/^-?\d+$/.test(micro)) return '--';
  const n = BigInt(micro);
  const a = n < 0n ? -n : n;
  const cents = (a + 5_000n) / 10_000n;
  return (n < 0n && cents > 0n ? '-' : '') + (cents / 100n).toString() + '.' + String(cents % 100n).padStart(2, '0');
}

/** Display only: a decimal fraction string ("-0.0123") as a signed percent ("-1.23%"). */
export function pctText(share: string | null | undefined, signed = false): string {
  const v = Number(share);
  if (typeof share !== 'string' || !Number.isFinite(v)) return '--';
  const p = (v * 100).toFixed(2);
  return (signed && v > 0 ? '+' : '') + p + '%';
}
