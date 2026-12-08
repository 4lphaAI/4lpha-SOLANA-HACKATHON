export function amount(n: number | null | undefined, signed = false) {
  if (n == null || !Number.isFinite(n)) return '--';
  return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: n !== 0 && Math.abs(n) < 0.01 ? 6 : 2,
    signDisplay: signed ? 'exceptZero' : 'auto' });
}
export const tone = (n: number | null | undefined) => n == null || !n ? undefined : n > 0 ? 'var(--profit)' : 'var(--loss)';
export const money = (n: number | null | undefined, signed = false) => n == null ? '--' : amount(n, signed) + ' USDC';
