// The wallet-neutral guard grammar (packages/phoenix-manual/wallet-guards.ts, docs/specs/phantom-wallet-guards.md):
// Phantom's real order capture, Phantom-style variants of the Solflare captures for a deposit and an owner action, and
// every refusal. Offline: no RPC, no signature.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { address, AccountRole, getAddressEncoder, getCompiledTransactionMessageDecoder, getCompiledTransactionMessageEncoder,
  type Instruction } from '@solana/kit';
import { checkWalletGuards, LIGHTHOUSE_ASSERTIONS, LIGHTHOUSE_PROGRAM, MAX_GUARD_DATA, MAX_WALLET_GUARDS, WalletGuardError,
} from '../packages/phoenix-manual/wallet-guards.ts';
import { checkOrderVariant, decodeOwnerWire } from '../packages/phoenix-manual/solflare-order.ts';
import { checkDepositVariant, decodeDepositWire } from '../packages/phoenix-manual/solflare-deposit.ts';
import { checkOwnerOpVariant, decodeOwnerOpWire } from '../packages/phoenix-manual/solflare-owner-op.ts';
import { compileV0Message, computeBudgetInstructions, unsignedWireBase64 } from '../src/chain/transactions.ts';

const decoder = getCompiledTransactionMessageDecoder(), encoder = getCompiledTransactionMessageEncoder();
type Message = Extract<ReturnType<typeof decoder.decode>, { version: 0 }>;
const decode = (bytes: Uint8Array): Message => {
  const m = decoder.decode(bytes);
  if (m.version !== 0) throw new Error('v0 only');
  return m;
};
type Ix = Message['instructions'][number];
const PHOENIX = 'EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih';
const load = (name: string) => JSON.parse(readFileSync(new URL('./fixtures/phoenix/' + name + '.json', import.meta.url), 'utf8')) as
  { owner: string; preparedMessageBase64: string; walletMessageBase64: string };
const bytesOf = (b64: string) => Uint8Array.from(Buffer.from(b64, 'base64'));
const encode = (m: Message) => Uint8Array.from(encoder.encode(m));
const envelope = (bytes: Uint8Array) => unsignedWireBase64(bytes);
const data = (d: ArrayLike<number>) => Uint8Array.from(Array.from(d)) as unknown as NonNullable<Ix['data']>;
const hex = (h: string) => Buffer.from(h, 'hex');
const u64 = (v: bigint) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(v); return b; };
/** Phantom's two guards as captured: the owning program of an account, and a lamport floor on the wallet. */
const ownerAssertion = (program: string) => Buffer.concat([hex('06040102'), Buffer.from(getAddressEncoder().encode(address(program))), hex('00')]);
const lamportFloor = (floor: bigint) => Buffer.concat([hex('06040300'), u64(floor), hex('0403000001000000000000000000')]);

/**
 * A reviewed message as Phantom returns it: recompiled (other key order, Lighthouse among the read-only keys), an
 * owner assertion on writable accounts after the compute budget, the lamport floor at the end, compute budget as it was.
 */
function phantom(prepared: Uint8Array, ownerGuards = 8): Message {
  const m = decode(prepared);
  const n = m.staticAccounts.length, writableEnd = n - m.header.numReadonlyNonSignerAccounts;
  const writable = m.staticAccounts.slice(1, writableEnd), readonly = m.staticAccounts.slice(writableEnd);
  const keys = [m.staticAccounts[0]!, ...[...writable].reverse(), readonly[0]!, address(LIGHTHOUSE_PROGRAM), ...readonly.slice(1)];
  const at = (i: number) => keys.indexOf(m.staticAccounts[i]!);
  const moved: Ix[] = m.instructions.map((ix) => ({ ...ix, programAddressIndex: at(ix.programAddressIndex), accountIndices: (ix.accountIndices ?? []).map(at) }));
  const lh = keys.indexOf(address(LIGHTHOUSE_PROGRAM));
  const guards: Ix[] = writable.slice(0, ownerGuards).map((k) => ({ programAddressIndex: lh, accountIndices: [keys.indexOf(k)], data: data(ownerAssertion(PHOENIX)) }));
  const floor: Ix = { programAddressIndex: lh, accountIndices: [0], data: data(lamportFloor(66_111_788n)) };
  return { ...m, staticAccounts: keys, header: { ...m.header, numReadonlyNonSignerAccounts: m.header.numReadonlyNonSignerAccounts + 1 },
    instructions: [...moved.slice(0, 2), ...guards, ...moved.slice(2), floor] };
}

// --- The operator's real Phantom capture, 2026-12-07 (unsigned messages only): a 0.03 SOL market order. ---
const real = load('phantom-first-order');
const P = decode(bytesOf(real.preparedMessageBase64)), W = decode(bytesOf(real.walletMessageBase64));
const PINNED = { prepared: 'dd1f848c131da0ab529f570ebd14250d95c9ff7ee3469e659b5b9bcd6d0edcea', wallet: 'f7f6ff971d8afd9b3731a6ffd481ad19e66b1e34ae7480175b64848b029745c8' };
const lhIndex = W.staticAccounts.indexOf(address(LIGHTHOUSE_PROGRAM));
const isGuard = (ix: Ix) => ix.programAddressIndex === lhIndex;
const orderWire = (m: Message) => decodeOwnerWire(envelope(encode(m)), real.owner, false);

test('accepts the real Phantom order capture and pins its hashes and shape', async () => {
  const sha = (b64: string) => createHash('sha256').update(Buffer.from(b64, 'base64')).digest('hex');
  assert.equal(sha(real.preparedMessageBase64), PINNED.prepared);
  assert.equal(sha(real.walletMessageBase64), PINNED.wallet);
  assert.equal(W.instructions.length, 12);
  assert.equal(W.instructions.filter(isGuard).length, 9);
  // The compute budget is untouched and the keys came back in another order (a recompile).
  assert.deepEqual(W.instructions.slice(0, 2).map((ix) => Buffer.from(ix.data!).toString('hex')), P.instructions.slice(0, 2).map((ix) => Buffer.from(ix.data!).toString('hex')));
  assert.notDeepEqual(W.staticAccounts.filter((k) => k !== LIGHTHOUSE_PROGRAM), P.staticAccounts);
  assert.equal(checkWalletGuards(P, W, real.owner), 9);
  // Every flow that reads an owner-only message accepts it through its own entry point.
  checkOrderVariant(orderWire(P), orderWire(W), real.owner);
  assert.equal(await checkOwnerOpVariant(decodeOwnerOpWire(envelope(encode(P)), real.owner, false), decodeOwnerOpWire(envelope(encode(W)), real.owner, false), real.owner), 9);
});

/** Refused by the grammar itself, and by the order entry point (its strict decode or the grammar). */
function refused(next: Message, why: string, baseline: Message = P) {
  assert.throws(() => checkWalletGuards(baseline, next, real.owner), WalletGuardError, why);
  assert.throws(() => checkOrderVariant(orderWire(baseline), orderWire(next), real.owner), /Unsupported wallet order message/, why + ' (order)');
}
const withIx = (i: number, f: (ix: Ix) => Ix, m: Message = W): Message => ({ ...m, instructions: m.instructions.with(i, f(m.instructions[i]!)) });
const firstGuard = W.instructions.findIndex(isGuard), mainIx = W.instructions.findIndex((ix, i) => i > 1 && !isGuard(ix));

test('refuses Lighthouse instructions that are not assertions, on new accounts, too long or too many', () => {
  // MemoryWrite (0), MemoryClose (1) and every byte outside the assertion whitelist.
  for (let d = 0; d < 256; d++) {
    if (LIGHTHOUSE_ASSERTIONS.has(d)) continue;
    const changed = Buffer.from(W.instructions[firstGuard]!.data!);
    changed[0] = d;
    assert.throws(() => checkWalletGuards(P, withIx(firstGuard, (ix) => ({ ...ix, data: data(changed) })), real.owner), /not an assertion/, 'discriminator ' + d);
  }
  assert.deepEqual([...LIGHTHOUSE_ASSERTIONS].sort((a, b) => a - b), Array.from({ length: 16 }, (_, i) => i + 2));
  refused(withIx(firstGuard, (ix) => ({ ...ix, data: data(Buffer.alloc(37)) })), 'MemoryWrite');
  refused(withIx(firstGuard, (ix) => ({ ...ix, data: data(Buffer.concat([Buffer.of(1), Buffer.alloc(36)])) })), 'MemoryClose');
  refused(withIx(firstGuard, (ix) => ({ ...ix, data: data([]) })), 'no data');
  refused(withIx(firstGuard, (ix) => ({ ...ix, data: data(Buffer.concat([Buffer.of(6), Buffer.alloc(MAX_GUARD_DATA)])) })), 'data over the bound');
  checkWalletGuards(P, withIx(firstGuard, (ix) => ({ ...ix, data: data(Buffer.concat([Buffer.of(6), Buffer.alloc(MAX_GUARD_DATA - 1)])) })), real.owner);
  // A Lighthouse instruction on an account the reviewed message does not have, on Lighthouse itself, or on four accounts.
  const stranger = address('So11111111111111111111111111111111111111112');
  const added: Message = { ...W, staticAccounts: [...W.staticAccounts, stranger],
    header: { ...W.header, numReadonlyNonSignerAccounts: W.header.numReadonlyNonSignerAccounts + 1 } };
  refused(withIx(firstGuard, (ix) => ({ ...ix, accountIndices: [W.staticAccounts.length] }), added), 'assertion on a new account');
  refused(withIx(firstGuard, (ix) => ({ ...ix, accountIndices: [lhIndex] })), 'assertion on Lighthouse itself');
  refused(withIx(firstGuard, (ix) => ({ ...ix, accountIndices: [1, 2, 3, 4] })), 'four accounts');
  // The bound: 32 assertions pass, 33 do not (the grammar alone: such a message is past the wire size anyway).
  const clock: Ix = { programAddressIndex: lhIndex, accountIndices: [], data: data([15, 4, 0]) };
  const more = (n: number): Message => ({ ...W, instructions: [...W.instructions, ...Array.from({ length: n }, () => clock)] });
  assert.equal(checkWalletGuards(P, more(MAX_WALLET_GUARDS - 9), real.owner), MAX_WALLET_GUARDS);
  assert.throws(() => checkWalletGuards(P, more(MAX_WALLET_GUARDS - 8), real.owner), /too many assertions/);
});

test('refuses a new signer, any privilege change, a new key and a changed blockhash or fee payer', () => {
  const header = (h: Partial<Message['header']>): Message => ({ ...W, header: { ...W.header, ...h } });
  refused(header({ numSignerAccounts: 2 }), 'a second signer');
  refused(header({ numReadonlySignerAccounts: 1 }), 'the owner made read-only');
  refused(header({ numReadonlyNonSignerAccounts: W.header.numReadonlyNonSignerAccounts - 1 }), 'a read-only key made writable');
  refused(header({ numReadonlyNonSignerAccounts: W.header.numReadonlyNonSignerAccounts + 1 }), 'a writable key made read-only');
  refused(header({ numReadonlyNonSignerAccounts: 0 }), 'every key writable');
  // Lighthouse placed among the writable keys (it trades places with the last writable key, which becomes read-only).
  const writableEnd = W.staticAccounts.length - W.header.numReadonlyNonSignerAccounts;
  const keys = [...W.staticAccounts];
  [keys[writableEnd - 1], keys[lhIndex]] = [keys[lhIndex]!, keys[writableEnd - 1]!];
  assert.throws(() => checkWalletGuards(P, { ...W, staticAccounts: keys }, real.owner), WalletGuardError, 'Lighthouse writable');
  refused({ ...W, lifetimeToken: W.staticAccounts[1]! as unknown as Message['lifetimeToken'] }, 'blockhash');
  const swapped = [...W.staticAccounts];
  [swapped[0], swapped[1]] = [swapped[1]!, swapped[0]!];
  assert.throws(() => checkWalletGuards(P, { ...W, staticAccounts: swapped }, real.owner), /fee payer/);
  assert.throws(() => orderWire({ ...W, staticAccounts: swapped }), /Unsupported wallet order message/);
  // A key the reviewed message does not have, used by an added instruction of another program.
  const system = address('11111111111111111111111111111111');
  const extraKey: Message = { ...W, staticAccounts: [...W.staticAccounts, system],
    header: { ...W.header, numReadonlyNonSignerAccounts: W.header.numReadonlyNonSignerAccounts + 1 } };
  refused({ ...extraKey, instructions: [...W.instructions, { programAddressIndex: W.staticAccounts.length, accountIndices: [0, 1], data: data([2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]) }] },
    'a transfer by the System program');
});

test('refuses a modified, reordered, removed or added instruction, and any compute budget change', () => {
  // Every byte of every original instruction, the compute budget included.
  for (const [i, ix] of W.instructions.entries()) {
    if (isGuard(ix)) continue;
    for (let b = 0; b < ix.data!.length; b++) {
      const changed = Buffer.from(ix.data!);
      changed[b] = changed[b]! ^ 1;
      assert.throws(() => checkWalletGuards(P, withIx(i, (x) => ({ ...x, data: data(changed) })), real.owner), WalletGuardError, 'instruction ' + i + ' byte ' + b);
    }
  }
  // Solflare's compute rule does not apply to this shape: +20,000 per assertion is refused here.
  const limit = Buffer.from(W.instructions[0]!.data!);
  limit.writeUInt32LE(limit.readUInt32LE(1) + 20_000 * 9, 1);
  refused(withIx(0, (ix) => ({ ...ix, data: data(limit) })), 'compute limit raised');
  // Accounts of the order redirected, extended or cut.
  const order = W.instructions[mainIx]!, accounts = [...order.accountIndices!];
  refused(withIx(mainIx, (ix) => ({ ...ix, accountIndices: [accounts[1]!, accounts[0]!, ...accounts.slice(2)] })), 'accounts in another order');
  refused(withIx(mainIx, (ix) => ({ ...ix, accountIndices: accounts.slice(0, -1) })), 'an account dropped');
  refused(withIx(mainIx, (ix) => ({ ...ix, accountIndices: [...accounts, 0] })), 'an account added');
  refused(withIx(mainIx, (ix) => ({ ...ix, programAddressIndex: W.instructions[0]!.programAddressIndex })), 'another program');
  // Order of the original instructions.
  const reorder = (f: (list: Ix[]) => Ix[]): Message => ({ ...W, instructions: f([...W.instructions]) });
  refused(reorder((l) => [l[1]!, l[0]!, ...l.slice(2)]), 'compute budget instructions swapped');
  refused(reorder((l) => [l[mainIx]!, ...l.filter((_, i) => i !== mainIx)]), 'the order moved before the compute budget');
  // Removed and added.
  refused(reorder((l) => l.filter((_, i) => i !== mainIx)), 'the order removed');
  refused(reorder((l) => l.filter((_, i) => i !== 1)), 'the unit price removed');
  refused(reorder((l) => [...l, l[mainIx]!]), 'the order twice');
  refused(reorder((l) => [...l, { programAddressIndex: l[0]!.programAddressIndex, accountIndices: [], data: data([2, 0, 0, 0, 0]) }]), 'an extra compute budget instruction');
  // Nothing added at all: the reviewed message itself, and a bare recompile of it.
  refused(P, 'unchanged');
  const bare = phantom(encode(P), 0);
  assert.throws(() => checkWalletGuards(P, { ...bare, instructions: bare.instructions.slice(0, -1), staticAccounts: bare.staticAccounts.filter((k) => k !== LIGHTHOUSE_PROGRAM),
    header: P.header }, real.owner), WalletGuardError, 'recompiled without an assertion');
  // A baseline that already holds Lighthouse is never a baseline.
  assert.throws(() => checkWalletGuards(W, W, real.owner), WalletGuardError);
});

// --- Phantom-style variants of the Solflare captures: a deposit and an owner action. ---
const depositFixture = load('solflare-first-deposit');
const depositPrepared = bytesOf(depositFixture.preparedMessageBase64);
const depositWire = (bytes: Uint8Array) => decodeDepositWire(envelope(bytes), depositFixture.owner, false);
// As many owner assertions as fit in a 1,232-byte transaction, as Phantom does.
function fitting(prepared: Uint8Array) {
  for (let n = 8; n >= 0; n--) {
    const m = phantom(prepared, n);
    if (encode(m).length + 65 <= 1232) return m;
  }
  throw new Error('no room');
}

test('accepts a Phantom-style deposit: owner assertions before the deposit, a lamport floor after, compute budget unchanged', async () => {
  const m = fitting(depositPrepared), guards = m.instructions.filter((ix) => m.staticAccounts[ix.programAddressIndex] === LIGHTHOUSE_PROGRAM).length;
  assert.ok(guards >= 2, 'at least one owner assertion and the floor');
  await checkDepositVariant(depositWire(depositPrepared), depositWire(encode(m)), depositFixture.owner);
  // Solflare's own capture still passes through its exact grammar.
  await checkDepositVariant(depositWire(depositPrepared), depositWire(bytesOf(depositFixture.walletMessageBase64)), depositFixture.owner);
  const no = (next: Message, why: string) => assert.rejects(async () => checkDepositVariant(depositWire(depositPrepared), depositWire(encode(next)), depositFixture.owner),
    /Unsupported wallet deposit message/, why);
  const g = m.instructions.findIndex((ix) => m.staticAccounts[ix.programAddressIndex] === LIGHTHOUSE_PROGRAM);
  await no(withIx(g, (ix) => ({ ...ix, data: data(Buffer.alloc(37)) }), m), 'MemoryWrite');
  await no({ ...m, lifetimeToken: m.staticAccounts[1]! as unknown as Message['lifetimeToken'] }, 'blockhash');
  await no({ ...m, header: { ...m.header, numReadonlyNonSignerAccounts: m.header.numReadonlyNonSignerAccounts - 1 } }, 'privilege');
  const limit = Buffer.from(m.instructions[0]!.data!);
  limit.writeUInt32LE(limit.readUInt32LE(1) + 60_000, 1);
  await no(withIx(0, (ix) => ({ ...ix, data: data(limit) }), m), 'compute limit raised in the Phantom shape');
  const body = m.instructions.findIndex((ix, i) => i > 1 && m.staticAccounts[ix.programAddressIndex] !== LIGHTHOUSE_PROGRAM);
  const changed = Buffer.from(m.instructions[body]!.data!);
  changed[changed.length - 1] = changed[changed.length - 1]! ^ 1;
  await no(withIx(body, (ix) => ({ ...ix, data: data(changed) }), m), 'deposit data changed');
  await no({ ...m, instructions: m.instructions.filter((_, i) => i !== body) }, 'a deposit instruction removed');
  await no(phantomWithout(depositPrepared), 'no assertion');
});
/** The recompile alone: Lighthouse and its assertions left out. */
function phantomWithout(prepared: Uint8Array): Message {
  const m = phantom(prepared, 0), lh = m.staticAccounts.indexOf(address(LIGHTHOUSE_PROGRAM));
  const at = (i: number) => (i > lh ? i - 1 : i);
  return { ...m, staticAccounts: m.staticAccounts.filter((_, i) => i !== lh),
    header: { ...m.header, numReadonlyNonSignerAccounts: m.header.numReadonlyNonSignerAccounts - 1 },
    instructions: m.instructions.slice(0, -1).map((ix) => ({ ...ix, programAddressIndex: at(ix.programAddressIndex), accountIndices: (ix.accountIndices ?? []).map(at) })) };
}

test('accepts a Phantom-style owner action (deploy, withdraw, revoke) and refuses its other changes', async () => {
  // The captures as owner actions, as test/solflare-owner-op.test.ts reads them.
  for (const f of [depositFixture, load('solflare-first-order')]) {
    const prepared = bytesOf(f.preparedMessageBase64), m = fitting(prepared);
    const op = (bytes: Uint8Array) => decodeOwnerOpWire(envelope(bytes), f.owner, false);
    const guards = m.instructions.filter((ix) => m.staticAccounts[ix.programAddressIndex] === LIGHTHOUSE_PROGRAM).length;
    assert.equal(await checkOwnerOpVariant(op(prepared), op(encode(m)), f.owner), guards);
  }
  // A synthetic start transaction: compute budget, then a delegate-like instruction on the owner and a writable trader.
  const owner = real.owner, trader = '2zskx2iyCvb6Stg7RBZkt1f6MrF4dpYtMG3yMvKwqtUZ';
  const lifetime = { blockhash: '5Gg9897qAgU8sndJ3ovNwmMuTkUx5jkQD2uyMQDiQTLY', lastValidBlockHeight: 0n };
  const delegate: Instruction = {
    programAddress: address(PHOENIX),
    accounts: [{ address: address(owner), role: AccountRole.WRITABLE_SIGNER }, { address: address(trader), role: AccountRole.WRITABLE }],
    data: Uint8Array.from([9, 1, 2, 3]),
  };
  const guard = (target: string, d: Uint8Array): Instruction => ({ programAddress: address(LIGHTHOUSE_PROGRAM), accounts: [{ address: address(target), role: AccountRole.READONLY }], data: d });
  const cu = computeBudgetInstructions(120_000, 100_000n);
  const compile = (ixs: Instruction[], life = lifetime) => compileV0Message(owner, ixs, life).messageBytes;
  const op = (bytes: Uint8Array) => decodeOwnerOpWire(envelope(bytes), owner, false);
  const reviewed = compile([...cu, delegate]);
  const check = (bytes: Uint8Array) => checkOwnerOpVariant(op(reviewed), op(bytes), owner);
  const no = (bytes: Uint8Array, why: string) => assert.rejects(check(bytes), /Unsupported wallet transaction/, why);
  const before = guard(trader, ownerAssertion(PHOENIX)), after = guard(owner, lamportFloor(1_039_933n));
  assert.equal(await check(compile([...cu, before, delegate, after])), 2);
  await no(compile([...computeBudgetInstructions(160_000, 100_000n), before, delegate, after]), 'compute units raised in the Phantom shape');
  await no(compile([...cu, guard(trader, Buffer.alloc(37)), delegate, after]), 'MemoryWrite');
  await no(compile([...cu, guard(trader, Buffer.concat([Buffer.of(1), Buffer.alloc(36)])), delegate, after]), 'MemoryClose');
  await no(compile([...cu, guard('So11111111111111111111111111111111111111112', ownerAssertion(PHOENIX)), delegate, after]), 'assertion on a new account');
  await no(compile([...cu, before, { ...delegate, data: Uint8Array.from([9, 1, 2, 4]) }, after]), 'data changed');
  await no(compile([...cu, before, { ...delegate, accounts: [delegate.accounts![0]!, { address: address(trader), role: AccountRole.READONLY }] }, after]), 'a writable account made read-only');
  await no(compile([cu[1]!, cu[0]!, before, delegate, after]), 'reordered');
  await no(compile([...cu, before, delegate, after, { ...delegate, data: Uint8Array.from([1]) }]), 'an extra instruction of the same program');
  await no(compile([...cu, before, delegate, after, { programAddress: address('11111111111111111111111111111111'),
    accounts: [{ address: address(owner), role: AccountRole.WRITABLE_SIGNER }, { address: address(trader), role: AccountRole.WRITABLE }], data: Uint8Array.of(2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0) }]), 'a transfer');
  await no(compile([...cu, before, delegate, after], { ...lifetime, blockhash: '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin' }), 'blockhash changed');
  await no(compile([...cu, before, after]), 'the action removed');
  await no(compile([...cu, delegate, ...Array.from({ length: MAX_WALLET_GUARDS + 1 }, () => guard(owner, Uint8Array.of(6, 4, 0)))]), 'more than the bound');
});
