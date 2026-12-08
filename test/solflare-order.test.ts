import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { address, AccountRole, getCompiledTransactionMessageDecoder, getCompiledTransactionMessageEncoder,
  type Instruction } from '@solana/kit';
import { checkOrderVariant, decodeOwnerWire, ORDER_GUARD, verifyOrderDebit } from '../packages/phoenix-manual/solflare-order.ts';
import { compileV0Message, computeBudgetInstructions, unsignedWireBase64 } from '../src/chain/transactions.ts';

// Synthetic order until the operator's order fixture pins the grammar (docs/specs/solflare-orders.md).
const owner = 'acmKWssXsrrnWFvGeUZ6xEK4GCx4QBmBTNipEoRPTrV';
const lifetime = { blockhash: '5Gg9897qAgU8sndJ3ovNwmMuTkUx5jkQD2uyMQDiQTLY', lastValidBlockHeight: 0n };
const lighthouse = address('L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95');
const flightIx: Instruction = {
  programAddress: address('F1ightu9cujFYo34k9CabifLrJT8qzfDVM2Q7BqhJn2W'),
  accounts: [
    { address: address(owner), role: AccountRole.WRITABLE_SIGNER },
    { address: address('2zskx2iyCvb6Stg7RBZkt1f6MrF4dpYtMG3yMvKwqtUZ'), role: AccountRole.WRITABLE },
    { address: address('EMBERpYNE6ehWmXymZZS2skiFmCa9V5dp14e1iduM5qy'), role: AccountRole.READONLY },
    { address: address('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'), role: AccountRole.READONLY },
  ],
  data: Uint8Array.from([7, 1, 2, 3]),
};
const floor = Buffer.alloc(8);
floor.writeBigUInt64LE(1_039_933n);
const guardData = Buffer.concat([Buffer.from(ORDER_GUARD.head, 'hex'), floor, Buffer.from(ORDER_GUARD.tail, 'hex')]);
const guard = (data: Uint8Array = guardData, target = owner): Instruction =>
  ({ programAddress: lighthouse, accounts: [{ address: address(target), role: AccountRole.READONLY }], data });
const compile = (ixs: Instruction[]) => compileV0Message(owner, ixs, lifetime).messageBytes;
const reviewed = compile([...computeBudgetInstructions(120_000, 100_000n), flightIx]);
const wallet = compile([...computeBudgetInstructions(140_000, 100_000n), flightIx, guard()]);
const unpack = (bytes: Uint8Array) => decodeOwnerWire(unsignedWireBase64(bytes), owner, false);
const accept = (bytes: Uint8Array) => checkOrderVariant(unpack(reviewed), unpack(bytes), owner);
const refuse = (bytes: Uint8Array) => assert.throws(() => accept(bytes), /Unsupported wallet order message/);
const decoder = getCompiledTransactionMessageDecoder(), encoder = getCompiledTransactionMessageEncoder();
const edit = (f: (m: ReturnType<typeof decoder.decode>) => ReturnType<typeof decoder.decode>) =>
  Uint8Array.from(encoder.encode(f(decoder.decode(wallet))));

test('accepts one owner-only Lighthouse assertion inserted among read-only keys with +20,000 units', () => {
  const m = decoder.decode(wallet);
  assert.ok(m.staticAccounts.indexOf(lighthouse) < m.staticAccounts.length - 1, 'inserted, not appended');
  accept(wallet);
});

test('refuses every other change to a reviewed order', () => {
  refuse(reviewed); // no change is not a variant
  refuse(compile([...computeBudgetInstructions(140_001, 100_000n), flightIx, guard()]));
  // An assertion with the compute budget untouched is no longer refused: it is Phantom's shape (docs/specs/phantom-wallet-guards.md).
  accept(compile([...computeBudgetInstructions(120_000, 100_000n), flightIx, guard()]));
  refuse(compile([...computeBudgetInstructions(140_000, 100_001n), flightIx, guard()]));
  refuse(compile([...computeBudgetInstructions(140_000, 100_000n), { ...flightIx, data: Uint8Array.from([7, 1, 2, 4]) }, guard()]));
  refuse(compile([...computeBudgetInstructions(140_000, 100_000n), flightIx, guard(), guard()]));
  refuse(compile([...computeBudgetInstructions(140_000, 100_000n), guard(), flightIx]));
  refuse(compile([...computeBudgetInstructions(140_000, 100_000n), flightIx, guard(guardData, '2zskx2iyCvb6Stg7RBZkt1f6MrF4dpYtMG3yMvKwqtUZ')]));
  for (let i = 0; i < guardData.length; i++) {
    if (i >= 4 && i < 12) continue; // the lamport floor is the only variable field
    const data = Buffer.from(guardData);
    data[i] = data[i]! ^ 1;
    refuse(compile([...computeBudgetInstructions(140_000, 100_000n), flightIx, guard(data)]));
  }
  refuse(compile([...computeBudgetInstructions(140_000, 100_000n), flightIx, guard(Buffer.concat([guardData, Buffer.of(0)]))]));
  // Memory write (discriminator 0) and a transfer at the end.
  refuse(compile([...computeBudgetInstructions(140_000, 100_000n), flightIx, guard(Buffer.alloc(26))]));
  refuse(compile([...computeBudgetInstructions(140_000, 100_000n), flightIx, {
    programAddress: address('11111111111111111111111111111111'),
    accounts: [{ address: address(owner), role: AccountRole.WRITABLE_SIGNER }], data: Uint8Array.of(2, 0, 0, 0),
  }]));
  // A read-only key made writable by the header, a key gaining write access, a changed blockhash, a reordered table.
  refuse(edit(m => ({ ...m, header: { ...m.header, numReadonlyNonSignerAccounts: m.header.numReadonlyNonSignerAccounts - 1 } })));
  refuse(edit(m => ({ ...m, header: { ...m.header, numReadonlyNonSignerAccounts: 0 } })));
  refuse(compile([...computeBudgetInstructions(140_000, 100_000n),
    { ...flightIx, accounts: flightIx.accounts!.map((a, i) => i === 2 ? { ...a, role: AccountRole.WRITABLE } : a) }, guard()]));
  refuse(edit(m => ({ ...m, lifetimeToken: m.staticAccounts[1]! as typeof m.lifetimeToken })));
  refuse(edit(m => {
    const keys = [...m.staticAccounts];
    [keys[1], keys[2]] = [keys[2]!, keys[1]!];
    return { ...m, staticAccounts: keys };
  }));
  // A redirected account in the Phoenix instruction.
  refuse(edit(m => 'instructions' in m ? { ...m, instructions: m.instructions.with(2, { ...m.instructions[2]!, accountIndices: [0, 0, 0, 0] }) } : m));
});

test('bounds the simulated wallet debit to rent or rent plus fee', () => {
  const phoenix = 'EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih';
  const w = (lamports: bigint) => ({ owner: '11111111111111111111111111111111', lamports, data: [''] });
  verifyOrderDebit(false, 5000n, [w(1_000_000n), null], [w(995_000n), null]);
  verifyOrderDebit(false, 5000n, [w(1_000_000n), null], [w(1_000_000n), null]);
  assert.throws(() => verifyOrderDebit(false, 5000n, [w(1_000_000n), null], [w(994_999n), null]));
  const cond = { owner: phoenix, lamports: 2_000_000n, data: [''] };
  verifyOrderDebit(true, 5000n, [w(10_000_000n), null], [w(7_995_000n), cond]);
  assert.throws(() => verifyOrderDebit(true, 5000n, [w(10_000_000n), cond], [w(7_995_000n), cond]));
  assert.throws(() => verifyOrderDebit(false, 5000n, [w(10_000_000n), null], [w(7_995_000n), cond]));
  assert.throws(() => verifyOrderDebit(true, 5000n, [w(10_000_000n), null], [w(7_995_000n), { ...cond, owner: '11111111111111111111111111111111' }]));
});

// The operator's capture, 2026-12-06 (unsigned messages only): a 0.0001 BTC market order refused by the client.
const fixture = JSON.parse(readFileSync(new URL('./fixtures/phoenix/solflare-first-order.json', import.meta.url), 'utf8')) as {
  owner: string; preparedMessageBase64: string; walletMessageBase64: string;
};
const envelope = (bytes: ArrayLike<number>) => unsignedWireBase64(Uint8Array.from(Array.from(bytes)));
const fromFixture = (b64: string) => decodeOwnerWire(envelope(Buffer.from(b64, 'base64')), fixture.owner, false);
const fixtureBaseline = fromFixture(fixture.preparedMessageBase64);
const fixtureWallet = fromFixture(fixture.walletMessageBase64);
const checkFixture = (m: typeof fixtureWallet.m) =>
  checkOrderVariant(fixtureBaseline, decodeOwnerWire(envelope(encoder.encode(m)), fixture.owner, false), fixture.owner);

test('accepts the real Solflare order capture and pins its hashes', () => {
  const sha = (b64: string) => createHash('sha256').update(Buffer.from(b64, 'base64')).digest('hex');
  assert.equal(sha(fixture.preparedMessageBase64), 'e7d3aee04bf9e056894cb43c2816c912ac5526ab87d504b9c5ab8b0f68053564');
  assert.equal(sha(fixture.walletMessageBase64), 'b205d66757bc6bc0eb61bbd7d4f08deff49c1835a8a34384e7bbe74309a0754f');
  checkOrderVariant(fixtureBaseline, fixtureWallet, fixture.owner);
});

test('refuses every mutation of the real capture except the lamport floor', () => {
  const m = fixtureWallet.m;
  const refused = (next: typeof m) => assert.throws(() => checkFixture(next), /Unsupported wallet order message/);
  checkFixture(m);
  refused(fixtureBaseline.m);
  refused({ ...m, lifetimeToken: m.staticAccounts[1]! as typeof m.lifetimeToken });
  refused({ ...m, instructions: m.instructions.slice(0, -1) });
  refused({ ...m, instructions: [...m.instructions, m.instructions.at(-1)!] });
  refused({ ...m, header: { ...m.header, numReadonlyNonSignerAccounts: m.header.numReadonlyNonSignerAccounts - 1 } });
  for (const [i, ix] of m.instructions.entries()) {
    const data = Uint8Array.from(ix.data!);
    for (let b = 0; b < data.length; b++) {
      if (i === m.instructions.length - 1 && b >= 4 && b < 12) continue; // the floor
      const changed = Uint8Array.from(data);
      changed[b] = changed[b]! ^ 1;
      refused({ ...m, instructions: m.instructions.with(i, { ...ix, data: changed as NonNullable<typeof ix.data> }) });
    }
    if (ix.accountIndices?.length)
      refused({ ...m, instructions: m.instructions.with(i, { ...ix, accountIndices: ix.accountIndices.map(() => ix.programAddressIndex) }) });
  }
  const guard = m.instructions.at(-1)!;
  refused({ ...m, instructions: m.instructions.with(-1, { ...guard, accountIndices: [1] }) });
  // Any other floor is accepted: Solflare sets it from the wallet balance at signing time.
  const floor = Uint8Array.from(guard.data!);
  floor.set([1, 2, 3, 4, 5, 6, 7, 8], 4);
  checkFixture({ ...m, instructions: m.instructions.with(-1, { ...guard, data: floor as NonNullable<typeof guard.data> }) });
});
