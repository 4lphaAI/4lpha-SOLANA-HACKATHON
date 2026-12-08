import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { getAssociatedTokenAccountAddress, USDC_MINT_ADDRESS, type MintAddress } from '@ellipsis-labs/rise';
import { getAddressEncoder } from '@solana/kit';
import { createMemoryStore } from '../src/store/memory.ts';
import { createMemoryOwnerOps } from '../src/store/owner-ops.ts';
import { createMemoryExecutionStore } from '../src/store/execution.ts';
import { manualRoutes } from '../src/http/manual-orders.ts';
import { loadConfig } from '../src/config/env.ts';
import { fail } from '../src/http/envelope.ts';
import type { AppDeps } from '../src/http/app.ts';
import { getCompiledTransactionMessageEncoder } from '@solana/kit';
import { checkDepositVariant, decodeDepositWire } from '../packages/phoenix-manual/solflare-deposit.ts';
import { address, AccountRole, generateKeyPair, getAddressFromPublicKey, getBase64EncodedWireTransaction,
  getTransactionDecoder, signTransaction, type Instruction } from '@solana/kit';
import { compileV0Message, computeBudgetInstructions, messageHashHex, PLACEHOLDER_LIFETIME, unsignedWireBase64 } from '../src/chain/transactions.ts';
import { createManualVenue } from '../src/venue/phoenix/manual.ts';

test('the exact-hash verifier continues to refuse a genuinely signed wallet variant', async () => {
  const keys = await generateKeyPair();
  const owner = await getAddressFromPublicKey(keys.publicKey);
  const venue = createManualVenue('https://rpc.invalid', 'https://venue.invalid', owner);
  const prefix = computeBudgetInstructions(110000, 100000n);
  const compile = (instructions: Instruction[]) => compileV0Message(owner, instructions, PLACEHOLDER_LIFETIME).messageBytes;
  const original = compile(prefix);
  const hash = messageHashHex(original);
  async function signedWire(bytes: Uint8Array) {
    const unsigned = getTransactionDecoder().decode(Buffer.from(unsignedWireBase64(bytes), 'base64'));
    return getBase64EncodedWireTransaction(await signTransaction([keys], unsigned));
  }
  assert.ok(await venue.checkSigned(owner, await signedWire(original), hash));
  // Public example from another transaction. This does not identify the cause of the incident.
  const changed = compile([...prefix, {
    programAddress: address('L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95'),
    accounts: [{ address: owner, role: AccountRole.READONLY }],
    data: Buffer.from('06040300291f0f01000000000403000001000000000000000000', 'hex'),
  }]);
  await assert.rejects(venue.checkSigned(owner, await signedWire(changed), hash), /different transaction/);
});

const fixture = JSON.parse(readFileSync(new URL('./fixtures/phoenix/solflare-first-deposit.json', import.meta.url),'utf8')) as {
  owner: string; preparedMessageBase64: string; walletMessageBase64: string;
};
const envelope = (bytes: ArrayLike<number>) => Buffer.concat([Buffer.from([1]), Buffer.alloc(64), Buffer.from(Array.from(bytes))]).toString('base64');
const unpack = (s: string) => decodeDepositWire(envelope(Buffer.from(s,'base64')), fixture.owner, false);
const baseline = unpack(fixture.preparedMessageBase64);
const received = unpack(fixture.walletMessageBase64);
const check = async (m: typeof received.m) => {
  const bytes = getCompiledTransactionMessageEncoder().encode(m);
  await checkDepositVariant(baseline, decodeDepositWire(envelope(bytes), fixture.owner, false), fixture.owner);
};
test('accepts the operator fixture and bounds changes to 6000 lamports and the three exact wallet assertions', async () => {
  await checkDepositVariant(baseline, received, fixture.owner);
  const m = received.m;
  await assert.rejects(check({ ...m, lifetimeToken: baseline.m.staticAccounts[1]! as typeof m.lifetimeToken }));
  await assert.rejects(check({ ...m, instructions: m.instructions.slice(0,-1) }));
  await assert.rejects(check({ ...m, instructions: [...m.instructions, m.instructions.at(-1)!] }));
  await assert.rejects(check({ ...m, header: { ...m.header, numReadonlyNonSignerAccounts: m.header.numReadonlyNonSignerAccounts - 1 } }));
  for (const [i,ix] of m.instructions.entries()) {
    const data = Uint8Array.from(ix.data!);
    // Unit price and limit, all deposit bodies, and fixed assertion payload fields.
    data[data.length - 1] = data[data.length - 1]! ^ 1;
    const changed = m.instructions.with(i, { ...ix, data: data as NonNullable<typeof ix.data> });
    await assert.rejects(check({ ...m, instructions: changed }));
    if (ix.accountIndices?.length) {
      const redirected = m.instructions.with(i, { ...ix, accountIndices: ix.accountIndices.map(() => ix.programAddressIndex) });
      await assert.rejects(check({ ...m, instructions: redirected }));
    }
  }
  const guard = m.instructions.at(-1)!;
  for (const data of [Uint8Array.of(0), Uint8Array.of(1), Uint8Array.from([...guard.data!, 0])])
    await assert.rejects(check({ ...m, instructions: m.instructions.with(-1, { ...guard, data: data as NonNullable<typeof guard.data> }) }));
  await assert.rejects(check({ ...m, instructions: m.instructions.with(-1,{ ...guard, accountIndices: [0,1] }) }));
  await assert.rejects(check(baseline.m));
});
test('requires one canonical envelope, only static used keys and the intended payer', () => {
  const wire = received.wire;
  assert.throws(() => decodeDepositWire(wire + '=', fixture.owner, false));
  assert.throws(() => decodeDepositWire(wire, fixture.owner, true));
  assert.throws(() => decodeDepositWire(wire, received.m.staticAccounts[1]!, false));
  const raw = Buffer.from(wire,'base64');
  for (const changed of [Buffer.concat([raw, Buffer.from([0])]), Buffer.concat([Buffer.from([129,0]), raw.subarray(1)]),
    Buffer.concat([Buffer.from([2]), Buffer.alloc(64), raw.subarray(1)])])
    assert.throws(() => decodeDepositWire(changed.toString('base64'),fixture.owner,false));
});

test('binds only an enabled verified deposit; failed simulation, expiry, races, retries and lost replies cannot relay a second variant', async () => {
  const keys = await generateKeyPair(), owner = await getAddressFromPublicKey(keys.publicKey);
  const canonical = await getAssociatedTokenAccountAddress(owner, address('PhUsd11YkbjSaWjFncfAAmatntsjx3MgDR9B6g1ks3A') as MintAddress);
  const usdc = await getAssociatedTokenAccountAddress(owner, USDC_MINT_ADDRESS as MintAddress);
  const replacements = new Map([[baseline.m.staticAccounts[0]!, owner], [baseline.m.staticAccounts[5]!, canonical], [baseline.m.staticAccounts[8]!, usdc]]);
  const message = (m: typeof baseline.m) => Uint8Array.from(getCompiledTransactionMessageEncoder().encode({
    ...m, staticAccounts: m.staticAccounts.map(k => replacements.get(k) ?? k),
    instructions: m.instructions.map(ix => {
      if (ix.data?.length !== 64 || m.staticAccounts[ix.programAddressIndex] !== 'L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95') return ix;
      const data = Uint8Array.from(ix.data);
      data.set(getAddressEncoder().encode(owner),28);
      return { ...ix, data: data as NonNullable<typeof ix.data> };
    }),
  }));
  const a = message(baseline.m), b = message(received.m);
  const wire = async (m: Uint8Array) => getBase64EncodedWireTransaction(await signTransaction([keys],
    getTransactionDecoder().decode(Buffer.from(envelope(m),'base64'))));
  const exact = await wire(a), augmented = await wire(b);
  const store = createMemoryStore(), ops = createMemoryOwnerOps(store,createMemoryExecutionStore());
  const time = Date.now(), at = new Date(time).toISOString(), expiresAt = new Date(time+60000).toISOString();
  const token = 'd'.repeat(64);
  await store.createOwnerSession('fixture', createHash('sha256').update(token).digest('hex'), owner, time+600000,time);
  const id = 'manual_'+randomUUID();
  await store.insertOperation({operationId:id,kind:'manual_deposit',owner,agentId:'',requestHash:'fixture',status:'awaiting_signatures',
    createdAt:at,updatedAt:at,expiresAt,baseline:{traderExists:true,positionAuthority:owner,quoteCollateralRaw:null,latestTraderSignature:null,readAtSlot:'1'},
    prepared:{bindDeposit:true,walletAssertions:true,amountMicro:'5000000',transactions:[{base64:envelope(a)}]},
    transactions:[{id:'manual-1',messageHash:messageHashHex(a),lastValidBlockHeight:'100',signature:null,landed:false,error:null}]});
  const venue = createManualVenue('https://rpc.invalid','https://venue.invalid',owner);
  let simulations = 0, sends = 0, rejectSim = false, height = 99n;
  const d = {store,ownerOps:{},now:()=>time,config:loadConfig({SIWS_DOMAIN:'test.example',SESSION_SECRET:'e'.repeat(40)}),
    manual:{enabled:true,ops,walletAssertions:false,venue:{...venue,
      async verifyDepositVariant(...args: Parameters<typeof venue.verifyDepositVariant>) {
        const [wallet,amount,stored,hash,actual] = args;
        assert.equal(amount,5000000n); assert.equal(hash,messageHashHex(a));
        await checkDepositVariant(decodeDepositWire(stored,wallet,false),actual.candidate,wallet);
        simulations++; if (rejectSim) throw Error('fixture RPC unavailable');
      },
      fundingState:async()=>({registered:true,depositEnabled:true,delegated:false}),rpc:{...venue.rpc,blockHeight:async()=>height},
      async broadcast(sent: string) {
        sends++; assert.equal(sent,augmented);
        const bound=(await ops.getOperation(id))!;
        assert.equal(bound.status,'submitted'); assert.equal(bound.transactions[0]!.depositBinding?.hash,messageHashHex(b));
        assert.equal(bound.transactions[0]!.depositBinding?.messageBase64,Buffer.from(b).toString('base64'));
        throw Error('reply lost');
      }}}};
  const app = new Hono();
  app.onError((e,c)=>{const r=fail(e);return c.json(r.body,r.status);});
  app.route('/v1/manual',manualRoutes(d as unknown as AppDeps));
  const submit=(v: string)=>app.request('/v1/manual/submit',{method:'POST',headers:{origin:'https://test.example',
    cookie:'__Host-4lpha-session='+token,'content-type':'application/json'},body:JSON.stringify({operationId:id,wire:v})});
  assert.equal((await submit(augmented)).status,400); assert.equal(simulations,0);
  d.manual.walletAssertions=true; rejectSim=true;
  assert.ok((await submit(augmented)).status>=400); assert.equal((await ops.getOperation(id))?.status,'awaiting_signatures');
  rejectSim=false; height=101n; assert.equal((await submit(augmented)).status,410);
  assert.equal(sends,0); height=99n;
  assert.ok((await Promise.all([submit(augmented),submit(augmented)])).some(r=>r.status===200));
  assert.equal((await submit(augmented)).status,200); assert.equal((await submit(exact)).status,409);
  assert.equal(sends,1);
});
