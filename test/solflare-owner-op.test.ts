// Solflare's checked change to an agent owner action (ruling 12): packages/phoenix-manual/solflare-owner-op.ts.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { address, AccountRole, getAddressEncoder, getCompiledTransactionMessageDecoder, getCompiledTransactionMessageEncoder,
  type Instruction } from '@solana/kit';
import { getAssociatedTokenAccountAddress, USDC_MINT_ADDRESS, type MintAddress } from '@ellipsis-labs/rise';
import { checkOwnerOpVariant, decodeOwnerOpWire } from '../packages/phoenix-manual/solflare-owner-op.ts';
import { compileV0Message, computeBudgetInstructions, unsignedWireBase64 } from '../src/chain/transactions.ts';

const lighthouse = address('L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95');
const phoenixMint = address('PhUsd11YkbjSaWjFncfAAmatntsjx3MgDR9B6g1ks3A') as MintAddress;
const envelope = (bytes: ArrayLike<number>) => unsignedWireBase64(Uint8Array.from(Array.from(bytes)));
const decode = (bytes: ArrayLike<number>, owner: string) => decodeOwnerOpWire(envelope(bytes), owner, false);

test("accepts the operator's real Solflare captures: one assertion on an order, three on a deposit", async () => {
  for (const [file, guards] of [['solflare-first-order', 1], ['solflare-first-deposit', 3]] as const) {
    const f = JSON.parse(readFileSync(new URL('./fixtures/phoenix/' + file + '.json', import.meta.url), 'utf8')) as
      { owner: string; preparedMessageBase64: string; walletMessageBase64: string };
    const prepared = decode(Buffer.from(f.preparedMessageBase64, 'base64'), f.owner);
    const wallet = decode(Buffer.from(f.walletMessageBase64, 'base64'), f.owner);
    assert.equal(await checkOwnerOpVariant(prepared, wallet, f.owner), guards, file);
    await assert.rejects(checkOwnerOpVariant(prepared, prepared, f.owner), /Unsupported wallet transaction/, file + ' unchanged');
  }
});

// A synthetic start transaction: compute budget, then a delegate-like instruction on the owner and a writable trader.
const owner = 'acmKWssXsrrnWFvGeUZ6xEK4GCx4QBmBTNipEoRPTrV';
const trader = '2zskx2iyCvb6Stg7RBZkt1f6MrF4dpYtMG3yMvKwqtUZ';
const lifetime = { blockhash: '5Gg9897qAgU8sndJ3ovNwmMuTkUx5jkQD2uyMQDiQTLY', lastValidBlockHeight: 0n };
const delegate: Instruction = {
  programAddress: address('EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih'),
  accounts: [{ address: address(owner), role: AccountRole.WRITABLE_SIGNER }, { address: address(trader), role: AccountRole.WRITABLE }],
  data: Uint8Array.from([9, 1, 2, 3]),
};
const floor = (v: bigint) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(v); return b; };
const solGuard = Buffer.concat([Buffer.from('06050300', 'hex'), floor(1_039_933n), Buffer.from('0403000001000000000000000000', 'hex')]);
const tokenGuard = Buffer.concat([Buffer.from('0a05060802', 'hex'), floor(0n), Buffer.from('040300000600000000000000000001', 'hex'),
  Buffer.from(getAddressEncoder().encode(address(owner))), Buffer.from('00070000', 'hex')]);
const guard = (target: string, data: Uint8Array): Instruction =>
  ({ programAddress: lighthouse, accounts: [{ address: address(target), role: AccountRole.READONLY }], data });
const compile = (ixs: Instruction[], payer = owner, life = lifetime) => compileV0Message(payer, ixs, life).messageBytes;
const reviewed = compile([...computeBudgetInstructions(120_000, 100_000n), delegate]);
const check = (bytes: Uint8Array) => checkOwnerOpVariant(decode(reviewed, owner), decode(bytes, owner), owner);
const refuse = (bytes: Uint8Array, why: string) => assert.rejects(check(bytes), /Unsupported wallet transaction/, why);

test('accepts the wallet guard alone (+20,000) and with the token-account guards (+20,000 each)', async () => {
  const usdcAta = await getAssociatedTokenAccountAddress(address(owner), USDC_MINT_ADDRESS as MintAddress);
  const phoenixAta = await getAssociatedTokenAccountAddress(address(owner), phoenixMint);
  assert.equal(await check(compile([...computeBudgetInstructions(140_000, 100_000n), delegate, guard(owner, solGuard)])), 1);
  assert.equal(await check(compile([...computeBudgetInstructions(160_000, 100_000n), delegate, guard(owner, solGuard), guard(usdcAta, tokenGuard)])), 2);
  assert.equal(await check(compile([...computeBudgetInstructions(180_000, 100_000n), delegate, guard(owner, solGuard),
    guard(phoenixAta, tokenGuard), guard(usdcAta, tokenGuard)])), 3);
});

test('refuses every other change to a reviewed owner action', async () => {
  const usdcAta = await getAssociatedTokenAccountAddress(address(owner), USDC_MINT_ADDRESS as MintAddress);
  const cu = (n: number) => computeBudgetInstructions(n, 100_000n);
  await refuse(reviewed, 'no change is not a variant');
  await refuse(compile([...cu(140_001), delegate, guard(owner, solGuard)]), 'compute units off by one');
  // An assertion with the compute budget untouched is no longer refused: it is Phantom's shape (docs/specs/phantom-wallet-guards.md).
  assert.equal(await check(compile([...cu(120_000), delegate, guard(owner, solGuard)])), 1);
  await refuse(compile([...computeBudgetInstructions(140_000, 100_001n), delegate, guard(owner, solGuard)]), 'unit price changed');
  await refuse(compile([...cu(140_000), { ...delegate, data: Uint8Array.from([9, 1, 2, 4]) }, guard(owner, solGuard)]), 'data changed');
  await refuse(compile([...cu(140_000), { ...delegate, accounts: [delegate.accounts![0]!, { address: address(usdcAta), role: AccountRole.WRITABLE }] },
    guard(owner, solGuard)]), 'account changed');
  await refuse(compile([...cu(140_000), guard(owner, solGuard), delegate]), 'guard not at the end');
  await refuse(compile([...cu(160_000), delegate, guard(owner, solGuard), guard(owner, solGuard)]), 'same account guarded twice');
  await refuse(compile([...cu(140_000), delegate, guard(usdcAta, tokenGuard)]), 'token guard without the wallet guard');
  await refuse(compile([...cu(140_000), delegate, guard(trader, solGuard)]), 'guard on another account');
  await refuse(compile([...cu(140_000), delegate, guard(owner, tokenGuard)]), 'token template on the wallet');
  await refuse(compile([...cu(200_000), delegate, guard(owner, solGuard), guard(usdcAta, tokenGuard), guard(usdcAta, tokenGuard), guard(owner, solGuard)]), 'four guards');
  await refuse(compile([...cu(140_000), delegate, guard(owner, solGuard), { ...delegate, data: Uint8Array.from([1]) }]), 'extra non-guard instruction');
  await refuse(compile([...cu(140_000), delegate, guard(owner, solGuard)], owner, { ...lifetime, blockhash: '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin' }), 'blockhash changed');
  for (let i = 0; i < solGuard.length; i++) {
    if (i >= 4 && i < 12) continue; // the lamport floor is the only variable field
    const data = Buffer.from(solGuard);
    data[i] = data[i]! ^ 1;
    await refuse(compile([...cu(140_000), delegate, guard(owner, data)]), 'guard byte ' + i);
  }
  // A recompiled message that turns a read-only key writable is refused even with a valid guard.
  const decoder = getCompiledTransactionMessageDecoder(), encoder = getCompiledTransactionMessageEncoder();
  const valid = decoder.decode(compile([...cu(140_000), delegate, guard(owner, solGuard)]));
  const promoted = Uint8Array.from(encoder.encode({ ...valid, header: { ...valid.header, numReadonlyNonSignerAccounts: valid.header.numReadonlyNonSignerAccounts - 1 } }));
  await refuse(promoted, 'a read-only key made writable');
});
