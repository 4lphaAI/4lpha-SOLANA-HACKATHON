// Futures DCA confirmation reads for the executor (docs/specs/futures-dca.md sections 4.1 and 6): the confirmed
// transaction's index in its block, and the placed identities of a `dca_place`. FULL-CHAIN ITEM.
// Placement identities reuse Grid's audited correlation unchanged (grid-reader.ts `placed`: the exact journaled
// message, its index in the confirmed block, each PlacePostOnlyOrder's client id, side, lots, price and expiry matched
// against indexed order history at that instruction). A DCA add is the same instruction, so the attempt is relabelled
// for that check only; the journal row keeps its real purpose. This file lives under src/venue/phoenix/ because it
// uses the Rise client (repository guard).
import type { PhoenixClient } from '@ellipsis-labs/rise';
import { createSolanaRpc, type Signature } from '@solana/kit';
import type { Market } from '../../domain/markets.ts';
import type { TxAttempt } from '../../store/execution.ts';
import { createGridReader, type PlacedIdentity } from './grid-reader.ts';

/** The index of `signature` in the block of `slot`, from the block's signature list; null when absent or ambiguous. */
export async function blockTransactionIndex(
  getBlockSignatures: (slot: bigint) => Promise<readonly string[] | null>, signature: string, slot: bigint,
): Promise<number | null> {
  const signatures = await getBlockSignatures(slot);
  if (!signatures) return null;
  const index = signatures.indexOf(signature);
  // A signature listed twice cannot be placed in one position.
  if (index < 0 || signatures.lastIndexOf(signature) !== index) return null;
  return index;
}

/** The two confirmation reads the executor's `dca` dependency needs (`DcaExecutorDeps.placed`, `transactionIndex`). */
export interface DcaConfirmationReader {
  placed(attempt: TxAttempt, owner: string, market: Market): Promise<PlacedIdentity[]>;
  transactionIndex(signature: string, slot: bigint): Promise<number | null>;
}

export function createDcaConfirmationReader(client: PhoenixClient, rpcUrl: string, options: {
  historyAddress?: (route: 'trades_v2' | 'orders_v2', owner: string, trader: string) => string;
} = {}): DcaConfirmationReader {
  if (!rpcUrl.startsWith('https://')) throw new RangeError('the chain RPC must use https');
  const rpc = createSolanaRpc(rpcUrl);
  const grid = createGridReader(client, rpcUrl, options.historyAddress ? { historyAddress: options.historyAddress } : {});
  return {
    async placed(attempt, owner, market) {
      if (attempt.purpose !== 'dca_place') return [];
      return grid.placed({ ...attempt, purpose: 'grid_place' }, owner, market);
    },
    async transactionIndex(signature, slot) {
      return blockTransactionIndex(async (s) => {
        const block = await rpc.getBlock(s, { commitment: 'confirmed', transactionDetails: 'signatures', rewards: false, maxSupportedTransactionVersion: 0 }).send();
        return block ? block.signatures.map(String) : null;
      }, signature as Signature, slot);
    },
  };
}
