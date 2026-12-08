// The run cash flow behind an agent's equity and PnL (src/venue/phoenix/run-flows.ts), on the live collateral history of
// 2026-12-07: an SOL swap labelled "swap" on both legs, and a wETH swap whose USDC leg Phoenix labels "withdrawal".
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { netCashFlow, type CollateralRow } from '../src/venue/phoenix/run-flows.ts';

const row = (slot: number, category: string, symbol: string, amount: number, signature: string): CollateralRow =>
  ({ slot, category, symbol, amount, signature, traderPdaIndex: 0, traderSubaccountIndex: 0 });

describe('run cash flow', () => {
  it('a wETH swap whose USDC leg is labelled "withdrawal" is not a cash flow', () => {
    const rows = [
      row(478428345, 'swap', 'wETH', 609529, '4btVYa'),
      row(478428345, 'withdrawal', 'USDC', -8960000, '4btVYa'),
      row(478428155, 'deposit', 'USDC', 1220841, 'deploy'),
      row(478419270, 'swap', 'USDC', 7917526, '41UnSP'),
    ];
    assert.equal(netCashFlow(rows, 478428155n, 478429000n, 'deploy'), 0n);
  });

  it('an SOL swap labelled "swap" on both legs is not a cash flow either', () => {
    const rows = [row(478262168, 'swap', 'SOL', 128776852, '29oz'), row(478262168, 'swap', 'USDC', -8000000, '29oz'), row(478261953, 'deposit', 'USDC', 10000000, 'deploy')];
    assert.equal(netCashFlow(rows, 478261953n, 478263000n, 'deploy'), 0n);
  });

  it('a real deposit or withdrawal after the deploy counts; one after the measured slot does not', () => {
    const rows = [
      row(300, 'withdrawal', 'USDC', -2000000, 'later'),
      row(250, 'deposit', 'USDC', 5000000, 'topup'),
      row(220, 'withdrawal', 'USDC', -1000000, 'out'),
      row(200, 'deposit', 'USDC', 10000000, 'deploy'),
    ];
    assert.equal(netCashFlow(rows, 200n, 260n, 'deploy'), 4000000n);
  });

  it('an unknown non-USDC movement outside a swap is unknown', () => {
    const rows = [row(250, 'deposit', 'wETH', 1000, 'foreign'), row(200, 'deposit', 'USDC', 10000000, 'deploy')];
    assert.equal(netCashFlow(rows, 200n, 260n, 'deploy'), null);
  });
});
