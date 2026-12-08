// A Solflare-changed owner-signed swap (Arbitrage): submit checks it against the plane-built swap
// (packages/phoenix-manual/solflare-swap.ts), binds it and relays it once; the reconciler then settles the swap only from
// that bound message. Offline: fake RPC and account reads, a stub swap builder, memory stores, a real owner keypair.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, it } from 'node:test';
import {
  address, AccountRole, generateKeyPair, getAddressDecoder, getAddressFromPublicKey, getBase58Decoder, getCompiledTransactionMessageDecoder,
  getCompiledTransactionMessageEncoder, getTransactionEncoder, signBytes, type Instruction,
} from '@solana/kit';
import type { AccountReader, AccountSnapshot, ChainAccount } from '../src/venue/phoenix/owner-ops/account.ts';
import type { DeployRpc, LandedTransaction, SignatureEntry } from '../src/chain/deploy/rpc.ts';
import { createOwnerOperations, type DeployServiceDeps } from '../src/chain/deploy/service.ts';
import type { BuiltSwap } from '../src/chain/deploy/swap-ops.ts';
import { AppError } from '../src/http/envelope.ts';
import { createMemoryExecutionStore } from '../src/store/execution.ts';
import { createMemoryStore } from '../src/store/memory.ts';
import { createMemoryOwnerOps } from '../src/store/owner-ops.ts';
import { compileV0Message, messageHashHex } from '../src/chain/transactions.ts';
import { initialSwapState } from '../src/strategies/neutral-carry/swap-phase.ts';

const addr = () => String(getAddressDecoder().decode(randomBytes(32)));
const sig58 = () => getBase58Decoder().decode(randomBytes(64));
const blockhash = () => getBase58Decoder().decode(randomBytes(32));
const PROGRAM = addr();
const COMPUTE_BUDGET = 'ComputeBudget111111111111111111111111111111';
const LIGHTHOUSE = 'L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95';
const SOL_INDEX = '4294901760';
const T0 = Date.parse('2026-12-06T10:00:00.000Z');
const hex = (h: string) => Uint8Array.from(h.match(/../g)!.map((b) => parseInt(b, 16)));
const u64 = (v: bigint) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, v, true); return b; };

function budget(limit: number): Instruction[] {
  const l = new Uint8Array(5); l[0] = 2; new DataView(l.buffer).setUint32(1, limit, true);
  return [{ programAddress: address(COMPUTE_BUDGET), data: l }, { programAddress: address(COMPUTE_BUDGET), data: Uint8Array.from([3, ...u64(100_000n)]) }];
}

async function world(opts: { assertions?: boolean } = {}) {
  const keys = await generateKeyPair();
  const owner = String(await getAddressFromPublicKey(keys.publicKey));
  const store = createMemoryStore();
  const ownerOps = createMemoryOwnerOps(store, createMemoryExecutionStore());
  const custody = addr();
  const w = {
    now: T0 + 60_000, confirmedHeight: 100n, finalized: { slot: 1000n, height: 90n }, txs: new Map<string, LandedTransaction>(), sigs: [] as SignatureEntry[],
    broadcasts: [] as string[],
    chain: { slot: 500n, traderAddress: addr(), exists: true, authority: owner, positionAuthority: addr(), capabilityFlags: 1 << 4, swapsDisabled: false,
      quoteMicro: 20_000_000n, nonZeroPositions: 0, nonZeroSpot: 0, spotAtoms: {}, conditionalOrders: 0, lastUpdateSlot: 400n, lockedGrant: null } as ChainAccount,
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
    async blockhashValid() { return { valid: true, contextSlot: 500n }; },
  };
  const account: AccountReader = {
    async chain() { return w.chain; },
    async snapshot() { return { slot: 500n, orders: 0, triggers: 0, splines: 0, lockedRemaining: 0n, withdrawableMicro: 0n, cooldownEndsSlot: null } as AccountSnapshot; },
    async boundary() { return { signature: 'boundary-sig', slot: 450n }; },
  };
  const deps: DeployServiceDeps = {
    ownerOps, store, rpc, account, provisioner: null, flags: () => ({ neutralCarry: true, grid: true, regime: false, killSwitch: false }), ownerActionsEnabled: true,
    async revalidate() { return { ok: false }; }, async gridFacts() { return { tickSize: 1, baseLotsDecimals: 2 }; },
    async requireSession() {}, async endSession() {}, now: () => w.now, log: () => {}, verify: async () => {},
    instructions: { async start() { return []; }, async withdraw() { return []; }, async revoke() { return []; } },
    async broadcast(wire) { w.broadcasts.push(wire); }, ownerWalletAssertions: opts.assertions ?? true,
    swaps: {
      builder: {
        ready: () => true,
        async build({ owner: o, direction, amountInAtoms }) {
          const bh = blockhash();
          const lv = w.confirmedHeight + 150n;
          const swapIx: Instruction = { programAddress: address(PROGRAM), accounts: [{ address: address(o), role: AccountRole.WRITABLE_SIGNER }], data: new Uint8Array([7]) };
          return {
            messageBytes: compileV0Message(o, [...budget(1_200_000), swapIx], { blockhash: bh, lastValidBlockHeight: lv }).messageBytes,
            lookupTables: {}, blockhash: bh, lastValidBlockHeight: lv, amountInAtoms, minOutAtoms: direction === 'buy' ? 98_000_000n : 15_500_000n, expectedOutAtoms: null,
            fairOutAtoms: direction === 'buy' ? 100_000_000n : 16_000_000n, upperBoundAtoms: direction === 'buy' ? 103_000_000n : 16_480_000n,
            programs: [COMPUTE_BUDGET, PROGRAM], receiptAccount: custody, receiptKind: 'token',
          } satisfies BuiltSwap;
        },
      },
      readiness: { killSwitch: () => false, async entryEligible() { return true; }, async hedgeFits() { return true; }, async workerBeat() { return { generation: 1, atMs: T0 + 55_000 }; } },
    },
  };
  const ops = createOwnerOperations(deps);
  const t = new Date(T0).toISOString();
  await store.insertAgent({ agentId: 'ag1', owner, portfolioIndex: 0, subaccountIndex: 0, agentKey: String(w.chain.positionAuthority), state: 'held',
    heldReason: 'swap_in_pending', strategyId: 'neutral-carry', market: 'SOL', preset: 'standard', params: { bufferBps: 2000 },
    depositedMicro: 20_000_000n, createdAt: t, startedAt: t, stoppedAt: null, updatedAt: t, generation: 1, controlRevision: 0, carrySwap: initialSwapState(1, T0) });
  return { w, ops, store, ownerOps, owner, keys };
}
type World = Awaited<ReturnType<typeof world>>;

/** Solflare's change: Lighthouse appended to the read-only keys, a SOL floor on the owner, +20,000 units. Optionally an extra instruction. */
function lighthouseVariant(messageBase64: string, extra = false): Uint8Array {
  const m = getCompiledTransactionMessageDecoder().decode(Buffer.from(messageBase64, 'base64')) as unknown as { staticAccounts: string[]; header: { numReadonlyNonSignerAccounts: number }; instructions: { programAddressIndex: number; accountIndices?: number[]; data?: Uint8Array }[] };
  const lh = m.staticAccounts.length;
  const instructions = m.instructions.map((ix) => ({ ...ix }));
  const limit = new DataView(instructions[0]!.data!.buffer, instructions[0]!.data!.byteOffset, 5).getUint32(1, true);
  const cu = new Uint8Array(5); cu[0] = 2; new DataView(cu.buffer).setUint32(1, limit + 20_000, true);
  instructions[0] = { ...instructions[0]!, data: cu };
  const guard = { programAddressIndex: lh, accountIndices: [0], data: Uint8Array.from([...hex('06050300'), ...u64(1_000_000n), ...hex('0403000001000000000000000000')]) };
  const more = extra ? [{ programAddressIndex: lh, accountIndices: [0], data: new Uint8Array([1, 2, 3]) }] : [];
  return new Uint8Array(getCompiledTransactionMessageEncoder().encode({ ...m, staticAccounts: [...m.staticAccounts, address(LIGHTHOUSE)],
    header: { ...m.header, numReadonlyNonSignerAccounts: m.header.numReadonlyNonSignerAccounts + 1 }, instructions: [...instructions, guard, ...more] } as never));
}

async function signedWire(x: World, messageBytes: Uint8Array) {
  const signature = await signBytes(x.keys.privateKey, messageBytes);
  return {
    wire: Buffer.from(getTransactionEncoder().encode({ messageBytes: messageBytes as never, signatures: { [x.owner]: signature } as never })).toString('base64'),
    signature: getBase58Decoder().decode(signature),
  };
}

async function rejects(p: Promise<unknown>, code: string) {
  await assert.rejects(p, (e: unknown) => { assert.ok(e instanceof AppError, String(e)); assert.equal(e.code, code); return true; });
}

describe('owner swaps: a Solflare-changed swap', () => {
  it('is checked, bound and relayed once, and the swap settles only from the bound message', async () => {
    const x = await world();
    const p = await x.ops.prepareSwap(x.owner, 'ag1');
    const variant = lighthouseVariant(p.expected.messageBase64);
    const { wire, signature } = await signedWire(x, variant);
    const r = await x.ops.submit(x.owner, p.operationId, wire);
    assert.equal(r.signature, signature);
    assert.deepEqual(x.w.broadcasts, [wire]);
    const op = await x.ownerOps.getOperation(p.operationId);
    assert.equal(op?.transactions[0]?.depositBinding?.hash, messageHashHex(variant));
    // A repeat of the same bound version is idempotent: no second relay.
    await x.ops.submit(x.owner, p.operationId, wire);
    assert.equal(x.w.broadcasts.length, 1);
    // The original never landed; the bound variant did, with its receipt: the agent hedges.
    x.w.txs.set(signature, { messageBytes: variant, slot: 700n, failed: false, ownerTokenDelta: () => null, tokenAccountDelta: () => 99_000_000n,
      lamportDelta: () => null, blockTimeMs: T0 + 70_000 });
    x.w.sigs = [{ signature, slot: 700n, failed: false }, { signature: 'boundary-sig', slot: 450n, failed: false }];
    x.w.chain = { ...x.w.chain, spotAtoms: { [SOL_INDEX]: 99_000_000n } };
    await x.ops.reconcileOnce();
    assert.equal((await x.ownerOps.getOperation(p.operationId))?.status, 'confirmed');
    const agent = await x.store.getAgent('ag1');
    assert.equal(agent?.state, 'running');
    assert.equal(agent?.carrySwap?.phase, 'hedging');
  });

  it('a landed message other than the bound one never settles the swap', async () => {
    const x = await world();
    const p = await x.ops.prepareSwap(x.owner, 'ag1');
    const variant = lighthouseVariant(p.expected.messageBase64);
    const { wire } = await signedWire(x, variant);
    await x.ops.submit(x.owner, p.operationId, wire);
    const other = sig58();
    x.w.txs.set(other, { messageBytes: variant, slot: 700n, failed: false, ownerTokenDelta: () => null, tokenAccountDelta: () => 99_000_000n,
      lamportDelta: () => null, blockTimeMs: T0 + 70_000 });
    x.w.sigs = [{ signature: other, slot: 700n, failed: false }, { signature: 'boundary-sig', slot: 450n, failed: false }];
    await x.ops.reconcileOnce();
    // Bound and sent, still open: the other signature is not the one the owner's bound message carries.
    assert.equal((await x.ownerOps.getOperation(p.operationId))?.status, 'submitted');
    assert.equal((await x.store.getAgent('ag1'))?.carrySwap?.phase, 'awaiting_swap_in');
  });

  it('refuses any other change, and every change when the server does not accept wallet changes; nothing is relayed', async () => {
    const x = await world();
    const p = await x.ops.prepareSwap(x.owner, 'ag1');
    const bad = await signedWire(x, lighthouseVariant(p.expected.messageBase64, true));
    await rejects(x.ops.submit(x.owner, p.operationId, bad.wire), 'validation_failed');
    const y = await world({ assertions: false });
    const q = await y.ops.prepareSwap(y.owner, 'ag1');
    const good = await signedWire(y, lighthouseVariant(q.expected.messageBase64));
    await rejects(y.ops.submit(y.owner, q.operationId, good.wire), 'validation_failed');
    assert.deepEqual([x.w.broadcasts.length, y.w.broadcasts.length], [0, 0]);
  });

  it('relays the exact reviewed swap unchanged too', async () => {
    const x = await world();
    const p = await x.ops.prepareSwap(x.owner, 'ag1');
    const exact = await signedWire(x, new Uint8Array(Buffer.from(p.expected.messageBase64, 'base64')));
    const r = await x.ops.submit(x.owner, p.operationId, exact.wire);
    assert.equal(r.signature, exact.signature);
    assert.equal(x.w.broadcasts.length, 1);
  });
});
