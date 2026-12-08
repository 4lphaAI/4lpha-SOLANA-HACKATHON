// The owner-signed swap builder (docs/specs/owner-swaps.md v0.5 section 3): asks Phoenix for the swap with the
// owner's session, resolves its lookup tables, reads the chain mark, simulates the exact bytes, and runs every check
// of section 3.4. What it returns is what the owner signs. Nothing here signs or sends.
import { AppError } from '../../../http/envelope.ts';
import type { Market } from '../../../domain/markets.ts';
import { decodeMessage } from '../../../chain/transactions.ts';
import { SwapRefusal, type BuiltSwap, type OwnerSwapBuilder } from '../../../chain/deploy/swap-ops.ts';
import { mainTraderAddress } from './addresses.ts';
import { checkOwnerSwap, swapWatchList, SwapCheckError } from './swap-check.ts';
import { fetchOwnerSwap, ownerSwapRequest, SwapRequestRefused, type SwapSession } from './swap-request.ts';
import type { SwapRpc } from './swap-rpc.ts';

/**
 * Ruling 6: markets whose owner-signed captures pass every check (test/owner-swap-check.test.ts on the G5 captures
 * of 2026-12-06: buys in full, sells up to the simulated effects).
 */
export const OWNER_SWAP_READY: ReadonlySet<Market> = new Set<Market>(['SOL', 'BTC', 'ETH', 'HYPE']);

export interface OwnerSwapBuilderDeps {
  readonly session: SwapSession;
  readonly apiUrl: string;
  readonly rpc: SwapRpc;
  /** The market's mark from Phoenix's API (a decimal string in USD). */
  apiMark(market: Market): Promise<string>;
  readonly unitPriceMicroLamports: bigint;
  readonly log: (level: 'info' | 'warn' | 'error', event: string, fields?: Record<string, unknown>) => void;
  /** Test seam: the HTTP client for Phoenix (global fetch by default). */
  readonly fetchImpl?: typeof fetch;
}

export function createOwnerSwapBuilder(d: OwnerSwapBuilderDeps): OwnerSwapBuilder {
  return {
    ready: (market) => OWNER_SWAP_READY.has(market),
    async build({ owner, market, direction, amountInAtoms }): Promise<BuiltSwap> {
      const traderAccount = await mainTraderAddress(owner);
      const request = ownerSwapRequest({ owner, traderAccount, market, direction, amountInAtoms, unitPriceMicroLamports: d.unitPriceMicroLamports });
      let fetched;
      try {
        fetched = await fetchOwnerSwap(d.session, d.apiUrl, request, d.fetchImpl);
      } catch (e) {
        if (e instanceof SwapRequestRefused) throw new SwapRefusal(e.reason);
        throw e;
      }
      const wire = Buffer.from(String(fetched.payload.transaction), 'base64');
      if (wire.length < 66) throw new SwapRefusal('payload');
      let lookupAddresses: readonly string[];
      try { lookupAddresses = decodeMessage(new Uint8Array(wire.subarray(65))).lookupTables; } catch { throw new SwapRefusal('payload'); }
      try {
        const tables = await d.rpc.lookupTables(lookupAddresses);
        const [chainMark, apiMarkUsd] = await Promise.all([d.rpc.chainMark(market), d.apiMark(market)]);
        const watched = await swapWatchList(owner, traderAccount, market, new Uint8Array(wire.subarray(65)), tables);
        const effects = await d.rpc.simulateEffects(String(fetched.payload.transaction), watched, traderAccount, owner);
        const c = await checkOwnerSwap({ owner, traderAccount, market, direction, request, payload: fetched.payload, lookupTables: tables, chainMark, apiMarkUsd,
          requestedUnitPrice: d.unitPriceMicroLamports, effects });
        return {
          messageBytes: c.messageBytes, lookupTables: tables, blockhash: c.blockhash, lastValidBlockHeight: c.lastValidBlockHeight, amountInAtoms: c.amountInAtoms,
          minOutAtoms: c.minOutAtoms, expectedOutAtoms: c.expectedOutAtoms, fairOutAtoms: c.fairOutAtoms, upperBoundAtoms: c.upperBoundAtoms, programs: c.programs,
          receiptAccount: c.receiptAccount, receiptKind: c.receiptKind,
        };
      } catch (e) {
        if (e instanceof SwapCheckError) {
          d.log('warn', 'owner_swap_check_failed', { reason: e.reason, market, direction });
          throw new SwapRefusal(e.reason);
        }
        if (e instanceof SwapRefusal || e instanceof AppError) throw e;
        // An RPC or Phoenix read failure is transient: 503, never a verdict on the swap.
        throw new AppError('venue_unavailable');
      }
    },
  };
}
