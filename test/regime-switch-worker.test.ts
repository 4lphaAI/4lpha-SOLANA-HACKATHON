// Smart Switch worker, deploy draft and validation (docs/specs/regime-switch-worker.md). Offline only.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Market } from '../src/domain/markets.ts';
import type { MarketSnapshot } from '../src/services/market-data.ts';
import type { AgentRecord, AgentState } from '../src/store/types.ts';
import { memoryRegimeState } from '../src/store/regime-state.ts';
import type { GridPhase } from '../src/strategies/grid/engine.ts';
import { BUCKET_MS, HOUR_MS, REGIME_RULES } from '../src/strategies/regime/config.ts';
import type { RegimeDecision } from '../src/strategies/regime/decide.ts';
import { legGrid, legHalfWidthBps } from '../src/strategies/regime/leg-grid.ts';
import { DecisionSourceUnavailable, forcedSource, resolveProposal, rulesSource, sourceFromEnv, type SourceContext } from '../src/strategies/regime/source.ts';
import { decodeRegimeState, initialRegimeState, regimeStatusView, type RegimeLegRecord } from '../src/strategies/regime/state.ts';
import { validateRegime } from '../src/strategies/regime/validate.ts';
import { assertPricesUsable } from '../src/strategies/validate.ts';
import type { CandleBar, FundingPoint, VenueMarket } from '../src/venue/phoenix/types.ts';
import { createRegimeAgent, markUsable, type LegHandle, type MarketInputs, type RegimeDeps } from '../src/workers/regime.ts';

const E = Date.UTC(2026, 11, 2, 12);
const NOW = E + 2 * HOUR_MS + 3 * 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const N = REGIME_RULES.windowBuckets;

function candle(t: number, p: number): CandleBar {
  return { t: iso(t), o: String(p), c: String(p), h: String(p + 1), l: String(p - 1), v: null };
}
/** 241 closed 4h buckets ending at the last 4h close before `nowMs` (flat price = range, rising = trend), then the settled hours after it. */
function candles(kind: 'range' | 'trend', nowMs = NOW): CandleBar[] {
  const end = Math.floor(nowMs / BUCKET_MS) * BUCKET_MS;
  let p = 100;
  const out: CandleBar[] = [];
  for (let i = 0; i < N + 1; i++) {
    if (kind === 'trend') p += 1;
    for (let h = 0; h < 4; h++) out.push(candle(end - (N + 1 - i) * BUCKET_MS + h * HOUR_MS, p));
  }
  for (let t = end; t + HOUR_MS <= nowMs; t += HOUR_MS) out.push(candle(t, p));
  return out;
}
function funding(apr: number): FundingPoint[] {
  return Array.from({ length: 192 }, (_, i) => ({ t: Math.floor(NOW / HOUR_MS) * 3600 - i * 3600, rate1h: String(apr / 8760) }));
}
function venueMarket(over: Partial<VenueMarket> = {}): VenueMarket {
  return { symbol: 'SOL', status: 'active', baseLotsDecimals: 2, tickSize: 100, takerFeeBps: 3.5, makerFeeBps: 0.5, maxLeverage: 25,
    leverageTiers: [{ maxSizeBaseLots: 1e12, maxLeverage: 25 }], openInterestCapLots: 10n ** 12n, openInterestLots: 0n, isolatedOnly: false,
    maintenanceBps: 5000, ...over };
}

describe('Smart Switch leg grid', () => {
  it('clamps the half-width to 3 to 25 % of the mark', () => {
    assert.equal(legHalfWidthBps(0, 100), 300);
    assert.equal(legHalfWidthBps(1, 100), 1200);
    assert.equal(legHalfWidthBps(10, 100), 2500);
    assert.equal(legHalfWidthBps(Number.NaN, 100), null);
  });

  it('cuts the levels to one lot per order and rebuilds exactly as a free-range Grid draft', () => {
    const at = (amountMicro: bigint) => legGrid({ market: 'SOL', tickSize: 100, baseLotsDecimals: 2, gridAtr: 2, markPrice: '100', amountMicro });
    const twenty = at(20_000_000n);
    assert.ok(twenty.ok);
    assert.equal(twenty.leg.levelsPerSide, 10);
    assert.equal(twenty.leg.plan.gridCount, 20);
    assert.equal(twenty.leg.plan.lotsPerLevel, 1n);
    assert.equal(twenty.leg.draft.strategyId, 'grid');
    assert.equal(twenty.leg.draft.preset, null);
    assert.deepEqual(twenty.leg.draft.params, { leverage: 1 });
    const ten = at(10_000_000n);
    assert.ok(ten.ok);
    assert.equal(ten.leg.plan.gridCount, 10);
    assert.deepEqual(at(9_999_999n), { ok: false, reason: 'equity_below_minimum' });
  });
});

const decision = (over: Partial<Extract<RegimeDecision, { kind: 'decision' }>> = {}): RegimeDecision => ({
  kind: 'decision', regime: 'range', adx: 10, atr: 2, bucketEndMs: E, target: 'grid', steps: ['confirm_flat', 'start_grid'], gridAtr: 2,
  gridCentre: 100, gridStartDeferred: false, decisionBoundaryMs: E + 2 * HOUR_MS, protectiveExit: null, lastProcessedBucketEndMs: E, ...over,
});
const ctx = (over: Partial<SourceContext> = {}): SourceContext => ({
  mode: 'flat', decision: decision(), carryOk: false, carryHeld: false, carryExitDue: false, gridStartOk: true, paused: false, killSwitch: false, ...over,
});

describe('Smart Switch decision source', () => {
  it('rules pass the decision through; a no-decision holds', async () => {
    const c = ctx();
    assert.deepEqual(resolveProposal('rules', c, await rulesSource.propose(c)), { target: 'grid', steps: ['confirm_flat', 'start_grid'], reason: 'rules' });
    const held = ctx({ decision: { kind: 'no_decision', reason: 'foreign_positions', steps: [], protectiveExit: null, lastProcessedBucketEndMs: E } });
    assert.equal(resolveProposal('rules', held, await rulesSource.propose(held)).target, null);
  });

  it('a forced target still meets every guard and the code checks', async () => {
    const forced = forcedSource('grid');
    const reset = ctx({ decision: { kind: 'no_decision', reason: 'reset', steps: [], protectiveExit: null, lastProcessedBucketEndMs: E } });
    assert.deepEqual(resolveProposal('forced', reset, await forced.propose(reset)).steps, ['confirm_flat', 'start_grid']);
    const foreign = ctx({ decision: { kind: 'no_decision', reason: 'foreign_positions', steps: [], protectiveExit: null, lastProcessedBucketEndMs: E } });
    assert.equal(resolveProposal('forced', foreign, await forced.propose(foreign)).target, null);
    assert.equal(resolveProposal('forced', ctx({ gridStartOk: false }), { target: 'grid', reason: 'x' }).target, null);
    assert.equal(resolveProposal('forced', ctx(), { target: 'carry', reason: 'x' }).target, null); // funding below entry
    const paused = resolveProposal('forced', ctx({ paused: true }), { target: 'grid', reason: 'x' });
    assert.equal(paused.target, 'flat');
    assert.ok(!paused.steps.includes('start_grid'));
    assert.deepEqual(resolveProposal('forced', ctx({ mode: 'grid' }), { target: 'flat', reason: 'x' }).steps,
      ['cancel_grid_orders', 'close_grid_position', 'remove_grid_stops', 'confirm_flat']);
  });

  it('chooses rules by default, refuses llm until a provider exists, and prefers the test-mode target', () => {
    assert.equal(sourceFromEnv(undefined, null).id, 'rules');
    assert.equal(sourceFromEnv('rules', null).id, 'rules');
    assert.equal(sourceFromEnv('llm', 'flat').id, 'forced');
    assert.throws(() => sourceFromEnv('llm', null), DecisionSourceUnavailable);
    assert.throws(() => sourceFromEnv('other', null), DecisionSourceUnavailable);
  });
});

describe('Smart Switch state and view', () => {
  it('decodes strictly and builds the agent view', () => {
    const s = initialRegimeState('ag_1', iso(NOW), true);
    assert.deepEqual(decodeRegimeState(JSON.stringify(s), 'ag_1'), s);
    assert.throws(() => decodeRegimeState(JSON.stringify(s), 'ag_2'));
    assert.throws(() => decodeRegimeState(JSON.stringify({ ...s, mode: 'grid' }), 'ag_1')); // grid needs a leg
    const v = regimeStatusView({ ...s, lastDecision: { at: iso(NOW), regime: 'range', adx: 12.5, atr: 2, fundingApr7d: 0.075, target: 'grid', reason: 'r', source: 'forced' } });
    assert.equal(v.mode, 'flat');
    assert.equal(v.fundingApr7d, '0.0750');
    assert.equal(v.testMode, true);
    assert.equal(v.carry, 'active');
    assert.equal(v.swapNeeded, null);
    assert.equal(regimeStatusView(s, { state: 'held', heldReason: 'swap_in_pending', carrySwap: swapRecord('awaiting_swap_in') }).swapNeeded, 'swap_in');
    assert.equal(regimeStatusView(s, { state: 'stopping', heldReason: null, carrySwap: swapRecord('awaiting_swap_out') }).swapNeeded, 'swap_out');
    assert.equal(v.grid, null);
  });
});

function snapshot(mark = '100'): MarketSnapshot {
  return { venueMarket: venueMarket(), collateral: undefined,
    stats: { symbol: 'SOL', markPrice: mark, oraclePrice: mark, fundingRate1h: '0.00001', fundingApr: '0.08', dayVolumeUsd: '1', openInterestBase: '1', asOf: iso(NOW - 1000) } };
}

describe('Smart Switch validation', () => {
  const vctx = (over: Partial<Parameters<typeof validateRegime>[1]> = {}) => ({
    nowMs: NOW, snapshot: async () => snapshot(), phoenixFunding: async () => funding(0.01), candles: async () => candles('range'),
    platformUsedMicro: async () => 0n, assertPricesUsable, maxAmountMicro: 20_000_000n, ...over,
  });
  const body = (over: Record<string, unknown> = {}) => ({ strategyId: 'regime', market: 'SOL', preset: 'standard', amountMicro: '20000000', ...over });

  it('returns the normalized draft, the regime now, the leg grid preview and no swap permission', async () => {
    const r = await validateRegime(body(), vctx());
    assert.ok(r.ok);
    assert.deepEqual(r.normalized, { strategyId: 'regime', market: 'SOL', preset: 'standard', params: { bufferBps: 2000 }, amountMicro: '20000000' });
    assert.equal(r.estimate.now.regime, 'range');
    assert.equal(r.estimate.now.mode, 'grid');
    assert.equal(r.estimate.grid?.gridCount, 20);
    assert.ok(r.permissions.some((p) => p.kind === 'deny' && /Swap your collateral/.test(p.text)));
    assert.ok(!r.permissions.some((p) => p.kind === 'allow' && /swap/i.test(p.text)));
    assert.ok(r.warnings.some((w) => /Arbitrage mode is not available/.test(w))); // no collateral in this snapshot
  });

  it('applies the limits, the server ceiling and the market\'s safety levels; low funding is not a refusal', async () => {
    const low = await validateRegime(body({ amountMicro: '9000000' }), vctx());
    assert.ok(!low.ok && low.errors[0]?.rule === 'min');
    const high = await validateRegime(body({ amountMicro: '25000000' }), vctx());
    assert.ok(!high.ok && high.errors[0]?.rule === 'max' && high.errors[0].nearestValid === '20000000');
    const hype = await validateRegime(body({ market: 'HYPE' as Market }), vctx());
    assert.ok(!hype.ok && hype.errors[0]?.field === 'preset' && hype.errors[0].nearestValid === 'standard-hype');
    const extra = await validateRegime(body({ range: {} }), vctx());
    assert.ok(!extra.ok && extra.errors[0]?.rule === 'unknown');
    const trend = await validateRegime(body(), vctx({ candles: async () => candles('trend'), phoenixFunding: async () => funding(-0.05) }));
    assert.ok(trend.ok);
    assert.equal(trend.estimate.now.mode, 'flat');
  });
});

// ---- Worker core ------------------------------------------------------------------------------------------------

interface FakeLeg extends LegHandle { asked: string[]; ph: GridPhase; done: boolean }

function swapRecord(phase: NonNullable<AgentRecord['carrySwap']>['phase'], landedAt: string | null = null): NonNullable<AgentRecord['carrySwap']> {
  return { generation: 1, phase, ownedSpotAtoms: '0', remainingOwnedAtoms: '0', unattributedAtoms: '0', debitedOperations: [], receiptSignature: null,
    receiptSlot: null, landedAt, hedgeIncompleteSince: null, swapInDeadline: iso(NOW + 30 * 60_000), receiptMismatch: false, updatedAt: iso(NOW) };
}

function world(opts: { kind?: 'range' | 'trend'; apr?: number; state?: AgentState; forced?: 'grid' | 'carry' | 'flat' } = {}) {
  let now = NOW;
  const row: { current: AgentRecord } = { current: {
    agentId: 'ag_1', owner: 'owner', portfolioIndex: 0, subaccountIndex: 0, agentKey: 'key', state: opts.state ?? 'running', heldReason: null,
    strategyId: 'regime', market: 'SOL', preset: 'standard', params: { bufferBps: 2000 }, depositedMicro: 20_000_000n,
    createdAt: iso(NOW), startedAt: iso(NOW), stoppedAt: null, updatedAt: iso(NOW), generation: 1, controlRevision: 0 } };
  const legs: FakeLeg[] = [];
  const activity: string[] = [];
  const stops: bigint[] = [];
  let candleKind = opts.kind ?? 'range';
  const store = memoryRegimeState();
  const inputs = async (): Promise<MarketInputs> => ({ candles: candles(candleKind, now), funding: funding(opts.apr ?? 0.01), liveApr: opts.apr ?? 0.01,
    markPrice: '100', oraclePrice: '100', asOfMs: now - 1000, venueMarket: venueMarket() });
  const deps: RegimeDeps = {
    agentId: 'ag_1', market: 'SOL', depositedMicro: 20_000_000n, source: opts.forced ? forcedSource(opts.forced) : rulesSource, store,
    now: () => now, log: () => undefined, killSwitch: () => false,
    readRow: async () => row.current, setDurable: () => undefined, inputs,
    account: async () => ({ observedSlot: 1000n, exposure: false, equityMicro: 20_000_000n }),
    usage: async () => 0n,
    openLeg: async (_rec: RegimeLegRecord) => {
      const leg: FakeLeg = { asked: [], ph: 'running', done: false,
        phase: () => leg.ph, stopReason: () => null, request: () => 'none', ask: (q) => { leg.asked.push(q); if (q === 'stop') leg.ph = 'stopping'; if (q === 'pause') leg.ph = 'paused'; if (q === 'resume') leg.ph = 'running'; },
        finished: () => leg.done, halted: () => false, observedSlot: () => 1234n, tick: async () => undefined, settle: async () => undefined, close: async () => undefined };
      legs.push(leg);
      return leg;
    },
    hasLedger: async () => false,
    finishStop: async (floor) => { stops.push(floor); row.current = { ...row.current, state: 'stopped' }; return true; },
    activity: async (text) => { activity.push(text); },
    // Stage 2 fakes: the row changes the Neutral Carry worker and the swap settle would make.
    enterCarry: async (r) => {
      if (r.state !== row.current.state) return false;
      row.current = { ...row.current, state: 'held', heldReason: 'swap_in_pending', carrySwap: swapRecord('awaiting_swap_in') };
      carryCalls.push('enter');
      return true;
    },
    exitCarry: async (r) => {
      if (r.state !== row.current.state) return false;
      row.current = { ...row.current, state: 'stopping', heldReason: null, pausedFrom: { state: 'running', reason: null } };
      carryCalls.push('exit');
      return true;
    },
    openCarry: async () => { carryCalls.push('open'); return { tick: async () => { carryTick(); }, close: async () => { carryCalls.push('close'); } }; },
  };
  const carryCalls: string[] = [];
  let carryTick = () => undefined as void;
  const agent = createRegimeAgent(deps, initialRegimeState('ag_1', iso(NOW), opts.forced !== undefined));
  return { agent, row, legs, activity, stops, store, carryCalls, onCarryTick: (f: () => void) => { carryTick = f; },
    advance: (ms: number) => { now += ms; }, setKind: (k: 'range' | 'trend') => { candleKind = k; } };
}

describe('Smart Switch worker core', () => {
  it('waits one evaluation (reset), then starts a grid leg in a range', async () => {
    const w = world();
    await w.agent.tick();
    assert.equal(w.agent.state().mode, 'flat');
    assert.equal(w.agent.state().lastProcessedBucketEndMs, E);
    w.advance(61_000);
    await w.agent.tick();
    const s = w.agent.state();
    assert.equal(s.mode, 'grid');
    assert.equal(s.legPhase, 'running');
    assert.equal(s.leg?.no, 1);
    assert.equal(w.legs.length, 1);
    assert.ok(w.activity.some((a) => a.startsWith('Grid started')));
    assert.equal((await w.store.load())?.mode, 'grid');
  });

  it('a trend without funding ends the grid leg and waits in USDC', async () => {
    const w = world();
    await w.agent.tick();
    w.advance(61_000);
    await w.agent.tick();
    w.setKind('trend');
    w.advance(4 * HOUR_MS); // the next 4h close
    await w.agent.tick();
    assert.equal(w.agent.state().legPhase, 'exiting');
    assert.deepEqual(w.legs[0]!.asked, ['stop']);
    w.legs[0]!.done = true;
    w.advance(15_000);
    await w.agent.tick();
    assert.equal(w.agent.state().mode, 'flat');
    assert.equal(w.agent.state().leg, null);
    assert.ok(w.activity.some((a) => a.startsWith('Grid closed')));
  });

  it('Pause pauses the leg; Stop runs the leg\'s stop, then the finalized check, then exits', async () => {
    const w = world();
    await w.agent.tick();
    w.advance(61_000);
    await w.agent.tick();
    w.row.current = { ...w.row.current, state: 'paused' };
    await w.agent.tick();
    assert.deepEqual(w.legs[0]!.asked, ['pause']);
    w.row.current = { ...w.row.current, state: 'stopping' };
    await w.agent.tick();
    assert.deepEqual(w.legs[0]!.asked, ['pause', 'stop']);
    w.legs[0]!.done = true;
    assert.equal(await w.agent.tick(), 'exit');
    assert.deepEqual(w.stops, [1234n]);
    assert.ok(w.activity.includes('Grid closed for Stop.'));
  });

  it('Stop while waiting in USDC runs the finalized check at once', async () => {
    const w = world({ state: 'stopping' });
    assert.equal(await w.agent.tick(), 'exit');
    assert.deepEqual(w.stops, [0n]);
    assert.equal(w.legs.length, 0);
  });

  it('Pause in USDC never starts a leg', async () => {
    const w = world({ state: 'paused' });
    await w.agent.tick();
    w.advance(61_000);
    await w.agent.tick();
    assert.equal(w.agent.state().mode, 'flat');
    assert.equal(w.legs.length, 0);
  });

  it('stage 2: a trend with funding offers the Arbitrage leg; the owner signs; the swap lands; Arbitrage runs', async () => {
    const w = world({ kind: 'trend', apr: 0.3 });
    await w.agent.tick();
    w.advance(61_000);
    await w.agent.tick();
    assert.equal(w.agent.state().mode, 'carry');
    assert.equal(w.row.current.state, 'held');
    assert.equal(w.row.current.heldReason, 'swap_in_pending');
    assert.ok(w.activity.some((a) => /Sign the swap to start Arbitrage/.test(a)));
    // The owner signs: the swap settle moves the row to running with the swap landed; the carry worker hedges.
    w.onCarryTick(() => { if (w.row.current.carrySwap?.phase === 'awaiting_swap_in') w.row.current = { ...w.row.current, state: 'running', heldReason: null, carrySwap: swapRecord('hedged', iso(NOW + 120_000)) }; });
    w.advance(15_000);
    await w.agent.tick();
    assert.deepEqual(w.carryCalls.slice(0, 2), ['enter', 'open']);
    assert.equal(w.agent.state().carryLeg?.enteredAtMs, NOW + 120_000);
    assert.ok(w.activity.includes('Swap landed. Arbitrage started.'));
    assert.equal(w.legs.length, 0);
  });

  it('stage 2: an unsigned offer ends the leg; the next offer waits for the next 4h close', async () => {
    const w = world({ kind: 'trend', apr: 0.3 });
    await w.agent.tick();
    w.advance(61_000);
    await w.agent.tick();
    // The carry worker's deadline: the leg ends in USDC (leg mode).
    w.onCarryTick(() => { w.row.current = { ...w.row.current, state: 'running', heldReason: null, carrySwap: swapRecord('done') }; });
    w.advance(31 * 60_000);
    await w.agent.tick();
    assert.equal(w.agent.state().mode, 'flat');
    assert.ok(w.carryCalls.includes('close'));
    w.advance(61_000);
    await w.agent.tick();
    assert.equal(w.agent.state().mode, 'flat'); // same 4h close: no second offer
    assert.match(w.agent.state().lastDecision?.reason ?? '', /Next offer after the next 4h close/);
  });

  it('stage 2: a funding exit starts the swap back with the switch marker; the leg ends in USDC', async () => {
    const w = world({ kind: 'trend', apr: 0.3 });
    await w.agent.tick();
    w.advance(61_000);
    await w.agent.tick();
    w.onCarryTick(() => { if (w.row.current.carrySwap?.phase === 'awaiting_swap_in') w.row.current = { ...w.row.current, state: 'running', heldReason: null, carrySwap: swapRecord('hedged', iso(NOW)) }; });
    w.advance(15_000);
    await w.agent.tick();
    // Neutral Carry holds exit_needs_owner on a funding exit: Smart Switch starts the swap back by itself.
    w.onCarryTick(() => { if (w.row.current.state === 'running') w.row.current = { ...w.row.current, state: 'held', heldReason: 'exit_needs_owner' }; });
    w.advance(15_000);
    await w.agent.tick();
    assert.equal(w.row.current.state, 'stopping');
    assert.equal(w.row.current.pausedFrom?.state, 'running');
    assert.equal(w.agent.state().carryLeg?.exitFor, 'switch');
    // The owner signs the swap back; the carry worker closes the short and ends the leg (leg mode).
    w.onCarryTick(() => { w.row.current = { ...w.row.current, state: 'running', heldReason: null, pausedFrom: null, carrySwap: swapRecord('done', iso(NOW)) }; });
    w.advance(15_000);
    await w.agent.tick();
    assert.equal(w.agent.state().mode, 'flat');
    assert.equal(w.agent.state().lastSwitch?.from, 'carry');
    assert.equal(w.stops.length, 0);
  });

  it('stage 2: an owner Stop during the Arbitrage leg ends stopped (the carry worker writes it) and the worker exits', async () => {
    const w = world({ kind: 'trend', apr: 0.3 });
    await w.agent.tick();
    w.advance(61_000);
    await w.agent.tick();
    w.onCarryTick(() => { w.row.current = { ...w.row.current, state: 'stopped', heldReason: null, carrySwap: swapRecord('done') }; });
    w.advance(15_000);
    assert.equal(await w.agent.tick(), 'exit');
    assert.equal(w.legs.length, 0);
  });

  it('test mode starts a grid at the first evaluation, under the guards', async () => {
    const w = world({ forced: 'grid', kind: 'trend' });
    await w.agent.tick();
    assert.equal(w.agent.state().mode, 'grid');
    assert.equal(w.agent.state().testMode, true);
    assert.equal(w.agent.state().lastDecision?.source, 'forced');
  });

  it('exits without acting when the agent is stopped on the plane', async () => {
    const w = world({ state: 'stopped' });
    assert.equal(await w.agent.tick(), 'exit');
    assert.equal(w.legs.length, 0);
  });

  it('uses only a fresh mark near the oracle', () => {
    assert.ok(markUsable({ markPrice: '100', oraclePrice: '101', asOfMs: NOW - 1000 }, NOW));
    assert.ok(!markUsable({ markPrice: '100', oraclePrice: '103', asOfMs: NOW - 1000 }, NOW));
    assert.ok(!markUsable({ markPrice: '100', oraclePrice: '100', asOfMs: NOW - 120_000 }, NOW));
  });
});

describe('Smart Switch worker wiring', () => {
  it('parses its arguments (test mode is CLI only) and names each leg ledger', async () => {
    const { regimeArgs, legLedgerKey } = await import('../scripts/lib/regime-worker.ts');
    assert.deepEqual(regimeArgs(['--agent=ag_1']), { agentId: 'ag_1', envFile: null, live: false, hosted: false, interval: 15_000, forced: null });
    assert.equal(regimeArgs(['--agent=ag_1', '--force-target=grid']).forced, 'grid');
    assert.throws(() => regimeArgs(['--agent=ag_1', '--force-target=long']));
    assert.throws(() => regimeArgs(['--agent=../x']));
    assert.equal(legLedgerKey('ag_1', 3), 'agent-ag_1-leg3');
    assert.throws(() => legLedgerKey('ag_1', 0));
  });

  it('resolves only a confirmed Smart Switch deploy with swaps off and the registered wallet', async () => {
    const { resolveRegimeAgent } = await import('../scripts/lib/regime-worker.ts');
    const agent = { agentId: 'ag_1', owner: 'owner', portfolioIndex: 0, subaccountIndex: 0, agentKey: 'key', state: 'running', heldReason: null,
      strategyId: 'regime', market: 'SOL', preset: 'standard', params: { bufferBps: 2000 }, depositedMicro: 20_000_000n, createdAt: iso(NOW),
      startedAt: iso(NOW), stoppedAt: null, updatedAt: iso(NOW), generation: 1, controlRevision: 0,
      draft: { strategyId: 'regime', market: 'SOL', preset: 'standard', params: { bufferBps: 2000 }, amountMicro: '20000000' } } as AgentRecord;
    const op = (swapsEnabled: boolean) => ({ operationId: 'op', kind: 'deploy', agentId: 'ag_1', owner: 'owner', status: 'confirmed', baseline: { quoteCollateralRaw: '25000000' },
      intent: { agentKey: 'key', positionAuthorityTarget: 'key', swapsEnabled, generation: 1 }, transactions: [{ landed: true, slot: '5' }] });
    const src = (a: AgentRecord | null, swaps = false) => ({ getAgent: async () => a, findDeploy: async () => op(swaps) as never,
      getAgentWallet: async () => ({ owner: 'owner', address: 'key', walletId: 'w1' }) as never });
    const r = await resolveRegimeAgent(src(agent), 'ag_1');
    assert.equal(r.walletId, 'w1');
    assert.equal(r.deployOperationId, 'op');
    assert.equal(r.outsideMicro, 5_000_000n);
    await assert.rejects(resolveRegimeAgent(src(agent, true), 'ag_1'), /swaps off/);
    await assert.rejects(resolveRegimeAgent(src({ ...agent, strategyId: 'grid' }), 'ag_1'), /Unknown Smart Switch agent/);
    await assert.rejects(resolveRegimeAgent(src({ ...agent, depositedMicro: 1n }), 'ag_1'), /stored draft/);
  });
});

describe('Smart Switch owner Stop during a switch exit', () => {
  const regimeRow = (over: Partial<AgentRecord> = {}): AgentRecord => ({ agentId: 'ag_s', owner: 'owner', portfolioIndex: 0, subaccountIndex: 0, agentKey: 'key',
    state: 'running', heldReason: null, strategyId: 'regime', market: 'SOL', preset: 'standard', params: { bufferBps: 2000 }, depositedMicro: 20_000_000n,
    createdAt: iso(NOW), startedAt: iso(NOW), stoppedAt: null, updatedAt: iso(NOW), generation: 1, controlRevision: 0, ...over });

  it('clears the switch marker, so the leg ends stopped', async () => {
    const { createMemoryStore } = await import('../src/store/memory.ts');
    const { requestStop, isRegimeSwitchExit } = await import('../src/workers/control.ts');
    const store = createMemoryStore();
    await store.insertAgent(regimeRow({ state: 'stopping', pausedFrom: { state: 'running', reason: null } }));
    assert.equal(isRegimeSwitchExit((await store.getAgent('ag_s'))!), true);
    await requestStop(store, 'ag_s');
    const a = (await store.getAgent('ag_s'))!;
    assert.equal(a.state, 'stopping');
    assert.equal(a.pausedFrom ?? null, null);
    assert.equal(isRegimeSwitchExit(a), false);
  });

  it('a Stop from Pause clears the Pause record, which would read as a switch marker', async () => {
    const { createMemoryStore } = await import('../src/store/memory.ts');
    const { requestPause, requestStop, isRegimeSwitchExit } = await import('../src/workers/control.ts');
    const store = createMemoryStore();
    await store.insertAgent(regimeRow());
    await requestPause(store, 'ag_s');
    await requestStop(store, 'ag_s');
    const a = (await store.getAgent('ag_s'))!;
    assert.equal(a.state, 'stopping');
    assert.equal(isRegimeSwitchExit(a), false);
  });
});

describe('Smart Switch test mode and the minimum carry hold', () => {
  it('rules and llm keep the 7-day hold; the operator test mode may leave carry early', () => {
    const inCarry = ctx({ mode: 'carry', decision: decision({ target: 'carry', steps: [] }) });
    assert.equal(resolveProposal('llm', inCarry, { target: 'flat', reason: 'x' }).target, null);
    assert.deepEqual(resolveProposal('forced', inCarry, { target: 'flat', reason: 'test mode' }).steps, ['exit_carry', 'confirm_flat']);
  });
});
