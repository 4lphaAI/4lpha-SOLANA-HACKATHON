import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { DcaLedger } from '../src/strategies/futures-dca/engine.ts';
import { dcaLedgerToJson } from '../src/strategies/futures-dca/engine.ts';
import type { DcaSettlement } from '../src/strategies/futures-dca/io.ts';
import {
  applySettlement, DcaSettlementConflict, fileDcaLedger, kOf, memoryDcaLedger, settlementKey, type DcaLedgerStore, type DcaSession,
  type MemoryDcaBacking,
} from '../src/store/dca-execution.ts';
import { startDcaFrame } from '../src/workers/futures-dca.ts';

const DEPLOY = 'dca:Owner111:1000';
const AMOUNT = 100_000_000n;
const sig = (c: string) => c.repeat(88);
const fakeLedger = (n: number) => ({ version: 1, n } as unknown as DcaLedger);

function session(n = 0): DcaSession {
  return {
    deploymentId: DEPLOY, agentId: DEPLOY, owner: 'Owner111', walletId: 'w1', delegate: 'Agent111', market: 'SOL',
    draft: { strategyId: 'futures-dca' }, amountMicro: AMOUNT, startSlot: 1000n, baselineMicro: 0n,
    frame: { ...startDcaFrame(fakeLedger(n), 1000n + BigInt(n)) },
  };
}

const unfilled = (s: string): DcaSettlement => ({ kind: 'open_unfilled', openSignature: sig(s), roundNo: 1 });
const tp = (roundNo: number, net: bigint, kBefore: bigint, ids: string[], closedAtMs = 1_000_000): Extract<DcaSettlement, { kind: 'take_profit' }> => ({
  kind: 'take_profit', deploymentId: DEPLOY, roundNo, positionIds: ids, netMicro: net, kBeforeMicro: kBefore, kAfterMicro: kBefore + net,
  closedAtMs, netLossHold: net < 0n,
});

/** Runs the scenario against a store factory that reopens over the same storage ("restart"). */
async function unfilledThenProfitableScenario(reopen: () => DcaLedgerStore) {
  let store = reopen();
  await store.save(session(0));
  // Round 1: the first open is proven unfilled (keyed by its open signature, not by the round number).
  assert.equal(await store.commitSettlement(unfilled('A'), session(1)), 'committed');
  store = reopen();
  // The retry is also proven unfilled: same round number, a different key, no collision.
  assert.equal(await store.commitSettlement(unfilled('B'), session(2)), 'committed');
  store = reopen();
  // The third open fills and closes by take profit: the economic settlement of round 1.
  assert.equal(await store.committedK(), AMOUNT);
  assert.equal(await store.commitSettlement(tp(1, 2_000_000n, AMOUNT, ['pos-1']), session(3)), 'committed');
  store = reopen();
  // A crash after the commit: the worker replays the identical commit; it is idempotent.
  assert.equal(await store.commitSettlement(tp(1, 2_000_000n, AMOUNT, ['pos-1']), session(3)), 'replayed');
  assert.equal(await store.committedK(), AMOUNT + 2_000_000n);
  store = reopen();
  // Round 2 opens and settles against the committed K.
  assert.equal(await store.commitSettlement(tp(2, 1_000_000n, AMOUNT + 2_000_000n, ['pos-2']), session(4)), 'committed');
  store = reopen();
  const all = await store.settlements();
  assert.deepEqual(all.map(settlementKey), ['unfilled:' + sig('A'), 'unfilled:' + sig('B'), 'tp:' + DEPLOY + ':1', 'tp:' + DEPLOY + ':2']);
  assert.equal(await store.committedK(), AMOUNT + 3_000_000n);
  const loaded = await store.load();
  assert.equal(loaded?.frame.ledgerJson, dcaLedgerToJson(fakeLedger(4)), 'the frame was written with the settlement');
}

test('unfilled_retries_then_profitable_tp_commit_once_and_open_round_two (memory, restart after each commit)', async () => {
  const backing: MemoryDcaBacking = { session: null, settlements: [] };
  await unfilledThenProfitableScenario(() => memoryDcaLedger(backing));
});

test('unfilled_retries_then_profitable_tp_commit_once_and_open_round_two (file journal, restart after each commit)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dca-store-'));
  try {
    await unfilledThenProfitableScenario(() => fileDcaLedger(dir, DEPLOY, true, 3000n));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('conflicting commits under a taken key, a reused position id or a stale K throw', () => {
  const base = [tp(1, 2_000_000n, AMOUNT, ['pos-1'])];
  assert.throws(() => applySettlement(base, tp(1, 3_000_000n, AMOUNT, ['pos-1']), AMOUNT, DEPLOY), DcaSettlementConflict, 'same key, different net');
  assert.throws(() => applySettlement(base, tp(2, 1n, AMOUNT + 2_000_000n, ['pos-1']), AMOUNT, DEPLOY), DcaSettlementConflict, 'position id reused');
  assert.throws(() => applySettlement(base, tp(2, 1n, AMOUNT, ['pos-2']), AMOUNT, DEPLOY), DcaSettlementConflict, 'K before is stale');
  assert.throws(() => applySettlement(base, tp(3, 1n, AMOUNT + 2_000_000n, ['pos-3']), AMOUNT, DEPLOY), DcaSettlementConflict, 'round skipped');
  assert.throws(() => applySettlement(base, { ...tp(2, -1n, AMOUNT + 2_000_000n, ['pos-2']), netLossHold: false }, AMOUNT, DEPLOY), DcaSettlementConflict, 'hold must follow the sign');
  assert.throws(() => applySettlement([], { ...tp(1, 1n, AMOUNT, ['p']), deploymentId: 'other' }, AMOUNT, DEPLOY), DcaSettlementConflict, 'another deployment');
  assert.throws(() => applySettlement([], { kind: 'open_unfilled', openSignature: 'short', roundNo: 1 }, AMOUNT, DEPLOY), DcaSettlementConflict);
  assert.throws(() => applySettlement([unfilled('A')], { kind: 'open_unfilled', openSignature: sig('A'), roundNo: 2 }, AMOUNT, DEPLOY), DcaSettlementConflict);
});

test('a negative round net commits with its hold, and K follows it', () => {
  const after = applySettlement([], tp(1, -500_000n, AMOUNT, ['pos-1']), AMOUNT, DEPLOY);
  assert.notEqual(after, 'replayed');
  if (after === 'replayed') return;
  assert.equal(kOf(after, AMOUNT), AMOUNT - 500_000n);
  const s = after[0]!;
  assert.equal(s.kind === 'take_profit' && s.netLossHold, true);
});

test('the file journal keeps the decision journal and survives a reload of a bigint-heavy session', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dca-store-'));
  try {
    const store = fileDcaLedger(dir, DEPLOY, false, 3000n);
    await store.save(session(1), true);
    await store.save(session(2));
    const loaded = await store.load();
    assert.equal(loaded?.frame.observedSlot, 1002n);
    assert.equal(loaded?.amountMicro, AMOUNT);
    assert.equal(await fileDcaLedger(dir, DEPLOY, true, 3000n).load(), null, 'live and dry are separate');
    assert.throws(() => fileDcaLedger(dir, '../x', true, 3000n), /Invalid ledger key/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('other live deployments in the market count toward the cap; this one does not', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dca-store-'));
  try {
    await fileDcaLedger(dir, 'dca:A:1', true, 3000n).save({ ...session(), deploymentId: 'dca:A:1', amountMicro: 40_000_000n });
    await fileDcaLedger(dir, 'dca:B:1', true, 3000n).save({ ...session(), deploymentId: 'dca:B:1', amountMicro: 7_000_000n, market: 'BTC' });
    const mine = fileDcaLedger(dir, DEPLOY, true, 3000n);
    await mine.save(session());
    assert.equal(await mine.otherAllocations('SOL'), 40_000_000n);
    assert.equal(await fileDcaLedger(dir, 'dca:A:1', true, 3000n).otherAllocations('SOL'), AMOUNT);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
