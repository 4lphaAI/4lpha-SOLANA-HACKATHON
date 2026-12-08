import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { mapGridFill } from '../src/venue/phoenix/grid-history.ts';
import { assertHistoryBaseline } from '../scripts/lib/g9-grid.ts';

// Real Phoenix trades_v2 rows for the gate burner owner, recorded by gate G9 live on 2026-12-04 (public data).
const page = JSON.parse(readFileSync(new URL('./fixtures/phoenix/grid-trades-v2.json', import.meta.url), 'utf8')) as { body: { data: Record<string, unknown>[] } };
const SOL = { tickSize: 100, baseLotsDecimals: 2 };

describe('trades_v2 as Phoenix really returns it', () => {
  it('maps whole-token lot strings to lots and USD prices to ticks', () => {
    const fills = page.body.data.map((r) => mapGridFill(r, SOL));
    assert.ok(fills.length >= 4);
    for (const [i, f] of fills.entries()) {
      const r = page.body.data[i]!;
      assert.equal(f.tradeType, 'trade', `row ${i} is an order fill`);
      assert.equal(f.symbol, 'SOL');
      assert.equal(f.lots, 1n, '"0.01" SOL is one lot');
      assert.equal(f.orderSeq, null, 'taker market orders carry no order sequence number');
      assert.equal(f.priceTicks * 10_000n, BigInt(Math.round(Number(r.price) * 1e6)), 'price in ticks of 0.01 USD');
      assert.equal(f.side, String(r.baseLotsDelta).startsWith('-') ? 'sell' : 'buy');
      assert.equal(f.baseLotsAfter, BigInt(Math.round(Number(r.baseLotsAfter) * 100)));
      assert.equal(f.slot, BigInt(r.slot as number));
    }
  });

  it('passes the G9 history baseline for a start slot after these fills', () => {
    const fills = page.body.data.map((r) => mapGridFill(r, SOL)).sort((a, b) => (a.slot < b.slot ? -1 : 1));
    assert.doesNotThrow(() => assertHistoryBaseline(true, fills, fills.at(-1)!.slot + 1n, 'SOL'));
    assert.throws(() => assertHistoryBaseline(true, fills, fills[0]!.slot, 'SOL'));
  });
});
