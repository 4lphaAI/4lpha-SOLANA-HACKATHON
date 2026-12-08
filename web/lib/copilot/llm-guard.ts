// One gate for every copilot route that can start an LLM run (turn, edit, retry, answer, interject):
// input check, per-minute rate limits, the guest turn quota and a per-IP daily guest cap.
import { consumeTurn, type Session } from "./engine";
import type { CopilotEvent } from "../types";
import { allow, clientIp, dailyRemaining, jsonError, nextDailyReset, spendDaily } from "./http";
import { sanitizeUserInput } from "./security";

/** Turns a guest session gets in its lifetime. */
export const GUEST_TURNS_PER_SESSION = 3;
/**
 * Guest turns per IP per UTC day. The session id is chosen by the browser, so a new id resets the
 * per-session quota; this cap is what bounds a caller who rotates ids.
 */
export const GUEST_TURNS_PER_IP_PER_DAY = 20;
export const IP_PER_MINUTE = 20;
export const SESSION_PER_MINUTE = 10;

export type GuardOptions = {
  /** User text to check for injection patterns (already scrubbed). */
  text?: string;
  /** False when this request will not start an LLM run (it still gets the rate limit). */
  startsRun?: boolean;
  /** Defaults to production only, so local development and tests are not capped. */
  enforceQuota?: boolean;
  sessionPerMinute?: number;
  now?: number;
};

export function inputRejected(text: string): Response | null {
  const check = sanitizeUserInput(text);
  return check.safe ? null : Response.json({ error: "input_rejected", reason: check.reason }, { status: 400 });
}

/**
 * Returns a response to send instead of running, or null when the run may start.
 * Spends one quota turn only when the run starts.
 */
export async function guardLlmRun(req: Request, session: Session, opts: GuardOptions = {}): Promise<Response | null> {
  if (opts.text !== undefined) {
    const rejected = inputRejected(opts.text);
    if (rejected) return rejected;
  }
  const now = opts.now ?? Date.now();
  const ip = clientIp(req);
  if (!allow(`ip:${ip}`, IP_PER_MINUTE, now) || !allow(`s:${session.id}`, opts.sessionPerMinute ?? SESSION_PER_MINUTE, now)) {
    return jsonError(429, "Too many messages. Wait a minute.");
  }
  if (opts.startsRun === false) return null;
  if (!(opts.enforceQuota ?? quotaEnforced())) {
    // Not enforced (local development): still counted, so the screen can show the free-message counter.
    await consumeTurn(session, Number.MAX_SAFE_INTEGER, false, undefined, now);
    return null;
  }

  // TODO(SIWS): signed-in owners get 10 turns per 30 minutes (consumeTurn rolling window) once
  // Sign-In With Solana verifies the wallet on the server. Until then every caller is a guest:
  // an unverified cookie or header must never raise the quota.
  const ipKey = `guest-ip:${ip}`;
  if (dailyRemaining(ipKey, GUEST_TURNS_PER_IP_PER_DAY, now) <= 0) {
    return Response.json({ error: "rate_limit_exceeded", limit: GUEST_TURNS_PER_IP_PER_DAY, resetAt: nextDailyReset(now) }, { status: 429 });
  }
  const quota = await consumeTurn(session, GUEST_TURNS_PER_SESSION, false, undefined, now);
  if (!quota.allowed) {
    return Response.json({ error: "rate_limit_exceeded", limit: quota.limit, resetAt: quota.resetAt }, { status: 429 });
  }
  spendDaily(ipKey, now);
  return null;
}

/** The guest quota blocks only in production, so local development and tests are not capped. */
export function quotaEnforced(): boolean {
  return process.env.NODE_ENV === "production";
}

/**
 * Free messages left for this guest session, for the counter under the composer. Signed-in owners will
 * get 10 more once Sign-In With Solana exists (TODO(SIWS)); until then everyone is a guest.
 */
export function quotaEvent(session: Pick<Session, "turns">, enforced = quotaEnforced()): CopilotEvent {
  return { type: "quota", limit: GUEST_TURNS_PER_SESSION, remaining: Math.max(0, GUEST_TURNS_PER_SESSION - session.turns), enforced, signedIn: false };
}

/** Error text safe for the browser: code-written LLM errors pass, anything else becomes generic. */
export function safeErrorMessage(err: unknown, fallback: string): string {
  return err instanceof Error && (err.name === "LlmError" || err.name === "TurnBusyError") ? err.message : fallback;
}
