// A load-balanced RPC can answer a read with minContextSlot from a node that has not reached that slot yet
// (JSON-RPC -32016). Only read-only calls (simulation, balance) go through this: nothing here signs or sends.
import { isSolanaError, SOLANA_ERROR__JSON_RPC__SERVER_ERROR_MIN_CONTEXT_SLOT_NOT_REACHED } from '@solana/kit';

export function isSlotLag(e: unknown): boolean {
  return isSolanaError(e, SOLANA_ERROR__JSON_RPC__SERVER_ERROR_MIN_CONTEXT_SLOT_NOT_REACHED);
}

/** Runs a read-only RPC call again while the node answering it lags the requested slot. Any other error is thrown at once. */
export async function retryOnSlotLag<T>(
  read: () => Promise<T>,
  opts: { attempts?: number; delayMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<T> {
  const attempts = opts.attempts ?? 5;
  const delayMs = opts.delayMs ?? 400;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let i = 1; ; i++) {
    try {
      return await read();
    } catch (e) {
      if (!isSlotLag(e) || i >= attempts) throw e;
      await sleep(delayMs);
    }
  }
}
