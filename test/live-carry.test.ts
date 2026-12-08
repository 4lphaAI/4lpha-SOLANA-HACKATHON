import assert from 'node:assert/strict';
import { it } from 'node:test';
import { createMemoryStore } from '../src/store/memory.ts';
import { createMemoryExecutionStore } from '../src/store/execution.ts';
import { StoreConflictError, type AgentRecord } from '../src/store/types.ts';
import type { CarryCheckpoint } from '../src/store/carry.ts';
import { createAgentExecutor, type CarryStep, type Step, type StepOutcome } from '../src/executor/executor.ts';
import { unavailableSwapSource } from '../src/executor/swap.ts';
import { createAgentBuilders } from '../src/venue/phoenix/agent-builders.ts';
import { createCarryFillReader } from '../src/venue/phoenix/carry-fills.ts';
import { clearCarryLatch, requestPause, requestResume, requestStop, startCarryWorker, valuationReliftFromEnv, type LiveCarryDeps } from '../src/workers/neutral-carry-live.ts';
import type { AgentTxPurpose } from '../src/signer/privy/types.ts';
import type { PhoenixSessionStatus } from '../src/workers/owner-session-gate.ts';
import { carryDiagnostic, dryOverlay, parseCarryArgs, runCarryControl } from '../scripts/lib/carry-worker.ts';
import { fakeChain, installPhoenixReplay, phoenixClient } from './helpers/agent.ts';
import { installReplay } from './helpers/replay.ts';

const sampleFill = { userId: 1, traderId: 2, traderPdaIndex: 0, subaccountIndex: 0, marketSymbol: 'SOL', signature: 'sig', fillId: null,
    parentTwapId: null, timestamp: 1, slot: 11, slotIndex: 1, eventIndex: 2, instructionIndex: 1, instructionType: 'market', baseLotsBefore: '0',
    baseLotsAfter: '-0.03', baseLotsDelta: '-0.03', virtualQuoteLotsBefore: '0', virtualQuoteLotsAfter: '3', virtualQuoteLotsDelta: '3',
    price: '1', realizedPnl: '0', fees: '0', liquidity: 'taker', orderSequenceNumber: null, splineSequenceNumber: null, tradeType: 'market' };

const HOUR = 3_600_000;
// Grid steps carry an actionId (or are grid_stop); Neutral Carry never sends one.
const isCarry = (step: Step): step is CarryStep => step.kind !== 'grid_stop' && !('actionId' in step);
async function setup(quoteBaseline = '1000000000', initialShort = 0n, agentExtra: Partial<AgentRecord> = {}, depsExtra: Partial<LiveCarryDeps> = {}) {
  let now = Date.UTC(2026, 11, 4);
  const store = createMemoryStore(() => new Date(now));
  const journal = createMemoryExecutionStore();
  const agent: AgentRecord = { agentId: 'a', owner: 'owner', agentKey: 'key', market: 'SOL', strategyId: 'neutral-carry',
    portfolioIndex: 0, subaccountIndex: 0, preset: 'standard', params: {}, depositedMicro: 1_000_000_000n, state: 'running', heldReason: null,
    createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString(), startedAt: null, stoppedAt: null, ...agentExtra };
  await store.insertAgent(agent);
  await store.insertOperation({ agentId: 'a', owner: agent.owner, operationId: 'deploy', kind: 'deploy', status: 'confirmed',
    createdAt: agent.createdAt, updatedAt: agent.updatedAt, expiresAt: agent.createdAt, requestHash: 'test', transactions: [],
    baseline: { readAtSlot: '1', traderExists: true, positionAuthority: null, latestTraderSignature: null, quoteCollateralRaw: quoteBaseline } });
  const f = { q: initialShort, s: 0n, trigger: 0n, price: 100, slot: 10n, kill: false, status: 'active' as PhoenixSessionStatus,
    ready: 'active' as PhoenixSessionStatus, cap: 10000n, roi: '0.001', history: true, extra: false, resting: false,
    delegate: 'key', indexedSlot: 0n, nextReduceFill: null as bigint | null, otherConditional: false, recognizeStop: true, reduceAdd: 0n, openFill: null as bigint | null, ownerAdd: 0n, valueOk: true, equity: 1000000000n, fillsAvailable: true, clear: true,
    buyError: null as StepOutcome | null, reduceError: null as StepOutcome | null, hookError: false, closeCalls: 0, readyCalls: 0, statusCalls: 0 };
  const calls: Step[] = [];
  const order: string[] = [];
  const fills = new Map<string, bigint>();
  async function journalResult(step: CarryStep, key: string, result: StepOutcome) {
    if (result.status === 'skipped' || result.status === 'simulation_failed' ||
      (result.status === 'refused' && !result.reason.startsWith('sign_')) ||
      (result.status === 'reconcile_pending' && result.signature === null)) return result;
    const purposes: Record<Exclude<CarryStep['kind'], 'swap'>, AgentTxPurpose> = {
      open_short: 'entry_order', increase_short: 'increase_order', reduce_short: 'reduce_order', close_position: 'exit_order',
      place_stop: 'stop', cancel_stops: 'cancel', cancel_orders: 'cancel',
    };
    await journal.insertAttempt({ agentId: 'a', attemptKey: key, step: step.kind, intentId: key,
      purpose: step.kind === 'swap' ? (step.direction === 'buy' ? 'swap_in' : 'swap_out') : purposes[step.kind],
      status: result.status === 'reconcile_pending' ? 'sending' : result.status, signature: 'signature' in result ? result.signature : null,
      slot: result.status === 'confirmed' || result.status === 'failed_on_chain' ? String(f.slot) : null,
      error: result.status === 'refused' ? result.reason : null, blockhash: 'fixture', lastValidBlockHeight: '10000',
      feeBoundLamports: '0', createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString() });
    return result;
  }
  const deps: LiveCarryDeps = {
    store, journal, killSwitch: () => f.kill, now: () => now, swapPathEnabled: true, simulateBuy: async () => { order.push('preflight'); return true; },
    session: { async status() { f.statusCalls++; order.push('status'); return f.status; },
      async ready() { f.readyCalls++; order.push('ready'); return f.ready; },
      async endPhoenixSession() { f.closeCalls++; if (f.hookError) throw new Error('fail'); } },
    market: async () => ({ assetId: 0, baseLotsDecimals: 0, symbol: 'SOL', orderbook: '', tickSize: 1_000_000 }),
    fills: async query => {
      if (!f.fillsAvailable) throw new Error('fills unavailable');
      return { lots: fills.get(query.signature) ?? 0n, indexedPastSlot: f.indexedSlot > query.slot };
    },
    marketData: {
      async snapshots() {
        return new Map([['SOL', { venueMarket: { symbol: 'SOL', status: 'active', baseLotsDecimals: 0, takerFeeBps: 3.5, makerFeeBps: 0.5,
          maxLeverage: 25, leverageTiers: [{ maxSizeBaseLots: 100000, maxLeverage: 25 }], openInterestCapLots: f.cap, openInterestLots: 0n,
          isolatedOnly: false, maintenanceBps: 5000 },
          collateral: { assetIndex: 3, symbol: 'SOL', decimals: 6, perpMarketSymbol: 'SOL', mint: null, isActive: true, marginDiscountBps: 2000,
            maxPerTraderAtoms: 100000000000n, maxGlobalAtoms: 1000000000000n, currGlobalAtoms: 0n },
          stats: { symbol: 'SOL', markPrice: String(f.price), oraclePrice: String(f.price), asOf: new Date(now).toISOString(),
            fundingApr: f.roi, fundingRate1h: f.roi, dayVolumeUsd: '0', openInterestBase: '0' } }]]);
      },
      fundingHistory: async () => f.history ? Array.from({ length: 168 }, (_, i) => ({ t: now / 1000 - i * 3600, rate1h: f.roi })) : [],
    },
    traders: { async read() {
      order.push('read');
      const positions = new Map<number, bigint>();
      if (f.q) positions.set(0, -f.q);
      if (f.extra) positions.set(1, -3n);
      const details = new Map<number, { valid: boolean; triggerTicks: bigint; executionTicks: bigint }>();
      if (f.trigger) details.set(1, { valid: f.recognizeStop, triggerTicks: f.trigger, executionTicks: f.trigger + 1n });
      if (f.otherConditional) details.set(2, { valid: false, triggerTicks: 67n, executionTicks: 66n });
      return { exists: true, traderAddress: 'trader', conditionalOrdersAddress: 'cond', conditionalOrdersExists: true,
        authority: 'owner', positionAuthority: f.delegate, slot: f.slot, positions, spotCollateral: new Map(f.s ? [[3, f.s]] : []),
        occupiedConditionalOrderIndices: [...details.keys()], stops: new Map([...details.keys()].map(i => [i, 0])), stopDetails: details };
    } },
    async value() {
      if (!f.valueOk) throw new Error('missing quote or stale valuation');
      return { buffer: 1000000000n - f.s * BigInt(f.price), equity: f.equity, available: 1000000000n,
        initial: 0n, maintenance: 0n, resting: f.resting };
    },
    executor: { async reconcile() {
      if (!f.clear) return false;
      for (const attempt of await journal.listAttempts({ agentId: 'a', statuses: ['sending', 'unknown'] })) {
        await journal.updateAttempt(attempt.attemptKey, attempt.status, { status: 'expired' });
      }
      return true;
    }, async runStep(_, step) {
      if (!isCarry(step)) throw new Error('a Grid step in a carry test');
      calls.push(step); order.push(step.kind);
      const sig = 'sig-' + ++f.slot;
      switch (step.kind) {
        case 'open_short': case 'increase_short': {
          const filled = f.openFill ?? step.lots;
          f.q += filled + f.ownerAdd;
          fills.set(sig, filled);
          if (step.kind === 'open_short') f.trigger = step.stopTriggerMicro / 1000000n;
          break;
        }
        case 'place_stop': f.trigger = step.stopTriggerMicro / 1000000n; break;
        case 'cancel_stops': f.trigger = 0n; break;
        case 'reduce_short':
          if (f.reduceError) return journalResult(step, sig, f.reduceError);
          assert.ok(step.lots <= f.q);
          const reduced = f.nextReduceFill ?? step.lots;
          assert.ok(reduced >= 0n && reduced <= step.lots);
          f.nextReduceFill = null;
          f.q += f.reduceAdd - reduced;
          fills.set(sig, reduced);
          if (!f.q) f.trigger = 0n;
          break;
        case 'swap':
          if (step.direction === 'buy' && f.buyError) return journalResult(step, sig, f.buyError);
          f.s += step.direction === 'buy' ? step.amountInAtoms / BigInt(f.price) : -step.amountInAtoms;
          break;
        default: assert.fail('unbounded or foreign execution');
      }
      return journalResult(step, sig, { status: 'confirmed', signature: sig, slot: f.slot });
    } },
  };
  Object.assign(deps, depsExtra);
  let worker = await startCarryWorker(deps, 'a', 'deploy');
  const cp = async () => (await store.getCarry('a'))!;
  const a = async () => (await store.getAgent('a'))!;
  async function seed(q: bigint, s: bigint, extra: Partial<CarryCheckpoint> = {}) {
    f.q = q; f.s = s; f.trigger = q ? 150n : 0n;
    await store.commitCarry(await a(), {}, { ...await cp(), ownQ: String(q), ownS: String(s), observedQ: String(q), observedS: String(s),
      enteredAtMs: now - 8 * 24 * HOUR, lastEvaluableAtMs: now, ...extra });
  }
  return { f, deps, store, journal, fills, order, calls, seed, cp, a, tick: () => worker.tick(), advance: (ms: number) => { now += ms; }, now: () => now,
    restart: async () => { await worker.close(); worker = await startCarryWorker(deps, 'a', 'deploy'); } };
}

it('real executor holds eligible entry with path off and signs/sends nothing', async () => {
  const h = await setup();
  const chain = fakeChain();
  let signed = 0;
  const client = phoenixClient();
  h.deps.executor = createAgentExecutor({ store: h.store, executionStore: h.journal, chain, traders: h.deps.traders,
    builders: createAgentBuilders(client), marks: { read: async () => { throw new Error(); } }, killSwitch: () => false,
    swaps: unavailableSwapSource, feePayer: 'payer', computeUnitPrice: 0n, allowMemoryStore: true,
    signer: { ensureAgentWallet: async () => { throw new Error(); }, signAgentTransaction: async () => { signed++; throw new Error(); } } });
  h.deps.swapPathEnabled = false; h.f.status = 'none';
  await h.tick();
  assert.equal((await h.a()).heldReason, 'swap_unavailable');
  assert.equal(signed, 0); assert.equal(chain.sent.length, 0); assert.equal(h.f.readyCalls, 0);
});
it('builds preflight before stopped short and buys only verified partial fill', async () => {
  const h = await setup(); h.f.openFill = 2n;
  await h.tick();
  assert.deepEqual(h.calls.map(x => x.kind), ['open_short', 'swap']);
  assert.ok(h.order.indexOf('ready') < h.order.indexOf('preflight'));
  assert.ok(h.order.slice(h.order.indexOf('open_short') + 1, h.order.indexOf('swap')).includes('read'));
  assert.deepEqual([h.f.q, h.f.s], [2n, 2000000n]);
  assert.equal((await h.cp()).ownQ, '2');
});
for (const outcome of [{ status: 'refused', reason: 'swap_unavailable' }, { status: 'simulation_failed' },
  { status: 'expired', signature: 'x' }, { status: 'failed_on_chain', signature: 'x' }] as const) {
  it(outcome.status + ' buy unwinds immediately and persists backoff', async () => {
    const h = await setup(); h.f.buyError = outcome;
    await h.tick();
    assert.deepEqual(h.calls.map(x => x.kind), ['open_short', 'swap', 'reduce_short']);
    await h.restart(); await h.tick();
    assert.equal(h.calls.length, 3); assert.equal((await h.cp()).failures.length, 1);
  });
}
it('zero fill with manual same-market short never credits or trades the owner lot', async () => {
  const h = await setup(); h.f.openFill = 0n; h.f.ownerAdd = 1n;
  await h.tick(); await h.restart(); h.advance(5 * 60000); await h.tick();
  assert.equal((await h.cp()).ownQ, '0'); assert.ok((await h.cp()).increase);
  assert.equal((await h.a()).heldReason, 'foreign_positions');
  await requestStop(h.store, 'a'); await h.tick();
  assert.equal((await h.a()).state, 'stopping'); assert.equal(h.calls.length, 1);
});
it('late verified fill past five minutes still credits and unwinds on the next tick', async () => {
  const h = await setup(); h.f.fillsAvailable = false; await h.tick();
  assert.equal((await h.a()).heldReason, 'venue_unavailable');
  h.advance(6 * 60000); await h.restart(); await h.tick();
  assert.equal((await h.a()).heldReason, 'foreign_positions');
  h.f.fillsAvailable = true; await h.tick();
  assert.equal(h.f.q, 0n); assert.equal((await h.cp()).increase, null);
  assert.deepEqual(h.calls.map(x => x.kind), ['open_short', 'reduce_short']);
});
it('reduce obscured by an owner add is corrected by the record and never spent twice', async () => {
  const h = await setup(); await h.seed(4n, 0n); h.f.reduceAdd = 4n; h.f.fillsAvailable = false;
  await requestStop(h.store, 'a'); await h.tick(); await h.tick();
  assert.equal(h.f.q, 4n); assert.equal(h.calls.filter(x => x.kind === 'reduce_short').length, 1);
  h.f.fillsAvailable = true; await h.tick();
  assert.equal((await h.cp()).ownQ, '0'); assert.equal((await h.a()).state, 'stopped'); assert.ok(h.f.trigger);
});
it('Stop reduces only checkpoint Q and leaves the stop protecting foreign Q', async () => {
  const h = await setup(); await h.seed(2n, 0n); h.f.q = 7n;
  await requestStop(h.store, 'a'); await h.tick();
  assert.deepEqual(h.calls, [{ kind: 'reduce_short', lots: 2n, slippageBps: 100 }]);
  assert.equal(h.f.q, 5n); assert.equal(h.f.trigger, 150n); assert.equal((await h.a()).state, 'stopped');
});
it('ruling 17: an uncredited hand short at startup holds without spending a transaction', async () => {
  const h = await setup('1000000000', 1n);
  h.deps.swapPathEnabled = false; h.deps.session = null;
  await h.tick();
  assert.equal((await h.a()).state, 'held');
  assert.equal((await h.a()).heldReason, 'foreign_positions');
  assert.ok((await h.store.listActivity('a', null, 10)).items.some(e => e.kind === 'held' && e.text.includes('outside')));
  h.f.otherConditional = true;
  await h.restart(); await h.tick();
  assert.equal((await h.cp()).ownQ, '0'); assert.equal((await h.cp()).increase, null);
  assert.equal((await h.a()).heldReason, 'foreign_positions');
  assert.deepEqual(h.calls, []); assert.equal(h.f.trigger, 0n); assert.ok(h.f.otherConditional);
});
for (const totalShort of [2n, 5n]) {
  it('ruling 17: repairs a vanished stop on 2 credited lots out of ' + totalShort, async () => {
    const h = await setup(); await h.seed(2n, 2000000n);
    h.f.q = totalShort; h.f.trigger = 0n;
    h.deps.swapPathEnabled = false; h.deps.session = null;
    await h.tick(); await h.tick();
    assert.deepEqual(h.calls, [{ kind: 'place_stop', stopTriggerMicro: 150000000n, stopSlippageBps: 100 }]);
    assert.equal(h.f.trigger, 150n); assert.equal(h.f.q, totalShort);
    assert.equal((await h.cp()).ownQ, '2');
    assert.equal((await h.a()).heldReason, totalShort > 2n ? 'foreign_positions' : 'swap_unavailable');
  });
}
it('ruling 17: a pending increase from a confirmed agent signature permits repair before fill credit', async () => {
  const h = await setup(); h.f.fillsAvailable = false;
  await h.tick();
  const cp = await h.cp();
  assert.equal(cp.ownQ, '0'); assert.ok(cp.increase);
  const confirmed = await h.journal.listAttempts({ agentId: 'a', statuses: ['confirmed'] });
  assert.equal(cp.increase.signature, confirmed[0]?.signature);
  h.f.trigger = 0n;
  await h.restart(); await h.tick();
  assert.deepEqual(h.calls.map(s => s.kind), ['open_short', 'place_stop']);
  assert.equal((await h.cp()).ownQ, '0'); assert.equal((await h.cp()).increase?.signature, cp.increase.signature);
});
it('filters owner endpoint records by non-null signature, market, 0/0, slot and sign; deduplicates', async t => {
  const record = sampleFill;
  let valid = false;
  const replay = installReplay(url => {
    assert.equal(url.pathname, '/v1/trader/owner/trades-history'); assert.equal(url.searchParams.get('pdaIndex'), '0');
    return Response.json({ hasMore: false, data: [{ ...record, signature: null }, { ...record, signature: 'other' }, { ...record, marketSymbol: 'ETH' },
      { ...record, traderPdaIndex: 1 }, { ...record, subaccountIndex: 2 }, { ...record, baseLotsDelta: '0.03' }, ...(valid ? [record, record] : [])] });
  });
  t.after(() => replay.restore());
  const read = createCarryFillReader(phoenixClient());
  const query = { owner: 'owner', market: 'SOL', signature: 'sig', side: 'sell', slot: 11n, baseLotsDecimals: 2 } as const;
  assert.deepEqual(await read(query), { lots: 0n, indexedPastSlot: false }); valid = true;
  assert.deepEqual(await read(query), { lots: 3n, indexedPastSlot: false });
});
it('session lost after auto-sale permits only trim, Stop waits, then swaps first', async () => {
  const h = await setup(); await h.seed(8n, 8000000n); h.f.s = 6000000n; h.f.status = 'lost';
  await h.tick(); assert.equal(h.f.q, 6n); assert.equal((await h.a()).heldReason, 'phoenix_session_lost');
  await requestStop(h.store, 'a'); await h.tick();
  assert.equal((await h.a()).state, 'stopping'); assert.equal(h.calls.length, 1);
  h.f.status = 'active'; await h.tick();
  assert.deepEqual(h.calls.map(x => x.kind), ['reduce_short', 'swap', 'reduce_short']); assert.equal((await h.a()).state, 'stopped');
});
it('pause/resume, null gate, covered upward and uncovered downward re-anchor', async () => {
  const h = await setup(); await h.seed(8n, 8000000n); await requestPause(h.store, 'a'); h.deps.session = null;
  h.f.price = 120; await h.tick(); assert.equal(h.calls.length, 0);
  h.f.price = 125; await h.tick(); assert.deepEqual(h.calls.map(x => x.kind), ['cancel_stops', 'place_stop']);
  h.f.s = 4000000n; h.f.price = 250; await h.tick(); assert.equal(h.f.q, 4n);
  h.f.s = 0n; h.f.price = 50; await h.tick(); assert.equal(h.f.q, 0n);
  await requestResume(h.store, 'a'); await h.tick(); assert.equal((await h.a()).heldReason, 'swap_unavailable');
});
it('reconcile pending, caps, stale valuation and rejected preflight send nothing', async () => {
  const h = await setup(); h.f.clear = false; await h.tick(); assert.equal((await h.a()).heldReason, 'reconcile_pending');
  h.f.clear = true; h.f.cap = 0n; await h.tick(); assert.equal((await h.a()).heldReason, 'cap_reached');
  h.f.cap = 1000n; h.f.valueOk = false; await h.tick(); assert.equal((await h.a()).heldReason, 'venue_unavailable');
  h.f.valueOk = true; h.deps.simulateBuy = async () => false; await h.tick(); assert.equal(h.calls.length, 0);
});
it('worker process lock is exclusive; missing baseline refuses startup', async () => {
  const h = await setup();
  await assert.rejects(startCarryWorker(h.deps, 'a', 'deploy'), /busy/);
  await h.restart();
  assert.throws(() => parseCarryArgs(['--agent=a']), /Require/);
  assert.equal(parseCarryArgs(['--env-file=test', '--agent=a', '--stop']).control, 'stop');
  const fresh = await setup(); await fresh.store.insertAgent({ ...await fresh.a(), agentId: 'b', owner: 'other' });
  await assert.rejects(startCarryWorker(fresh.deps, 'b', 'absent'), /baseline/);
});
it('cleanup throw is retried on stopped ticks, skipped after newer deployment', async () => {
  const h = await setup(); h.f.hookError = true; await requestStop(h.store, 'a'); await h.tick();
  assert.equal((await h.a()).state, 'stopped'); assert.equal(h.f.closeCalls, 1);
  await h.tick(); assert.equal(h.f.closeCalls, 2);
  await h.store.insertAgent({ ...await h.a(), agentId: 'b', state: 'preparing' });
  await h.tick(); assert.equal(h.f.closeCalls, 2); assert.equal((await h.cp()).cleanup, false);
});
it('periodic refresh respects attempt time across process restart', async () => {
  const h = await setup(); h.f.history = false;
  h.deps.swapPathEnabled = false; await h.tick(); assert.equal(h.f.readyCalls, 0);
  h.deps.swapPathEnabled = true;
  await h.tick(); await h.restart(); h.advance(6 * HOUR - 1); await h.tick();
  assert.equal(h.f.readyCalls, 1); h.advance(1); await h.tick(); assert.equal(h.f.readyCalls, 2);
});
it('failed increases latch on the third unwind, and owner resume clears the latch', async () => {
  const h = await setup(); h.f.buyError = { status: 'simulation_failed' };
  for (const delay of [0, HOUR, 2 * HOUR]) { h.advance(delay); await h.tick(); }
  assert.equal((await h.cp()).latched, true);
  const count = h.calls.length;
  h.advance(48 * HOUR); await h.restart(); await h.tick(); assert.equal(h.calls.length, count);
  await requestResume(h.store, 'a'); h.f.buyError = null; await h.tick();
  assert.equal(h.f.q, 8n); assert.equal((await h.cp()).latched, false);
});
it('zero-fill open never buys and cleans up its orphan stop', async () => {
  const h = await setup(); h.f.openFill = 0n; await h.tick();
  assert.deepEqual(h.calls.map(s => s.kind), ['open_short', 'cancel_stops']);
});
it('downward rebalance sells before trim; failed sale cannot authorize a trim', async () => {
  const h = await setup(); await h.seed(12n, 12000000n);
  const original = h.deps.executor.runStep;
  h.deps.executor.runStep = async (id, step) => step.kind === 'swap' ? { status: 'simulation_failed' } : original(id, step);
  await h.tick(); assert.equal(h.f.q, 12n); assert.equal(h.calls.length, 0);
  h.deps.executor.runStep = original; await h.tick();
  assert.deepEqual(h.calls.map(s => s.kind), ['swap', 'reduce_short']);
  assert.equal(h.f.q, 8n); assert.equal(h.f.s, 8000000n);
});
it('upward band rebalance credits the actual increase and records the completed schedule once', async () => {
  const h = await setup(); await h.seed(6n, 6000000n); await h.tick();
  assert.deepEqual(h.calls.map(s => s.kind), ['increase_short', 'swap']);
  assert.equal((await h.cp()).nonUrgent.length, 1); assert.ok((await h.cp()).lastRebalanceAtMs);
  await h.restart(); await h.tick(); assert.equal((await h.cp()).nonUrgent.length, 1);
});
it('pause freezes depleted-equity exit; explicit Stop supersedes pause', async () => {
  const h = await setup(); await h.seed(8n, 8000000n); h.f.equity = 0n;
  await requestPause(h.store, 'a'); await h.tick(); assert.equal(h.calls.length, 0);
  await requestStop(h.store, 'a'); await h.tick(); assert.equal((await h.a()).state, 'stopped');
});
for (const mode of ['panic', 'stale', 'funding', 'panic_live'] as const) {
  it(mode + ' exit latches while unavailable, then sells before reduction', async () => {
    const h = await setup(); await h.seed(8n, 8000000n);
    h.f.history = mode !== 'stale' && mode !== 'panic_live';
    h.f.roi = mode === 'stale' ? '0' : mode === 'funding' ? '-0.000001' : '-0.5';
    if (mode === 'stale') h.advance(7 * HOUR);
    h.f.status = 'unavailable';
    await h.tick();
    assert.equal(h.f.q, 8n); assert.equal((await h.a()).heldReason, 'venue_unavailable');
    assert.ok((await h.cp()).exit); assert.equal((await h.cp()).lastExitAtMs, null);
    await h.restart(); h.f.status = 'active'; await h.tick();
    assert.deepEqual(h.calls.map(s => s.kind), ['swap', 'reduce_short']);
    const exit = (await h.cp()).lastExitAtMs;
    assert.ok(exit); h.advance(30_000); await h.tick(); assert.equal((await h.cp()).lastExitAtMs, exit);
  });
}
it('fired stop while paused or kill-switched leaves spot until risk additions are permitted', async () => {
  const h = await setup(); await h.seed(8n, 8000000n); h.f.q = 0n; h.f.trigger = 0n;
  await requestPause(h.store, 'a'); await h.tick(); assert.equal(h.calls.length, 0);
  await requestResume(h.store, 'a'); h.f.kill = true; await h.tick(); assert.equal((await h.a()).heldReason, 'kill_switch');
  h.f.kill = false; await h.tick(); assert.deepEqual(h.calls.map(s => s.kind), ['open_short']);
});
it('fee budget refusal prevents buying but permits Stop', async () => {
  const h = await setup();
  h.deps.executor.runStep = async () => ({ status: 'refused', reason: 'sign_fee_budget' });
  await h.tick(); assert.equal((await h.a()).heldReason, 'fee_budget_exhausted');
  assert.equal((await h.cp()).unwind, false);
  await requestStop(h.store, 'a'); h.f.kill = true; await h.tick(); assert.equal((await h.a()).state, 'stopped');
});
it('behind-slot reads never change lifecycle; unfilled trims never move the stop away', async () => {
  const h = await setup(); await h.seed(8n, 0n); h.f.reduceError = { status: 'refused', reason: 'invalid_step' };
  h.f.price = 200; await h.tick(); assert.equal(h.f.trigger, 150n);
  assert.equal((await h.a()).state, 'running');
  const floor = h.f.slot; h.f.slot = BigInt((await h.cp()).slot) - 1n; await h.tick(); assert.equal((await h.cp()).invalid?.count, 1);
  h.f.slot = floor; await h.tick(); await h.tick();
  assert.equal((await h.a()).state, 'error'); assert.equal(h.f.trigger, 150n);
});
it('busy and uncertain buys defer compensation until a fresh reconciled tick', async () => {
  for (const out of [{ status: 'refused', reason: 'busy' }, { status: 'reconcile_pending', signature: 'pending' }] as const) {
    const h = await setup(); h.f.buyError = out; await h.tick();
    assert.deepEqual(h.calls.map(s => s.kind), ['open_short', 'swap']); assert.ok((await h.cp()).intent);
    h.f.clear = false; await h.tick(); assert.equal(h.calls.length, 2);
    h.f.clear = true; await h.restart(); await h.tick(); assert.equal(h.f.q, 0n);
  }
});
it('recovers confirmed short receipt after a crash using the pre-step checkpoint', async () => {
  const h = await setup(); const orig = h.deps.executor.runStep;
  h.deps.executor.runStep = async (id, step) => {
    const result = await orig(id, step);
    if (step.kind !== 'open_short' || result.status !== 'confirmed') return result;
    throw new Error('disconnected after send');
  };
  await h.tick(); assert.ok((await h.cp()).intent);
  await h.restart(); await h.tick(); assert.deepEqual(h.calls.map(s => s.kind), ['open_short', 'reduce_short']);
  assert.equal((await h.cp()).failures.length, 1);
});
it('control CAS between legs preserves pause and immediately unwinds the confirmed short', async () => {
  const h = await setup();
  const fills = h.deps.fills;
  h.deps.fills = async query => {
    if (query.side === 'sell') await requestPause(h.store, 'a');
    return fills(query);
  };
  await h.tick();
  assert.equal((await h.a()).state, 'paused'); assert.equal(h.f.q, 0n);
  assert.deepEqual(h.calls.map(s => s.kind), ['open_short', 'reduce_short']);
});
it('session timeout holds after repair without sending an entry', async t => {
  const h = await setup(); await h.seed(2n, 2000000n); h.f.trigger = 0n;
  let notify = () => {};
  const started = new Promise<void>(resolve => { notify = resolve; });
  h.deps.session!.status = async () => { notify(); return new Promise(() => {}); };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const tick = h.tick(); await started;
  assert.deepEqual(h.calls.map(s => s.kind), ['place_stop']);
  t.mock.timers.tick(15_001); await tick; assert.equal((await h.a()).heldReason, 'venue_unavailable');
});
it('dry controls use a disposable overlay and do not change source rows', async () => {
  const h = await setup(); const before = await h.cp();
  const dry = await dryOverlay(h.store, h.journal, 'a', 'deploy');
  await requestStop(dry.store, 'a');
  assert.equal((await h.a()).state, 'running'); assert.deepEqual(await h.cp(), before);
});
it('losing the process lock during a confirmation prevents the next leg and exits', async () => {
  const h = await setup();
  const acquire = h.store.lockCarry.bind(h.store);
  let lost = false;
  h.store.lockCarry = async id => {
    const lock = await acquire(id);
    return lock && { release: lock.release, async check() { if (lost) throw new Error('carry_lock_lost'); await lock.check(); } };
  };
  await h.restart();
  const send = h.deps.executor.runStep;
  h.deps.executor.runStep = async (id, s) => { const r = await send(id, s); lost = true; return r; };
  await assert.rejects(h.tick(), /carry_lock_lost/);
  assert.deepEqual(h.calls.map(s => s.kind), ['open_short']); assert.ok((await h.cp()).intent);
});
it('unavailable session blocks a funded Stop, including on failed pre-swap refresh', async () => {
  for (const status of ['none', 'lost', 'unavailable'] as const) {
    const h = await setup(); await h.seed(8n, 8000000n);
    h.f.ready = status;
    await requestStop(h.store, 'a'); await h.tick();
    assert.equal((await h.a()).state, 'stopping');
    assert.equal((await h.a()).heldReason, status === 'unavailable' ? 'venue_unavailable' : 'phoenix_session_lost');
    assert.equal(h.calls.length, 0);
  }
});
it('pending increase during Stop allows sale and reduction of the credited pair only', async () => {
  const h = await setup();
  await h.seed(3n, 3000000n, { increase: { signature: 'pending', slot: '10', beforeOwn: '3', observedDelta: '2', requested: '2', since: h.deps.now() } });
  h.f.q = 5n;
  await requestStop(h.store, 'a'); await h.tick();
  assert.equal(h.f.q, 2n); assert.equal(h.f.s, 0n); assert.ok(h.f.trigger); assert.equal((await h.a()).state, 'stopping');
  assert.equal((await h.cp()).ownQ, '0'); assert.ok((await h.cp()).increase);
});
it('zero-signature and timeout paths do not credit the pending short', async () => {
  const h = await setup(); h.deps.fills = async () => { throw new Error('fill_timeout'); };
  await h.tick(); await h.restart(); await h.tick();
  assert.equal((await h.cp()).ownQ, '0'); assert.ok((await h.cp()).increase);
  assert.deepEqual(h.calls.map(s => s.kind), ['open_short']);
});
it('a timed-out pre-swap refresh cannot start even the first short', async t => {
  const h = await setup();
  let notify = () => {};
  const started = new Promise<void>(resolve => { notify = resolve; });
  h.deps.session!.ready = async () => { notify(); return new Promise(() => {}); };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const tick = h.tick(); await started; t.mock.timers.tick(15_001); await tick;
  assert.deepEqual(h.calls, []); assert.equal((await h.a()).heldReason, 'venue_unavailable');
});
it('late reduce credit never debits a later independent position decrease twice', async () => {
  const h = await setup();
  await h.seed(10n, 3000000n, { reductions: [{ signature: 'reduce', slot: '10', beforeOwn: '10', requested: '4', observedDelta: '0', since: h.deps.now() }] });
  await requestPause(h.store, 'a'); h.f.q = 3n; h.fills.set('reduce', 4n);
  await h.tick(); assert.equal((await h.cp()).ownQ, '3'); assert.deepEqual(h.calls, []);
});
it('missing legs, foreign exposure and resting orders cannot authorize a fresh entry', async () => {
  for (const condition of ['otherMarket', 'resting', 'spot'] as const) {
    const h = await setup();
    h.f.extra = condition === 'otherMarket'; h.f.resting = condition === 'resting'; h.f.s = condition === 'spot' ? 2000000n : 0n;
    await h.tick(); assert.equal((await h.a()).heldReason, 'foreign_positions'); assert.deepEqual(h.calls, []);
  }
});
for (const mode of ['Stop', 'unwind'] as const) {
  for (const filled of [0n, 5n]) {
    it(mode + ' retries exactly the unfilled remainder after evidence for ' + filled + ' of 8', async () => {
      const h = await setup(); await h.seed(8n, 0n, { unwind: mode === 'unwind' });
      if (mode === 'Stop') await requestStop(h.store, 'a');
      h.f.nextReduceFill = filled; h.f.fillsAvailable = false;
      await h.tick(); await h.restart(); h.advance(48 * HOUR);
      h.f.price = 220; // A naked short keeps its existing stop.
      await h.tick();
      assert.equal(h.f.q, 8n - filled); assert.equal(h.f.trigger, 150n); assert.equal(h.calls.length, 1);
      h.f.fillsAvailable = true;
      if (filled === 0n) {
        h.f.indexedSlot = h.f.slot; await h.tick();
        assert.equal(h.calls.length, 1, 'equal slot cannot release a zero fill');
        h.f.indexedSlot++;
      }
      await h.tick();
      assert.deepEqual(h.calls, [8n, 8n - filled].map(lots => ({ kind: 'reduce_short', lots, slippageBps: 100 })));
      assert.equal(h.f.q, 0n);
      assert.equal((await h.journal.listAttempts({ agentId: 'a', statuses: ['confirmed'] })).length, 2);
      assert.equal((await h.cp()).reductions.length, 0);
      if (mode === 'Stop') assert.equal((await h.a()).state, 'stopped');
      else assert.equal((await h.cp()).failures.length, 1);
    });
  }
}
it('flat paused agent leaves owner conditional and resting orders untouched with the path off', async () => {
  const h = await setup(); h.f.trigger = 150n; h.f.resting = true; h.deps.swapPathEnabled = false; h.deps.session = null;
  await requestPause(h.store, 'a'); await h.tick(); assert.equal(h.calls.length, 0);
  await requestStop(h.store, 'a'); await h.tick(); assert.equal(h.calls.length, 0);
  assert.equal((await h.a()).state, 'stopped'); assert.equal(h.f.trigger, 150n);
});
it('owned residual stop waits for known absence of resting orders and drops ownership on disappearance', async () => {
  const h = await setup(); await h.seed(0n, 0n, { ownedStop: '1:150:151' });
  h.f.trigger = 150n; h.f.resting = true; await requestPause(h.store, 'a'); await h.tick();
  h.f.valueOk = false; h.f.resting = false; await h.tick(); assert.deepEqual(h.calls, []);
  h.f.trigger = 0n; await h.tick(); assert.equal((await h.cp()).ownedStop, null);
  h.f.valueOk = true; h.f.trigger = 150n; await h.tick(); assert.deepEqual(h.calls, []);
});
for (const duplicate of [false, true]) {
  it((duplicate ? 'duplicate conditional' : 'invalid conditional') + ' leaves trim and Stop available', async () => {
    const h = await setup(); await h.seed(8n, 0n);
    h.f.price = 70; h.f.otherConditional = true;
    if (!duplicate) h.f.trigger = 0n;
    h.f.nextReduceFill = 5n;
    await h.tick(); await requestStop(h.store, 'a'); await h.tick();
    assert.deepEqual(h.calls.map(x => x.kind), [...(duplicate ? [] : ['place_stop']), 'reduce_short', 'reduce_short']);
    assert.equal(h.f.q, 0n); assert.equal((await h.a()).state, 'stopped'); assert.equal(h.f.otherConditional, true);
    const activity = await h.store.listActivity('a', null, 100);
    assert.ok(activity.items.some(x => x.kind === 'held' && x.text.includes('outside')));
  });
}
it('small auto-sale survives a deferred trim and process restart', async () => {
  const h = await setup(); await h.seed(100n, 100000000n); h.f.s = 98000000n;
  h.f.status = 'lost'; h.f.reduceError = { status: 'refused', reason: 'busy' }; await h.tick();
  assert.equal((await h.cp()).autoSaleDetected, true);
  await h.restart(); h.f.reduceError = null; await h.tick();
  assert.equal(h.f.q, 98n); assert.equal((await h.cp()).autoSaleDetected, false);
});
it('one tick of indexer lag unwinds the entry and counts one failure', async () => {
  const h = await setup(); h.f.fillsAvailable = false; await h.tick(); h.advance(30_000);
  h.f.fillsAvailable = true; await h.tick();
  assert.deepEqual(h.calls.map(s => s.kind), ['open_short', 'reduce_short']); assert.equal((await h.cp()).failures.length, 1);
});
it('sizing subtracts the nonzero immutable outside cash balance', async () => {
  const h = await setup('1500000000'); h.f.equity = 1000000000n;
  await h.tick(); assert.equal((await h.cp()).outsideCash, '500000000');
  assert.equal(h.f.q, 4n); assert.equal(h.f.s, 4000000n);
});
it('Stop leaves exactly one dust atom but sells an above-dust balance', async () => {
  for (const atoms of [1n, 2n]) {
    const h = await setup(); await h.seed(0n, atoms); await requestStop(h.store, 'a'); await h.tick();
    assert.equal((await h.a()).state, 'stopped');
    assert.equal(h.f.s, atoms === 1n ? 1n : 0n);
    assert.equal(h.calls.length, atoms === 1n ? 0 : 1);
  }
});
it('revoked delegate and a foreign long never authorize worker transactions', async () => {
  const h = await setup(); h.f.q = -2n; h.f.trigger = 150n; await h.tick();
  assert.deepEqual(h.calls, []); assert.equal((await h.a()).heldReason, 'foreign_positions');
  h.f.delegate = 'owner'; await requestStop(h.store, 'a'); await h.tick();
  assert.equal((await h.a()).heldReason, 'delegate_missing'); assert.equal((await h.a()).state, 'stopping');
  assert.deepEqual(h.calls, []);
});
it('exact down boundary retains stop; crash after cancel repairs before the next session call', async () => {
  const h = await setup(); await h.seed(8n, 8000000n); await requestPause(h.store, 'a');
  h.f.price = 80; await h.tick(); assert.equal(h.calls.length, 0);
  const exec = h.deps.executor.runStep;
  h.deps.executor.runStep = async (id, step) => {
    const outcome = await exec(id, step);
    if (step.kind === 'cancel_stops') throw new Error('interrupted after confirmation');
    return outcome;
  };
  h.f.price = 79; await h.tick(); assert.equal(h.f.trigger, 0n); assert.ok((await h.cp()).intent);
  await h.restart(); h.order.length = 0; await h.tick();
  assert.deepEqual(h.calls.map(x => x.kind), ['cancel_stops', 'place_stop']);
  assert.ok(h.order.indexOf('place_stop') < h.order.indexOf('status'));
});
it('CLI Stop while process lock is held retries a lost CAS and reports the recorded state', async () => {
  const h = await setup(); const cas = h.store.updateAgent.bind(h.store);
  let attempts = 0;
  h.store.updateAgent = async (...args) => {
    if (++attempts === 1) { await cas('a', { state: 'paused' }, 'running'); throw new StoreConflictError('state_changed'); }
    return cas(...args);
  };
  const logs: string[] = [];
  const args = parseCarryArgs(['--env-file=fake', '--agent=a', '--stop', '--live']);
  await runCarryControl(h.store, args, s => logs.push(s));
  assert.equal(attempts, 2); assert.deepEqual(logs, ['Control: stopping']);
  await h.tick(); assert.equal((await h.a()).state, 'stopped');
});
it('CLI reports not recorded after bounded control conflicts', async () => {
  const h = await setup(); let n = 0;
  h.store.updateAgent = async () => { n++; throw new StoreConflictError('state_changed'); };
  const lines: string[] = [];
  await assert.rejects(runCarryControl(h.store, parseCarryArgs(['--env-file=fake', '--stop', '--agent=a', '--live']), s => lines.push(s)), /not recorded/);
  assert.equal(n, 3); assert.deepEqual(lines, ['Control: not recorded']); assert.equal((await h.a()).state, 'running');
});
it('backoff survives pause and resume and remains visible flat and in trade; explicit operator clear works', async () => {
  const h = await setup(); await h.seed(8n, 8000000n, { latched: true, failures: [1, 2, 3] });
  await h.tick(); assert.equal((await h.a()).heldReason, 'swap_unavailable');
  await requestPause(h.store, 'a'); await requestResume(h.store, 'a'); await h.restart(); await h.tick();
  assert.deepEqual((await h.cp()).failures, [1, 2, 3]); assert.ok((await h.cp()).latched);
  h.f.q = 0n; h.f.s = 0n; h.f.trigger = 0n; h.f.history = false; await h.tick();
  assert.equal((await h.a()).state, 'held'); assert.equal((await h.a()).heldReason, 'swap_unavailable');
  assert.throws(() => parseCarryArgs(['--env-file=fake', '--agent=a', '--clear-latch']), /requires --live/);
  const args = parseCarryArgs(['--env-file=fake', '--agent=a', '--clear-latch', '--live']);
  await runCarryControl(h.store, args, () => {});
  assert.equal((await h.cp()).latched, false); assert.deepEqual((await h.cp()).failures, []);
  await clearCarryLatch(h.store, 'a'); assert.deepEqual((await h.cp()).failures, []);
});
it('periodic refresh failure is recorded once and due swap does not rotate twice', async () => {
  const h = await setup(); h.f.history = false;
  h.f.ready = 'unavailable'; await h.tick(); assert.equal((await h.a()).heldReason, 'venue_unavailable');
  await h.restart(); await h.tick();
  assert.equal(h.f.readyCalls, 1); assert.ok((await h.cp()).lastReadyAtMs);
  h.advance(6 * HOUR); h.f.ready = 'active'; h.f.history = true; await h.tick(); assert.equal(h.f.readyCalls, 2);
  assert.deepEqual(h.calls.map(s => s.kind), ['open_short', 'swap']);
});
it('available swap source cannot enable entry while the explicit path gate is off', async () => {
  const h = await setup();
  const source = { ...unavailableSwapSource, available: true };
  const chain = fakeChain();
  const unexpected = async (): Promise<never> => { assert.fail('unexpected signer call'); };
  h.deps.executor = createAgentExecutor({ store: h.store, executionStore: h.journal, chain, traders: h.deps.traders,
    builders: createAgentBuilders(phoenixClient()), marks: { read: unexpected }, killSwitch: () => false, swaps: source,
    feePayer: 'payer', computeUnitPrice: 0n, allowMemoryStore: true,
    signer: { ensureAgentWallet: unexpected, signAgentTransaction: unexpected } });
  h.deps.swapPathEnabled = false; await h.tick();
  assert.equal((await h.a()).heldReason, 'swap_unavailable'); assert.deepEqual(chain.sent, []);
  assert.equal(h.f.readyCalls, 0); assert.deepEqual(await h.journal.listAttempts({ agentId: 'a', statuses: ['confirmed', 'prepared'] }), []);
});
it('dry schema diagnostic is fixed and does not include upstream text', () => {
  for (const code of ['42P01', '42703']) assert.equal(carryDiagnostic({ code, message: 'private text' }, false), 'Dry run refused: schema not migrated.');
});
it('cleanup retries use one error receipt and activity describes only observed actions', async () => {
  const h = await setup(); await h.tick();
  const opened = (await h.store.listActivity('a', null, 50)).items.filter(x => x.kind === 'opened');
  assert.equal(opened.length, 1); assert.ok(opened[0]?.signature);
  h.f.trigger = 0n; await h.tick();
  h.f.hookError = true; await requestStop(h.store, 'a'); await h.tick(); await h.tick(); await h.tick();
  const events = (await h.store.listActivity('a', null, 50)).items;
  assert.equal(events.filter(x => x.kind === 'error' && x.text === 'Phoenix session cleanup pending.').length, 1);
  assert.ok(events.some(x => x.kind === 'rebalanced' && x.text === 'Placed a protective buy-back stop.'));
  assert.ok(!events.some(x => x.text.includes('open_short')));
});
it('abandoned band rebalance does not leave a checkpoint plan or count an unrelated fill', async () => {
  const h = await setup(); await h.seed(6n, 6000000n);
  h.deps.simulateBuy = async () => false;
  await h.tick(); assert.equal((await h.cp()).rebalance, null); assert.equal(h.calls.length, 0);
  assert.equal((await h.cp()).nonUrgent.length, 0);
  const events = (await h.store.listActivity('a', null, 50)).items;
  assert.ok(events.some(x => x.kind === 'held' && x.text.includes('swap path')));
  await h.seed(12n, 12000000n);
  const orig = h.deps.executor.runStep;
  h.deps.executor.runStep = async (id, step) => step.kind === 'swap' ? { status: 'simulation_failed' } : orig(id, step);
  await h.tick(); assert.equal((await h.cp()).rebalance, null); assert.equal((await h.cp()).nonUrgent.length, 0);
});
it('fill pagination scans unordered pages and rejects incomplete evidence beyond five pages', async t => {
  let overflow = false;
  let reads = 0;
  const replay = installReplay(url => {
    const page = Number(url.searchParams.get('cursor') ?? '0');
    reads++;
    const record = { ...sampleFill, slot: page === 0 ? 9 : page === 1 ? 16 : 11 };
    return Response.json({ hasMore: overflow || page < 2, nextCursor: String(page + 1), data: [record] });
  });
  t.after(() => replay.restore());
  const reader = createCarryFillReader(phoenixClient());
  const query = { owner: 'owner', market: 'SOL', signature: 'sig', side: 'sell', slot: 11n, baseLotsDecimals: 2 } as const;
  assert.deepEqual(await reader(query), { lots: 3n, indexedPastSlot: true }); assert.equal(reads, 3);
  reads = 0; overflow = true;
  await assert.rejects(reader(query), /page limit/); assert.equal(reads, 5);
});
it('zero-fill evidence from a public market fill uses its confirmed slot and a complete subsequent trader scan', async t => {
  const order: string[] = [];
  let slot: bigint | null = null;
  const replay = installReplay(url => {
    if (url.pathname.endsWith('/fills')) {
      order.push('market');
      return Response.json({ hasMore: false, data: [{ marketSymbol: 'SOL', baseQty: '1', quoteQty: '100', price: '100',
        timestamp: Date.now(), transactionSignature: 'public', instructionType: 'market' }] });
    }
    order.push('trader');
    return Response.json({ hasMore: false, data: [] });
  });
  t.after(() => replay.restore());
  const r = createCarryFillReader(phoenixClient(), 15000, async sig => { assert.equal(sig, 'public'); order.push('rpc'); return slot; });
  const q = { owner: 'owner', market: 'SOL', signature: 'missing', slot: 11n, side: 'buy', baseLotsDecimals: 2 } as const;
  assert.deepEqual(await r(q), { lots: 0n, indexedPastSlot: false });
  slot = 11n; assert.equal((await r(q)).indexedPastSlot, false);
  slot = 12n; order.length = 0; assert.deepEqual(await r(q), { lots: 0n, indexedPastSlot: true });
  assert.deepEqual(order, ['market', 'rpc', 'trader']);
});
it('a finalized partial releases its remainder even while a different reduce is unresolved', async () => {
  const h = await setup(); const since = h.deps.now();
  await h.seed(7n, 0n, { reductions: [
    { signature: 'five', slot: '8', requested: '8', observedDelta: '5', beforeOwn: '12', since },
    { signature: 'unknown', slot: '9', requested: '2', observedDelta: '0', beforeOwn: '7', since },
  ] });
  h.fills.set('five', 5n);
  await requestStop(h.store, 'a'); await h.tick();
  assert.deepEqual(h.calls, [{ kind: 'reduce_short', lots: 5n, slippageBps: 100 }]);
  assert.equal(h.f.q, 2n); assert.equal((await h.a()).state, 'stopping');
  await h.restart(); await h.tick(); assert.equal(h.calls.length, 1);
  h.f.indexedSlot = 12n; await h.tick();
  assert.equal(h.f.q, 0n); assert.equal((await h.a()).state, 'stopped');
});
it('an invalid conditional and a definitely failed stop repair still allow a bounded Stop', async () => {
  const h = await setup(); await h.seed(8n, 0n);
  h.f.otherConditional = true; h.f.trigger = 0n;
  const exec = h.deps.executor.runStep;
  h.deps.executor.runStep = async (id, step) => {
    if (step.kind === 'place_stop') { h.calls.push(step); return { status: 'simulation_failed' }; }
    return exec(id, step);
  };
  await requestStop(h.store, 'a'); await h.tick();
  assert.deepEqual(h.calls.map(x => x.kind), ['place_stop', 'reduce_short']);
  assert.equal(h.f.q, 0n); assert.equal(h.f.otherConditional, true); assert.equal((await h.a()).state, 'stopped');
});
it('N5 unrecognized confirmed repair survives restart; only verified protection or operator clear re-arms it', async () => {
  const h = await setup();
  h.deps.swapPathEnabled = false; h.deps.session = null;
  await h.seed(1n, 1000000n); h.f.q = 2n; h.f.trigger = 0n; h.f.otherConditional = true; h.f.recognizeStop = false;
  await h.tick();
  assert.equal((await h.a()).state, 'held');
  assert.equal((await h.a()).heldReason, 'venue_unavailable');
  const signature = (await h.cp()).unrecognizedStopSignature;
  assert.ok(signature);
  assert.ok((await h.store.listActivity('a', null, 20)).items.some(e =>
    e.kind === 'held' && e.signature === signature && e.text.includes('no valid buy-back stop')));
  await h.tick(); await h.restart(); await h.tick();
  assert.equal((await h.cp()).unrecognizedStopSignature, signature);
  assert.deepEqual(h.calls.map(x => x.kind), ['place_stop']);
  assert.throws(() => parseCarryArgs(['--env-file=fake', '--agent=a', '--clear-stop-repair']), /requires --live/);
  await runCarryControl(h.store, parseCarryArgs(['--env-file=fake', '--agent=a', '--clear-stop-repair', '--live']), () => {});
  assert.equal((await h.cp()).unrecognizedStopSignature, null);
  await h.tick(); await h.tick(); assert.equal(h.calls.length, 2);
  h.f.recognizeStop = true;
  await h.tick(); assert.equal((await h.cp()).unrecognizedStopSignature, null);
  assert.equal((await h.a()).heldReason, 'foreign_positions');
  h.f.trigger = 0n; await h.restart(); await h.tick(); assert.equal(h.calls.length, 3);
  assert.ok(h.calls.every(x => x.kind === 'place_stop'));
});
it('N5 journal recovery suppresses a second placement after a crash before read-back', async () => {
  const h = await setup(); h.deps.swapPathEnabled = false; h.deps.session = null;
  await h.seed(2n, 2000000n); h.f.trigger = 0n; h.f.recognizeStop = false;
  const send = h.deps.executor.runStep;
  h.deps.executor.runStep = async (id, step) => {
    const result = await send(id, step);
    if (step.kind === 'place_stop') throw new Error('interrupted after journal confirmation');
    return result;
  };
  await h.tick(); assert.ok((await h.cp()).intent);
  await h.restart(); await h.tick(); await h.tick();
  assert.equal(h.calls.length, 1); assert.ok((await h.cp()).unrecognizedStopSignature);
  assert.equal((await h.a()).heldReason, 'venue_unavailable');
});
for (const ownerChange of [-2n, 2n]) {
  it('N1 later-slot proof finalizes 3 of 8 when owner concurrently changes Q by ' + ownerChange, async () => {
    const h = await setup(); await h.seed(8n, 0n); await requestStop(h.store, 'a');
    h.f.nextReduceFill = 3n; h.f.reduceAdd = ownerChange; await h.tick();
    h.f.reduceAdd = 0n;
    const observed = 3n - ownerChange;
    assert.equal((await h.cp()).ownQ, String(8n - observed));
    h.f.indexedSlot = h.f.slot; await h.tick();
    assert.equal(h.calls.length, 1, 'mismatch without later-slot proof keeps unfilled lots reserved');
    await h.restart(); h.f.indexedSlot++; await h.tick();
    const retry = 8n - (observed > 3n ? observed : 3n);
    assert.deepEqual(h.calls, [8n, retry].map(lots => ({ kind: 'reduce_short', lots, slippageBps: 100 })));
    assert.equal(h.f.q, ownerChange > 0n ? ownerChange : 0n);
    assert.equal((await h.cp()).ownQ, '0'); assert.equal((await h.cp()).reductions.length, 0);
    assert.equal((await h.a()).state, 'stopped');
  });
}
for (const orders of ['present', 'unknown', 'unknown on recheck'] as const) {
  it('N4 Stop completes with residual strategy stop when resting orders are ' + orders, async () => {
    const h = await setup();
    await h.seed(0n, 0n, { ownedStop: '1:150:151' }); h.f.trigger = 150n;
    h.f.resting = orders === 'present'; h.f.valueOk = orders !== 'unknown';
    if (orders === 'unknown on recheck') {
      const value = h.deps.value;
      h.deps.value = async (...args) => { const first = await value(...args); h.f.valueOk = false; return first; };
    }
    await requestStop(h.store, 'a');
    h.f.clear = false; await h.tick(); assert.equal((await h.a()).state, 'stopping');
    h.f.clear = true; await h.tick();
    assert.equal((await h.a()).state, 'stopped');
    assert.equal((await h.cp()).ownedStop, '1:150:151'); assert.equal(h.f.trigger, 150n);
    assert.deepEqual(h.calls, []); assert.equal(h.f.closeCalls, 1);
    assert.ok((await h.store.listActivity('a', null, 20)).items.some(e =>
      e.kind === 'stopped' && e.text.includes('residual strategy stop') && e.text.includes('resting orders')));
  });
}
it('N6 latched agent displays the active safety reason and retains the same latch and failure list', async () => {
  const h = await setup(); await h.seed(8n, 8000000n, { latched: true, failures: [10, 20, 30] });
  for (const reason of ['foreign_positions', 'kill_switch', 'delegate_missing', 'reconcile_pending', 'venue_unavailable', 'phoenix_session_lost'] as const) {
    h.f.extra = reason === 'foreign_positions'; h.f.kill = reason === 'kill_switch'; h.f.delegate = reason === 'delegate_missing' ? 'owner' : 'key';
    h.f.clear = reason !== 'reconcile_pending'; h.f.valueOk = reason !== 'venue_unavailable'; h.f.status = reason === 'phoenix_session_lost' ? 'lost' : 'active';
    await h.tick();
    assert.equal((await h.a()).state, 'held'); assert.equal((await h.a()).heldReason, reason);
    assert.ok((await h.cp()).latched); assert.deepEqual((await h.cp()).failures, [10, 20, 30]);
  }
  h.f.status = 'active'; await h.restart(); await h.tick();
  assert.equal((await h.a()).heldReason, 'swap_unavailable'); assert.deepEqual(h.calls, []);
});
it('N6 exhausted fees outrank a failed-sequence latch when checking entry', async () => {
  const h = await setup(); await h.store.commitCarry(await h.a(), {}, { ...await h.cp(), latched: true, failures: [1, 2, 3] });
  h.journal.feeSpentLamports = async () => 50000000n; await h.tick();
  assert.equal((await h.a()).heldReason, 'fee_budget_exhausted'); assert.ok((await h.cp()).latched);
});
it('N7 fatal signer refusal produces readable activity', async () => {
  const h = await setup(); await h.seed(8n, 0n);
  h.f.reduceError = { status: 'refused', reason: 'sign_policy_rejected' }; await h.tick();
  assert.equal((await h.a()).state, 'error');
  const error = (await h.store.listActivity('a', null, 20)).items.find(e => e.kind === 'error');
  assert.equal(error?.text, 'The signing policy rejected this transaction. Operator review is required.');
});
it('N3 pending ruling: covered re-anchor waits for a working resting-order check', async () => {
  const h = await setup(); await h.seed(8n, 8000000n); await requestPause(h.store, 'a');
  h.f.price = 140; h.f.valueOk = false; await h.tick(); h.f.valueOk = true; h.f.resting = true; await h.tick();
  assert.equal(h.calls.length, 0); assert.equal(h.f.trigger, 150n);
  h.f.resting = false; await h.tick();
  assert.deepEqual(h.calls.map(x => x.kind), ['cancel_stops', 'place_stop']); assert.equal(h.f.trigger, 210n);
});
it('N5 journaled repair ticks match Rise buy-side rounding at fractional SOL marks', async t => {
  const replay = installPhoenixReplay(); t.after(() => replay.restore());
  const builders = createAgentBuilders(phoenixClient());
  const market = await builders.market('SOL');
  const h = await setup(); h.deps.market = async () => market; h.deps.session = null; h.deps.swapPathEnabled = false;
  await h.seed(1n, 1000000n);
  const execute = h.deps.executor.runStep;
  h.deps.executor.runStep = async (id, step) => {
    if (step.kind !== 'place_stop' || !isCarry(step)) assert.fail('unexpected step');
    const executionMicro = (step.stopTriggerMicro * 10100n + 9999n) / 10000n;
    assert.deepEqual((await h.cp()).intent?.expectedStop, {
      triggerTicks: String(builders.priceToTicks(market, step.stopTriggerMicro, 'buy')),
      executionTicks: String(builders.priceToTicks(market, executionMicro, 'buy')),
    });
    return execute(id, step);
  };
  for (const mark of [100.000001, 148.971193, 66.666666, 125.102881, 65, 87.542087]) {
    h.f.price = mark; h.f.trigger = 0n; await h.tick();
  }
  assert.equal(h.calls.length, 6);
});

// ---------- Owner-signed swaps (docs/specs/owner-swaps.md v0.5 section 4) ----------
// The harness market: 6-decimal collateral, 0 base-lot decimals, so one lot is 1,000,000 atoms; price 100.

async function ownerSetup(phase: 'awaiting_swap_in' | 'hedging' | 'hedged' | 'awaiting_swap_out' | 'closing', remaining: bigint,
  state: AgentRecord['state'] = phase === 'awaiting_swap_in' ? 'held' : phase === 'awaiting_swap_out' || phase === 'closing' ? 'stopping' : 'running',
  extra: { agent?: Partial<AgentRecord>; deps?: Partial<LiveCarryDeps> } = {}) {
  const t = new Date(Date.UTC(2026, 11, 4)).toISOString();
  const h = await setup('1000000000', 0n, {
    generation: 1, state, heldReason: phase === 'awaiting_swap_in' ? 'swap_in_pending' : null,
    carrySwap: { generation: 1, phase, ownedSpotAtoms: String(remaining), remainingOwnedAtoms: String(remaining), unattributedAtoms: '0',
      debitedOperations: [], receiptSignature: 'sig-in', receiptSlot: '5', landedAt: t, hedgeIncompleteSince: null,
      swapInDeadline: new Date(Date.UTC(2026, 11, 4) + 30 * 60_000).toISOString(), receiptMismatch: false, updatedAt: t },
    ...extra.agent,
  }, extra.deps);
  h.deps.swapPathEnabled = false;
  h.deps.session = null;
  h.f.s = phase === 'awaiting_swap_in' ? 0n : remaining;
  return h;
}

it('owner swaps: spot that lands before the swap receipt does not end the run valuation; spot the settled record does not explain does', async () => {
  // The swap landed (5 lots of spot) while the record still awaits its receipt: the agent's own spot, not foreign.
  const h = await ownerSetup('awaiting_swap_in', 0n);
  h.f.s = 5_000_000n;
  await h.tick();
  assert.notEqual((await h.cp()).valuationContaminated, true);
  // The receipt arrives: the record explains the spot, the agent hedges, and the run is valued.
  await h.store.updateAgent('a', { state: 'running', heldReason: null, carrySwap: { ...(await h.a()).carrySwap!, phase: 'hedging',
    ownedSpotAtoms: '5000000', remainingOwnedAtoms: '5000000' } });
  await h.tick(); await h.tick();
  assert.equal((await h.a()).carrySwap?.phase, 'hedged');
  assert.notEqual((await h.cp()).valuationContaminated, true); assert.ok((await h.cp()).valuation);
  // Spot above the settled record, with no swap open: foreign, latched for good (version 3).
  h.f.s += 1_000_000n;
  await h.tick();
  const cp = await h.cp();
  assert.equal(cp.valuationContaminated, true); assert.equal(cp.valuationLatchVersion, 3); assert.equal(cp.valuation ?? null, null);
});

it('owner swaps: a version 2 latch lifts only for an agent the operator listed, once the account holds exactly the agent\'s legs', async () => {
  // Not listed (the default): stays.
  const n = await ownerSetup('hedged', 5_000_000n);
  n.f.q = 5n; n.f.trigger = 150n;
  await n.store.commitCarry(await n.a(), {}, { ...await n.cp(), ownQ: '5', ownS: '5000000', observedQ: '5', observedS: '5000000',
    enteredAtMs: n.now() - 8 * 24 * HOUR, lastEvaluableAtMs: n.now(), valuationContaminated: true, valuationLatchVersion: 2 });
  await n.tick();
  assert.equal((await n.cp()).valuationContaminated, true);
  // Listed: lifts.
  const h = await ownerSetup('hedged', 5_000_000n, undefined, { deps: { valuationRelift: new Set(['a']) } });
  h.f.q = 5n; h.f.trigger = 150n;
  await h.store.commitCarry(await h.a(), {}, { ...await h.cp(), ownQ: '5', ownS: '5000000', observedQ: '5', observedS: '5000000',
    enteredAtMs: h.now() - 8 * 24 * HOUR, lastEvaluableAtMs: h.now(), valuationContaminated: true, valuationLatchVersion: 2 });
  await h.tick();
  assert.notEqual((await h.cp()).valuationContaminated, true); assert.ok((await h.cp()).valuation);
  assert.deepEqual([...valuationReliftFromEnv(' ag_0270b806-d6b5-4e09-9b0e-a7b533bb5969, junk,,ag_eedd0c7f-85b0-43c1-9e20-e2eb223437a3 ')],
    ['ag_0270b806-d6b5-4e09-9b0e-a7b533bb5969', 'ag_eedd0c7f-85b0-43c1-9e20-e2eb223437a3']);
  assert.equal(valuationReliftFromEnv(undefined).size, 0);
  // Listed, with foreign spot on top: stays.
  const g = await ownerSetup('hedged', 5_000_000n, undefined, { deps: { valuationRelift: new Set(['a']) } });
  g.f.q = 5n; g.f.trigger = 150n; g.f.s = 6_000_000n;
  await g.store.commitCarry(await g.a(), {}, { ...await g.cp(), ownQ: '5', ownS: '5000000', observedQ: '5', observedS: '5000000',
    enteredAtMs: g.now() - 8 * 24 * HOUR, lastEvaluableAtMs: g.now(), valuationContaminated: true, valuationLatchVersion: 2 });
  await g.tick();
  assert.equal((await g.cp()).valuationContaminated, true);
});

it('owner swaps: no valuation is published while a swap lands, a foreign short still latches then, and an open swap operation counts as landing', async () => {
  // Spot landing during awaiting_swap_in: not latched, and the account is not valued until the record explains it.
  const h = await ownerSetup('awaiting_swap_in', 0n);
  h.f.s = 5_000_000n;
  await h.tick();
  assert.notEqual((await h.cp()).valuationContaminated, true); assert.equal((await h.cp()).valuation ?? null, null);
  // A foreign short during the landing still latches.
  h.f.q = 3n;
  await h.tick();
  assert.equal((await h.cp()).valuationContaminated, true); assert.equal((await h.cp()).valuationLatchVersion, 3);
  // A record already hedged, with a second swap in still open (awaiting signatures): spot above it is landing, not foreign.
  const g = await ownerSetup('hedged', 5_000_000n);
  g.f.q = 5n; g.f.trigger = 150n; g.f.s = 6_000_000n;
  await g.store.commitCarry(await g.a(), {}, { ...await g.cp(), ownQ: '5', ownS: '5000000', observedQ: '5', observedS: '5000000',
    enteredAtMs: g.now() - 8 * 24 * HOUR, lastEvaluableAtMs: g.now() });
  await g.store.insertOperation({ operationId: 'op_swap', kind: 'swap_in', agentId: 'a', owner: 'owner', status: 'awaiting_signatures', requestHash: 'x',
    baseline: { traderExists: true, positionAuthority: 'key', quoteCollateralRaw: '0', latestTraderSignature: null, readAtSlot: '1' },
    transactions: [], expiresAt: new Date(0).toISOString(), createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString() });
  await g.tick();
  assert.notEqual((await g.cp()).valuationContaminated, true); assert.equal((await g.cp()).valuation ?? null, null);
});

it('owner swaps: a version 3 latch stays on a clean account; a version 2 latch stays when the run ever held for foreign exposure', async () => {
  const seedOwner = async (version: number) => {
    const h = await ownerSetup('hedged', 5_000_000n, undefined, { deps: { valuationRelift: new Set(['a']) } });
    h.f.q = 5n; h.f.trigger = 150n;
    await h.store.commitCarry(await h.a(), {}, { ...await h.cp(), ownQ: '5', ownS: '5000000', observedQ: '5', observedS: '5000000',
      enteredAtMs: h.now() - 8 * 24 * HOUR, lastEvaluableAtMs: h.now(), valuationContaminated: true, valuationLatchVersion: version });
    return h;
  };
  const k = await seedOwner(3);
  await k.tick();
  assert.equal((await k.cp()).valuationContaminated, true);
  const j = await seedOwner(2);
  await j.store.appendActivity({ agentId: 'a', t: new Date(j.now() - HOUR).toISOString(), kind: 'held',
    text: 'The account contains exposure or orders outside the verified strategy.', signature: null });
  await j.tick();
  assert.equal((await j.cp()).valuationContaminated, true);
});

it('owner swaps: hedges the verified spot with open_short and its stop, then moves to hedged; never swaps', async () => {
  const h = await ownerSetup('hedging', 5_000_000n);
  await h.tick();
  assert.deepEqual(h.calls.map(x => x.kind), ['open_short']);
  assert.equal((h.calls[0] as { lots: bigint }).lots, 5n);
  assert.equal(h.f.q, 5n);
  await h.tick();
  const a = await h.a();
  assert.equal(a.carrySwap?.phase, 'hedged');
  assert.equal(a.state, 'running');
  assert.ok(!h.calls.some(x => x.kind === 'swap'));
  assert.equal((await h.store.carryBeat('a'))?.generation, 1);
});

it('owner swaps: a partial fill is completed with increase_short behind the stop', async () => {
  const h = await ownerSetup('hedging', 5_000_000n);
  h.f.openFill = 2n;
  await h.tick();
  h.f.openFill = null;
  await h.tick();
  assert.deepEqual(h.calls.map(x => x.kind), ['open_short', 'increase_short']);
  assert.equal((h.calls[1] as { lots: bigint }).lots, 3n);
  await h.tick();
  assert.equal((await h.a()).carrySwap?.phase, 'hedged');
});

it('owner swaps: a fill above the entry plan still hedges in full (receipt-backed sizing)', async () => {
  // 1,000 USDC at 100 with a 20 % buffer plans 8 lots; the swap landed 9 lots of spot.
  const h = await ownerSetup('hedging', 9_000_000n);
  await h.tick();
  assert.equal((h.calls[0] as { lots: bigint }).lots, 9n);
});

it('owner swaps: an unverified fill shows the incomplete hedge after 2 minutes and keeps trying', async () => {
  const h = await ownerSetup('hedging', 5_000_000n);
  h.f.fillsAvailable = false;
  await h.tick();
  h.advance(3 * 60_000);
  await h.tick();
  const a = await h.a();
  assert.equal(a.carrySwap?.phase, 'hedging');
  assert.ok(a.carrySwap?.hedgeIncompleteSince);
  assert.equal(a.state, 'running');
});

it('owner swaps: the swap-in timeout stops the agent only when no swap operation is open', async () => {
  const h = await ownerSetup('awaiting_swap_in', 0n);
  await h.store.insertOperation({ operationId: 'op_swap', kind: 'swap_in', agentId: 'a', owner: 'owner', status: 'awaiting_signatures', requestHash: 'x',
    baseline: { traderExists: true, positionAuthority: 'key', quoteCollateralRaw: '0', latestTraderSignature: null, readAtSlot: '1' },
    transactions: [], expiresAt: new Date(0).toISOString(), createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString() });
  h.advance(31 * 60_000);
  await h.tick();
  assert.equal((await h.a()).state, 'held');
  await h.store.updateOperation('op_swap', 'awaiting_signatures', { status: 'expired', transactions: [], updatedAt: new Date(0).toISOString() });
  await h.tick();
  const a = await h.a();
  assert.equal(a.state, 'stopped');
  assert.equal(a.carrySwap?.phase, 'done');
  assert.equal(h.calls.length, 0);
});

it('owner swaps: Stop waits for the swap back with the short and its stop kept, then closes after the sale', async () => {
  const h = await ownerSetup('hedged', 5_000_000n);
  await h.seed(5n, 5_000_000n);
  await h.store.updateAgent('a', { state: 'stopping', heldReason: null }, 'running');
  await h.tick();
  let a = await h.a();
  assert.equal(a.carrySwap?.phase, 'awaiting_swap_out');
  assert.equal(a.heldReason, 'swap_out_pending');
  assert.equal(h.f.q, 5n);
  assert.ok(h.f.trigger > 0n);
  // The owner's sale landed and settled (the HTTP settle moves the phase to closing at exactly zero spot).
  h.f.s = 0n;
  await h.store.updateAgent('a', { carrySwap: { ...a.carrySwap!, phase: 'closing', remainingOwnedAtoms: '0' } });
  await h.tick();
  await h.tick();
  a = await h.a();
  assert.equal(h.f.q, 0n);
  assert.equal(a.state, 'stopped');
  assert.equal(a.carrySwap?.phase, 'done');
  assert.ok(h.calls.some(x => x.kind === 'reduce_short'));
  assert.ok(!h.calls.some(x => x.kind === 'swap'));
});

it('owner swaps: no trim while a swap back is open, a trim after its reconciliation', async () => {
  const h = await ownerSetup('awaiting_swap_out', 5_000_000n);
  await h.seed(5n, 5_000_000n);
  await h.store.insertOperation({ operationId: 'op_out', kind: 'swap_out', agentId: 'a', owner: 'owner', status: 'submitted', requestHash: 'x',
    baseline: { traderExists: true, positionAuthority: 'key', quoteCollateralRaw: '0', latestTraderSignature: null, readAtSlot: '1' },
    transactions: [], expiresAt: new Date(0).toISOString(), createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString() });
  h.f.s = 3_000_000n; // the owner's sale may be landing
  await h.tick();
  assert.ok(!h.calls.some(x => x.kind === 'reduce_short'));
  await h.store.updateOperation('op_out', 'submitted', { status: 'expired', transactions: [], updatedAt: new Date(0).toISOString() });
  await h.tick();
  assert.ok(h.calls.some(x => x.kind === 'reduce_short'));
  assert.equal(h.f.q, 3n);
});

it('owner swaps: negative funding holds exit_needs_owner with the hedge kept; fresh positive funding clears it', async () => {
  const h = await ownerSetup('hedged', 5_000_000n);
  await h.seed(5n, 5_000_000n);
  h.f.roi = '-0.01';
  await h.tick();
  let a = await h.a();
  assert.equal(a.state, 'held');
  assert.equal(a.heldReason, 'exit_needs_owner');
  assert.equal(h.f.q, 5n);
  assert.ok(!h.calls.some(x => x.kind === 'swap' || x.kind === 'reduce_short'));
  h.f.roi = '0.001';
  await h.tick();
  a = await h.a();
  assert.equal(a.state, 'running');
  assert.equal(a.heldReason, null);
});

it('owner swaps: a record of another generation is never acted on', async () => {
  const h = await ownerSetup('hedging', 5_000_000n);
  const a = await h.a();
  await h.store.updateAgent('a', { carrySwap: { ...a.carrySwap!, generation: 0 } });
  await h.tick();
  assert.equal(h.calls.length, 0);
});

it('owner swaps: a short below the spot while hedged holds hedge_lost and is never re-hedged (Fable audit M1)', async () => {
  const h = await ownerSetup('hedged', 5_000_000n);
  await h.seed(5n, 5_000_000n);
  h.f.q = 2n; // the stop fired in part, or Phoenix reduced the short
  await h.tick();
  const a = await h.a();
  assert.equal(a.state, 'held');
  assert.equal(a.heldReason, 'hedge_lost');
  assert.ok(!h.calls.some(x => x.kind === 'open_short' || x.kind === 'increase_short'));
});

it('owner swaps: spot added by the owner while hedging holds foreign_spot, and the alert still fires (Fable audit M3)', async () => {
  const h = await ownerSetup('hedging', 5_000_000n);
  h.f.s = 6_000_000n; // the owner added 1 lot of spot
  await h.tick();
  assert.equal((await h.a()).heldReason, 'foreign_spot');
  h.advance(3 * 60_000);
  await h.tick();
  assert.ok((await h.a()).carrySwap?.hedgeIncompleteSince);
  assert.equal(h.calls.length, 0);
});

it('owner swaps: the owned amount is not lowered while a swap operation is open (Fable audit L1)', async () => {
  const h = await ownerSetup('hedged', 5_000_000n);
  await h.seed(5n, 5_000_000n);
  await h.store.insertOperation({ operationId: 'op_open', kind: 'swap_out', agentId: 'a', owner: 'owner', status: 'submitted', requestHash: 'x',
    baseline: { traderExists: true, positionAuthority: 'key', quoteCollateralRaw: '0', latestTraderSignature: null, readAtSlot: '1' },
    transactions: [], expiresAt: new Date(0).toISOString(), createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString() });
  h.f.s = 3_000_000n;
  await h.tick();
  assert.equal((await h.a()).carrySwap?.remainingOwnedAtoms, '5000000');
});

it('owner swaps: a transient hold during the swap-in window gives back swap_in_pending (Fable re-check N1)', async () => {
  const h = await ownerSetup('awaiting_swap_in', 0n);
  await h.store.updateAgent('a', { heldReason: 'venue_unavailable' });
  await h.tick();
  const a = await h.a();
  assert.equal(a.state, 'held');
  assert.equal(a.heldReason, 'swap_in_pending');
});

it('owner swaps: foreign_spot resumes once the extra spot is gone, and the hedge goes on', async () => {
  const h = await ownerSetup('hedging', 5_000_000n);
  h.f.s = 6_000_000n;
  await h.tick();
  assert.equal((await h.a()).heldReason, 'foreign_spot');
  h.f.s = 5_000_000n;
  await h.tick();
  assert.equal((await h.a()).state, 'running');
  assert.ok(h.calls.some(x => x.kind === 'open_short'));
});

it('owner swaps: hedge_lost clears once the short covers the spot again', async () => {
  const h = await ownerSetup('hedged', 5_000_000n);
  await h.seed(5n, 5_000_000n);
  h.f.q = 2n;
  await h.tick();
  assert.equal((await h.a()).heldReason, 'hedge_lost');
  // An auto-sale brings the spot down to the remaining short.
  h.f.s = 2_000_000n;
  await h.tick();
  await h.tick();
  const a = await h.a();
  assert.equal(a.state, 'running');
  assert.equal(a.heldReason, null);
});
it('the agent\'s own short fill awaiting verification does not end the run valuation; a foreign short still does', async () => {
  const h = await setup(); h.f.fillsAvailable = false;
  await h.tick();
  assert.ok((await h.cp()).increase);
  await h.restart(); await h.tick();
  const cp = await h.cp();
  assert.ok(cp.increase); assert.equal(cp.ownQ, '0');
  assert.notEqual(cp.valuationContaminated, true); assert.ok(cp.valuation);
  h.f.q += 2n; await h.tick();
  assert.equal((await h.cp()).valuationContaminated, true);
});
it('reads Phoenix history rows in whole tokens, float renderings included ("-0.12" SOL = 12 lots at 2 decimals)', async t => {
  const replay = installReplay(() => Response.json({ hasMore: false, data: [
    { ...sampleFill, slot: 11, baseLotsBefore: '0', baseLotsAfter: '-0.12', baseLotsDelta: '-0.12000000000000001' }] }));
  t.after(() => replay.restore());
  const read = createCarryFillReader(phoenixClient());
  assert.deepEqual(await read({ owner: 'owner', market: 'SOL', signature: 'sig', side: 'sell', slot: 11n, baseLotsDecimals: 2 }), { lots: 12n, indexedPastSlot: false });
  await assert.rejects(read({ owner: 'owner', market: 'SOL', signature: 'sig', side: 'sell', slot: 11n, baseLotsDecimals: 1 }));
});
it('lifts a pre-fix valuation latch only when the account holds exactly the agent\'s verified short and spot', async () => {
  const h = await setup(); await h.seed(8n, 8000000n, { valuationContaminated: true });
  await h.tick();
  const cp = await h.cp();
  assert.notEqual(cp.valuationContaminated, true); assert.ok(cp.valuation);
  // A legacy latch with a foreign short on top stays.
  const g = await setup(); await g.seed(8n, 8000000n, { valuationContaminated: true }); g.f.q = 10n;
  await g.tick();
  assert.equal((await g.cp()).valuationContaminated, true); assert.equal((await g.cp()).valuation ?? null, null);
  // A version 2 latch on a run without owner swaps came from foreign activity: kept.
  const j = await setup(); await j.seed(8n, 8000000n, { valuationContaminated: true, valuationLatchVersion: 2 });
  await j.tick();
  assert.equal((await j.cp()).valuationContaminated, true);
  // A version 3 latch (set by this code) is never lifted, even on a clean account.
  const k = await setup(); await k.seed(8n, 8000000n, { valuationContaminated: true, valuationLatchVersion: 3 });
  await k.tick();
  assert.equal((await k.cp()).valuationContaminated, true);
});

// Smart Switch's Arbitrage leg (docs/specs/regime-switch-worker.md section 7): regimeLeg off keeps Neutral Carry unchanged.
const REGIME_LEG = { agent: { strategyId: 'regime' as const }, deps: { regimeLeg: true } };

it('Smart Switch leg: a regime row needs leg mode', async () => {
  await assert.rejects(setup('1000000000', 0n, { strategyId: 'regime' }), /confirmed deploy baseline required/);
});

it('Smart Switch leg: the swap-in timeout ends the leg in USDC instead of stopping the agent', async () => {
  const h = await ownerSetup('awaiting_swap_in', 0n, 'held', REGIME_LEG);
  h.advance(31 * 60_000);
  await h.tick();
  const a = await h.a();
  assert.equal(a.state, 'running');
  assert.equal(a.heldReason, null);
  assert.equal(a.carrySwap?.phase, 'done');
  assert.equal(h.calls.length, 0);
  assert.ok((await h.store.listActivity('a', null, 100)).items.some(x => x.kind === 'regime_switch' && /not signed in time/.test(x.text)));
});

it('Smart Switch leg: a switch exit runs the Stop path (swap back) and ends the leg in USDC; the agent keeps running', async () => {
  const h = await ownerSetup('hedged', 5_000_000n, 'running', REGIME_LEG);
  await h.seed(5n, 5_000_000n);
  await h.store.updateAgent('a', { state: 'stopping', heldReason: null, pausedFrom: { state: 'running', reason: null } }, 'running');
  await h.tick();
  let a = await h.a();
  assert.equal(a.carrySwap?.phase, 'awaiting_swap_out');
  h.f.s = 0n;
  await h.store.updateAgent('a', { carrySwap: { ...a.carrySwap!, phase: 'closing', remainingOwnedAtoms: '0' } });
  await h.tick();
  await h.tick();
  a = await h.a();
  assert.equal(h.f.q, 0n);
  assert.equal(a.state, 'running');
  assert.equal(a.pausedFrom ?? null, null);
  assert.equal(a.carrySwap?.phase, 'done');
  assert.equal(a.stoppedAt, null);
  assert.ok((await h.store.listActivity('a', null, 100)).items.some(x => x.kind === 'regime_switch' && x.text === 'Arbitrage closed. Waiting in USDC.'));
});

it('Smart Switch leg: an owner Stop (no switch marker) still ends stopped', async () => {
  const h = await ownerSetup('hedged', 5_000_000n, 'running', REGIME_LEG);
  await h.seed(5n, 5_000_000n);
  await h.store.updateAgent('a', { state: 'stopping', heldReason: null }, 'running');
  await h.tick();
  let a = await h.a();
  h.f.s = 0n;
  await h.store.updateAgent('a', { carrySwap: { ...a.carrySwap!, phase: 'closing', remainingOwnedAtoms: '0' } });
  await h.tick();
  await h.tick();
  a = await h.a();
  assert.equal(a.state, 'stopped');
});

it('Smart Switch leg: Pause in the swap-in window, then the deadline: Resume returns to running in USDC', async () => {
  const h = await ownerSetup('awaiting_swap_in', 0n, 'held', REGIME_LEG);
  await requestPause(h.store, 'a');
  h.advance(31 * 60_000);
  await h.tick();
  let a = await h.a();
  assert.equal(a.state, 'paused');
  assert.equal(a.carrySwap?.phase, 'done');
  await requestResume(h.store, 'a');
  a = await h.a();
  assert.equal(a.state, 'running');
  assert.equal(a.heldReason, null);
});
