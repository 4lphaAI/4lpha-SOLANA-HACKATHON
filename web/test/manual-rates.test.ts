import { expect, it } from 'vitest';
import { assetMarginMicro, feePercent, slippageUnits, spendableMargin } from '../lib/manual/rates';

it('converts an asset margin at its Phoenix mark with exact micro-USDC rounding', () => {
  expect(assetMarginMicro('0.172123456', 58.98)).toBe(10151841n);
  expect(assetMarginMicro('0.000000001', 58.98)).toBe(0n);
  expect(assetMarginMicro('1', null)).toBeNull();
  expect(assetMarginMicro('-1', 58.98)).toBeNull();
  expect(assetMarginMicro('1e2', 58.98)).toBeNull();
});

it('shows Phoenix fees in percent and preserves the exact venue slippage setting', () => {
  expect(feePercent(3.5)).toBe('0.035%');
  expect(feePercent(0.5)).toBe('0.005%');
  for (const [s, n] of [
    ['0.10', 10],
    ['.50', 50],
    ['0,25', 25],
    ['3.00', 300],
  ] as const)
    expect(slippageUnits(s)).toBe(n);
  for (const s of ['0.075', '0.09', '3.01', '1e1', '']) expect(slippageUnits(s)).toBeNull();
});
it('reserves the estimated fee when allocating all available USDC and disables unknown balances', () => {
  expect(spendableMargin(null, 5, 3.5, 50)).toBe(0n);
  expect(spendableMargin('100000000', 5, null, 50)).toBe(0n);
  const max = spendableMargin('100000000', 5, 3.5, 50);
  expect(max).toBeGreaterThan(99000000n);
  expect(max + (max * 1759n + 999999n) / 1000000n).toBeLessThanOrEqual(100000000n);
  expect(spendableMargin('100000000', 5, 0, 50)).toBe(100000000n);
});
