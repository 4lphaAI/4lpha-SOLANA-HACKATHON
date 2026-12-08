// The only module in src/ that sends a transaction (docs/specs/executor.md sections 4 and 5; a repository guard
// enforces it). Sends once, waits, and settles outcomes from the chain: a timeout is not a failure, and "expired"
// (safe to rebuild under a new identity) is decided only when the FINALIZED block height has passed the
// transaction's last valid block height and a history lookup finds nothing.
import {
  type Address,
  address,
  createSolanaRpc,
  fetchAddressesForLookupTables,
  type Signature,
} from '@solana/kit';
import type { Lifetime, LookupTableContents } from './transactions.ts';

export interface SignatureStatus {
  readonly slot: bigint;
  readonly confirmationStatus: 'processed' | 'confirmed' | 'finalized' | null;
  readonly failed: boolean;
}

export interface SimulationResult {
  readonly ok: boolean;
  readonly unitsConsumed: number | null;
}

/** The RPC calls the executor and the signer need; a fake implements it in tests. */
export interface ChainRpc {
  latestBlockhash(): Promise<Lifetime>;
  isBlockhashValid(blockhash: string): Promise<boolean>;
  /** The finalized slot and the block height at it, from one node (the height is read at or after that slot). */
  finalized(): Promise<{ readonly slot: bigint; readonly height: bigint }>;
  /** Simulates an unsigned wire transaction (signature check off, blockhash replaced). */
  simulate(wireBase64: string): Promise<SimulationResult>;
  /** Sends once; throws on an RPC error (which says nothing about whether it was forwarded). */
  send(wireBase64: string): Promise<void>;
  /** The status (null when the node knows none) and the slot the answering node was at. */
  signatureStatus(signature: string, searchHistory: boolean): Promise<{ readonly status: SignatureStatus | null; readonly contextSlot: bigint }>;
  /** Whether the node can return the transaction at `confirmed` (an independent cross-check of a missing status). */
  transactionFound(signature: string): Promise<boolean>;
  lookupTables(addresses: readonly string[]): Promise<LookupTableContents>;
}

export function createChainRpc(rpcUrl: string): ChainRpc {
  if (!rpcUrl.startsWith('https://')) throw new RangeError('the chain RPC must use https');
  const rpc = createSolanaRpc(rpcUrl);
  return {
    async latestBlockhash() {
      const { value } = await rpc.getLatestBlockhash({ commitment: 'confirmed' }).send();
      return { blockhash: String(value.blockhash), lastValidBlockHeight: BigInt(value.lastValidBlockHeight) };
    },
    async isBlockhashValid(blockhash) {
      const { value } = await rpc.isBlockhashValid(blockhash as Parameters<typeof rpc.isBlockhashValid>[0], { commitment: 'confirmed' }).send();
      return value === true;
    },
    async finalized() {
      // One call, so the slot and the height belong together (audit NEW-4).
      const e = await rpc.getEpochInfo({ commitment: 'finalized' }).send();
      return { slot: BigInt(e.absoluteSlot), height: BigInt(e.blockHeight) };
    },
    async simulate(wireBase64) {
      const { value } = await rpc
        .simulateTransaction(wireBase64 as Parameters<typeof rpc.simulateTransaction>[0], {
          encoding: 'base64', sigVerify: false, replaceRecentBlockhash: true, commitment: 'confirmed',
        })
        .send();
      return { ok: value.err === null, unitsConsumed: value.unitsConsumed === undefined || value.unitsConsumed === null ? null : Number(value.unitsConsumed) };
    },
    async send(wireBase64) {
      await rpc
        .sendTransaction(wireBase64 as Parameters<typeof rpc.sendTransaction>[0], { encoding: 'base64', preflightCommitment: 'confirmed' })
        .send();
    },
    async signatureStatus(signature, searchHistory) {
      const { context, value } = await rpc.getSignatureStatuses([signature as Signature], { searchTransactionHistory: searchHistory }).send();
      const s = value[0];
      const contextSlot = BigInt(context.slot);
      if (!s) return { status: null, contextSlot };
      return { status: { slot: BigInt(s.slot), confirmationStatus: s.confirmationStatus ?? null, failed: s.err !== null }, contextSlot };
    },
    async transactionFound(signature) {
      const tx = await rpc
        .getTransaction(signature as Signature, { commitment: 'confirmed', maxSupportedTransactionVersion: 0, encoding: 'base64' })
        .send();
      return tx !== null;
    },
    async lookupTables(addresses) {
      const map = await fetchAddressesForLookupTables(addresses.map((a) => address(a)), rpc, { commitment: 'confirmed' });
      const out: Record<string, string[]> = {};
      for (const [k, v] of Object.entries(map)) out[k] = (v as Address[]).map(String);
      return out;
    },
  };
}

export type Settlement =
  | { readonly status: 'confirmed'; readonly slot: bigint }
  | { readonly status: 'failed_on_chain'; readonly slot: bigint }
  | { readonly status: 'expired' }
  | { readonly status: 'pending' } // not settled yet; the blockhash may still land it
  | { readonly status: 'unknown' }; // the chain could not be read, or it was seen but not confirmed after expiry

const settled = (s: SignatureStatus | null): Settlement | null =>
  s && (s.confirmationStatus === 'confirmed' || s.confirmationStatus === 'finalized')
    ? { status: s.failed ? 'failed_on_chain' : 'confirmed', slot: s.slot }
    : null;

/**
 * One reconcile pass for a signed attempt (executor spec section 5). Never throws. "expired" needs all of: the
 * finalized height past the last valid height, a status answer from a node at or past that finalized slot that
 * knows nothing, and a transaction lookup that finds nothing. Anything less is pending or unknown.
 */
export async function reconcileSignature(rpc: ChainRpc, signature: string, lastValidBlockHeight: bigint): Promise<Settlement> {
  try {
    const first = settled((await rpc.signatureStatus(signature, true)).status);
    if (first) return first;
    const fin = await rpc.finalized();
    if (fin.height <= lastValidBlockHeight) return { status: 'pending' };
    const final = await rpc.signatureStatus(signature, true);
    const s = settled(final.status);
    if (s) return s;
    if (final.status !== null) return { status: 'unknown' }; // seen, never confirmed, and past its blockhash
    if (final.contextSlot < fin.slot) return { status: 'unknown' }; // the answering node is behind
    if (await rpc.transactionFound(signature)) return { status: 'unknown' }; // the two lookups disagree
    return { status: 'expired' };
  } catch {
    return { status: 'unknown' };
  }
}

export interface WaitOptions {
  readonly timeoutMs?: number;
  readonly pollMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly nowMs?: () => number;
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Polls until the signature settles, the blockhash expires at finalized, or the timeout passes (then `pending`,
 * and the reconciler continues later). Never throws.
 */
export async function waitForSettlement(rpc: ChainRpc, signature: string, lastValidBlockHeight: bigint, opts: WaitOptions = {}): Promise<Settlement> {
  const sleep = opts.sleep ?? realSleep;
  const nowMs = opts.nowMs ?? Date.now;
  const deadline = nowMs() + (opts.timeoutMs ?? 90_000);
  let unknownStreak = 0;
  for (;;) {
    const r = await reconcileSignature(rpc, signature, lastValidBlockHeight);
    if (r.status === 'confirmed' || r.status === 'failed_on_chain' || r.status === 'expired') return r;
    unknownStreak = r.status === 'unknown' ? unknownStreak + 1 : 0;
    if (unknownStreak >= 5) return { status: 'unknown' };
    if (nowMs() >= deadline) return r.status === 'unknown' ? r : { status: 'pending' };
    await sleep(opts.pollMs ?? 2_000);
  }
}
