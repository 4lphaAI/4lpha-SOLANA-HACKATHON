// Phoenix answers 429 with Retry-After (about 4 s, docs.phoenix.trade/api#rate-limits). Thresholds are not published.

/** A Phoenix 429, directly or wrapped by a venue reader (VenueError keeps it as its cause). */
export function isPhoenixRateLimit(e: unknown): boolean {
  for (let x: unknown = e, i = 0; x instanceof Error && i < 4; x = (x as Error & { cause?: unknown }).cause, i++)
    if (x.name === 'PhoenixHttpError' && (x as Error & { status?: number }).status === 429) return true;
  return false;
}

/** The wait a Phoenix 429 asks for, in ms (Retry-After, else 4 s); null when the error is not a 429. */
export function phoenixRetryAfterMs(e: unknown): number | null {
  for (let x: unknown = e, i = 0; x instanceof Error && i < 4; x = (x as Error & { cause?: unknown }).cause, i++) {
    const h = x as Error & { status?: number; retryAfterSeconds?: number };
    if (h.name === 'PhoenixHttpError' && h.status === 429) {
      const s = h.retryAfterSeconds;
      return typeof s === 'number' && Number.isFinite(s) && s > 0 ? Math.min(s, 60) * 1000 : 4000;
    }
  }
  return null;
}

export const PHOENIX_BUSY = 'Phoenix is busy right now. Try again in a few seconds.';
