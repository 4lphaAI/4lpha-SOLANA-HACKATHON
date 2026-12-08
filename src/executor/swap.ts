// Collateral swaps (docs/specs/executor.md section 6). Phoenix's /v1/ix/swap builds only for the owner's session or
// a Phoenix service account with the route scope (FINDINGS G5); the plane has neither yet, so the only source is
// the unavailable one and every swap step is refused with `swap_unavailable`. A Phoenix-backed source (porting the
// G5 checks in scripts/gates/lib/gate.mjs, buildCheckedSwap) is built when the service account exists.
import type { Market } from '../domain/markets.ts';
import type { TradeSide } from '../signer/privy/types.ts';

export interface SwapRequest {
  readonly owner: string;
  readonly agent: string;
  readonly feePayer: string;
  readonly market: Market;
  readonly direction: TradeSide;
  readonly amountInAtoms: bigint;
}

export interface BuiltSwap {
  /** The compiled message (with lookup tables) exactly as Phoenix built it. */
  readonly messageBytes: Uint8Array;
  readonly blockhash: string;
  readonly lastValidBlockHeight: bigint;
  readonly amountInAtoms: bigint;
  readonly minOutAtoms: bigint;
}

export interface SwapSource {
  readonly available: boolean;
  build(req: SwapRequest): Promise<BuiltSwap>;
}

export class SwapUnavailableError extends Error {
  override readonly name = 'SwapUnavailableError';
  constructor() {
    super('swap_unavailable');
  }
}

export const unavailableSwapSource: SwapSource = {
  available: false,
  async build() {
    throw new SwapUnavailableError();
  },
};
