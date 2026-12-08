import type { Authority, PhoenixClient } from '@ellipsis-labs/rise';

/** The fields of one Phoenix collateral history row this reader uses. */
export interface CollateralRow {
  readonly slot: number | string;
  readonly signature?: string | null;
  readonly category: string;
  readonly symbol: string;
  readonly amount: number;
  readonly traderPdaIndex: number;
  readonly traderSubaccountIndex: number;
}

/**
 * Net USDC moved into or out of the main account after the deploy, through the measured slot, from history rows
 * newest first. A swap is not a cash flow: every row of a transaction that holds a swap row counts as that swap, since
 * Phoenix labels the USDC leg of an SPL spot swap "withdrawal" (seen live 2026-12-07: wETH "swap" plus USDC
 * "withdrawal" under one signature). Null when the history cannot say.
 */
export function netCashFlow(rows: readonly CollateralRow[], deployed: bigint, measured: bigint, deploySignature: string): bigint | null {
  const swaps = new Set(rows.filter((e) => e.category === 'swap' && e.signature).map((e) => e.signature));
  let net = 0n;
  for (const e of rows) {
    if (e.traderPdaIndex !== 0 || e.traderSubaccountIndex !== 0) throw Error('Unexpected collateral scope');
    const slot = BigInt(e.slot);
    if (slot < deployed) return net;
    if (slot > measured || e.signature === deploySignature || (!!e.signature && swaps.has(e.signature)) || e.category === 'liquidation') continue;
    if (slot === deployed || e.symbol !== 'USDC' || !Number.isSafeInteger(e.amount)) return null;
    net += BigInt(e.amount);
  }
  return net;
}

/** Non-trading movements in the main account after the deploy, through the worker's measured slot. */
export async function runCashFlow(client: PhoenixClient, owner: string, deployed: bigint, measured: bigint, deploySignature: string) {
  const trader = await client.pda.getTraderAddress({ authority: owner as Authority, traderPdaIndex: 0, subaccountIndex: 0 });
  // Read every page down to the deploy first, so both legs of a swap are seen together even across a page boundary.
  const rows: CollateralRow[] = [];
  let cursor: string | undefined;
  const seen = new Set<string>();
  for (let page = 0; page < 25; page++) {
    const batch = await client.api.collateral().getTraderPdaCollateralHistoryV2(trader, { limit: 1000, ...(cursor ? { nextCursor: cursor } : {}) });
    rows.push(...batch.data);
    if (batch.data.some((e) => BigInt(e.slot) < deployed) || !batch.hasMore) return netCashFlow(rows, deployed, measured, deploySignature);
    if (!batch.nextCursor || seen.has(batch.nextCursor)) return null;
    cursor = batch.nextCursor;
    seen.add(cursor);
  }
  return null;
}
