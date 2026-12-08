// Owner-signed swaps in the owner-operation service (docs/specs/owner-swaps.md v0.5 sections 3.1 to 3.5), offline:
// fake RPC, fake account reads, a stub swap builder (Phoenix and the section 3.4 checks are the builder's), memory
// stores.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, it } from 'node:test';
import { address, AccountRole, getAddressDecoder, getBase58Decoder, type Instruction } from '@solana/kit';
import type { AccountReader, AccountSnapshot, ChainAccount } from '../src/venue/phoenix/owner-ops/account.ts';
import type { DeployRpc, LandedTransaction, SignatureEntry } from '../src/chain/deploy/rpc.ts';
import { createOwnerOperations, type DeployServiceDeps } from '../src/chain/deploy/service.ts';
import { SwapRefusal, type BuiltSwap } from '../src/chain/deploy/swap-ops.ts';
import type { PreparedOperation } from '../src/chain/deploy/types.ts';
import { AppError } from '../src/http/envelope.ts';
import { createMemoryExecutionStore } from '../src/store/execution.ts';
import { createMemoryStore } from '../src/store/memory.ts';
import { createMemoryOwnerOps } from '../src/store/owner-ops.ts';
import { SwapInFlightError, type AgentRecord, type CarrySwapState } from '../src/store/types.ts';
import { compileV0Message } from '../src/chain/transactions.ts';
import { initialSwapState } from '../src/strategies/neutral-carry/swap-phase.ts';
import { requestPause, requestStop, HedgeInProgressError } from '../src/workers/control.ts';

const addr = () => String(getAddressDecoder().decode(randomBytes(32)));
const sig = () => getBase58Decoder().decode(randomBytes(64));
const blockhash = () => getBase58Decoder().decode(randomBytes(32));
const PROGRAM = addr();
const SOL_INDEX = '4294901760';
const T0 = Date.parse('2026-12-06T10:00:00.000Z');

const stubIx = (owner: string, tag: number): Instruction =>
  ({ programAddress: address(PROGRAM), accounts: [{ address: address(owner), role: AccountRole.WRITABLE_SIGNER }], data: new Uint8Array([tag]) });

function world() {
  const store = createMemoryStore();
  const ownerOps = createMemoryOwnerOps(store, createMemoryExecutionStore());
  const owner = addr();
  const agentKey = addr();
  const custody = addr();
  const w = {
    store, owner, agentKey, custody, now: T0 + 60_000, confirmedHeight: 100n, finalized: { slot: 1000n, height: 90n },
    chain: { slot: 500n, traderAddress: addr(), exists: true, authority: owner, positionAuthority: agentKey, capabilityFlags: 1 << 4, swapsDisabled: false,
      quoteMicro: 20_000_000n, nonZeroPositions: 0, nonZeroSpot: 0, spotAtoms: {}, conditionalOrders: 0, lastUpdateSlot: 400n, lockedGrant: null } as ChainAccount,
    snap: { slot: 500n, orders: 0, triggers: 0, splines: 0, lockedRemaining: 0n, withdrawableMicro: 0n, cooldownEndsSlot: null } as AccountSnapshot,
    txs: new Map<string, LandedTransaction>(), sigs: [] as SignatureEntry[], beat: { generation: 1, atMs: T0 + 55_000 } as { generation: number; atMs: number } | null,
    entryOk: true, fits: true, ready: true, refuse: false, lvOffset: 150n, bhValid: { confirmed: true, finalized: true }, builtCount: 0,
    lastBuilt: null as BuiltSwap | null,
  };
  const rpc: DeployRpc = {
    async latestBlockhash() { return { blockhash: blockhash(), lastValidBlockHeight: 150n }; },
    async blockHeight() { return w.confirmedHeight; },
    async finalized() { return w.finalized; },
    async simulate() { return { ok: true, unitsConsumed: 60_000, logs: [] }; },
    async transaction(s) { return w.txs.get(s) ?? null; },
    async signatures(_a, o) { const start = o.before ? w.sigs.findIndex((e) => e.signature === o.before) + 1 : 0; return w.sigs.slice(start, start + o.limit); },
    async lamports() { return 1_000_000_000n; },
    async tokenAccountBalance() { return 0n; },
    async blockhashValid(_b, commitment) { return { valid: w.bhValid[commitment], contextSlot: commitment === 'finalized' ? 900n : 500n }; },
  };
  const account: AccountReader = {
    async chain() { return w.chain; },
    async snapshot() { return w.snap; },
    async boundary() { return { signature: 'boundary-sig', slot: 450n }; },
  };
  const deps: DeployServiceDeps = {
    ownerOps, store, rpc, account, provisioner: null, flags: () => ({ neutralCarry: true, grid: true, regime: false, killSwitch: false }), ownerActionsEnabled: true,
    async revalidate() { return { ok: false }; }, async gridFacts() { return { tickSize: 1, baseLotsDecimals: 2 }; },
    async requireSession() {}, async endSession() {}, now: () => w.now, log: () => {}, verify: async () => {},
    instructions: { async start() { return []; }, async withdraw() { return []; }, async revoke(o) { return [stubIx(o, 3)]; } },
    swaps: {
      builder: {
        ready: () => w.ready,
        async build({ owner: o, direction, amountInAtoms }) {
          if (w.refuse) throw new SwapRefusal('floor');
          w.builtCount++;
          const bh = blockhash();
          const lv = w.confirmedHeight + w.lvOffset;
          const minOut = direction === 'buy' ? 98_000_000n : 15_500_000n;
          const built: BuiltSwap = {
            messageBytes: compileV0Message(o, [stubIx(o, 7 + w.builtCount)], { blockhash: bh, lastValidBlockHeight: lv }).messageBytes,
            lookupTables: {}, blockhash: bh, lastValidBlockHeight: lv, amountInAtoms, minOutAtoms: minOut, expectedOutAtoms: null,
            fairOutAtoms: direction === 'buy' ? 100_000_000n : 16_000_000n, upperBoundAtoms: direction === 'buy' ? 103_000_000n : 16_480_000n,
            programs: [PROGRAM], receiptAccount: w.custody, receiptKind: 'token',
          };
          w.lastBuilt = built;
          return built;
        },
      },
      readiness: { killSwitch: () => false, async entryEligible() { return w.entryOk; }, async hedgeFits() { return w.fits; }, async workerBeat() { return w.beat; } },
    },
  };
  const ops = createOwnerOperations(deps);
  return { ...w, deps, ops, w };
}

type W = ReturnType<typeof world>;

async function carryAgent(x: W, state: AgentRecord['state'] = 'held', swap?: Partial<CarrySwapState>): Promise<string> {
  const t = new Date(T0).toISOString();
  const carrySwap = { ...initialSwapState(1, T0), ...swap };
  await x.store.insertAgent({ agentId: 'ag1', owner: x.owner, portfolioIndex: 0, subaccountIndex: 0, agentKey: x.agentKey, state,
    heldReason: state === 'held' ? 'swap_in_pending' : null, strategyId: 'neutral-carry', market: 'SOL', preset: 'standard', params: { bufferBps: 2000 },
    depositedMicro: 20_000_000n, createdAt: t, startedAt: t, stoppedAt: null, updatedAt: t, generation: 1, controlRevision: 0, carrySwap });
  return 'ag1';
}

function landedOf(p: PreparedOperation, opts: { failed?: boolean; delta?: bigint | null; slot?: bigint } = {}): LandedTransaction {
  return {
    messageBytes: new Uint8Array(Buffer.from(p.expected.messageBase64, 'base64')), slot: opts.slot ?? 700n, failed: opts.failed ?? false,
    ownerTokenDelta: () => null, tokenAccountDelta: () => (opts.delta === undefined ? 99_000_000n : opts.delta), lamportDelta: () => null, blockTimeMs: T0 + 70_000,
  };
}

async function rejects(p: Promise<unknown>, code: string) {
  await assert.rejects(p, (e: unknown) => { assert.ok(e instanceof AppError, String(e)); assert.equal(e.code, code); return true; });
}

describe('owner swaps: prepare', () => {
  it('prepares swap_in from the phase, with the frozen amount, and returns the same bytes while still valid', async () => {
    const x = world();
    const id = await carryAgent(x);
    const p = await x.ops.prepareSwap(x.owner, id);
    assert.equal(p.kind, 'swap_in');
    assert.equal(p.expected.swap?.amountInAtoms, '16000000'); // 20 USDC x (1 - 20 % buffer)
    assert.deepEqual(p.expected.signers, [x.owner]);
    assert.match(p.transactions[0]!.summary.join(' '), /Until the short fills, the SOL is unhedged/);
    const again = await x.ops.prepareSwap(x.owner, id);
    assert.equal(again.operationId, p.operationId);
    assert.equal(x.w.builtCount, 1);
  });

  it('refuses before releasing bytes: worker, deadline, entry, market, cooldown, spot, hedge, delegation', async () => {
    const cases: [string, (x: W) => void][] = [
      ['worker_not_ready', (x) => { x.w.beat = null; }],
      ['worker_not_ready', (x) => { x.w.beat = { generation: 1, atMs: x.w.now - 31_000 }; }],
      ['worker_not_ready', (x) => { x.w.beat = { generation: 0, atMs: x.w.now }; }],
      ['swap_in_expired', (x) => { x.w.now = T0 + 30 * 60_000; }],
      ['entry_not_eligible', (x) => { x.w.entryOk = false; }],
      ['market_not_ready', (x) => { x.w.ready = false; }],
      ['swap_cooldown', (x) => { x.w.snap = { ...x.w.snap, cooldownEndsSlot: 900n }; }],
      ['main_account_not_empty', (x) => { x.w.chain = { ...x.w.chain, spotAtoms: { [SOL_INDEX]: 5n } }; }],
      ['cap_reached', (x) => { x.w.fits = false; }],
      ['account_delegated', (x) => { x.w.chain = { ...x.w.chain, positionAuthority: x.owner }; }],
      ['main_account_not_empty', (x) => { x.w.chain = { ...x.w.chain, nonZeroPositions: 1 }; }],
      ['main_account_not_empty', (x) => { x.w.chain = { ...x.w.chain, conditionalOrders: 1 }; }],
      ['main_account_not_empty', (x) => { x.w.snap = { ...x.w.snap, orders: 1 }; }],
      ['swap_unusable', (x) => { x.w.refuse = true; }],
      ['swap_unusable', (x) => { x.w.lvOffset = 301n; }],
      ['swap_unusable', (x) => { x.w.lvOffset = -1n; }],
      ['swap_unusable', (x) => { x.w.bhValid = { confirmed: false, finalized: false }; }],
    ];
    for (const [code, arrange] of cases) {
      const x = world();
      const id = await carryAgent(x);
      arrange(x);
      await rejects(x.ops.prepareSwap(x.owner, id), code);
      assert.equal(x.store.listOperations().length, 0, code);
    }
  });

  it('refuses a swap in while the agent is held for another reason (Fable audit M2)', async () => {
    const x = world();
    const id = await carryAgent(x);
    await x.store.updateAgent(id, { heldReason: 'delegate_missing' });
    await rejects(x.ops.prepareSwap(x.owner, id), 'validation_failed');
  });

  it('refuses a swap outside its phase and state', async () => {
    const x = world();
    const id = await carryAgent(x, 'running', { phase: 'hedged' });
    await rejects(x.ops.prepareSwap(x.owner, id), 'validation_failed');
  });

  it('a Pause or Stop committed first wins over the publication (guard under the row lock)', async () => {
    const x = world();
    const id = await carryAgent(x);
    // The owner pauses before prepare reaches publication: the state no longer matches the guard.
    const orig = x.deps.swaps!.builder.build;
    x.deps.swaps!.builder.build = async (input) => { const b = await orig(input); await x.store.updateAgent(id, { state: 'paused' }, 'held'); return b; };
    await rejects(x.ops.prepareSwap(x.owner, id), 'operation_pending');
    assert.equal(x.store.listOperations().length, 0);
  });
});

describe('owner swaps: control lock and revoke', () => {
  it('Stop and Pause are refused while a swap is open; revoke still works with a warning', async () => {
    const x = world();
    const id = await carryAgent(x);
    await x.ops.prepareSwap(x.owner, id);
    await assert.rejects(requestStop(x.store, id), SwapInFlightError);
    await assert.rejects(requestPause(x.store, id), SwapInFlightError);
    const rv = await x.ops.prepareRevoke(x.owner, id);
    assert.match(rv.transactions[0]!.summary.join(' '), /may still land/);
  });

  it('Pause is refused while the hedge is being placed', async () => {
    const x = world();
    const id = await carryAgent(x, 'running', { phase: 'hedging' });
    await assert.rejects(requestPause(x.store, id), HedgeInProgressError);
  });
});

describe('owner swaps: settle', () => {
  it('a landed swap_in with an exact custody delta starts hedging (running, phase hedging)', async () => {
    const x = world();
    const id = await carryAgent(x);
    const p = await x.ops.prepareSwap(x.owner, id);
    const s = sig();
    x.w.txs.set(s, landedOf(p));
    x.w.chain = { ...x.w.chain, spotAtoms: { [SOL_INDEX]: 99_000_000n } };
    const r = await x.ops.confirm(x.owner, 'swap', id, p.operationId, [{ id: 'swap_in-1', signature: s }]);
    assert.equal(r.operation.status, 'confirmed');
    const a = await x.store.getAgent(id);
    assert.equal(a?.state, 'running');
    assert.equal(a?.heldReason, null);
    assert.equal(a?.carrySwap?.phase, 'hedging');
    assert.equal(a?.carrySwap?.ownedSpotAtoms, '99000000');
    assert.equal(a?.carrySwap?.receiptMismatch, false);
    assert.equal(a?.carrySwap?.landedAt, new Date(T0 + 70_000).toISOString());
  });

  it('an ambiguous receipt credits min out only and is flagged', async () => {
    const x = world();
    const id = await carryAgent(x);
    const p = await x.ops.prepareSwap(x.owner, id);
    const s = sig();
    x.w.txs.set(s, landedOf(p, { delta: null }));
    x.w.chain = { ...x.w.chain, spotAtoms: { [SOL_INDEX]: 99_500_000n } };
    await x.ops.confirm(x.owner, 'swap', id, p.operationId, [{ id: 'swap_in-1', signature: s }]);
    const a = await x.store.getAgent(id);
    assert.equal(a?.carrySwap?.ownedSpotAtoms, '98000000');
    assert.equal(a?.carrySwap?.unattributedAtoms, '1500000');
    assert.equal(a?.carrySwap?.receiptMismatch, true);
  });

  it('a swap that failed on chain leaves the phase for a new prepare', async () => {
    const x = world();
    const id = await carryAgent(x);
    const p = await x.ops.prepareSwap(x.owner, id);
    const s = sig();
    x.w.txs.set(s, landedOf(p, { failed: true }));
    const r = await x.ops.confirm(x.owner, 'swap', id, p.operationId, [{ id: 'swap_in-1', signature: s }]);
    assert.equal(r.operation.status, 'failed');
    assert.equal((await x.store.getAgent(id))?.carrySwap?.phase, 'awaiting_swap_in');
    assert.notEqual((await x.ops.prepareSwap(x.owner, id)).operationId, p.operationId);
  });

  it('a swap landing after a revoke settles without restarting the agent, and says it landed late', async () => {
    const x = world();
    const id = await carryAgent(x);
    const p = await x.ops.prepareSwap(x.owner, id);
    const rv = await x.ops.prepareRevoke(x.owner, id);
    const rs = sig();
    x.w.txs.set(rs, { ...landedOf(rv), tokenAccountDelta: () => null });
    x.w.chain = { ...x.w.chain, positionAuthority: x.owner };
    await x.ops.confirm(x.owner, 'revoke', id, rv.operationId, [{ id: 'revoke-1', signature: rs }]);
    let a = await x.store.getAgent(id);
    assert.equal(a?.state, 'stopped');
    assert.equal(a?.carrySwap?.phase, 'done');
    const s = sig();
    x.w.txs.set(s, landedOf(p));
    x.w.chain = { ...x.w.chain, spotAtoms: { [SOL_INDEX]: 99_000_000n } };
    const r = await x.ops.confirm(x.owner, 'swap', id, p.operationId, [{ id: 'swap_in-1', signature: s }]);
    assert.equal(r.operation.status, 'confirmed');
    a = await x.store.getAgent(id);
    assert.equal(a?.state, 'stopped');
    assert.equal(a?.carrySwap?.phase, 'done');
    const texts = (await x.store.listActivity(id, null, 20)).items.map((i) => i.text).join(' | ');
    assert.match(texts, /landed after the agent stopped/);
    assert.doesNotMatch(texts, /now opens the short/);
  });

  it('the confirm route kind must match: a swap never settles as another action', async () => {
    const x = world();
    const id = await carryAgent(x);
    const p = await x.ops.prepareSwap(x.owner, id);
    await rejects(x.ops.confirm(x.owner, 'revoke', id, p.operationId, [{ id: 'swap_in-1', signature: sig() }]), 'validation_failed');
  });

  it('discovery before expiry settles a swap without a hint; expiry needs the cannot-land proof', async () => {
    const x = world();
    const id = await carryAgent(x);
    const p = await x.ops.prepareSwap(x.owner, id);
    const s = sig();
    x.w.txs.set(s, landedOf(p));
    x.w.sigs = [{ signature: s, slot: 700n, failed: false }, { signature: 'boundary-sig', slot: 450n, failed: false }];
    x.w.chain = { ...x.w.chain, spotAtoms: { [SOL_INDEX]: 99_000_000n } };
    await x.ops.reconcileOnce();
    assert.equal((await x.store.getAgent(id))?.carrySwap?.phase, 'hedging');

    const y = world();
    const id2 = await carryAgent(y);
    const p2 = await y.ops.prepareSwap(y.owner, id2);
    // Past its height but the plane RPC still says valid at finalized: not expired.
    y.w.finalized = { slot: 2000n, height: 1000n };
    y.w.sigs = [{ signature: 'boundary-sig', slot: 450n, failed: false }];
    await y.ops.reconcileOnce();
    assert.equal((await y.store.getOperation(p2.operationId))?.status, 'awaiting_signatures');
    // Proven unable to land: the scan reaches the boundary (after one recheck) and expires it.
    y.w.bhValid = { confirmed: false, finalized: false };
    // The recheck targets a finalized slot 150 ahead (plane/integration): the chain advances between passes.
    for (let i = 0; i < 3; i++) {
      await y.ops.reconcileOnce();
      y.w.finalized = { slot: y.w.finalized.slot + 200n, height: y.w.finalized.height + 200n };
    }
    assert.equal((await y.store.getOperation(p2.operationId))?.status, 'expired');
    assert.equal((await y.store.getAgent(id2))?.carrySwap?.phase, 'awaiting_swap_in');
  });
});

describe('owner swaps: swap out', () => {
  const out = { phase: 'awaiting_swap_out' as const, ownedSpotAtoms: '99000000', remainingOwnedAtoms: '99000000' };

  it('sells at most the remaining owned atoms and closes only at exactly zero spot', async () => {
    const x = world();
    const id = await carryAgent(x, 'stopping', out);
    x.w.chain = { ...x.w.chain, spotAtoms: { [SOL_INDEX]: 100_000_000n } };
    const p = await x.ops.prepareSwap(x.owner, id);
    assert.equal(p.kind, 'swap_out');
    assert.equal(p.expected.swap?.amountInAtoms, '99000000'); // the 1,000,000 above the owned amount is never sold
    const s = sig();
    x.w.txs.set(s, landedOf(p, { delta: -99_000_000n }));
    x.w.chain = { ...x.w.chain, spotAtoms: { [SOL_INDEX]: 1_000_000n } };
    await x.ops.confirm(x.owner, 'swap', id, p.operationId, [{ id: 'swap_out-1', signature: s }]);
    let a = await x.store.getAgent(id);
    assert.equal(a?.carrySwap?.phase, 'awaiting_swap_out');
    assert.equal(a?.carrySwap?.remainingOwnedAtoms, '0');
    assert.equal(a?.heldReason, 'spot_residual');

    const y = world();
    const id2 = await carryAgent(y, 'stopping', out);
    y.w.chain = { ...y.w.chain, spotAtoms: { [SOL_INDEX]: 99_000_000n } };
    const p2 = await y.ops.prepareSwap(y.owner, id2);
    const s2 = sig();
    y.w.txs.set(s2, landedOf(p2, { delta: -99_000_000n }));
    y.w.chain = { ...y.w.chain, spotAtoms: {} };
    await y.ops.confirm(y.owner, 'swap', id2, p2.operationId, [{ id: 'swap_out-1', signature: s2 }]);
    a = await y.store.getAgent(id2);
    assert.equal(a?.carrySwap?.phase, 'closing');
    assert.equal(a?.heldReason, null);
  });

  it('refuses when only foreign spot is left, and when there is none', async () => {
    const x = world();
    const id = await carryAgent(x, 'stopping', { ...out, remainingOwnedAtoms: '0' });
    x.w.chain = { ...x.w.chain, spotAtoms: { [SOL_INDEX]: 5_000n } };
    await rejects(x.ops.prepareSwap(x.owner, id), 'validation_failed');
    x.w.chain = { ...x.w.chain, spotAtoms: {} };
    await rejects(x.ops.prepareSwap(x.owner, id), 'validation_failed');
  });
});

describe('owner swaps: Smart Switch Arbitrage leg (docs/specs/regime-switch-worker.md section 7)', () => {
  it('prepares the swap in for a regime row in its carry leg, sized from the account when it holds less than the deposit', async () => {
    const x = world();
    const t = new Date(T0).toISOString();
    await x.store.insertAgent({ agentId: 'ag1', owner: x.owner, portfolioIndex: 0, subaccountIndex: 0, agentKey: x.agentKey, state: 'held',
      heldReason: 'swap_in_pending', strategyId: 'regime', market: 'SOL', preset: 'standard', params: { bufferBps: 2000 },
      depositedMicro: 20_000_000n, createdAt: t, startedAt: t, stoppedAt: null, updatedAt: t, generation: 1, controlRevision: 0, carrySwap: initialSwapState(1, T0) });
    x.w.chain = { ...x.w.chain, quoteMicro: 15_000_000n };
    const p = await x.ops.prepareSwap(x.owner, 'ag1');
    assert.equal(p.kind, 'swap_in');
    assert.equal(p.expected.swap?.amountInAtoms, '12000000'); // 15 USDC in the account x (1 - 20 % buffer)
  });

  it('refuses a regime row with no swap record', async () => {
    const x = world();
    const t = new Date(T0).toISOString();
    await x.store.insertAgent({ agentId: 'ag1', owner: x.owner, portfolioIndex: 0, subaccountIndex: 0, agentKey: x.agentKey, state: 'running',
      heldReason: null, strategyId: 'regime', market: 'SOL', preset: 'standard', params: { bufferBps: 2000 },
      depositedMicro: 20_000_000n, createdAt: t, startedAt: t, stoppedAt: null, updatedAt: t, generation: 1, controlRevision: 0, carrySwap: null });
    await assert.rejects(x.ops.prepareSwap(x.owner, 'ag1'), (e: unknown) => e instanceof AppError && e.code === 'validation_failed');
  });
});
