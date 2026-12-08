// Exact parsing of Phoenix's history numbers for Futures DCA (docs/specs/futures-dca.md section 5.8, R17).
// FULL-CHAIN ITEM. Phoenix renders decimals through floats ("67.14999999999999" for 67.15, gate G9), so a value is
// read as an exact decimal and accepted only when it lies within a float-rendering error of an integer in the
// target unit. No Number conversion and no Math.round touch these values. Anything else throws, and the caller keeps
// the row as an unresolved key (section 4.1).

const DECIMAL_RE = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/;
const MAX_DIGITS = 60;
const MAX_EXPONENT = 40;

interface Rational {
  readonly num: bigint;
  readonly den: bigint;
}

/** An exact decimal string (optionally with an exponent) as num / den, den > 0. */
export function exactDecimal(value: unknown): Rational {
  if (typeof value !== 'string' && typeof value !== 'number') throw new RangeError('not a decimal');
  // Numbers are refused: a JSON number has already been through a float. Phoenix sends strings for these fields.
  if (typeof value === 'number') throw new RangeError('a decimal must arrive as a string');
  const m = DECIMAL_RE.exec(value.trim());
  if (!m) throw new RangeError('not a decimal');
  const [, sign, int = '0', frac = '', exp = '0'] = m;
  if (int.length + frac.length > MAX_DIGITS) throw new RangeError('too many digits');
  const e = Number(exp);
  if (!Number.isInteger(e) || Math.abs(e) > MAX_EXPONENT) throw new RangeError('exponent out of range');
  let num = BigInt(int + frac);
  if (sign === '-') num = -num;
  const shift = frac.length - e;
  return shift >= 0 ? { num, den: 10n ** BigInt(shift) } : { num: num * 10n ** BigInt(-shift), den: 1n };
}

/**
 * value x scaleNum / scaleDen, as the nearest integer, accepted only when within 1 / tolInv of it.
 * Throws when no integer is that close (the value is not on the unit, or it is ambiguous).
 */
export function nearestWithin(value: unknown, scaleNum: bigint, scaleDen: bigint, tolInv: bigint): bigint {
  if (scaleNum <= 0n || scaleDen <= 0n || tolInv <= 0n) throw new RangeError('invalid scale');
  const r = exactDecimal(value);
  const num = r.num * scaleNum;
  const den = r.den * scaleDen;
  // floor and ceil of num / den for either sign
  const floor = num >= 0n ? num / den : -((-num + den - 1n) / den);
  for (const q of [floor, floor + 1n]) {
    const diff = num - q * den;
    const abs = diff < 0n ? -diff : diff;
    // |num/den - q| <= 1/tolInv  <=>  |num - q den| x tolInv <= den
    if (abs * tolInv <= den) return q;
  }
  throw new RangeError('not within the rendering tolerance of the unit');
}

/** A USD price per whole token as Phoenix ticks (tickMicro micro-USDC per whole token per tick), within 1e-6 tick. */
export function exactTicks(price: unknown, tickMicro: bigint): bigint {
  return nearestWithin(price, 1_000_000n, tickMicro, 1_000_000n);
}

/** A size in whole tokens as base lots (baseLotsDecimals), within 1e-9 lot. */
export function exactLots(size: unknown, baseLotsDecimals: number): bigint {
  if (!Number.isInteger(baseLotsDecimals) || baseLotsDecimals < 0 || baseLotsDecimals > 18) throw new RangeError('invalid lot decimals');
  return nearestWithin(size, 10n ** BigInt(baseLotsDecimals), 1n, 1_000_000_000n);
}

/** A USD amount as micro-USDC (1 USD = 10^6 micro-USDC), within 1e-3 micro-USDC. */
export function exactMicro(usd: unknown): bigint {
  return nearestWithin(usd, 1_000_000n, 1n, 1_000n);
}
