// Owner operations service (docs/specs/deploy-builder.md v0.7), offline: fake RPC, fake account reads, fake agent
// wallet, memory stores. The SDK builders and the semantic check are replaced by seams here; verify.ts has its own
// tests against the live G2 and G7 records.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, it } from 'node:test';
import { address, getAddressDecoder, getAddressFromPublicKey, getBase58Decoder, getCompiledTransactionMessageDecoder, getTransactionEncoder,
  generateKeyPair, signBytes, type Instruction, AccountRole } from '@solana/kit';
import type { AccountReader, AccountSnapshot, ChainAccount } from '../src/venue/phoenix/owner-ops/account.ts';
import type { DeployRpc, LandedTransaction, SignatureEntry } from '../src/chain/deploy/rpc.ts';
import { canonicalJson, createOwnerOperations, identityHash, parseDeployDraft, type DeployServiceDeps, type Revalidated } from '../src/chain/deploy/service.ts';
import type { PreparedOperation } from '../src/chain/deploy/types.ts';
import { AppError } from '../src/http/envelope.ts';
import { createMemoryExecutionStore } from '../src/store/execution.ts';
import { createMemoryStore } from '../src/store/memory.ts';
import type { AgentRecord } from '../src/store/types.ts';
import { createMemoryOwnerOps } from '../src/store/owner-ops.ts';
import { compileV0Message, computeBudgetInstructions, messageHashHex } from '../src/chain/transactions.ts';
import type { FeatureFlags } from '../src/config/env.ts';
import { approvedDraft, rebuildPlan } from '../scripts/lib/grid-plan.ts';
import { approvedMark } from '../scripts/lib/grid-worker.ts';
import { resolveDcaAgent } from '../scripts/lib/dca-worker.ts';
import { requestPause, requestStop } from '../src/workers/control.ts';
import { gridPlanJson } from '../src/workers/grid-ledger.ts';

const addr = () => String(getAddressDecoder().decode(randomBytes(32)));
const sig = () => getBase58Decoder().decode(randomBytes(64));
const blockhash = () => getBase58Decoder().decode(randomBytes(32));
const FLAGS: FeatureFlags = { neutralCarry: true, grid: true, regime: false, killSwitch: false };
const PROGRAM = addr();

const gridDraft = (amountMicro = '20000000') => ({
  strategyId: 'grid', market: 'SOL', preset: null,
  range: { lowerPrice: '60', upperPrice: '75', gridCount: 10 }, stops: { lowerPrice: '55', upperPrice: '80' }, params: { leverage: 1 }, amountMicro,
});
const carryDraft = () => ({ strategyId: 'neutral-carry', market: 'SOL', preset: 'standard', params: { bufferBps: 2000 }, amountMicro: '20000000' });

function stubIx(owner: string, tag: number): Instruction {
  return { programAddress: address(PROGRAM), accounts: [{ address: address(owner), role: AccountRole.WRITABLE_SIGNER }], data: new Uint8Array([tag]) };
}

interface World {
  readonly deps: DeployServiceDeps;
  readonly ops: ReturnType<typeof createOwnerOperations>;
  readonly store: ReturnType<typeof createMemoryStore>;
  readonly execution: ReturnType<typeof createMemoryExecutionStore>;
  readonly owner: string;
  readonly agentKey: string;
  chain: ChainAccount;
  snap: AccountSnapshot;
  confirmedHeight: bigint;
  finalized: { slot: bigint; height: bigint };
  readonly txs: Map<string, LandedTransaction>;
  sigs: SignatureEntry[];
  revalidate: Revalidated | null;
  sessionMissing: boolean;
  now: number;
  readonly boundarySig: string;
  readonly broadcasts: string[];
}

function world(opts: { flags?: FeatureFlags; enabled?: boolean; owner?: string; assertions?: boolean } = {}): World {
  const store = createMemoryStore();
  const execution = createMemoryExecutionStore();
  const ownerOps = createMemoryOwnerOps(store, execution);
  const owner = opts.owner ?? addr();
  const agentKey = addr();
  const w = {} as World;
  const chain: ChainAccount = { slot: 500n, traderAddress: addr(), exists: true, authority: owner, positionAuthority: owner, capabilityFlags: 1 << 4,
    swapsDisabled: true, quoteMicro: 5_000_000n, nonZeroPositions: 0, nonZeroSpot: 0, conditionalOrders: 0, lastUpdateSlot: 400n, lockedGrant: null };
  const snap: AccountSnapshot = { slot: 500n, orders: 0, triggers: 0, splines: 0, lockedRemaining: 0n, withdrawableMicro: 5_000_000n, cooldownEndsSlot: null };
  Object.assign(w, { store, execution, owner, agentKey, chain, snap, confirmedHeight: 100n, finalized: { slot: 1000n, height: 90n },
    txs: new Map<string, LandedTransaction>(), sigs: [], revalidate: null, sessionMissing: false, now: Date.parse('2026-12-06T00:00:00Z'), boundarySig: sig(), broadcasts: [] });
  const rpc: DeployRpc = {
    async latestBlockhash() { return { blockhash: blockhash(), lastValidBlockHeight: 150n }; },
    async blockHeight() { return w.confirmedHeight; },
    async finalized() { return w.finalized; },
    async simulate() { return { ok: true, unitsConsumed: 60_000, logs: [] }; },
    async transaction(s) { return w.txs.get(s) ?? null; },
    async signatures(_a, o) {
      const start = o.before ? w.sigs.findIndex((e) => e.signature === o.before) + 1 : 0;
      return w.sigs.slice(start, start + o.limit);
    },
    async lamports() { return 1_000_000_000n; },
    async tokenAccountBalance() { return 1_000_000_000_000n; },
    async blockhashValid() { return { valid: true, contextSlot: 500n }; },
  };
  const account: AccountReader = {
    async chain() { return w.chain; },
    async snapshot() { return w.snap; },
    async boundary() { return { signature: w.boundarySig, slot: 450n }; },
  };
  const deps: DeployServiceDeps = {
    ownerOps, store, rpc, account,
    provisioner: { async ensureAgentWallet(o) { return { owner: o, walletId: 'w1', address: agentKey }; } },
    flags: () => opts.flags ?? FLAGS, ownerActionsEnabled: opts.enabled ?? true,
    async broadcast(wire) { w.broadcasts.push(wire); }, ownerWalletAssertions: opts.assertions ?? true,
    async revalidate(body) {
      if (w.revalidate) return w.revalidate;
      const { strategyId } = body as { strategyId: string };
      const normalized = strategyId === 'grid' ? { ...gridDraft(), ...body, preset: null, params: { leverage: 1 } } : body;
      return { ok: true, normalized, permissions: [{ kind: 'allow', text: 'Trade.' }], markPrice: '67', ...(strategyId === 'neutral-carry' ? { fundingRuleNow: 'enter' as const } : {}) };
    },
    async gridFacts() { return { tickSize: 1, baseLotsDecimals: 2 }; },
    async requireSession() { if (w.sessionMissing) throw new AppError('phoenix_session_missing'); },
    async endSession() {},
    now: () => w.now,
    log: () => {},
    verify: async () => {},
    instructions: {
      async start(o) { return [stubIx(o, 1)]; },
      async withdraw(o) { return [stubIx(o, 2)]; },
      async revoke(o) { return [stubIx(o, 3)]; },
    },
  };
  Object.assign(w, { deps, ops: createOwnerOperations(deps) });
  return w;
}

function landed(p: PreparedOperation, opts: { failed?: boolean; delta?: bigint | null; slot?: bigint } = {}): LandedTransaction {
  const bytes = new Uint8Array(Buffer.from(p.expected.messageBase64, 'base64'));
  return { messageBytes: bytes, slot: opts.slot ?? 600n, failed: opts.failed ?? false, ownerTokenDelta: () => (opts.delta === undefined ? -15_000_000n : opts.delta),
    tokenAccountDelta: () => null, lamportDelta: () => null, blockTimeMs: null };
}

async function rejects(p: Promise<unknown>, code: string, rule?: string) {
  await assert.rejects(p, (e: unknown) => {
    assert.ok(e instanceof AppError, String(e));
    assert.equal(e.code, code);
    if (rule) assert.equal(((e.meta?.errors as { rule: string }[] | undefined) ?? [])[0]?.rule, rule);
    return true;
  });
}

describe('manual operation recovery', () => {
  for (const delta of [1234567n, 1234566n, null]) it('requires the exact finalized wallet credit for a withdrawal: ' + delta, async () => {
    const w = world(), id = 'manual_withdraw_receipt', signature = sig(), at = new Date(w.now).toISOString();
    const bytes = compileV0Message(w.owner, [stubIx(w.owner, 7)], { blockhash: blockhash(), lastValidBlockHeight: 150n }).messageBytes;
    await w.store.insertOperation({ operationId: id, owner: w.owner, agentId: '', kind: 'manual_withdraw', status: 'awaiting_signatures', requestHash: 'withdraw',
      baseline: { traderExists: true, positionAuthority: w.owner, quoteCollateralRaw: null, latestTraderSignature: w.boundarySig, readAtSlot: '450', boundary: { signature: w.boundarySig, slot: '450' } },
      prepared: { amountMicro: '1234567' }, transactions: [{ id: 'manual-1', messageHash: messageHashHex(bytes), lastValidBlockHeight: '150', signature: null, landed: false, error: null }],
      createdAt: at, updatedAt: at, expiresAt: new Date(w.now + 60000).toISOString() });
    await w.deps.ownerOps.bindDeposit(id, messageHashHex(bytes), { hash: messageHashHex(bytes), signature, messageBase64: Buffer.from(bytes).toString('base64') }, at);
    w.txs.set(signature, { messageBytes: bytes, slot: 550n, failed: false, tokenAccountDelta: ()=>null, lamportDelta: ()=>null, blockTimeMs: null, ownerTokenDelta: (_owner, _mint, ata, allowNew) => {
      assert.equal(_owner, w.owner); assert.ok(ata); assert.equal(allowNew, true);
      return _mint === 'PhUsd11YkbjSaWjFncfAAmatntsjx3MgDR9B6g1ks3A' ? 0n : delta;
    } });
    await w.ops.reconcileOnce();
    assert.equal((await w.store.getOperation(id))?.status, delta === 1234567n ? 'confirmed' : 'failed');
    assert.equal(await w.deps.ownerOps.withOwnerLock(w.owner, writer => writer.orderNeedsReview(w.owner)), delta !== 1234567n);
  });
  for (const outcome of ['confirmed','chain failure','wrong debit','missing balances','original only','both','expired']) {
    it('settles a wallet-augmented deposit: '+outcome,async()=>{
      const w=world(), id='manual_'+outcome, signature=sig(), originalSig=sig(), at=new Date(w.now).toISOString();
      const original=compileV0Message(w.owner,[stubIx(w.owner,2)],{blockhash:blockhash(),lastValidBlockHeight:150n}).messageBytes;
      const actual=compileV0Message(w.owner,[stubIx(w.owner,3)],{blockhash:blockhash(),lastValidBlockHeight:150n}).messageBytes;
      const tx={id:'manual-1',messageHash:messageHashHex(original),lastValidBlockHeight:'150',signature:null,landed:false,error:null};
      await w.store.insertOperation({operationId:id,owner:w.owner,agentId:'',kind:'manual_deposit',status:'awaiting_signatures',requestHash:'test',
        baseline:{traderExists:true,positionAuthority:w.owner,quoteCollateralRaw:null,latestTraderSignature:w.boundarySig,readAtSlot:'450',boundary:{signature:w.boundarySig,slot:'450'}},
        prepared:{amountMicro:'5000000',bindDeposit:true},transactions:[tx],createdAt:at,updatedAt:at,expiresAt:new Date(w.now+60000).toISOString()});
      await w.ops.confirm(w.owner,'manual_deposit',null,id,[{id:'manual-1',signature:originalSig}]);
      assert.equal((await w.deps.ownerOps.getOperation(id))?.status,'awaiting_signatures');
      await w.deps.ownerOps.bindDeposit(id,tx.messageHash,{hash:messageHashHex(actual),signature,messageBase64:Buffer.from(actual).toString('base64')},at);
      w.sigs=[{signature:w.boundarySig,slot:450n,failed:false}];
      if(outcome==='both'||outcome==='original only'){
        w.txs.set(originalSig,{messageBytes:original,slot:550n,failed:false,tokenAccountDelta:()=>null,lamportDelta:()=>null,blockTimeMs:null,ownerTokenDelta:()=>-5000000n});
        w.sigs.unshift({signature:originalSig,slot:550n,failed:false});
      }
      if(outcome!=='original only'&&outcome!=='expired'){
        w.txs.set(signature,{messageBytes:actual,slot:551n,failed:outcome==='chain failure',
          tokenAccountDelta:()=>null,lamportDelta:()=>null,blockTimeMs:null,ownerTokenDelta:()=>outcome==='wrong debit'?-4n:outcome==='missing balances'?null:-5000000n});
        w.sigs.unshift({signature,slot:551n,failed:outcome==='chain failure'});
      }
      w.finalized={height:200n,slot:1000n};
      await w.ops.reconcileOnce();
      if(outcome==='expired'){w.finalized={height:400n,slot:1200n};await w.ops.reconcileOnce();}
      const record=await w.deps.ownerOps.getOperation(id);
      assert.equal(record?.status,outcome==='confirmed'?'confirmed':outcome==='expired'?'expired':'failed');
      const needsReview=['wrong debit','missing balances','original only','both'].includes(outcome);
      assert.equal(record?.observed?.depositNeedsReview===true,needsReview);
      assert.equal(await w.deps.ownerOps.withOwnerLock(w.owner,x=>x.depositNeedsReview(w.owner)),needsReview);
      if(outcome==='both') assert.deepEqual(record?.observed,{depositNeedsReview:true,preparedSignature:originalSig,boundSignature:signature});
    });
  }
  for(const matches of [true,false]) it(`verifies the landed owner USDC debit before confirming a deposit (matches=${matches})`,async()=>{
    const w=world(), id='manual_funding_test', signature=sig();
    const bytes=compileV0Message(w.owner,[stubIx(w.owner,7)],{blockhash:blockhash(),lastValidBlockHeight:150n}).messageBytes;
    const at=new Date(w.now).toISOString();
    await w.store.insertOperation({operationId:id,owner:w.owner,agentId:'',kind:'manual_deposit',status:'awaiting_signatures',requestHash:'test',
      baseline:{traderExists:true,positionAuthority:w.owner,quoteCollateralRaw:null,latestTraderSignature:w.boundarySig,readAtSlot:'450',boundary:{signature:w.boundarySig,slot:'450'}},
      prepared:{amountMicro:'2000000'},transactions:[{id:'manual-1',messageHash:messageHashHex(bytes),lastValidBlockHeight:'150',signature:null,landed:false,error:null}],createdAt:at,updatedAt:at,expiresAt:at});
    w.txs.set(signature,{messageBytes:bytes,slot:600n,failed:false,tokenAccountDelta:()=>null,lamportDelta:()=>null,blockTimeMs:null,ownerTokenDelta:()=>matches?-2000000n:-1000000n});
    const r=await w.ops.confirm(w.owner,'manual_deposit',null,id,[{id:'manual-1',signature}]);
    assert.deepEqual(r.operation.deposit, { amountMicro: '2000000', expiresAt: at });
    await rejects(w.ops.status(addr(), id), 'not_found');
    assert.equal(r.operation.status,matches?'confirmed':'submitted');
  });
  for(const failed of [false,true]) it(`recovers a manual trade by message hash (failed=${failed}) with no agent transition`,async()=>{
    const w=world(), id='manual_test', signature=sig();
    const bytes=compileV0Message(w.owner,[stubIx(w.owner,7)],{blockhash:blockhash(),lastValidBlockHeight:150n}).messageBytes;
    const at=new Date(w.now).toISOString();
    await w.store.insertOperation({operationId:id,owner:w.owner,agentId:'',kind:'manual_order',status:'awaiting_signatures',requestHash:'test',
      baseline:{traderExists:true,positionAuthority:w.owner,quoteCollateralRaw:null,latestTraderSignature:w.boundarySig,readAtSlot:'450',boundary:{signature:w.boundarySig,slot:'450'}},
      transactions:[{id:'manual-1',messageHash:messageHashHex(bytes),lastValidBlockHeight:'150',signature:null,landed:false,error:null}],createdAt:at,updatedAt:at,expiresAt:at});
    w.txs.set(signature,{messageBytes:bytes,slot:600n,failed,tokenAccountDelta:()=>null,lamportDelta:()=>null,blockTimeMs:null,ownerTokenDelta:()=>0n});
    const r=await w.ops.confirm(w.owner,'manual_order',null,id,[{id:'manual-1',signature}]);
    assert.equal(r.operation.status,failed?'failed':'confirmed');
    assert.equal(r.operation.transactions[0]?.signature,signature);
    assert.deepEqual(await w.store.listAgentsByOwner(w.owner,at),[]);
  });
  // docs/specs/solflare-orders.md R1 (strict): a bound changed order settles only after finalized discovery.
  for (const outcome of ['confirmed','other variant','original','foreign payer','expired']) {
    it('settles a Solflare-changed order only by finalized discovery: '+outcome,async()=>{
      const w=world(), id='manual_order_'+outcome.replace(' ','_'), signature=sig(), otherSig=sig(), at=new Date(w.now).toISOString();
      const lifetime={blockhash:blockhash(),lastValidBlockHeight:150n};
      const original=compileV0Message(w.owner,[stubIx(w.owner,2)],lifetime).messageBytes;
      const actual=compileV0Message(w.owner,[stubIx(w.owner,3)],lifetime).messageBytes;
      const other=outcome==='original'?original:outcome==='foreign payer'
        ?compileV0Message(addr(),[stubIx(w.owner,4)],lifetime).messageBytes:compileV0Message(w.owner,[stubIx(w.owner,4)],lifetime).messageBytes;
      const tx={id:'manual-1',messageHash:messageHashHex(original),lastValidBlockHeight:'150',signature:null,landed:false,error:null};
      await w.store.insertOperation({operationId:id,owner:w.owner,agentId:'',kind:'manual_order',status:'awaiting_signatures',requestHash:'test',
        baseline:{traderExists:true,positionAuthority:w.owner,quoteCollateralRaw:null,latestTraderSignature:w.boundarySig,readAtSlot:'450',boundary:{signature:w.boundarySig,slot:'450'}},
        prepared:{bindOrder:true},transactions:[tx],createdAt:at,updatedAt:at,expiresAt:new Date(w.now+60000).toISOString()});
      // A caller's hint cannot change a bind-capable record.
      await w.ops.confirm(w.owner,'manual_order',null,id,[{id:'manual-1',signature:otherSig}]);
      assert.equal((await w.deps.ownerOps.getOperation(id))?.hints?.length??0,0);
      await w.deps.ownerOps.bindDeposit(id,tx.messageHash,{hash:messageHashHex(actual),signature,messageBase64:Buffer.from(actual).toString('base64')},at);
      w.sigs=[{signature:w.boundarySig,slot:450n,failed:false}];
      if(outcome!=='expired'){
        w.txs.set(signature,{messageBytes:actual,slot:551n,failed:false,tokenAccountDelta:()=>null,lamportDelta:()=>null,blockTimeMs:null,ownerTokenDelta:()=>0n});
        w.sigs.unshift({signature,slot:551n,failed:false});
      }
      if(outcome!=='confirmed'&&outcome!=='expired'){
        w.txs.set(otherSig,{messageBytes:other,slot:552n,failed:false,tokenAccountDelta:()=>null,lamportDelta:()=>null,blockTimeMs:null,ownerTokenDelta:()=>0n});
        w.sigs.unshift({signature:otherSig,slot:552n,failed:false});
      }
      // Landed but before expiry at finalized: still pending, the hint alone never settles it.
      await w.ops.reconcileOnce();
      assert.equal((await w.deps.ownerOps.getOperation(id))?.status,'submitted');
      w.finalized={height:200n,slot:1000n};
      await w.ops.reconcileOnce();
      if(outcome==='expired'){w.finalized={height:400n,slot:1200n};await w.ops.reconcileOnce();}
      const record=await w.deps.ownerOps.getOperation(id);
      const review=outcome==='other variant'||outcome==='original';
      assert.equal(record?.status,review?'failed':outcome==='expired'?'expired':'confirmed');
      assert.equal(record?.observed?.orderNeedsReview===true,review);
      assert.equal(await w.deps.ownerOps.withOwnerLock(w.owner,x=>x.orderNeedsReview(w.owner)),review);
      if(outcome==='other variant') assert.deepEqual(record?.observed,{orderNeedsReview:true,preparedSignature:null,otherSignature:otherSig,boundSignature:signature});
    });
  }
  it('confirms an exact bound order from its hint without waiting for expiry',async()=>{
    const w=world(), id='manual_order_exact', signature=sig(), at=new Date(w.now).toISOString();
    const bytes=compileV0Message(w.owner,[stubIx(w.owner,5)],{blockhash:blockhash(),lastValidBlockHeight:150n}).messageBytes;
    const tx={id:'manual-1',messageHash:messageHashHex(bytes),lastValidBlockHeight:'150',signature:null,landed:false,error:null};
    await w.store.insertOperation({operationId:id,owner:w.owner,agentId:'',kind:'manual_order',status:'awaiting_signatures',requestHash:'test',
      baseline:{traderExists:true,positionAuthority:w.owner,quoteCollateralRaw:null,latestTraderSignature:w.boundarySig,readAtSlot:'450',boundary:{signature:w.boundarySig,slot:'450'}},
      prepared:{bindOrder:true},transactions:[tx],createdAt:at,updatedAt:at,expiresAt:new Date(w.now+60000).toISOString()});
    await w.deps.ownerOps.bindDeposit(id,tx.messageHash,{hash:tx.messageHash,signature,messageBase64:Buffer.from(bytes).toString('base64')},at);
    w.txs.set(signature,{messageBytes:bytes,slot:551n,failed:false,tokenAccountDelta:()=>null,lamportDelta:()=>null,blockTimeMs:null,ownerTokenDelta:()=>0n});
    await w.ops.reconcileOnce();
    assert.equal((await w.deps.ownerOps.getOperation(id))?.status,'confirmed');
  });
});

describe('deploy prepare', () => {
  it('parses strictly and hashes the identity canonically', () => {
    assert.throws(() => parseDeployDraft({ ...gridDraft(), extra: 1 }), AppError);
    // Smart Switch (docs/specs/regime-switch-worker.md section 9): exactly its normalized draft.
    assert.throws(() => parseDeployDraft({ strategyId: 'regime' }), (e: unknown) => e instanceof AppError && e.code === 'validation_failed');
    const regimeDraft = { strategyId: 'regime', market: 'SOL', preset: 'standard', params: { bufferBps: 2000 }, amountMicro: '20000000' };
    assert.deepEqual(parseDeployDraft(regimeDraft), regimeDraft);
    assert.throws(() => parseDeployDraft({ ...regimeDraft, range: {} }), AppError);
    assert.throws(() => parseDeployDraft({ ...regimeDraft, params: { bufferBps: 2000, leverage: 1 } }), AppError);
    const a = parseDeployDraft(gridDraft());
    assert.equal(canonicalJson({ b: 1, a: [2, { d: 1, c: 2 }] }), '{"a":[2,{"c":2,"d":1}],"b":1}');
    assert.equal(identityHash('o', 1, 'deploy', a), identityHash('o', 1, 'deploy', parseDeployDraft(JSON.parse(JSON.stringify(gridDraft())))));
    assert.notEqual(identityHash('o', 1, 'deploy', a), identityHash('o', 2, 'deploy', a));
  });

  it('is off without the flag, refuses Regime, and the kill switch', async () => {
    await rejects(world({ enabled: false }).ops.prepareDeploy(addr(), gridDraft()), 'not_implemented');
    const w = world({ flags: { ...FLAGS, killSwitch: true } });
    await rejects(w.ops.prepareDeploy(w.owner, gridDraft()), 'strategy_disabled');
  });

  it('builds a Grid start: preparing agent, allocation as depositedMicro, shortfall deposit, awaiting signatures', async () => {
    const w = world();
    const p = await w.ops.prepareDeploy(w.owner, gridDraft());
    assert.equal(p.kind, 'deploy');
    assert.equal(p.transactions[0]?.id, 'start-1');
    assert.equal(p.expected.depositMicro, '15000000');
    assert.equal(p.expected.swapsEnabled, false);
    assert.deepEqual(p.expected.signers, [w.owner]);
    const agent = await w.store.getAgent(p.agentId);
    assert.equal(agent?.state, 'preparing');
    assert.equal(agent?.depositedMicro, 20_000_000n);
    assert.equal(agent?.generation, 1);
    assert.ok(agent?.plan && typeof agent.plan.lotsPerLevel === 'string');
    const op = await w.deps.ownerOps.getOperation(p.operationId);
    assert.equal(op?.status, 'awaiting_signatures');
    assert.equal(op?.baseline.quoteCollateralRaw, '5000000');
    assert.equal(op?.baseline.boundary?.signature, w.boundarySig);
  });

  it('returns the same bytes for an identical retry and refuses a different draft', async () => {
    const w = world();
    const a = await w.ops.prepareDeploy(w.owner, gridDraft());
    const b = await w.ops.prepareDeploy(w.owner, gridDraft());
    assert.equal(b.operationId, a.operationId);
    assert.equal(b.expected.messageBase64, a.expected.messageBase64);
    await rejects(w.ops.prepareDeploy(w.owner, gridDraft('30000000')), 'agent_exists');
  });

  it('refuses by the admission predicate', async () => {
    const cases: [Partial<ChainAccount>, Partial<AccountSnapshot>, string][] = [
      [{ exists: false }, {}, 'trader_not_activated'],
      [{ capabilityFlags: 0 }, {}, 'trader_not_activated'],
      [{ positionAuthority: addr() }, {}, 'account_delegated'],
      [{ nonZeroPositions: 1 }, {}, 'main_account_not_empty'],
      [{ nonZeroSpot: 1 }, {}, 'main_account_not_empty'],
      [{ conditionalOrders: 1 }, {}, 'main_account_not_empty'],
      [{}, { orders: 1 }, 'main_account_not_empty'],
      [{}, { triggers: 1 }, 'main_account_not_empty'],
      [{}, { splines: 1 }, 'main_account_not_empty'],
      [{}, { lockedRemaining: 1n }, 'main_account_not_empty'],
      [{ quoteMicro: -1n }, {}, 'main_account_not_empty'],
    ];
    for (const [c, s, code] of cases) {
      const w = world();
      w.chain = { ...w.chain, ...c };
      w.snap = { ...w.snap, ...s };
      await rejects(w.ops.prepareDeploy(w.owner, gridDraft()), code);
    }
  });

  it('refuses a draft the validator now normalizes differently', async () => {
    const w = world();
    w.revalidate = { ok: true, normalized: { ...gridDraft(), range: { lowerPrice: '61', upperPrice: '75', gridCount: 10 } }, permissions: [], markPrice: '67' };
    await rejects(w.ops.prepareDeploy(w.owner, gridDraft()), 'validation_failed', 'changed');
  });

  it('holds the generation fence while an older agent attempt can still land', async () => {
    const w = world();
    const t = new Date(w.now).toISOString();
    await w.store.insertAgent({ agentId: 'old', owner: w.owner, portfolioIndex: 0, subaccountIndex: 0, agentKey: w.agentKey, state: 'stopped', heldReason: null,
      strategyId: 'grid', market: 'SOL', preset: 'custom', params: {}, depositedMicro: 1n, createdAt: t, startedAt: null, stoppedAt: t, updatedAt: t, generation: 1 });
    await w.execution.insertAttempt({ attemptKey: 'k1', agentId: 'old', purpose: 'grid_place', intentId: 'i', step: 's', blockhash: blockhash(),
      lastValidBlockHeight: '95', feeBoundLamports: '0', signature: null, status: 'prepared', slot: null, error: null, createdAt: t, updatedAt: t });
    await w.execution.updateAttempt('k1', 'prepared', { status: 'confirmed', signature: sig() });
    await rejects(w.ops.prepareDeploy(w.owner, gridDraft()), 'operation_pending');
    w.finalized = { slot: 2000n, height: 96n };
    const p = await w.ops.prepareDeploy(w.owner, gridDraft());
    assert.equal((await w.store.getAgent(p.agentId))?.generation, 2);
  });

  it('refuses over the market cap', async () => {
    const w = world();
    const t = new Date(w.now).toISOString();
    await w.store.insertAgent({ agentId: 'other', owner: addr(), portfolioIndex: 0, subaccountIndex: 0, agentKey: addr(), state: 'preparing', heldReason: null,
      strategyId: 'neutral-carry', market: 'SOL', preset: 'standard', params: {}, depositedMicro: 10_000_000_000_000n, createdAt: '2026-01-01T00:00:00Z',
      startedAt: null, stoppedAt: null, updatedAt: t, generation: 1 });
    await rejects(w.ops.prepareDeploy(w.owner, gridDraft()), 'cap_reached');
  });

  it('Neutral Carry publishes only after the session check, and settles a missing session atomically', async () => {
    const w = world();
    const p = await w.ops.prepareDeploy(w.owner, carryDraft());
    assert.equal((await w.deps.ownerOps.getOperation(p.operationId))?.status, 'awaiting_signatures');
    const v = world();
    v.sessionMissing = true;
    await rejects(v.ops.prepareDeploy(v.owner, carryDraft()), 'phoenix_session_missing');
    assert.equal(v.store.listAllAgents().length, 0); // the fast pre-check refused before anything was stored
  });

  it('Neutral Carry refuses the start while the funding entry rule does not hold, before anything is prepared', async () => {
    const w = world();
    w.revalidate = { ok: true, normalized: carryDraft(), permissions: [], fundingRuleNow: 'stay_out' };
    await rejects(w.ops.prepareDeploy(w.owner, carryDraft()), 'entry_not_eligible');
    const u = world();
    u.revalidate = { ok: true, normalized: carryDraft(), permissions: [] }; // no verdict: refused too (fail closed)
    await rejects(u.ops.prepareDeploy(u.owner, carryDraft()), 'entry_not_eligible');
    const ok = world();
    ok.revalidate = { ok: true, normalized: carryDraft(), permissions: [], fundingRuleNow: 'enter' };
    const p = await ok.ops.prepareDeploy(ok.owner, carryDraft());
    assert.equal((await ok.deps.ownerOps.getOperation(p.operationId))?.status, 'awaiting_signatures');
  });
});

describe('Grid plan contract across deploy and worker', () => {
  it('the worker rebuilds exactly the plan the deploy stored, at a multi-decimal mark and real SOL units', async () => {
    const w = world();
    const facts = { tickSize: 100, baseLotsDecimals: 2 };
    (w.deps as { gridFacts: DeployServiceDeps['gridFacts'] }).gridFacts = async () => facts;
    w.revalidate = { ok: true, normalized: { ...gridDraft(), preset: null }, permissions: [], markPrice: '66.891234' };
    const p = await createOwnerOperations(w.deps).prepareDeploy(w.owner, gridDraft());
    const agent = await w.store.getAgent(p.agentId);
    assert.ok(agent?.plan && agent.draft);
    const rebuilt = rebuildPlan(approvedDraft(agent.draft), facts, approvedMark(agent.plan));
    assert.deepEqual(gridPlanJson(rebuilt), agent.plan);
  });
});

describe('confirm and refresh', () => {
  it('rejects an unrelated hint, then lands the exact one and starts the agent', async () => {
    const w = world();
    const p = await w.ops.prepareDeploy(w.owner, gridDraft());
    const other = sig();
    w.txs.set(other, { ...landed(p, { failed: true }), messageBytes: compileV0Message(w.owner, [stubIx(w.owner, 9)], { blockhash: blockhash(), lastValidBlockHeight: 1n }).messageBytes });
    let r = await w.ops.confirm(w.owner, 'deploy', null, p.operationId, [{ id: 'start-1', signature: other }]);
    assert.equal(r.operation.status, 'submitted');
    assert.equal(r.operation.hints[0]?.status, 'rejected');
    const good = sig();
    w.txs.set(good, landed(p));
    w.chain = { ...w.chain, positionAuthority: w.agentKey, quoteMicro: 20_000_000n, swapsDisabled: true };
    r = await w.ops.confirm(w.owner, 'deploy', null, p.operationId, [{ id: 'start-1', signature: good }]);
    assert.equal(r.operation.status, 'confirmed');
    assert.equal(r.agent.state, 'running');
    assert.equal(r.operation.transactions[0]?.slot, '600');
  });

  it('a Smart Switch deploy is Grid\'s start (swaps off, no plan), needs the Phoenix session, and confirms to running', async () => {
    const w = world({ flags: { ...FLAGS, regime: true } });
    // Its Arbitrage leg's swaps are built for the owner's Phoenix session (stage 2): sign in before the start.
    w.sessionMissing = true;
    await rejects(w.ops.prepareDeploy(w.owner, { strategyId: 'regime', market: 'SOL', preset: 'standard', params: { bufferBps: 2000 }, amountMicro: '20000000' }), 'phoenix_session_missing');
    w.sessionMissing = false;
    const draft = { strategyId: 'regime', market: 'SOL', preset: 'standard', params: { bufferBps: 2000 }, amountMicro: '20000000' };
    const p = await w.ops.prepareDeploy(w.owner, draft);
    assert.equal(p.expected.swapsEnabled, false);
    const agent = await w.store.getAgent(p.agentId);
    assert.equal(agent?.strategyId, 'regime');
    assert.deepEqual(agent?.params, { bufferBps: 2000 });
    assert.equal(agent?.plan ?? null, null);
    assert.equal((await w.deps.ownerOps.getOperation(p.operationId))?.status, 'awaiting_signatures');
    assert.equal((await w.deps.ownerOps.getOperation(p.operationId))?.intent?.swapsEnabled, false);
    const good = sig();
    w.txs.set(good, landed(p));
    w.chain = { ...w.chain, positionAuthority: w.agentKey, quoteMicro: 20_000_000n, swapsDisabled: true };
    const r = await w.ops.confirm(w.owner, 'deploy', null, p.operationId, [{ id: 'start-1', signature: good }]);
    assert.equal(r.operation.status, 'confirmed');
    assert.equal(r.agent.state, 'running');
    assert.equal((await w.store.getAgent(r.agent.agentId))?.carrySwap ?? null, null);
  });

  it('a Neutral Carry deploy confirms to held/swap_in_pending with its swap record (owner-swaps section 2)', async () => {
    const w = world();
    const p = await w.ops.prepareDeploy(w.owner, carryDraft());
    const good = sig();
    w.txs.set(good, landed(p));
    w.chain = { ...w.chain, positionAuthority: w.agentKey, quoteMicro: 20_000_000n, swapsDisabled: false };
    const r = await w.ops.confirm(w.owner, 'deploy', null, p.operationId, [{ id: 'start-1', signature: good }]);
    assert.equal(r.operation.status, 'confirmed');
    assert.equal(r.agent.state, 'held');
    const agent = await w.store.getAgent(r.agent.agentId);
    assert.equal(agent?.heldReason, 'swap_in_pending');
    assert.equal(agent?.carrySwap?.phase, 'awaiting_swap_in');
    assert.equal(agent?.carrySwap?.generation, agent?.generation);
    assert.ok(agent?.carrySwap?.swapInDeadline);
  });

  it('a failed exact transaction fails the operation and stops the agent', async () => {
    const w = world();
    const p = await w.ops.prepareDeploy(w.owner, gridDraft());
    const s = sig();
    w.txs.set(s, landed(p, { failed: true }));
    const r = await w.ops.confirm(w.owner, 'deploy', null, p.operationId, [{ id: 'start-1', signature: s }]);
    assert.equal(r.operation.status, 'failed');
    assert.equal(r.agent.state, 'stopped');
  });

  it('a landed start with the wrong money or a foreign order stops the agent with an explanation', async () => {
    for (const variant of ['money', 'order', 'revoked'] as const) {
      const w = world();
      const p = await w.ops.prepareDeploy(w.owner, gridDraft());
      const s = sig();
      w.txs.set(s, landed(p, { delta: variant === 'money' ? -1n : -15_000_000n }));
      w.chain = { ...w.chain, positionAuthority: variant === 'revoked' ? w.owner : w.agentKey, quoteMicro: 20_000_000n };
      if (variant === 'order') w.snap = { ...w.snap, orders: 1 };
      const r = await w.ops.confirm(w.owner, 'deploy', null, p.operationId, [{ id: 'start-1', signature: s }]);
      assert.equal(r.operation.status, 'confirmed');
      assert.equal(r.agent.state, 'stopped', variant);
      const acts = await w.store.listActivity(p.agentId, null, 10);
      assert.equal(acts.items[0]?.kind, 'error');
    }
  });

  it('refuses the wrong route kind and another owner', async () => {
    const w = world();
    const p = await w.ops.prepareDeploy(w.owner, gridDraft());
    await rejects(w.ops.confirm(w.owner, 'withdraw', p.agentId, p.operationId, [{ id: 'start-1', signature: sig() }]), 'validation_failed');
    await rejects(w.ops.confirm(addr(), 'deploy', null, p.operationId, [{ id: 'start-1', signature: sig() }]), 'not_found');
  });

  it('discovery after validity finds the start with no hint, proves expiry at the boundary, and stays unresolved otherwise', async () => {
    const w = world();
    const p = await w.ops.prepareDeploy(w.owner, gridDraft());
    w.finalized = { slot: 3000n, height: 200n };
    const s = sig();
    w.sigs = [{ signature: sig(), slot: 700n, failed: false }, { signature: s, slot: 600n, failed: false }, { signature: w.boundarySig, slot: 450n, failed: false }];
    const unrelated = w.sigs[0]!.signature;
    w.txs.set(unrelated, { ...landed(p), messageBytes: compileV0Message(w.owner, [stubIx(w.owner, 7)], { blockhash: blockhash(), lastValidBlockHeight: 1n }).messageBytes });
    w.txs.set(s, landed(p));
    w.chain = { ...w.chain, positionAuthority: w.agentKey, quoteMicro: 20_000_000n };
    assert.equal((await w.ops.status(w.owner, p.operationId)).status, 'confirmed');

    const e = world();
    const q = await e.ops.prepareDeploy(e.owner, gridDraft());
    e.finalized = { slot: 3000n, height: 200n };
    e.sigs = [{ signature: e.boundarySig, slot: 450n, failed: false }];
    assert.equal((await e.ops.status(e.owner, q.operationId)).status, 'expired');
    assert.equal((await e.store.getAgent(q.agentId))?.state, 'stopped');

    const u = world();
    const r = await u.ops.prepareDeploy(u.owner, gridDraft());
    u.finalized = { slot: 3000n, height: 200n };
    u.sigs = [{ signature: sig(), slot: 700n, failed: false }]; // body missing, boundary not reached
    assert.equal((await u.ops.status(u.owner, r.operationId)).status, 'awaiting_signatures');
  });

  it('a recovery revoke settled first leaves the agent stopped while the deploy still settles', async () => {
    const w = world();
    const p = await w.ops.prepareDeploy(w.owner, gridDraft());
    w.finalized = { slot: 3000n, height: 200n }; // the start can no longer land
    w.confirmedHeight = 201n;
    w.chain = { ...w.chain, positionAuthority: w.agentKey };
    const rv = await w.ops.prepareRevoke(w.owner, p.agentId);
    const rs = sig();
    w.txs.set(rs, landed(rv));
    w.chain = { ...w.chain, positionAuthority: w.owner };
    const r = await w.ops.confirm(w.owner, 'revoke', p.agentId, rv.operationId, [{ id: 'revoke-1', signature: rs }]);
    assert.equal(r.agent.state, 'stopped');
    w.sigs = [{ signature: rs, slot: 900n, failed: false }, { signature: w.boundarySig, slot: 450n, failed: false }];
    assert.equal(await w.ops.reconcileOnce() >= 1, true);
    assert.equal((await w.deps.ownerOps.getOperation(p.operationId))?.status, 'expired');
    assert.equal((await w.store.getAgent(p.agentId))?.state, 'stopped');
  });
});

describe('withdraw and revoke', () => {
  async function stoppedAgent(w: World) {
    const p = await w.ops.prepareDeploy(w.owner, gridDraft());
    const s = sig();
    w.txs.set(s, landed(p));
    w.chain = { ...w.chain, positionAuthority: w.agentKey, quoteMicro: 20_000_000n };
    await w.ops.confirm(w.owner, 'deploy', null, p.operationId, [{ id: 'start-1', signature: s }]);
    return p.agentId;
  }

  it('refuses unless every agent is stopped, refuses revoke false, and defaults to the withdrawable amount', async () => {
    const w = world();
    const id = await stoppedAgent(w);
    await rejects(w.ops.prepareWithdraw(w.owner, id, {}), 'agent_not_stopped');
    await w.store.updateAgent(id, { state: 'stopped', stoppedAt: new Date(w.now).toISOString() });
    await rejects(w.ops.prepareWithdraw(w.owner, id, { revoke: false }), 'validation_failed');
    w.snap = { ...w.snap, withdrawableMicro: 19_000_000n };
    const p = await w.ops.prepareWithdraw(w.owner, id, {});
    assert.equal(p.expected.withdrawMicro, '19000000');
    assert.equal(p.transactions[0]?.id, 'withdraw-1');
    w.snap = { ...w.snap, withdrawableMicro: 18_000_000n };
    assert.equal((await w.ops.prepareWithdraw(w.owner, id, {})).operationId, p.operationId); // "all" keeps its identity
    await rejects(w.ops.prepareRevoke(w.owner, id), 'operation_pending'); // the withdrawal can still land
  });

  it('refuses during the deposit cooldown and an amount above withdrawable', async () => {
    const w = world();
    const id = await stoppedAgent(w);
    await w.store.updateAgent(id, { state: 'stopped' });
    w.snap = { ...w.snap, cooldownEndsSlot: 900n };
    await rejects(w.ops.prepareWithdraw(w.owner, id, {}), 'operation_pending');
    w.snap = { ...w.snap, cooldownEndsSlot: null, withdrawableMicro: 1_000_000n };
    await rejects(w.ops.prepareWithdraw(w.owner, id, { amountMicro: '2000000' }), 'validation_failed');
  });

  it('revoke works on a running agent and stops it on confirm; an older generation is refused', async () => {
    const w = world();
    const id = await stoppedAgent(w);
    assert.equal((await w.store.getAgent(id))?.state, 'running');
    const rv = await w.ops.prepareRevoke(w.owner, id);
    const s = sig();
    w.txs.set(s, landed(rv));
    w.chain = { ...w.chain, positionAuthority: w.owner };
    const r = await w.ops.confirm(w.owner, 'revoke', id, rv.operationId, [{ id: 'revoke-1', signature: s }]);
    assert.equal(r.operation.status, 'confirmed');
    assert.equal(r.agent.state, 'stopped');
    await rejects(w.ops.prepareRevoke(w.owner, id), 'validation_failed', 'not_delegated');
  });
});

describe('revoke settle race', () => {
  it('stops the agent even when a worker moved it after the service read its state', async () => {
    const w = world();
    const p = await w.ops.prepareDeploy(w.owner, gridDraft());
    const s1 = sig();
    w.txs.set(s1, landed(p));
    w.chain = { ...w.chain, positionAuthority: w.agentKey, quoteMicro: 20_000_000n };
    await w.ops.confirm(w.owner, 'deploy', null, p.operationId, [{ id: 'start-1', signature: s1 }]);
    const rv = await w.ops.prepareRevoke(w.owner, p.agentId);
    // The service reads a stale running row; the real row is held by the time the settle runs.
    await w.store.updateAgent(p.agentId, { state: 'held', heldReason: 'venue_unavailable' });
    const stale = { ...w.store, getAgent: async (id: string) => { const a = await w.store.getAgent(id); return a ? { ...a, state: 'running' as const } : null; } };
    const ops = createOwnerOperations({ ...w.deps, store: stale });
    const s2 = sig();
    w.txs.set(s2, landed(rv));
    w.chain = { ...w.chain, positionAuthority: w.owner };
    await ops.confirm(w.owner, 'revoke', p.agentId, rv.operationId, [{ id: 'revoke-1', signature: s2 }]);
    assert.equal((await w.store.getAgent(p.agentId))?.state, 'stopped');
  });
});

describe('audit fixes', () => {
  it('a prepare never runs discovery inside the owner lock (finding 1)', async () => {
    const w = world();
    const p = await w.ops.prepareDeploy(w.owner, gridDraft());
    w.finalized = { slot: 3000n, height: 200n };
    w.confirmedHeight = 201n;
    let scans = 0;
    const rpc = { ...w.deps.rpc, signatures: async () => { scans++; return []; } };
    const ops = createOwnerOperations({ ...w.deps, rpc });
    await rejects(ops.prepareDeploy(w.owner, gridDraft()), 'venue_unavailable');
    assert.equal(scans, 0);
    assert.equal((await w.deps.ownerOps.getOperation(p.operationId))?.status, 'awaiting_signatures');
  });

  it('a recovery revoke is exempt from the process limit (finding 1)', async () => {
    const w = world();
    const release: (() => void)[] = [];
    const held = [addr(), addr(), addr()].map((o) => w.deps.ownerOps.withOwnerLock(o, () => new Promise<void>((r) => release.push(r))));
    await new Promise((r) => setImmediate(r));
    await assert.rejects(w.deps.ownerOps.withOwnerLock(addr(), async () => 1), /Saturated/);
    assert.equal(await w.deps.ownerOps.withOwnerLock(addr(), async () => 2, { exempt: true }), 2);
    release.forEach((r) => r());
    await Promise.all(held);
  });

  it('an expiry that looks landed on chain is scanned again later before settling (finding 2)', async () => {
    const w = world();
    const p = await w.ops.prepareDeploy(w.owner, gridDraft());
    w.finalized = { slot: 3000n, height: 200n };
    w.sigs = [{ signature: w.boundarySig, slot: 450n, failed: false }];
    w.chain = { ...w.chain, positionAuthority: w.agentKey };
    await w.ops.reconcileOnce();
    const op = await w.deps.ownerOps.getOperation(p.operationId);
    assert.equal(op?.status, 'awaiting_signatures');
    assert.equal(op?.scan?.rechecked, true);
    assert.equal(op?.scan?.expirySlot, '3150');
    let signatureReads = 0;
    const readSignatures = w.deps.rpc.signatures.bind(w.deps.rpc);
    w.deps.rpc.signatures = (...args) => { signatureReads++; return readSignatures(...args); };
    await w.ops.reconcileOnce();
    assert.equal(signatureReads, 0);
    assert.equal((await w.deps.ownerOps.getOperation(p.operationId))?.status, 'awaiting_signatures');
    w.finalized = { ...w.finalized, slot: 3150n };
    await w.ops.reconcileOnce();
    assert.equal((await w.deps.ownerOps.getOperation(p.operationId))?.status, 'expired');
    const acts = await w.store.listActivity(p.agentId, null, 5);
    assert.match(acts.items[0]?.text ?? '', /could not be matched/);
  });
});

describe('reconciler', () => {
  it('settles an unpublished Carry operation older than 5 minutes and frees the agent', async () => {
    const w = world();
    const t = new Date(w.now - 6 * 60_000).toISOString();
    await w.store.insertAgent({ agentId: 'ag', owner: w.owner, portfolioIndex: 0, subaccountIndex: 0, agentKey: w.agentKey, state: 'preparing', heldReason: null,
      strategyId: 'neutral-carry', market: 'SOL', preset: 'standard', params: {}, depositedMicro: 1n, createdAt: t, startedAt: null, stoppedAt: null, updatedAt: t, generation: 1 });
    const bytes = compileV0Message(w.owner, [stubIx(w.owner, 1)], { blockhash: blockhash(), lastValidBlockHeight: 150n }).messageBytes;
    await w.store.insertOperation({ operationId: 'op_x', kind: 'deploy', agentId: 'ag', owner: w.owner, status: 'unpublished', requestHash: 'h',
      baseline: { traderExists: true, positionAuthority: w.owner, quoteCollateralRaw: '0', latestTraderSignature: null, readAtSlot: '1' },
      transactions: [{ id: 'start-1', messageHash: messageHashHex(bytes), lastValidBlockHeight: '150', signature: null, landed: false, error: null }],
      expiresAt: t, createdAt: t, updatedAt: t });
    await w.ops.reconcileOnce();
    assert.equal((await w.store.getOperation('op_x'))?.status, 'expired');
    assert.equal((await w.store.getAgent('ag'))?.state, 'stopped');
  });
});

describe('submit: the owner-signed agent action, exact or Solflare-changed (ruling 12)', () => {
  const lighthouse = 'L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95';
  const solGuard = (owner: string): Instruction => {
    const floor = Buffer.alloc(8);
    floor.writeBigUInt64LE(1_000_000n);
    return { programAddress: address(lighthouse), accounts: [{ address: address(owner), role: AccountRole.READONLY }],
      data: Buffer.concat([Buffer.from('06050300', 'hex'), floor, Buffer.from('0403000001000000000000000000', 'hex')]) };
  };
  async function signedWorld(opts: { assertions?: boolean; flags?: FeatureFlags } = {}) {
    const keys = await generateKeyPair();
    const owner = String(await getAddressFromPublicKey(keys.publicKey));
    const w = world({ owner, ...opts });
    const sign = async (messageBytes: Uint8Array, by = keys) => {
      const signature = await signBytes(by.privateKey, messageBytes);
      return { wire: Buffer.from(getTransactionEncoder().encode({ messageBytes: messageBytes as never, signatures: { [owner]: signature } as never })).toString('base64'),
        signature: getBase58Decoder().decode(signature) };
    };
    /** What Solflare returns: the same message recompiled with the wallet guard and +20,000 compute units. */
    const solflare = (p: PreparedOperation, tag: number, extra: Instruction[] = []) => {
      const m = getCompiledTransactionMessageDecoder().decode(Buffer.from(p.expected.messageBase64, 'base64')) as unknown as
        { readonly instructions: readonly { readonly data?: Uint8Array }[]; readonly lifetimeToken: string };
      const limit = Buffer.from(m.instructions[0]!.data!).readUInt32LE(1);
      return compileV0Message(owner, [...computeBudgetInstructions(limit + 20_000, 100_000n), stubIx(owner, tag), solGuard(owner), ...extra],
        { blockhash: m.lifetimeToken as never, lastValidBlockHeight: 150n }).messageBytes;
    };
    return { w, owner, sign, solflare, keys };
  }
  const exact = (p: PreparedOperation) => new Uint8Array(Buffer.from(p.expected.messageBase64, 'base64'));

  it('binds and relays the exact signed start once; a repeat is idempotent and confirm adds no hint', async () => {
    const { w, owner, sign } = await signedWorld();
    const p = await w.ops.prepareDeploy(owner, gridDraft());
    const s = await sign(exact(p));
    const r = await w.ops.submit(owner, p.operationId, s.wire);
    assert.equal(r.signature, s.signature);
    assert.equal(r.operation.status, 'submitted');
    assert.deepEqual(r.operation.hints.map((h) => h.signature), [s.signature]);
    assert.deepEqual(w.broadcasts, [s.wire]);
    assert.equal((await w.ops.submit(owner, p.operationId, s.wire)).signature, s.signature);
    assert.equal(w.broadcasts.length, 1, 'no second broadcast');
    const c = await w.ops.confirm(owner, 'deploy', null, p.operationId, [{ id: 'start-1', signature: sig() }]);
    assert.deepEqual(c.operation.hints.map((h) => h.signature), [s.signature]);
  });

  it("binds Solflare's checked change, relays it once and starts the agent after the finalized scan", async () => {
    const { w, owner, sign, solflare } = await signedWorld();
    const p = await w.ops.prepareDeploy(owner, gridDraft());
    const changed = solflare(p, 1);
    const s = await sign(changed);
    const r = await w.ops.submit(owner, p.operationId, s.wire);
    assert.equal(r.operation.status, 'submitted');
    assert.deepEqual(w.broadcasts, [s.wire]);
    // The other version of the same prepare cannot be submitted any more.
    await rejects(w.ops.submit(owner, p.operationId, (await sign(exact(p))).wire), 'operation_pending');
    w.txs.set(s.signature, { messageBytes: changed, slot: 600n, failed: false, tokenAccountDelta: ()=>null, lamportDelta: ()=>null, blockTimeMs: null, ownerTokenDelta: () => -15_000_000n });
    w.sigs = [{ signature: s.signature, slot: 600n, failed: false }, { signature: w.boundarySig, slot: 450n, failed: false }];
    w.chain = { ...w.chain, positionAuthority: w.agentKey, quoteMicro: 20_000_000n };
    await w.ops.reconcileOnce();
    assert.equal((await w.store.getOperation(p.operationId))?.status, 'submitted', 'not before the blockhash expires');
    w.finalized = { slot: 2000n, height: 200n };
    await w.ops.reconcileOnce();
    await w.ops.reconcileOnce();
    const op = await w.store.getOperation(p.operationId);
    assert.equal(op?.status, 'confirmed');
    assert.equal(op?.landedSignature, s.signature);
    assert.equal((await w.store.getAgent(p.agentId))?.state, 'running');
  });

  // docs/specs/phantom-wallet-guards.md: Phantom adds assertions before and after the action and leaves the compute budget alone.
  it("binds Phantom's guard change the same way, and refuses it with a Lighthouse memory write or with the flag off", async () => {
    const phantom = (owner: string, p: PreparedOperation, tag: number, first = 6) => {
      const m = getCompiledTransactionMessageDecoder().decode(Buffer.from(p.expected.messageBase64, 'base64')) as unknown as
        { readonly instructions: readonly { readonly data?: Uint8Array }[]; readonly lifetimeToken: string };
      const limit = Buffer.from(m.instructions[0]!.data!).readUInt32LE(1);
      const floor = Buffer.alloc(8);
      floor.writeBigUInt64LE(1_000_000n);
      const guard = (d: number): Instruction => ({ programAddress: address(lighthouse), accounts: [{ address: address(owner), role: AccountRole.READONLY }],
        data: Buffer.concat([Buffer.of(d), Buffer.from('040300', 'hex'), floor, Buffer.from('0403000001000000000000000000', 'hex')]) });
      return compileV0Message(owner, [...computeBudgetInstructions(limit, 100_000n), guard(first), stubIx(owner, tag), guard(6)],
        { blockhash: m.lifetimeToken as never, lastValidBlockHeight: 150n }).messageBytes;
    };
    {
      const { w, owner, sign } = await signedWorld();
      const p = await w.ops.prepareDeploy(owner, gridDraft());
      await rejects(w.ops.submit(owner, p.operationId, (await sign(phantom(owner, p, 1, 0))).wire), 'validation_failed');
      await rejects(w.ops.submit(owner, p.operationId, (await sign(phantom(owner, p, 7))).wire), 'validation_failed');
      assert.deepEqual(w.broadcasts, []);
      const s = await sign(phantom(owner, p, 1));
      const r = await w.ops.submit(owner, p.operationId, s.wire);
      assert.equal(r.operation.status, 'submitted');
      assert.deepEqual(w.broadcasts, [s.wire]);
      await rejects(w.ops.submit(owner, p.operationId, (await sign(exact(p))).wire), 'operation_pending');
    }
    {
      const { w, owner, sign } = await signedWorld({ assertions: false });
      const p = await w.ops.prepareDeploy(owner, gridDraft());
      await rejects(w.ops.submit(owner, p.operationId, (await sign(phantom(owner, p, 1))).wire), 'validation_failed');
      assert.deepEqual(w.broadcasts, []);
    }
  });

  it('refuses a changed message with the flag off, any other change, a foreign signature and an expired review; nothing is sent', async () => {
    {
      const { w, owner, sign, solflare } = await signedWorld({ assertions: false });
      const p = await w.ops.prepareDeploy(owner, gridDraft());
      await rejects(w.ops.submit(owner, p.operationId, (await sign(solflare(p, 1))).wire), 'validation_failed');
      assert.equal((await w.store.getOperation(p.operationId))?.status, 'awaiting_signatures');
      assert.deepEqual(w.broadcasts, []);
    }
    {
      const { w, owner, sign, solflare } = await signedWorld();
      const p = await w.ops.prepareDeploy(owner, gridDraft());
      await rejects(w.ops.submit(owner, p.operationId, (await sign(solflare(p, 7))).wire), 'validation_failed');
      await rejects(w.ops.submit(owner, p.operationId, (await sign(solflare(p, 1, [stubIx(owner, 9)]))).wire), 'validation_failed');
      const op = await w.store.getOperation(p.operationId);
      assert.equal(op?.status, 'awaiting_signatures');
      assert.ok(op?.transactions[0]?.depositRefusal, 'the refused shape is kept for review');
      const other = await generateKeyPair();
      await rejects(w.ops.submit(owner, p.operationId, (await sign(exact(p), other)).wire), 'validation_failed', 'format');
      w.confirmedHeight = 151n;
      await rejects(w.ops.submit(owner, p.operationId, (await sign(exact(p))).wire), 'expired');
      assert.deepEqual(w.broadcasts, []);
      await rejects(w.ops.submit(addr(), p.operationId, (await sign(exact(p))).wire), 'not_found');
    }
  });

  it('binds when the page already posted the same signature as a hint (the live 409), but not after another signature', async () => {
    const { w, owner, sign, solflare } = await signedWorld();
    const p = await w.ops.prepareDeploy(owner, gridDraft());
    const s = await sign(solflare(p, 1));
    await w.ops.confirm(owner, 'deploy', null, p.operationId, [{ id: 'start-1', signature: s.signature }]);
    assert.equal((await w.store.getOperation(p.operationId))?.status, 'submitted');
    const r = await w.ops.submit(owner, p.operationId, s.wire);
    assert.equal(r.signature, s.signature);
    assert.ok((await w.store.getOperation(p.operationId))?.transactions[0]?.depositBinding);
    assert.deepEqual(w.broadcasts, [s.wire]);
    const other = await signedWorld();
    const q = await other.w.ops.prepareDeploy(other.owner, gridDraft());
    await other.w.ops.confirm(other.owner, 'deploy', null, q.operationId, [{ id: 'start-1', signature: sig() }]);
    await rejects(other.w.ops.submit(other.owner, q.operationId, (await other.sign(other.solflare(q, 1))).wire), 'operation_pending');
    assert.deepEqual(other.w.broadcasts, []);
  });

  it('relays a Solflare-changed revoke the same way', async () => {
    const { w, owner, sign, solflare } = await signedWorld();
    const t = new Date(w.now).toISOString();
    await w.store.insertAgent({ agentId: 'ag_r', owner, portfolioIndex: 0, subaccountIndex: 0, agentKey: w.agentKey, state: 'running', heldReason: null,
      strategyId: 'grid', market: 'SOL', preset: 'custom', params: {}, depositedMicro: 20_000_000n, createdAt: t, startedAt: t, stoppedAt: null, updatedAt: t, generation: 1 });
    w.chain = { ...w.chain, positionAuthority: w.agentKey };
    const p = await w.ops.prepareRevoke(owner, 'ag_r');
    const s = await sign(solflare(p, 3));
    assert.equal((await w.ops.submit(owner, p.operationId, s.wire)).operation.status, 'submitted');
    assert.deepEqual(w.broadcasts, [s.wire]);
  });

  // Futures DCA: the owner signs the same three actions as Grid (start, withdraw, revoke), so Solflare's Lighthouse
  // change must pass the same way for a DCA agent.
  const dcaStart = { strategyId: 'futures-dca', market: 'SOL', side: 'long', shape: 'custom',
    params: { leverage: 2, stepBps: 100, stepScalePct: 100, adds: 5, baseWeight: 30, addWeight: 15, takeProfitBps: 120, stopLossBps: 1200 }, amountMicro: '20000000' };
  const dcaRow = (owner: string, agentKey: string, state: 'running' | 'stopped', t: string): AgentRecord => ({ agentId: 'ag_d', owner, portfolioIndex: 0, subaccountIndex: 0, agentKey,
    state, heldReason: null, strategyId: 'futures-dca', market: 'SOL', preset: 'custom', params: { ...dcaStart.params }, depositedMicro: 20_000_000n,
    createdAt: t, startedAt: t, stoppedAt: state === 'stopped' ? t : null, updatedAt: t, generation: 1 });

  it("binds Solflare's checked change to a Futures DCA start, relays it once and starts the agent after the finalized scan", async () => {
    const { w, owner, sign, solflare } = await signedWorld({ flags: { ...FLAGS, futuresDca: true } });
    const p = await w.ops.prepareDeploy(owner, dcaStart);
    assert.equal(p.expected.swapsEnabled, false);
    const changed = solflare(p, 1);
    const s = await sign(changed);
    const r = await w.ops.submit(owner, p.operationId, s.wire);
    assert.equal(r.operation.status, 'submitted');
    assert.deepEqual(w.broadcasts, [s.wire]);
    w.txs.set(s.signature, { messageBytes: changed, slot: 600n, failed: false, tokenAccountDelta: ()=>null, lamportDelta: ()=>null, blockTimeMs: null, ownerTokenDelta: () => -15_000_000n });
    w.sigs = [{ signature: s.signature, slot: 600n, failed: false }, { signature: w.boundarySig, slot: 450n, failed: false }];
    w.chain = { ...w.chain, positionAuthority: w.agentKey, quoteMicro: 20_000_000n };
    w.finalized = { slot: 2000n, height: 200n };
    await w.ops.reconcileOnce();
    await w.ops.reconcileOnce();
    assert.equal((await w.store.getOperation(p.operationId))?.status, 'confirmed');
    const agent = await w.store.getAgent(p.agentId);
    assert.equal(agent?.state, 'running');
    assert.equal(agent?.strategyId, 'futures-dca');
  });

  it('relays a Solflare-changed withdraw and a Solflare-changed revoke of a Futures DCA agent', async () => {
    {
      const { w, owner, sign, solflare } = await signedWorld({ flags: { ...FLAGS, futuresDca: true } });
      await w.store.insertAgent(dcaRow(owner, w.agentKey, 'stopped', new Date(w.now).toISOString()));
      w.chain = { ...w.chain, positionAuthority: w.agentKey };
      const p = await w.ops.prepareWithdraw(owner, 'ag_d', {});
      assert.equal(p.kind, 'withdraw');
      const s = await sign(solflare(p, 2));
      assert.equal((await w.ops.submit(owner, p.operationId, s.wire)).operation.status, 'submitted');
      assert.deepEqual(w.broadcasts, [s.wire]);
    }
    {
      const { w, owner, sign, solflare } = await signedWorld({ flags: { ...FLAGS, futuresDca: true } });
      await w.store.insertAgent(dcaRow(owner, w.agentKey, 'running', new Date(w.now).toISOString()));
      w.chain = { ...w.chain, positionAuthority: w.agentKey };
      const p = await w.ops.prepareRevoke(owner, 'ag_d');
      const s = await sign(solflare(p, 3));
      assert.equal((await w.ops.submit(owner, p.operationId, s.wire)).operation.status, 'submitted');
      assert.deepEqual(w.broadcasts, [s.wire]);
    }
  });

  it('names leftover take-profit or stop slots when they are the only thing in the account, and stays generic otherwise', async () => {
    const w = world({ flags: { ...FLAGS, futuresDca: true } });
    w.chain = { ...w.chain, conditionalOrders: 2 };
    await assert.rejects(w.ops.prepareDeploy(w.owner, dcaStart), (e: unknown) => {
      assert.ok(e instanceof AppError);
      assert.equal(e.code, 'main_account_not_empty');
      assert.match(e.message, /still holds 2 take-profit or stop slots .* Cancel them on phoenix\.trade/);
      return true;
    });
    w.chain = { ...w.chain, conditionalOrders: 1, nonZeroPositions: 1 };
    await assert.rejects(w.ops.prepareDeploy(w.owner, dcaStart), (e: unknown) => {
      assert.ok(e instanceof AppError);
      assert.equal(e.code, 'main_account_not_empty');
      assert.doesNotMatch(e.message, /take-profit or stop/);
      return true;
    });
  });
});

describe('Futures DCA: from the hire to the hosted worker', () => {
  const dcaDraft = { strategyId: 'futures-dca', market: 'SOL', side: 'long', shape: 'custom',
    params: { leverage: 2, stepBps: 100, stepScalePct: 100, adds: 5, baseWeight: 30, addWeight: 15, takeProfitBps: 120, stopLossBps: 1200 }, amountMicro: '20000000' };
  it('a confirmed DCA start leaves an agent row and deploy that the hosted worker resolves; the controls work on it', async () => {
    const w = world({ flags: { ...FLAGS, futuresDca: true } });
    const p = await w.ops.prepareDeploy(w.owner, dcaDraft);
    assert.equal(p.expected.swapsEnabled, false, 'swaps stay off, as Grid');
    const s = sig();
    w.txs.set(s, landed(p));
    w.chain = { ...w.chain, positionAuthority: w.agentKey, quoteMicro: 20_000_000n, swapsDisabled: true };
    const r = await w.ops.confirm(w.owner, 'deploy', null, p.operationId, [{ id: 'start-1', signature: s }]);
    assert.equal(r.operation.status, 'confirmed');
    assert.equal(r.agent.state, 'running');
    const resolved = await resolveDcaAgent({
      getAgent: (id) => w.store.getAgent(id), findDeploy: () => w.store.getOperation(p.operationId),
      getAgentWallet: async (o) => ({ owner: o, walletId: 'w1', address: w.agentKey }),
    }, p.agentId);
    assert.equal(resolved.owner, w.owner);
    assert.equal(resolved.delegate, w.agentKey);
    assert.equal(resolved.startSlot, 600n);
    assert.equal(resolved.startSignature, s);
    assert.deepEqual(resolved.draft, dcaDraft);
    // The app's controls are strategy-agnostic: they move the row the hosted worker reads.
    assert.equal((await requestPause(w.store, p.agentId))?.state, 'paused');
    assert.equal((await requestStop(w.store, p.agentId))?.state, 'stopping');
  });
  it('the DCA start refuses a draft that is not the normalized one', async () => {
    const w = world({ flags: { ...FLAGS, futuresDca: true } });
    await rejects(w.ops.prepareDeploy(w.owner, { ...dcaDraft, params: { leverage: 2 } }), 'validation_failed');
  });
});