import {
  address, createSolanaRpc, getAddressEncoder, isSolanaError,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_MIN_CONTEXT_SLOT_NOT_REACHED, type Base64EncodedWireTransaction,
  type ReadonlyUint8Array,
} from '@solana/kit';
import { getPhoenixProgramAddress } from '@ellipsis-labs/rise';
import { decodeDepositWire } from './solflare-deposit.ts';
import { conditionalAccount } from './index.ts';
import { checkWalletGuards } from './wallet-guards.ts';

// Spec: docs/specs/solflare-orders.md. Server and independent web checker share this grammar.
const lighthouse = address('L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95');
const computeBudget = address('ComputeBudget111111111111111111111111111111');
const tokenPrograms = ['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'];
/** Extra compute units Solflare adds per assertion (fixture: 341,105 to 361,105), and the unit price every order uses. */
export const ORDER_GUARD_COMPUTE_UNITS = 20_000;
const UNIT_PRICE = 100_000n;
/**
 * The one assertion an order may gain, as fixed bytes around the u64 lamport floor (bytes 4 to 11).
 * Same template as the deposit fixture's first guard; pinned by test/fixtures/phoenix/solflare-first-order.json.
 */
export const ORDER_GUARD = { length: 26, head: '06050300', tail: '0403000001000000000000000000' } as const;

function invalid(): never { throw new Error('Unsupported wallet order message.'); }
const same = <T>(a: ArrayLike<T>, b: ArrayLike<T>) => a.length === b.length && Array.from(a).every((v, i) => v === b[i]);
const hex = (b: ArrayLike<number>) => Buffer.from(Array.from(b)).toString('hex');

/** Strict decoder for any owner-only, static v0 message (the deposit decoder is not deposit-specific). */
export function decodeOwnerWire(wire: string, owner: string, signed: boolean) {
  try { return decodeDepositWire(wire, owner, signed); } catch { return invalid(); }
}
type Decoded = ReturnType<typeof decodeOwnerWire>;

function checkGuard(data: ReadonlyUint8Array | undefined) {
  if (!data || data.length !== ORDER_GUARD.length || hex(data.slice(0, 4)) !== ORDER_GUARD.head ||
      hex(data.slice(12)) !== ORDER_GUARD.tail) invalid();
}

/**
 * Match a wallet-returned order against the plane-built baseline, never against a client-supplied one: Solflare's
 * exact shape below, or the wallet-neutral guard grammar (Phantom, docs/specs/phantom-wallet-guards.md).
 */
export function checkOrderVariant(original: Decoded, actual: Decoded, owner: string) {
  try { checkSolflareOrder(original, actual, owner); return; } catch { /* not Solflare's shape */ }
  try { checkWalletGuards(original.m, actual.m, owner); } catch { invalid(); }
}

function checkSolflareOrder(original: Decoded, actual: Decoded, owner: string) {
  const a = original.m, b = actual.m;
  if (a.staticAccounts[0] !== owner || b.staticAccounts[0] !== owner || a.lifetimeToken !== b.lifetimeToken ||
      a.staticAccounts.includes(lighthouse) || b.staticAccounts.length !== a.staticAccounts.length + 1 ||
      b.instructions.length !== a.instructions.length + 1) invalid();
  // Solflare recompiles and inserts Lighthouse among the read-only keys. Without it the table is the original,
  // in the original order; every key keeps its privilege and Lighthouse is read-only and unsigned.
  const writableEnd = (m: typeof a) => m.staticAccounts.length - m.header.numReadonlyNonSignerAccounts;
  const at = b.staticAccounts.indexOf(lighthouse);
  if (at < writableEnd(b) || !same(b.staticAccounts.filter(k => k !== lighthouse), a.staticAccounts) ||
      b.header.numSignerAccounts !== a.header.numSignerAccounts ||
      b.header.numReadonlySignerAccounts !== a.header.numReadonlySignerAccounts ||
      b.header.numReadonlyNonSignerAccounts !== a.header.numReadonlyNonSignerAccounts + 1 ||
      writableEnd(b) !== writableEnd(a)) invalid();
  const key = (m: typeof a, n: number) => m.staticAccounts[n] ?? invalid();
  for (const [i, before] of a.instructions.entries()) {
    const after = b.instructions[i]!;
    const keys = (before.accountIndices ?? []).map(n => key(a, n)), returned = (after.accountIndices ?? []).map(n => key(b, n));
    if (key(a, before.programAddressIndex) !== key(b, after.programAddressIndex) || !same(keys, returned)) invalid();
    const old = Buffer.from(before.data ?? []), next = Buffer.from(after.data ?? []);
    if (i === 0) {
      if (a.staticAccounts[before.programAddressIndex] !== computeBudget || keys.length ||
          old.length !== 5 || old[0] !== 2 || next.length !== 5 || next[0] !== 2 ||
          next.readUInt32LE(1) !== old.readUInt32LE(1) + ORDER_GUARD_COMPUTE_UNITS || next.readUInt32LE(1) > 1_400_000) invalid();
      continue;
    }
    if (i === 1 && (a.staticAccounts[before.programAddressIndex] !== computeBudget || keys.length ||
        old.length !== 9 || old[0] !== 3 || old.readBigUInt64LE(1) !== UNIT_PRICE)) invalid();
    if (!same(old, next)) invalid();
  }
  const guard = b.instructions.at(-1)!;
  if (key(b, guard.programAddressIndex) !== lighthouse || guard.accountIndices?.length !== 1 ||
      key(b, guard.accountIndices[0]!) !== owner) invalid();
  checkGuard(guard.data);
}

type Observed = { owner: string; lamports: bigint; data: readonly string[] } | null;
/**
 * Wallet SOL debit of a simulated order: exactly rent or rent plus fee (both RPC conventions, G3b).
 * Rent only when the reviewed order creates the conditional account, absent before and Phoenix-owned after.
 */
export function verifyOrderDebit(createConditions: boolean, fee: bigint, before: readonly Observed[], after: readonly Observed[]) {
  const [walletBefore, condBefore] = before, [walletAfter, condAfter] = after;
  if (!walletBefore || !walletAfter || fee <= 0n) return invalid();
  let rent = 0n;
  if (createConditions) {
    if (condBefore || !condAfter || condAfter.owner !== getPhoenixProgramAddress()) return invalid();
    rent = condAfter.lamports;
  }
  const debit = walletBefore.lamports - walletAfter.lamports;
  if (debit !== rent && debit !== rent + fee) invalid();
}

/** Simulates a signature-free order message on one RPC and checks the wallet debit and keys. */
export async function simulateOrder(rpcUrl: string, owner: string, wire: string, createConditions: boolean) {
  const decoded = decodeOwnerWire(wire, owner, false);
  const rpc = createSolanaRpc(rpcUrl), commitment = 'confirmed' as const;
  const timed = () => ({ abortSignal: AbortSignal.timeout(10000) });
  const addresses = [address(owner), await conditionalAccount(owner)];
  const before = await rpc.getMultipleAccounts(addresses, { commitment, encoding: 'base64' }).send(timed());
  const simulate = () => rpc.simulateTransaction(wire as Base64EncodedWireTransaction, {
    commitment, encoding: 'base64', sigVerify: false, minContextSlot: before.context.slot,
    accounts: { addresses, encoding: 'base64' },
  }).send(timed());
  async function simulateAtSnapshot() {
    for (const delay of [200, 500]) {
      try { return await simulate(); }
      catch (e) {
        if (!isSolanaError(e, SOLANA_ERROR__JSON_RPC__SERVER_ERROR_MIN_CONTEXT_SLOT_NOT_REACHED)) throw e;
        await new Promise(resolve => setTimeout(resolve, delay));
      }
    }
    return simulate();
  }
  const messageBase64 = Buffer.from(decoded.tx.messageBytes).toString('base64');
  const [fee, sim, keys] = await Promise.all([
    rpc.getFeeForMessage(messageBase64 as Parameters<typeof rpc.getFeeForMessage>[0], { commitment }).send(timed()),
    simulateAtSnapshot(),
    rpc.getMultipleAccounts([...decoded.m.staticAccounts], { commitment, encoding: 'base64', minContextSlot: before.context.slot }).send(timed()),
  ]);
  if (fee.value === null || sim.value.err !== null || !sim.value.accounts || sim.value.accounts.length !== 2) return invalid();
  verifyOrderDebit(createConditions, BigInt(fee.value),
    before.value.map(v => v && { owner: v.owner, lamports: BigInt(v.lamports), data: v.data }),
    sim.value.accounts.map(v => v && { owner: v.owner, lamports: BigInt(v.lamports), data: v.data }));
  // No wallet token account belongs in a manual order's account list.
  const ownerBytes = Buffer.from(getAddressEncoder().encode(address(owner)));
  for (const account of keys.value) {
    if (!account || !tokenPrograms.includes(account.owner)) continue;
    const data = Buffer.from(account.data[0], 'base64');
    if (data.length >= 165 && data.subarray(32, 64).equals(ownerBytes)) invalid();
  }
}
