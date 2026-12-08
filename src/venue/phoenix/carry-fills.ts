import type { PhoenixClient } from '@ellipsis-labs/rise';
import type { Market } from '../../domain/markets.ts';
import { historyLots } from './grid-history.ts';

export interface FillQuery {
  owner: string;
  market: Market;
  signature: string;
  slot: bigint;
  side: 'buy' | 'sell';
  /** The market's base lot decimals: Phoenix history rows carry whole tokens ("-0.12" SOL = -12 lots at 2; gate G9). */
  baseLotsDecimals: number;
}
export interface FillEvidence {
  lots: bigint;
  indexedPastSlot: boolean;
}
export type FillReader = (query: FillQuery) => Promise<FillEvidence>;
const PAGE_CAP = 5;

/** Page the owner's history through the transaction slot. Never count overlapping pages twice. */
export function createCarryFillReader(client: PhoenixClient, timeoutMs = 15_000,
  confirmedSlot?: (signature: string) => Promise<bigint | null>): FillReader {
  return async query => {
    if (!Number.isSafeInteger(query.baseLotsDecimals) || query.baseLotsDecimals < 0 || query.baseLotsDecimals > 9) throw new Error('invalid lot decimals');
    const signal = AbortSignal.timeout(timeoutMs);
    const total = async () => {
      let cursor: string | undefined;
      let lots = 0n;
      let indexedPastSlot = false;
      let pages = 0;
      const events = new Map<string, bigint>();
      const cursors = new Set<string>();
      // A quiet trader may have no subsequent fills. The public SDK row has a signature
      // but no slot: resolve that indexed transaction's confirmed slot, never its timestamp.
      if (query.side === 'buy' && confirmedSlot) {
        pages++;
        signal.throwIfAborted();
        try {
          const recent = await client.api.trades().getMarketFills(query.market, { limit: 1 });
          const row = recent.data.find(f => f.marketSymbol === query.market && f.transactionSignature);
          if (row) indexedPastSlot = ((await confirmedSlot(row.transactionSignature)) ?? 0n) > query.slot;
        } catch { signal.throwIfAborted(); } // Trader history can independently supply both proofs.
      }
      do {
        signal.throwIfAborted();
        if (++pages > PAGE_CAP) throw new Error('fill page limit');
        const page = await client.api.trades().getTraderTradesHistory(query.owner, {
          pdaIndex: 0, marketSymbol: query.market, ...(cursor ? { cursor } : {}),
        });
        for (const f of page.data) {
          if (!Number.isSafeInteger(f.slot) || f.slot < 0) throw new Error('invalid fill slot');
          if (f.traderPdaIndex === 0 && f.subaccountIndex === 0 && f.marketSymbol === query.market && BigInt(f.slot) > query.slot) indexedPastSlot = true;
          if (f.signature !== query.signature || f.marketSymbol !== query.market || f.traderPdaIndex !== 0 ||
            f.subaccountIndex !== 0 || BigInt(f.slot) !== query.slot) continue;
          const delta = historyLots(f.baseLotsDelta, query.baseLotsDecimals);
          if (query.side === 'sell' ? delta >= 0n : delta <= 0n) continue;
          const key = [f.slot, f.slotIndex, f.instructionIndex, f.eventIndex].join('/');
          const prior = events.get(key);
          if (prior === undefined) { events.set(key, delta); lots += delta < 0n ? -delta : delta; }
          else if (prior !== delta) throw new Error('inconsistent fill');
        }
        if (!page.hasMore) break; // The SDK supplies no ordering guarantee across pages.
        cursor = page.nextCursor ?? undefined;
        if (!cursor || cursors.has(cursor)) throw new Error('incomplete fill history');
        cursors.add(cursor);
      } while (true);
      return { lots, indexedPastSlot };
    };
    return Promise.race([total(), new Promise<never>((_, reject) => {
      signal.addEventListener('abort', () => reject(new Error('fill_timeout')), { once: true });
    })]);
  };
}
