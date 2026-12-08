// The RPC calls the owner-operation path needs (docs/specs/deploy-builder.md v0.7 sections 2 to 5): reads and
// simulation only. Nothing here signs or sends; the owner's wallet sends. A fake implements it in tests.
import {
  address,
  type Blockhash,
  createSolanaRpc,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  type Signature,
} from '@solana/kit';
import type { Lifetime } from '../transactions.ts';

const TIMEOUT_MS = 12_000;

export type Commitment = 'confirmed' | 'finalized';

export interface SimulationOutcome {
  readonly feePayerShortfall?: boolean;
  readonly ok: boolean;
  readonly unitsConsumed: number | null;
  /** Program logs, used only to map a failure to a plain refusal; never returned to a user. */
  readonly logs: readonly string[];
}

export interface LandedTransaction {
  readonly messageBytes: Uint8Array;
  readonly slot: bigint;
  readonly failed: boolean;
  /** Token balance change of `owner`'s accounts of `mint`, from the transaction's metadata; null when unavailable. */
  ownerTokenDelta(owner: string, mint: string, sourceAccount?: string, allowNewAta?: boolean): bigint | null;
  /** Token balance change of one token account in this transaction (owner-swaps receipt); null when not listed. */
  tokenAccountDelta(account: string): bigint | null;
  /** Lamport change of one account in this transaction; null when the account is not in the transaction. */
  lamportDelta(account: string): bigint | null;
  /** The block time in milliseconds, or null when the node has none. */
  readonly blockTimeMs: number | null;
}

export interface SignatureEntry {
  readonly signature: string;
  readonly slot: bigint;
  readonly failed: boolean;
}

export interface DeployRpc {
  latestBlockhash(): Promise<Lifetime>;
  blockHeight(commitment: Commitment): Promise<bigint>;
  /** The finalized slot and the block height at it, from one call. */
  finalized(): Promise<{ readonly slot: bigint; readonly height: bigint }>;
  simulate(wireBase64: string): Promise<SimulationOutcome>;
  /** The transaction at `finalized`, or null when the node returns none. */
  transaction(signature: string): Promise<LandedTransaction | null>;
  /** Signatures touching `addr` at `finalized`, newest first. */
  signatures(addr: string, opts: { readonly before?: string; readonly limit: number; readonly minContextSlot?: bigint }): Promise<readonly SignatureEntry[]>;
  /** SOL balance (lamports) at confirmed. */
  lamports(owner: string): Promise<bigint>;
  /** Balance (base units) of one token account at confirmed; null when the account does not exist. */
  tokenAccountBalance(tokenAccount: string): Promise<bigint | null>;
  /**
   * isBlockhashValid with its answer's context slot (docs/specs/owner-swaps.md section 3.1). With `minContextSlot`,
   * a node behind that slot throws: the caller retries later.
   */
  blockhashValid(blockhash: string, commitment: Commitment, minContextSlot?: bigint): Promise<{ readonly valid: boolean; readonly contextSlot: bigint }>;
}

function bounded<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  return run(AbortSignal.timeout(TIMEOUT_MS));
}

interface TokenBalance {
  readonly accountIndex: number;
  readonly mint: string;
  readonly owner?: string;
  readonly uiTokenAmount: { readonly amount: string };
}

/** The fields of a getTransaction (base64) result the deploy path reads. */
export interface RawTransaction {
  readonly slot: number | bigint;
  readonly blockTime?: number | bigint | null;
  readonly transaction: readonly [string, string] | readonly string[];
  readonly meta: {
    readonly err: unknown;
    readonly preTokenBalances?: readonly TokenBalance[] | null;
    readonly postTokenBalances?: readonly TokenBalance[] | null;
    readonly preBalances?: readonly (number | bigint)[] | null;
    readonly postBalances?: readonly (number | bigint)[] | null;
    readonly loadedAddresses?: { readonly writable?: readonly string[]; readonly readonly?: readonly string[] } | null;
  } | null;
}

/** Pure: a getTransaction result to the facts the refresh needs (tested on the recorded G2 transaction). */
export function landedFromRpc(tx: RawTransaction): LandedTransaction {
  const decoded = getTransactionDecoder().decode(Buffer.from(String(tx.transaction[0]), 'base64'));
  const meta = tx.meta;
  // Without metadata the outcome is unknown: never read it as a failure (or a success).
  if (!meta) throw new Error('transaction metadata unavailable');
  const pre = meta.preTokenBalances ?? [];
  const post = meta.postTokenBalances ?? [];
  // Account index order: the message's static keys, then the lookup-table writable, then readonly addresses.
  const compiled = getCompiledTransactionMessageDecoder().decode(decoded.messageBytes);
  const keys = [...compiled.staticAccounts.map(String), ...(meta.loadedAddresses?.writable ?? []).map(String), ...(meta.loadedAddresses?.readonly ?? []).map(String)];
  const indexOf = (account: string) => {
    const hits = keys.reduce<number[]>((acc, k, i) => (k === account ? [...acc, i] : acc), []);
    return hits.length === 1 ? hits[0]! : null;
  };
  return {
    messageBytes: new Uint8Array(decoded.messageBytes),
    slot: BigInt(tx.slot),
    failed: meta.err !== null && meta.err !== undefined,
    blockTimeMs: tx.blockTime === null || tx.blockTime === undefined ? null : Number(tx.blockTime) * 1000,
    tokenAccountDelta(account) {
      const i = indexOf(account);
      if (i === null) return null;
      const one = (list: readonly TokenBalance[]) => list.filter((b) => b.accountIndex === i);
      const a = one(pre);
      const b = one(post);
      if (a.length > 1 || b.length > 1 || (a.length === 0 && b.length === 0)) return null;
      return BigInt(b[0]?.uiTokenAmount.amount ?? '0') - BigInt(a[0]?.uiTokenAmount.amount ?? '0');
    },
    lamportDelta(account) {
      const i = indexOf(account);
      const a = meta.preBalances?.[i ?? -1];
      const b = meta.postBalances?.[i ?? -1];
      if (i === null || a === undefined || b === undefined) return null;
      return BigInt(b) - BigInt(a);
    },
    ownerTokenDelta(owner, mint, sourceAccount, allowNewAta = false) {
      if (!meta.preTokenBalances || !meta.postTokenBalances) return null;
      if (sourceAccount) {
        const message = getCompiledTransactionMessageDecoder().decode(decoded.messageBytes);
        const index = message.staticAccounts.findIndex(key => key === sourceAccount);
        const balance = (list: readonly TokenBalance[]) => {
          const rows = list.filter(b => Number(b.accountIndex) === index);
          const row = rows[0];
          return rows.length === 1 && row?.mint === mint && row.owner === owner && /^\d+$/.test(row.uiTokenAmount?.amount ?? '')
            ? BigInt(row.uiTokenAmount.amount) : null;
        };
        const priorLamports = meta.preBalances?.[index];
        const created = allowNewAta && (priorLamports === 0 || priorLamports === 0n) && !pre.some(b => Number(b.accountIndex) === index);
        const before = created ? 0n : balance(pre), after = balance(post);
        return index < 0 || before === null || after === null ? null : after - before;
      }
      const sum = (list: readonly TokenBalance[]) =>
        list.filter((b) => b.mint === mint && b.owner === owner).reduce((acc, b) => acc + BigInt(b.uiTokenAmount.amount), 0n);
      return sum(post) - sum(pre);
    },
  };
}

export function createDeployRpc(rpcUrl: string): DeployRpc {
  if (!rpcUrl.startsWith('https://')) throw new RangeError('the plane RPC must use https');
  const rpc = createSolanaRpc(rpcUrl);
  return {
    async latestBlockhash() {
      const { value } = await bounded((s) => rpc.getLatestBlockhash({ commitment: 'confirmed' }).send({ abortSignal: s }));
      return { blockhash: String(value.blockhash), lastValidBlockHeight: BigInt(value.lastValidBlockHeight) };
    },
    async blockHeight(commitment) {
      return BigInt(await bounded((s) => rpc.getBlockHeight({ commitment }).send({ abortSignal: s })));
    },
    async finalized() {
      const e = await bounded((s) => rpc.getEpochInfo({ commitment: 'finalized' }).send({ abortSignal: s }));
      return { slot: BigInt(e.absoluteSlot), height: BigInt(e.blockHeight) };
    },
    async simulate(wireBase64) {
      const { value } = await bounded((s) => rpc
        .simulateTransaction(wireBase64 as Parameters<typeof rpc.simulateTransaction>[0], {
          encoding: 'base64', sigVerify: false, replaceRecentBlockhash: true, commitment: 'confirmed',
        })
        .send({ abortSignal: s }));
      return {
        ok: value.err === null,
        feePayerShortfall: value.err === 'InsufficientFundsForFee' ||
          (!!value.err && typeof value.err === 'object' && 'InsufficientFundsForRent' in value.err &&
            Number(value.err.InsufficientFundsForRent.account_index) === 0),
        unitsConsumed: value.unitsConsumed === undefined || value.unitsConsumed === null ? null : Number(value.unitsConsumed),
        logs: (value.logs ?? []).map(String),
      };
    },
    async transaction(signature) {
      const tx = await bounded((s) => rpc
        .getTransaction(signature as Signature, { commitment: 'finalized', maxSupportedTransactionVersion: 0, encoding: 'base64' })
        .send({ abortSignal: s }));
      return tx ? landedFromRpc(tx as unknown as RawTransaction) : null;
    },
    async signatures(addr, opts) {
      const list = await bounded((s) => rpc
        .getSignaturesForAddress(address(addr), {
          commitment: 'finalized',
          limit: opts.limit,
          ...(opts.before ? { before: opts.before as Signature } : {}),
          ...(opts.minContextSlot !== undefined ? { minContextSlot: opts.minContextSlot } : {}),
        })
        .send({ abortSignal: s }));
      return list.map((e) => ({ signature: String(e.signature), slot: BigInt(e.slot), failed: e.err !== null }));
    },
    async lamports(owner) {
      const { value } = await bounded((s) => rpc.getBalance(address(owner), { commitment: 'confirmed' }).send({ abortSignal: s }));
      return BigInt(value);
    },
    async blockhashValid(blockhash, commitment, minContextSlot) {
      const r = await bounded((s) => rpc.isBlockhashValid(blockhash as Blockhash, { commitment, ...(minContextSlot !== undefined ? { minContextSlot } : {}) }).send({ abortSignal: s }));
      return { valid: r.value === true, contextSlot: BigInt(r.context.slot) };
    },
    async tokenAccountBalance(tokenAccount) {
      const { value } = await bounded((s) => rpc.getAccountInfo(address(tokenAccount), { commitment: 'confirmed', encoding: 'jsonParsed' }).send({ abortSignal: s }));
      if (!value) return null;
      const data = value.data as unknown as { parsed?: { info?: { tokenAmount?: { amount?: string } } } };
      const amount = data.parsed?.info?.tokenAmount?.amount;
      if (typeof amount !== 'string' || !/^[0-9]+$/.test(amount)) throw new Error('unexpected token account');
      return BigInt(amount);
    },
  };
}
