// Server-sent events and rate limiting for the copilot routes.
import type { CopilotEvent } from "../types";

const MAX_KEYS = 10_000;
const DAY_MS = 86_400_000;

const buckets = new Map<string, { tokens: number; at: number }>();
const daily = new Map<string, { count: number; day: number }>();

/**
 * Keeps a table under MAX_KEYS without wiping it: drops expired entries first, then the least
 * recently used ones. Clearing the whole table would hand every caller a fresh budget.
 */
function evict<V>(table: Map<string, V>, expired: (v: V) => boolean): void {
  if (table.size <= MAX_KEYS) return;
  for (const [k, v] of table) if (expired(v)) table.delete(k);
  // Map keeps insertion order and every use re-inserts its key, so the first keys are the oldest.
  for (const k of table.keys()) {
    if (table.size <= MAX_KEYS) break;
    table.delete(k);
  }
}

/** Token bucket: `perMinute` requests a minute, bursts up to the same number. */
export function allow(key: string, perMinute: number, now = Date.now()): boolean {
  const b = buckets.get(key) ?? { tokens: perMinute, at: now };
  b.tokens = Math.min(perMinute, b.tokens + ((now - b.at) / 60_000) * perMinute);
  b.at = now;
  const ok = b.tokens >= 1;
  if (ok) b.tokens -= 1;
  buckets.delete(key);
  buckets.set(key, b);
  // A bucket idle for a minute is full again, so dropping it changes nothing.
  evict(buckets, (v) => now - v.at >= 60_000);
  return ok;
}

/** Remaining uses of a daily (UTC day) budget, without spending one. */
export function dailyRemaining(key: string, perDay: number, now = Date.now()): number {
  const e = daily.get(key);
  const day = Math.floor(now / DAY_MS);
  return !e || e.day !== day ? perDay : Math.max(0, perDay - e.count);
}

/** Spends one use of a daily budget. */
export function spendDaily(key: string, now = Date.now()): void {
  const day = Math.floor(now / DAY_MS);
  const e = daily.get(key);
  const next = !e || e.day !== day ? { count: 1, day } : { count: e.count + 1, day };
  daily.delete(key);
  daily.set(key, next);
  evict(daily, (v) => v.day !== day);
}

/** Start of the next UTC day, when daily budgets reset. */
export function nextDailyReset(now = Date.now()): string {
  return new Date((Math.floor(now / DAY_MS) + 1) * DAY_MS).toISOString();
}

/**
 * Client IP for rate limits. Trusts x-real-ip first, then the first x-forwarded-for entry.
 * The hosting proxy must set or overwrite these headers (Vercel sets x-real-ip); behind a host
 * that passes client-sent values through, a caller can spoof them and dodge the per-IP limits.
 */
export function clientIp(req: Request): string {
  return req.headers.get("x-real-ip")?.trim() || req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "local";
}

export function sseResponse(sessionId: string, run: (emit: (e: CopilotEvent) => void) => Promise<void>): Response {
  const enc = new TextEncoder();
  // Set when the browser stops reading (Stop, closed tab): later events are dropped, not thrown.
  let gone = false;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const emit = (e: CopilotEvent) => {
        if (gone) return;
        const { type, ...rest } = e;
        const payload = "question" in rest ? rest.question : "card" in rest ? rest.card : rest;
        try {
          controller.enqueue(enc.encode(`event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`));
        } catch {
          gone = true;
        }
      };
      try {
        await run(emit);
      } catch (err) {
        const message = err instanceof Error && err.name === "LlmError" ? err.message : "The copilot hit an error. Try again.";
        emit({ type: "error", message });
      }
      emit({ type: "done" });
      if (!gone) controller.close();
    },
    cancel() {
      gone = true;
    },
  });
  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      "x-copilot-session": sessionId,
    },
  });
}

export function jsonError(status: number, message: string): Response {
  return Response.json({ error: { code: status === 429 ? "rate_limited" : "validation_failed", message } }, { status });
}

/** For tests: forget every bucket and daily counter. */
export function resetLimitsForTest(): void {
  buckets.clear();
  daily.clear();
}
