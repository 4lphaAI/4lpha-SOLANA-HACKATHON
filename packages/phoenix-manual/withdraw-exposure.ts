import { decodeActiveTraderBuffer, decodeGlobalTraderIndex, decodeTrader, getPhoenixProgramAddress } from '@ellipsis-labs/rise';
import { address } from '@solana/kit';

// These are the same pinned mainnet arenas as the independent G7 message verification.
export const withdrawalArenas = [address('HCrPXLByGqRh2szQi3gj7oRdRVBNi1gccAyn4CQCT3HK'), address('2U32rSzzrQS3eVmGHsnbw5kcqKF3wQXpHGd3hMq5YJok')];
type Observed = { owner: string; data: readonly string[] } | null;
const bytes = (a: Observed | undefined) => {
  if (!a || a.owner !== getPhoenixProgramAddress() || !a.data[0]) throw Error('Missing Phoenix state.');
  return Buffer.from(a.data[0], 'base64');
};
export function withdrawalExposure(accounts: readonly Observed[]) {
  return traderExposure(decodeTrader(bytes(accounts[2])), decodeGlobalTraderIndex([bytes(accounts[4])]).entries,
    decodeActiveTraderBuffer([bytes(accounts[5])]).entries);
}
export function traderExposure(trader: ReturnType<typeof decodeTrader>, index: ReturnType<typeof decodeGlobalTraderIndex>['entries'],
  buffer: ReturnType<typeof decodeActiveTraderBuffer>['entries']) {
  const node = index.find(e => e.trader === trader.key);
  const positions = new Map(trader.positions.entries.map(p => [Number(p.key), p.value]));
  const spot = new Map(trader.spotCollaterals.map(s => [s.assetIndex, s.balance]));
  const orders: string[] = [];
  for (const e of buffer) {
    if (!node || e.id.traderId !== node.nodeIndex) continue;
    if (e.value.kind === 'spotCollateral') spot.set(e.id.assetId, e.value.value.balance);
    else if (e.value.kind === 'position') {
      const p = e.value.value;
      positions.set(e.id.assetId, p.position);
      if (p.bidOrdersHead || p.askOrdersHead) orders.push([e.id.assetId, p.bidOrdersHead, p.askOrdersHead,
        p.totalReduceOnlyBidBaseLots, p.totalReduceOnlyAskBaseLots, p.totalNonReduceOnlyBidBaseLots, p.totalNonReduceOnlyAskBaseLots].join('/'));
    } else if (e.value.kind === 'unknown') throw Error('Unknown Phoenix account entry.');
  }
  const legs = [...positions].filter(([,p]) => p.baseLotPosition !== 0n);
  if (!node && legs.length) throw Error('Open Phoenix position is missing from the active trader index.');
  return {
    cash: BigInt((node?.state ?? trader.state).quoteLotCollateral),
    funding: legs.reduce((sum, [,p]) => sum + p.accumulatedFundingForActivePosition, 0n),
    exposure: JSON.stringify([legs.map(([k,p]) => [k, String(p.baseLotPosition), String(p.virtualQuoteLotPosition)].join('/')).sort(),
      [...spot].filter(([,v]) => v !== 0n).map(([k,v]) => k + '/' + v).sort(), orders.sort(), trader.occupiedConditionalOrderIndices]),
  };
}
export function checkWithdrawalExposure(before: ReturnType<typeof withdrawalExposure>, after: typeof before, amount: bigint, maxFee: bigint) {
  const debit = before.cash - after.cash + (after.funding - before.funding);
  if (before.exposure !== after.exposure || maxFee < 0n || debit < amount || debit > amount + maxFee)
    throw Error('Withdrawal changed the position, orders or reviewed collateral debit.');
}
