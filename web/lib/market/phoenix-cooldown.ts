// One cooldown for every server-side Phoenix read in this process. Phoenix rate-limits per IP (shared with the
// plane and the hosted workers) and answers 429 with Retry-After; calling sooner only extends the limit.
let coolUntil = 0;
export const phoenixRetryAfterSeconds = () => Math.max(0, Math.ceil((coolUntil - Date.now()) / 1000));

/** Throws while a Phoenix 429 cooldown is running, so the caller's cache serves its last good value. */
export function assertPhoenixReady(what: string): void {
  if (Date.now() < coolUntil) throw new Error("Phoenix rate limit, waiting before " + what);
}

/** Records a 429 (or a rate_limited body). Retry-After in seconds; 4 s when absent, at most 60 s. */
export function notePhoenixRateLimit(retryAfter: string | null): void {
  const s = Number(retryAfter);
  const wait = Number.isFinite(s) && s > 0 ? Math.min(s, 60) * 1000 : 4000;
  coolUntil = Math.max(coolUntil, Date.now() + wait);
}

/** For tests: forget a cooldown. */
export function resetPhoenixCooldown(): void {
  coolUntil = 0;
}
