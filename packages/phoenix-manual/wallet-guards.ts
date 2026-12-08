import { getCompiledTransactionMessageDecoder, type ReadonlyUint8Array } from '@solana/kit';

// Spec: docs/specs/phantom-wallet-guards.md. The wallet-neutral grammar for a message a wallet changed before signing.
// Phantom recompiles the message (the static keys come back in another order), adds Lighthouse "guard instructions"
// before and after the main instruction and leaves the compute budget alone (operator capture, 2026-12-07:
// test/fixtures/phoenix/phantom-first-order.json). An assertion can only make the transaction fail. So a changed
// message is accepted when, compared by resolved address against the plane-built baseline:
//   - version, fee payer and blockhash are the same;
//   - every account keeps its address, signer flag and writable flag, and the only new account is the Lighthouse
//     program, read-only and unsigned;
//   - the original instructions are all there, in the original order, with the same program, accounts and data
//     (the compute budget included);
//   - every other instruction is a Lighthouse assertion (discriminator whitelist) on accounts of the original message.
// Solflare's own shape (assertions at the end, +20,000 compute units each) keeps its stricter per-flow grammar in
// solflare-*.ts; those callers try it first and fall back to this one. Server and the independent web check share it.
export const LIGHTHOUSE_PROGRAM = 'L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95';
/** The most assertions a wallet may add, their longest data and the most accounts one assertion reads. */
export const MAX_WALLET_GUARDS = 32;
export const MAX_GUARD_DATA = 128;
const MAX_GUARD_ACCOUNTS = 3;
/**
 * Lighthouse's instruction enum (github.com/Jac0xb/lighthouse, programs/lighthouse/src/instruction.rs; one borsh byte):
 * 0 MemoryWrite and 1 MemoryClose take a payer and write, so they are never accepted. 2 to 17 are the assertions
 * (AssertAccountData, AssertAccountDataMulti, AssertAccountDelta, AssertAccountInfo, AssertAccountInfoMulti,
 * AssertMintAccount, AssertMintAccountMulti, AssertTokenAccount, AssertTokenAccountMulti, AssertStakeAccount,
 * AssertStakeAccountMulti, AssertUpgradeableLoaderAccount, AssertUpgradeableLoaderAccountMulti, AssertSysvarClock,
 * AssertMerkleTreeAccount, AssertBubblegumTreeConfigAccount): none takes a signer or a writable account.
 */
export const LIGHTHOUSE_ASSERTIONS: ReadonlySet<number> = new Set([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17]);

export class WalletGuardError extends Error {
  override readonly name = 'WalletGuardError';
}
function invalid(detail: string): never { throw new WalletGuardError('Unsupported wallet change: ' + detail); }

/** Lookup table contents by table address, in index order (the plane-built message's own tables only). */
export type GuardLookupTables = Readonly<Record<string, readonly string[]>>;
type Compiled = ReturnType<ReturnType<typeof getCompiledTransactionMessageDecoder>['decode']>;
type Account = { readonly address: string; readonly signer: boolean; readonly writable: boolean };
type Instruction = { readonly program: string; readonly accounts: readonly string[]; readonly data: ReadonlyUint8Array };
type Lookup = { readonly table: string; readonly writable: readonly number[]; readonly readonly: readonly number[] };

function lookupsOf(m: Compiled): Lookup[] {
  const l = 'addressTableLookups' in m && Array.isArray(m.addressTableLookups) ? m.addressTableLookups : [];
  return l.map((x) => ({ table: String(x.lookupTableAddress), writable: [...x.writableIndexes], readonly: [...x.readonlyIndexes] }));
}

/** Every account in message order with its flags, and every instruction by address. */
function resolve(m: Compiled, tables: GuardLookupTables, allowed: ReadonlySet<string>) {
  if (m.version !== 0) invalid('version');
  const h = m.header, n = m.staticAccounts.length;
  const signers = h.numSignerAccounts, writableSigners = signers - h.numReadonlySignerAccounts, writableEnd = n - h.numReadonlyNonSignerAccounts;
  if (signers < 1 || signers > n || writableSigners < 1 || writableEnd < signers) invalid('header');
  const accounts: Account[] = m.staticAccounts.map((k, i) => ({ address: String(k), signer: i < signers, writable: i < signers ? i < writableSigners : i < writableEnd }));
  const lookups = lookupsOf(m);
  if (new Set(lookups.map((t) => t.table)).size !== lookups.length) invalid('lookup tables');
  const entry = (t: Lookup, i: number) => {
    const a = allowed.has(t.table) ? tables[t.table]?.[i] : undefined;
    if (typeof a !== 'string') invalid('lookup table');
    return a;
  };
  for (const t of lookups) for (const i of t.writable) accounts.push({ address: entry(t, i), signer: false, writable: true });
  for (const t of lookups) for (const i of t.readonly) accounts.push({ address: entry(t, i), signer: false, writable: false });
  if (new Set(accounts.map((a) => a.address)).size !== accounts.length) invalid('duplicate account');
  const at = (i: number) => accounts[i]?.address ?? invalid('account index');
  const instructions: Instruction[] = m.instructions.map((ix) => ({
    program: at(ix.programAddressIndex), accounts: (ix.accountIndices ?? []).map(at), data: ix.data ?? new Uint8Array(),
  }));
  return { accounts, instructions, signers, readonlySigners: h.numReadonlySignerAccounts, lifetimeToken: m.lifetimeToken };
}

const sameBytes = (a: ReadonlyUint8Array, b: ReadonlyUint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);
const sameList = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((v, i) => v === b[i]);

/**
 * Matches a wallet-returned message against the plane-built one (never one a client supplies). `tables` holds the
 * contents of the plane-built message's lookup tables, when it has any; the wallet's message may read only those.
 * Returns the number of assertions added (1 to 32). Throws WalletGuardError on anything else.
 */
export function checkWalletGuards(original: Compiled, actual: Compiled, owner: string, tables: GuardLookupTables = {}): number {
  const allowed = new Set(lookupsOf(original).map((t) => t.table));
  const a = resolve(original, tables, allowed), b = resolve(actual, tables, allowed);
  if (a.accounts[0]!.address !== owner || b.accounts[0]!.address !== owner) invalid('fee payer');
  if (a.lifetimeToken !== b.lifetimeToken) invalid('blockhash');
  if (a.signers !== b.signers || a.readonlySigners !== b.readonlySigners) invalid('signers');
  const known = new Map(a.accounts.map((x) => [x.address, x]));
  if (known.has(LIGHTHOUSE_PROGRAM)) invalid('baseline');
  // Accounts: the original set with the original flags, plus Lighthouse alone, read-only and unsigned.
  if (b.accounts.length !== a.accounts.length + 1) invalid('account count');
  for (const y of b.accounts) {
    const x = known.get(y.address);
    if (x ? x.signer !== y.signer || x.writable !== y.writable : y.address !== LIGHTHOUSE_PROGRAM || y.signer || y.writable) invalid('account flags');
  }
  // Instructions: the original ones in order and unchanged; everything else is a bounded Lighthouse assertion.
  let next = 0, guards = 0;
  for (const ix of b.instructions) {
    if (ix.program === LIGHTHOUSE_PROGRAM) {
      if (++guards > MAX_WALLET_GUARDS) invalid('too many assertions');
      if (ix.data.length < 1 || ix.data.length > MAX_GUARD_DATA || !LIGHTHOUSE_ASSERTIONS.has(ix.data[0]!)) invalid('not an assertion');
      if (ix.accounts.length > MAX_GUARD_ACCOUNTS || ix.accounts.some((k) => !known.has(k))) invalid('assertion account');
      continue;
    }
    const before = a.instructions[next++];
    if (!before || before.program !== ix.program || !sameList(before.accounts, ix.accounts) || !sameBytes(before.data, ix.data)) invalid('instruction');
  }
  if (next !== a.instructions.length) invalid('instruction missing');
  if (guards < 1) invalid('no assertion');
  return guards;
}
