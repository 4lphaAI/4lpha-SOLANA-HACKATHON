import type { Authority, PhoenixClient } from '@ellipsis-labs/rise';
import { parseScaled } from '../../lib/decimal.ts';
import { historyLots, historyPage, unsignedOrderId } from './grid-history.ts';
import { watchComplete, type GridSession } from '../../workers/grid-ledger.ts';

/** Legacy completed Grid ledgers have fills and a terminal slot but no saved equity.
 * Verify the run's trades against its journal, then use the venue's closed-position PnL
 * (already net of fees and funding). Both volume checks must cover the entire flat-to-flat run.
 */
export async function archivedGridPnl(client: PhoenixClient, s: GridSession, attempts: readonly {
  signature: string; placed: readonly { orderSeq: string }[] | null;
}[]): Promise<bigint | null> {
  const { ledger, observedSlot } = s.frame;
  if (!watchComplete(s.frame) || ledger.heldReason || ledger.filledBuyLots !== ledger.filledSellLots) return null;
  const trader = await client.pda.getTraderAddress({ authority: s.owner as Authority, traderPdaIndex: 0, subaccountIndex: 0 });
  const sigs = new Set(attempts.map(a => a.signature));
  const orders = new Set(attempts.flatMap(a => (a.placed ?? []).map(o => o.orderSeq)));
  let buys = 0n, sells = 0n;
  let cursor: string | null = null;
  for (let page = 0; ; page++) {
    if (page >= 30) return null;
    const batch = await historyPage(client, trader, 'trades_v2', cursor, s.market);
    let beforeRun = false;
    for (const r of batch.data) {
      const slot = BigInt(String(r.slot));
      if (slot <= ledger.startSlot) { beforeRun = true; continue; }
      if (slot > observedSlot) continue;
      if (r.marketSymbol !== s.market || Number(r.traderPdaIndex) !== 0 || Number(r.subaccountIndex) !== 0) return null;
      const delta = historyLots(r.baseLotsDelta, s.plan.baseLotsDecimals);
      const seq = r.orderSequenceNumber == null ? null : unsignedOrderId(r.orderSequenceNumber, delta > 0n ? 'buy' : 'sell');
      if (!sigs.has(String(r.signature)) && !(r.liquidity === 'maker' && seq !== null && orders.has(String(seq)))) return null;
      if (delta > 0n) buys += delta; else sells -= delta;
    }
    if (beforeRun || !batch.hasMore) break;
    if (!batch.nextCursor || batch.nextCursor === cursor) return null;
    cursor = batch.nextCursor;
  }
  if (buys !== ledger.filledBuyLots || sells !== ledger.filledSellLots) return null;
  if (!buys && !sells) return 0n;
  let pnl = 0n, volume = 0n;
  cursor = null;
  const seen = new Set<string>();
  for (let page = 0; page < 30; page++) {
    const batch = await client.api.positions().getUserPositions(s.owner, { traderPdaIndex: 0, marketSymbol: s.market,
      status: 'closed', limit: 50, ...(cursor ? { cursor } : {}) });
    let beforeRun = false;
    for (const p of batch.data) {
      if (!p.closeKey || p.userPubkey !== s.owner || p.traderPdaIndex !== 0 || p.marketSymbol !== s.market) return null;
      if (p.subaccountIndex !== 0) continue;
      if (BigInt(p.closeKey.slot) <= ledger.startSlot) { beforeRun = true; continue; }
      if (BigInt(p.closeKey.slot) > observedSlot) continue;
      if (!p.complete || BigInt(p.openKey.slot) <= ledger.startSlot || seen.has(p.positionId)) return null;
      seen.add(p.positionId);
      const net = parseScaled(p.netPnl, 6);
      if (net === null) return null;
      pnl += net;
      volume += historyLots(p.entrySize, s.plan.baseLotsDecimals) + historyLots(p.exitSize, s.plan.baseLotsDecimals);
    }
    if (beforeRun || !batch.hasMore) return volume === buys + sells ? pnl : null;
    if (!batch.nextCursor || batch.nextCursor === cursor) return null;
    cursor = batch.nextCursor;
  }
  return null;
}
