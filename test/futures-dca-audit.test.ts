// Fable 5.2 audit regressions outside the engine (docs/specs/futures-dca.md; audit of 2026-12-06).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mapDcaPosition } from '../src/venue/phoenix/dca-history.ts';

const summary = (over: Record<string, unknown> = {}) => ({
  positionId: 'p1', marketSymbol: 'SOL', status: 'closed', side: 'long', complete: true, closeReason: 'closed', netPnl: '1.5',
  openKey: { slot: 100, slotIndex: 2, eventIndex: 0 }, closeKey: { slot: 130, slotIndex: 4, eventIndex: 1 }, ...over,
});
// Phoenix lists position trades newest first (its cursor fetches older results)
const newestFirst = [
  { slot: 130, slotIndex: 4, eventIndex: 1, tpsl: null },
  { slot: 120, slotIndex: 9, eventIndex: 3, tpsl: null },
  { slot: 100, slotIndex: 2, eventIndex: 0, tpsl: null },
];

test('F2: position trades are kept oldest first, so the last one is the closing trade', () => {
  const r = mapDcaPosition(summary(), newestFirst);
  assert.deepEqual(r.trades.map((t) => t.key), ['100:2:0', '120:9:3', '130:4:1']);
  assert.equal(r.trades.at(-1)!.key, '130:4:1');
  assert.equal(r.complete, true);
});

test('F2: a closed record whose closing trade is missing from its list is not complete', () => {
  const r = mapDcaPosition(summary(), newestFirst.slice(1));
  assert.equal(r.complete, false);
});
