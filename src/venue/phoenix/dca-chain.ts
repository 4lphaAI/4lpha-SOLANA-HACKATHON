// Futures DCA chain reads (docs/specs/futures-dca.md sections 3.4 and 5.1). FULL-CHAIN ITEM. Pure decoders over account
// bytes the caller fetched in one atomic read. Unlike Grid's reader, which keeps one direction per side and so drops a
// long's or a short's take profit, this reads the outer conditional order and BOTH legs of every occupied index in
// the agent market, inert ones included, so the engine and the signer can decide ownership and protection (R10, R41).
import { decodeConditionalOrderCollection, Direction, Side, StopLossOrderKind } from '@ellipsis-labs/rise';

export interface DcaLeg {
  readonly active: boolean;
  readonly kind: 'ioc' | 'limit';
  /** The side the leg trades when it fires. */
  readonly tradeSide: 'buy' | 'sell';
  /** 'greater': fires when the mark rises to the trigger; 'less': when it falls to it. */
  readonly direction: 'greater' | 'less';
  readonly triggerTicks: bigint;
  readonly executionTicks: bigint;
  readonly positionSequenceNumber: number;
}

export interface DcaConditional {
  readonly index: number;
  /** The conditional order's own sequence number: ownership is recorded against it (R41). */
  readonly sequenceNumber: bigint;
  readonly active: boolean;
  /** No parent limit order (a position conditional). */
  readonly unattached: boolean;
  readonly usePercent: boolean;
  readonly percent: number;
  readonly greater: DcaLeg;
  readonly less: DcaLeg;
}

export interface DcaConditionalRead {
  /** False when the trader has no conditional orders account yet (dca_open creates it). */
  readonly accountExists: boolean;
  readonly capacity: number;
  /** Occupied indices across all markets: capacity minus this is the free room (W11). */
  readonly occupied: number;
  /** Occupied indices in the agent market, inert ones included. */
  readonly inMarket: readonly DcaConditional[];
}

function leg(t: {
  isActive: boolean; orderKind: StopLossOrderKind; tradeSide: Side; executionDirection: Direction;
  triggerPrice: bigint | number; executionPrice: bigint | number; positionSequenceNumber: number;
}): DcaLeg {
  return {
    active: t.isActive,
    kind: t.orderKind === StopLossOrderKind.IOC ? 'ioc' : 'limit',
    tradeSide: t.tradeSide === Side.Bid ? 'buy' : 'sell',
    direction: t.executionDirection === Direction.GreaterThan ? 'greater' : 'less',
    triggerTicks: BigInt(t.triggerPrice),
    executionTicks: BigInt(t.executionPrice),
    positionSequenceNumber: t.positionSequenceNumber,
  };
}

/**
 * Decode the trader's conditional orders account. `occupiedIndices` is the trader account's own list
 * (`occupiedConditionalOrderIndices`); a disagreement with the collection, or a collection of another trader, throws:
 * the read failed and the tick decides nothing (spec 4.5 S3).
 */
export function dcaConditionals(traderAddress: string, occupiedIndices: readonly number[], condBytes: Uint8Array | null,
  assetId: number): DcaConditionalRead {
  if (!condBytes) {
    if (occupiedIndices.length) throw new Error('inconsistent conditional orders');
    return { accountExists: false, capacity: 0, occupied: 0, inMarket: [] };
  }
  const cond = decodeConditionalOrderCollection(condBytes);
  if (cond.header.traderKey !== traderAddress) throw new Error('foreign conditional orders');
  const listed = new Set(cond.activeOrderIndices);
  if (listed.size !== occupiedIndices.length || occupiedIndices.some((i) => !listed.has(i))) throw new Error('inconsistent conditional orders');
  const inMarket: DcaConditional[] = [];
  for (const index of [...occupiedIndices].sort((a, b) => a - b)) {
    const o = cond.orders[index];
    if (!o) throw new Error('missing conditional order');
    if (o.assetId !== assetId) continue;
    inMarket.push({
      index, sequenceNumber: BigInt(o.sequenceNumber), active: o.isActive, unattached: o.orderId === null,
      usePercent: o.usePercent, percent: o.percent, greater: leg(o.greaterTriggerOrder), less: leg(o.lessTriggerOrder),
    });
  }
  return { accountExists: true, capacity: cond.header.capacity, occupied: occupiedIndices.length, inMarket };
}
