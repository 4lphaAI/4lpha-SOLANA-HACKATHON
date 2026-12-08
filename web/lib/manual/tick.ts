// Phoenix accepts a trigger price only on the market's price step (the plane refuses
// "Trigger price must fall on a market tick."). A stop or take profit worked out from a
// percent (chat orders, trade ideas) or typed with extra decimals lands between steps,
// so the ticket moves it onto the step before review. It always moves toward the entry:
// the stop never risks more than asked, the take profit never promises more.

/** 12 decimals, the scale the plane's quote parses prices at. */
const DP = 12;
const SCALE = 10n ** BigInt(DP);

/**
 * The price step in 1e-12 USD per token, from Phoenix's market record: `tickSize` is
 * micro-USDC per base lot and a base lot is 10^-baseLotsDecimals tokens. Null when unknown.
 */
export function priceStep(tickSize: number | null | undefined, lotDecimals: number | null | undefined): bigint | null {
  if (!Number.isSafeInteger(tickSize) || !Number.isSafeInteger(lotDecimals)) return null;
  if (tickSize! <= 0 || lotDecimals! < 0 || lotDecimals! > 18) return null;
  return BigInt(tickSize!) * 10n ** BigInt(lotDecimals!) * 1_000_000n;
}

function parse(value: string): bigint | null {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(value.trim());
  if (!m || (m[2] ?? '').length > DP) return null;
  return BigInt(m[1]!) * SCALE + BigInt((m[2] ?? '').padEnd(DP, '0'));
}

function format(v: bigint): string {
  const whole = v / SCALE, frac = (v % SCALE).toString().padStart(DP, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : String(whole);
}

/** `value` on the step, rounded up or down. Unreadable values pass through for the plane to refuse. */
export function snapPrice(value: string, step: bigint, dir: 'up' | 'down'): string {
  const p = parse(value);
  if (p === null || step <= 0n) return value;
  const rest = p % step;
  if (rest === 0n) return value;
  const down = p - rest;
  const out = dir === 'down' ? down : down + step;
  return out > 0n ? format(out) : value;
}

/** Stop loss and take profit of a buy or sell moved onto the step, toward the entry. */
export function snapTriggers<T extends { side: 'buy' | 'sell'; stopLoss: string | null; takeProfit: string | null }>(
  d: T,
  step: bigint | null,
): T {
  if (!step) return d;
  const buy = d.side === 'buy';
  const stopLoss = d.stopLoss ? snapPrice(d.stopLoss, step, buy ? 'up' : 'down') : d.stopLoss;
  const takeProfit = d.takeProfit ? snapPrice(d.takeProfit, step, buy ? 'down' : 'up') : d.takeProfit;
  return stopLoss === d.stopLoss && takeProfit === d.takeProfit ? d : { ...d, stopLoss, takeProfit };
}
