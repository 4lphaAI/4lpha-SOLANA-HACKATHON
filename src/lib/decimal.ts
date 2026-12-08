// Exact decimal helpers. Money and quantities are bigint in base units; strings at the API edge are plain
// decimals (never exponent notation, never floats for money).

const INT_RE = /^[0-9]+$/;
const DEC_RE = /^-?[0-9]+(\.[0-9]+)?$/;

/** Parses a non-negative integer string strictly (digits only, at most 30 of them). */
export function parseUInt(s: unknown): bigint | null {
  if (typeof s !== 'string' || s.length === 0 || s.length > 30 || !INT_RE.test(s)) return null;
  return BigInt(s);
}

/** Formats `value` (in units of 10^-scale) as a plain decimal string, trailing zeros trimmed. */
export function formatScaled(value: bigint, scale: number): string {
  const neg = value < 0n;
  const abs = neg ? -value : value;
  const base = 10n ** BigInt(scale);
  const int = abs / base;
  const frac = abs % base;
  let out = int.toString();
  if (scale > 0 && frac > 0n) {
    out += '.' + frac.toString().padStart(scale, '0').replace(/0+$/, '');
  }
  return neg && abs !== 0n ? '-' + out : out;
}

/** Parses a plain decimal string into units of 10^-scale, truncating extra digits toward zero. */
export function parseScaled(s: string, scale: number): bigint | null {
  if (!DEC_RE.test(s)) return null;
  const neg = s.startsWith('-');
  const body = neg ? s.slice(1) : s;
  const [int = '0', frac = ''] = body.split('.');
  const fracPadded = (frac + '0'.repeat(scale)).slice(0, scale);
  const v = BigInt(int) * 10n ** BigInt(scale) + (scale > 0 ? BigInt(fracPadded || '0') : 0n);
  return neg ? -v : v;
}

/** Converts a finite JS number to a plain decimal string with at most `maxDecimals` digits. */
export function numberToDecimal(n: number, maxDecimals: number): string {
  if (!Number.isFinite(n)) throw new RangeError('not a finite number');
  if (Math.abs(n) >= 1e21) throw new RangeError('number too large for a decimal string');
  let s = n.toFixed(maxDecimals);
  if (s.includes('.')) s = s.replace(/0+$/, '').replace(/\.$/, '');
  if (s === '-0') s = '0';
  return s;
}

/**
 * Converts a finite JS number to its shortest round-trip decimal, expanded from exponent notation exactly
 * (5.6467399488e-7 becomes "0.00000056467399488"). Use for numbers read from an API; use numberToDecimal
 * for computed floats that need a bounded number of digits.
 */
export function numberToPlain(n: number): string {
  if (!Number.isFinite(n)) throw new RangeError('not a finite number');
  const s = String(n === 0 ? 0 : n);
  const m = /^(-?\d+(?:\.\d+)?)e([+-]\d+)$/i.exec(s);
  return m ? shiftDecimal(m[1] ?? '0', Number(m[2])) : s;
}

/** Moves the decimal point of a plain decimal string by `places` (negative = divide by 10^|places|). Exact. */
export function shiftDecimal(s: string, places: number): string {
  if (!DEC_RE.test(s)) throw new RangeError('not a plain decimal string');
  const neg = s.startsWith('-');
  const body = neg ? s.slice(1) : s;
  const [int = '0', frac = ''] = body.split('.');
  let digits = int + frac;
  let point = int.length + places;
  if (point <= 0) {
    digits = '0'.repeat(1 - point) + digits;
    point = 1;
  } else if (point > digits.length) {
    digits = digits + '0'.repeat(point - digits.length);
  }
  let intPart = digits.slice(0, point).replace(/^0+(?=\d)/, '');
  let fracPart = digits.slice(point).replace(/0+$/, '');
  if (intPart === '') intPart = '0';
  const out = fracPart ? `${intPart}.${fracPart}` : intPart;
  return neg && out !== '0' ? '-' + out : out;
}

/** num / den as a decimal string rounded half away from zero to `decimals` places. */
export function ratioToDecimal(num: bigint, den: bigint, decimals: number): string {
  if (den === 0n) throw new RangeError('division by zero');
  const neg = num < 0n !== den < 0n && num !== 0n;
  const n = num < 0n ? -num : num;
  const d = den < 0n ? -den : den;
  const scale = 10n ** BigInt(decimals);
  const scaled = (n * scale * 2n + d) / (2n * d);
  const out = formatScaled(scaled, decimals);
  return neg && out !== '0' ? '-' + out : out;
}

export const USDC_DECIMALS = 6;
export const MICRO_PER_USDC = 1_000_000n;

/** micro-USDC as a short human figure for sentences ("80", "79.69"). Rounded to cents. */
export function usdcForText(micro: bigint): string {
  return ratioToDecimal(micro, MICRO_PER_USDC, 2);
}

export function minBig(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

export function maxBig(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}
