import type { Market } from '../domain/markets.ts';

export type Side = 'buy' | 'sell';
export interface RestingOrder {
  readonly id: string;
  readonly market: Market;
  readonly side: Side;
  readonly lots: bigint;
  readonly priceMicro: bigint;
}

export type ExecutionInstruction =
  | { kind: 'market'; market: Market; side: Side; lots: bigint }
  | ({ kind: 'limit' } & RestingOrder)
  | { kind: 'cancel'; id: string }
  | { kind: 'close'; market: Market; lots: bigint }
  | { kind: 'swap'; market: Market; side: Side; atoms: bigint };

export interface ExecutionAccount {
  readonly usdcMicro: bigint;
  readonly equityMicro: bigint;
  readonly discountedEquityMicro: bigint;
  readonly initialMarginMicro: bigint;
  readonly maintenanceMicro: bigint;
  readonly health: 'ok' | 'watch' | 'act';
  readonly liquidated: boolean;
  readonly spotAtoms: ReadonlyMap<string, bigint>;
  readonly positionLots: ReadonlyMap<Market, bigint>;
  readonly orders: readonly RestingOrder[];
  readonly fundingEarnedMicro: bigint;
  readonly feesPaidMicro: bigint;
}

export interface ExecutionVenue {
  readAccount(): ExecutionAccount;
  /** Apply a group together. An unsuccessful group leaves the account and book unchanged. */
  execute(instructions: readonly ExecutionInstruction[]): void;
}
