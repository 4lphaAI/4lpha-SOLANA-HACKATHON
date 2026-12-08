/** Phoenix uses integer hundredths of a percent for order slippage. */
/** Default slippage limit for manual orders: on, 1% (operator, 2026-12-06). The plane accepts 0.10% to 3.00%. */
export const DEFAULT_SLIPPAGE_BPS = 100;
export function slippageUnits(percent: string): number | null {
  const normalized = percent.replace(',', '.').replace(/^\./, '0.');
  const match = /^(0|[1-9]\d?)(?:\.(\d{0,2}))?$/.exec(normalized);
  if (!match) return null;
  const units = Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0'));
  return units >= 10 && units <= 300 ? units : null;
}
export function feePercent(rate: number) {
  return Number((rate / 100).toFixed(6)) + '%';
}

/** Convert an asset-denominated margin to USDC, floored to a micro-USDC at the displayed mark. */
export function assetMarginMicro(input: string, mark: number | null): bigint | null {
  if (!mark || !Number.isFinite(mark) || mark <= 0 || mark >= 1e13 ||
      !/^(0|[1-9]\d{0,12})(\.\d{0,9})?$/.test(input)) return null;
  const [whole, fraction = ''] = input.split('.');
  const asset = BigInt(whole + fraction.padEnd(9, '0'));
  const price = BigInt(mark.toFixed(8).replace('.', ''));
  return asset * price / 100000000000n;
}

/** Leave room for the estimated opening fee; prepare still checks the live account and quote. */
export function spendableMargin(
  available: string | null,
  leverage: number,
  feeRate: number | null,
  slippage: number,
): bigint {
  if (
    available == null ||
    !/^\d+$/.test(available) ||
    !Number.isSafeInteger(leverage) ||
    leverage < 1 ||
    feeRate == null ||
    !Number.isFinite(feeRate) ||
    feeRate < 0 ||
    !Number.isSafeInteger(slippage) ||
    slippage < 10 ||
    slippage > 300
  )
    return 0n;
  const cost = (BigInt(Math.ceil(feeRate * 100)) * BigInt(leverage) * BigInt(10000 + slippage) + 9999n) / 10000n;
  return (BigInt(available) * 1000000n) / (1000000n + cost);
}
