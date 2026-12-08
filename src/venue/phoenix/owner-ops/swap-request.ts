// Owner-signed swaps (docs/specs/owner-swaps.md v0.5 section 3.3): the request to Phoenix's swap builder, a
// transport limited to that one route on the pinned host with the owner's Phoenix session, and the SDK's own plan
// validation. Phoenix builds the transaction; the checks of section 3.4 run on what this returns. Nothing here
// signs or sends.
import { CollateralSwapPlanError, fetchCollateralSwapPlan, type HttpTransport } from '@ellipsis-labs/rise';
import { AppError } from '../../../http/envelope.ts';
import type { Market } from '../../../domain/markets.ts';
import { PINNED_PHOENIX_API } from '../owner-session/key.ts';
import { OwnerSessionNotActive } from '../owner-session/service.ts';
import { OWNER_SWAP_SLIPPAGE_BPS, SWAP_ASSETS } from './swap-price.ts';

export const SWAP_PATH = '/v1/ix/swap';
const TIMEOUT_MS = 15_000;

/** A swap Phoenix or the SDK's validation refused: answered as swap_unusable, nothing prepared. */
export class SwapRequestRefused extends Error {
  override readonly name = 'SwapRequestRefused';
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.reason = reason;
  }
}

export interface OwnerSwapRequestInput {
  readonly owner: string;
  readonly traderAccount: string;
  readonly market: Market;
  readonly direction: 'buy' | 'sell';
  readonly amountInAtoms: bigint;
  readonly unitPriceMicroLamports: bigint;
}

/** Section 3.3: the owner is the authority, the position authority and the fee payer; main account; 50 bps. */
export function ownerSwapRequest(i: OwnerSwapRequestInput) {
  const amount = Number(i.amountInAtoms);
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new RangeError('swap amount out of range');
  const price = Number(i.unitPriceMicroLamports);
  if (!Number.isSafeInteger(price) || price < 0) throw new RangeError('compute price out of range');
  const asset = SWAP_ASSETS[i.market];
  const spot = asset.mint === null ? ('sol' as const) : { spot: asset.mint };
  return {
    authority: i.owner,
    positionAuthority: i.owner,
    feePayer: i.owner,
    traderAccount: i.traderAccount,
    traderPdaIndex: 0,
    traderSubaccountIndex: 0 as const,
    assetIn: i.direction === 'buy' ? ('quote' as const) : spot,
    assetOut: i.direction === 'buy' ? spot : ('quote' as const),
    amountAtoms: amount,
    slippageBps: OWNER_SWAP_SLIPPAGE_BPS,
    computeUnitPriceMicroLamports: price,
    transactionVersion: 0 as const,
  };
}

export interface Capture {
  status: number | null;
  payload: unknown;
}

/**
 * The only route this transport serves: POST /v1/ix/swap on the pinned Phoenix host, with the owner's access token.
 * It keeps the raw response so the checks read exactly what Phoenix returned.
 */
export function swapTransport(apiUrl: string, accessToken: string, capture: Capture, fetchImpl: typeof fetch = fetch): HttpTransport {
  if (apiUrl !== PINNED_PHOENIX_API) throw new Error('the swap transport needs the pinned Phoenix host');
  return {
    async fetch(method, endpoint, _options, body) {
      if (method.toUpperCase() !== 'POST' || endpoint !== SWAP_PATH) throw new Error('route not allowed');
      const res = await fetchImpl(apiUrl + SWAP_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${accessToken}` },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      capture.status = res.status;
      try { capture.payload = await res.clone().json(); } catch { capture.payload = null; }
      return res;
    },
  };
}

export interface SwapSession {
  withAccessToken<T>(owner: string, fn: (accessToken: string) => Promise<T>): Promise<T>;
  /** A forced refresh; resolves to the session status. */
  ready(owner: string): Promise<string>;
}

/**
 * What Phoenix returned. `sdkOnOriginal` is the SDK's verdict on the original bytes, recorded only: the SDK reads
 * accounts from static keys, so it refuses owner-signed SPL swaps whose mint comes from a lookup table. The
 * validation that counts runs in swap-check.ts on the same instructions with every account inline.
 */
export interface FetchedSwap {
  readonly payload: Readonly<Record<string, unknown>>;
  readonly sdkOnOriginal: string;
}

/**
 * Section 3.2: asks Phoenix with the owner's session. On a 401: one forced refresh and one retry. Then a missing or
 * lost session is phoenix_session_missing, a transient failure venue_unavailable, a refusal SwapRequestRefused. The
 * response is judged by swap-check.ts, not here.
 */
export async function fetchOwnerSwap(session: SwapSession, apiUrl: string, request: ReturnType<typeof ownerSwapRequest>,
  fetchImpl: typeof fetch = fetch): Promise<FetchedSwap> {
  const attempt = async (token: string) => {
    const capture: Capture = { status: null, payload: null };
    let sdk: string;
    try {
      await fetchCollateralSwapPlan(request, swapTransport(apiUrl, token, capture, fetchImpl));
      sdk = 'validated';
    } catch (e) {
      if (e instanceof CollateralSwapPlanError) sdk = e.reason;
      else if (capture.status === null) throw new AppError('venue_unavailable');
      else sdk = 'http';
    }
    return { capture, sdk };
  };
  const once = async () => {
    try {
      return await session.withAccessToken(request.authority, attempt);
    } catch (e) {
      if (e instanceof OwnerSessionNotActive) throw new AppError('phoenix_session_missing', 'Sign in to Phoenix again to sign the swap.');
      throw e;
    }
  };
  let r = await once();
  if (r.capture.status === 401) {
    await session.ready(request.authority).catch(() => undefined);
    r = await once();
  }
  const status = r.capture.status;
  if (status === 401) throw new AppError('phoenix_session_missing', 'Sign in to Phoenix again to sign the swap.');
  if (status === null || status >= 500 || status === 429) throw new AppError('venue_unavailable');
  if (status !== 200) throw new SwapRequestRefused(`phoenix_${status}`);
  const payload = r.capture.payload;
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload) || typeof (payload as Record<string, unknown>).transaction !== 'string') {
    throw new SwapRequestRefused('payload');
  }
  return { payload: payload as Record<string, unknown>, sdkOnOriginal: r.sdk };
}
