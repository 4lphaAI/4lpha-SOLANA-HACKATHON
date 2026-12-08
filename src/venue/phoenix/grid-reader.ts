import { type Authority, getPhoenixProgramAddress, getPlacePostOnlyOrderDecoder, type PhoenixClient, Side } from '@ellipsis-labs/rise';
import { createSolanaRpc, getSignatureFromTransaction, getTransactionDecoder, type Signature } from '@solana/kit';
import { messageHashHex, resolveMessage } from '../../chain/transactions.ts';
import type { Market } from '../../domain/markets.ts';
import { numberToPlain } from '../../lib/decimal.ts';
import type { TxAttempt } from '../../store/execution.ts';
import { createGridChainReader, gridAccountRead, type SnapshotMeasurement } from './grid-chain.ts';
import { exactAmount, gridStatuses, historyLots, historyPage, historySide, integer, maybeInteger, pollGridFills, row, unsignedOrderId,
  type HistoryMarket, type HistoryPage } from './grid-history.ts';

export interface PlacedIdentity { readonly clientOrderId: bigint; readonly orderSeq: bigint }
export interface ConfirmedPlacement {
  readonly message: Uint8Array;
  readonly slot: bigint;
  readonly transactionIndex: number;
}
/**
 * Phoenix orders_v2 renders a client order id as 16 bytes of little-endian hex ("01" then 30 zeros = 1), as recorded
 * by gate G9 live on 2026-12-04. Plain integers are accepted too.
 */
export function clientOrderIdOf(value: unknown): bigint {
  if (typeof value === 'string' && /^[0-9a-fA-F]{32}$/.test(value)) {
    let x = 0n;
    for (let i = 15; i >= 0; i--) x = (x << 8n) | BigInt(parseInt(value.slice(2 * i, 2 * i + 2), 16));
    return x;
  }
  return integer(value);
}

// Rise supplies the intended packet decoder and indexed placedOrder, but no decoder for the raw log CPI.
// Require the exact journaled message and index of THIS signature in its confirmed block before joining.
export function placementIdentities(attempt: TxAttempt, tx: ConfirmedPlacement, rows: HistoryPage['data'], market: string,
  params: HistoryMarket): PlacedIdentity[] {
  if (attempt.status !== 'confirmed' || attempt.purpose !== 'grid_place' || !attempt.signature || attempt.slot === null ||
      BigInt(attempt.slot) !== tx.slot || messageHashHex(tx.message) !== attempt.attemptKey || tx.transactionIndex < 0) return [];
  const ixs = resolveMessage(tx.message, {}).instructions;
  const found: PlacedIdentity[] = [];
  // Phoenix's indexer numbers instructionIndex among the transaction's Phoenix instructions (0..3 for a 4-order
  // placement after two ComputeBudget instructions, gate G9 live 2026-12-04), not among all instructions.
  let phoenixOrdinal = -1;
  for (const ix of ixs) {
    if (ix.programAddress !== getPhoenixProgramAddress()) continue;
    phoenixOrdinal += 1;
    const i = phoenixOrdinal;
    const packet = getPlacePostOnlyOrderDecoder().decode(ix.data);
    const matches = rows.filter(r => r.marketSymbol === market && maybeInteger(r.traderPdaIndex) === 0n &&
      maybeInteger(r.traderSubaccountIndex) === 0n && maybeInteger(r.slot) === tx.slot && maybeInteger(r.slotIndex) === BigInt(tx.transactionIndex) &&
      maybeInteger(r.instructionIndex) === BigInt(i));
    if (matches.length !== 1 || !matches[0]?.placedOrder) continue;
    try {
      const order = row(matches[0].placedOrder);
      const intended = row(matches[0].intended);
      const clientId = order.clientOrderId ?? intended.clientOrderId;
      const side = packet.side === Side.Bid ? 'buy' : 'sell';
      // Prices: the exact ticks Phoenix echoes in intended.priceInTicks (its price strings can be float renderings).
      if (clientId == null || clientOrderIdOf(clientId) !== packet.clientOrderId ||
          (intended.clientOrderId != null && clientOrderIdOf(intended.clientOrderId) !== packet.clientOrderId) ||
          historySide(order.side) !== side || integer(order.lastValidSlot) !== packet.lastValidSlot ||
          historyLots(order.baseQty, params.baseLotsDecimals) !== packet.numBaseLots ||
          intended.priceInTicks == null || integer(intended.priceInTicks) !== packet.priceInTicks) continue;
      found.push({ clientOrderId: packet.clientOrderId, orderSeq: unsignedOrderId(order.orderSequenceNumber, side) });
    } catch { /* This instruction has no verifiable indexed identity. */ }
  }
  if (new Set(found.map(p => p.clientOrderId)).size !== found.length || new Set(found.map(p => p.orderSeq)).size !== found.length) return [];
  return found;
}

export function createGridReader(client: PhoenixClient, rpcUrl: string, options: {
  measureSnapshot?: SnapshotMeasurement;
  historyAddress?: (route: 'trades_v2' | 'orders_v2', owner: string, trader: string) => string;
} = {}) {
  const rpc = createSolanaRpc(rpcUrl);
  const chain = createGridChainReader(client, gridAccountRead(rpcUrl, options.measureSnapshot));
  const traderAddress = (owner: string) => client.pda.getTraderAddress({ authority: owner as Authority, traderPdaIndex: 0, subaccountIndex: 0 });
  const params = (symbol: string) => {
    const m = client.exchange.instructionContext(symbol)?.market;
    if (!m) throw new Error('unknown Grid market');
    return { tickSize: Number(m.tickSize), baseLotsDecimals: Number(m.baseLotsDecimals) };
  };
  return {
    chain,
    async read(owner: string, market: Market, minContextSlot: bigint) {
      const [state, book] = await Promise.all([chain(owner, market, minContextSlot), client.api.orderbook().getOrderbook(market)]);
      if (book.symbol !== market) throw new Error('foreign book');
      const p = params(market);
      const unit = BigInt(p.tickSize) * 10n ** BigInt(p.baseLotsDecimals);
      // Include spline liquidity in the opposite touch. The FIFO book alone can miss it.
      const touch = (levels: readonly [number, number][], initial: bigint | null, bid: boolean) => {
        let best = initial;
        for (const [price, size] of levels) {
          const micro = exactAmount(numberToPlain(price), 6);
          if (!(size > 0) || micro <= 0n || micro % unit) throw new Error('inexact book');
          const tick = micro / unit;
          if (best === null || (bid ? tick > best : tick < best)) best = tick;
        }
        return best;
      };
      return { ...state, bestBidTicks: touch(book.bids, state.bestBidTicks, true), bestAskTicks: touch(book.asks, state.bestAskTicks, false) };
    },
    async fills(owner: string, cursor: string | null) {
      await client.exchange.ready();
      const trader = await traderAddress(owner);
      return pollGridFills(cursor, c => historyPage(client, options.historyAddress?.('trades_v2', owner, trader) ?? trader, 'trades_v2', c), params);
    },
    async statuses(owner: string, market: Market, ids: readonly bigint[]) {
      await client.exchange.ready();
      const trader = await traderAddress(owner);
      return gridStatuses(ids, market, params(market).baseLotsDecimals, c => historyPage(client, options.historyAddress?.('orders_v2', owner, trader) ?? trader, 'orders_v2', c, market));
    },
    async placed(attempt: TxAttempt, owner: string, market: Market): Promise<PlacedIdentity[]> {
      if (!attempt.signature || attempt.slot === null || attempt.status !== 'confirmed' || attempt.purpose !== 'grid_place') return [];
      const sig = attempt.signature as Signature;
      const slot = BigInt(attempt.slot);
      const [tx, block, trader] = await Promise.all([
        rpc.getTransaction(sig, { commitment: 'confirmed', encoding: 'base64', maxSupportedTransactionVersion: 0 }).send(),
        rpc.getBlock(slot, { commitment: 'confirmed', transactionDetails: 'signatures', rewards: false, maxSupportedTransactionVersion: 0 }).send(),
        traderAddress(owner),
      ]);
      if (!tx?.meta || tx.meta.err !== null || tx.slot !== slot || !block || !block.signatures.includes(sig)) return [];
      const landed = getTransactionDecoder().decode(Buffer.from(tx.transaction[0], 'base64'));
      if (getSignatureFromTransaction(landed) !== sig) return [];
      const message = new Uint8Array(landed.messageBytes);
      const index = block.signatures.indexOf(sig);
      const all: HistoryPage['data'][number][] = [];
      const seen = new Set<string>();
      let cursor: string | null = null;
      for (;;) {
        const page = await historyPage(client, options.historyAddress?.('orders_v2', owner, trader) ?? trader, 'orders_v2', cursor, market);
        all.push(...page.data.filter(r => maybeInteger(r.slot) === slot));
        if (!page.hasMore || page.data.some(r => { const s = maybeInteger(r.slot); return s !== null && s < slot; })) break;
        cursor = page.nextCursor;
        if (!cursor || seen.has(cursor)) throw new Error('invalid placement cursor');
        seen.add(cursor);
      }
      await client.exchange.ready();
      return placementIdentities(attempt, { message, slot, transactionIndex: index }, all, market, params(market));
    },
  };
}
