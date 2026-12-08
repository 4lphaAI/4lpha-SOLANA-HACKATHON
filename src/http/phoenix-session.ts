// Routes of the owner's Phoenix session (docs/specs/phoenix-owner-session.md section 3): nonce, verify, status.
// The same owner-route rules as /v1/auth (Origin, Sec-Fetch-Site, JSON on POST, 4 KB, no-store). The routes answer
// 501 before Phoenix is called or the owner is asked to sign unless the feature is on (service present).
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { PlaneConfig } from '../config/env.ts';
import type { Store } from '../store/types.ts';
import { OwnerSessionError, type OwnerSessionService } from '../venue/phoenix/owner-session/service.ts';
import { AppError, ok } from './envelope.ts';
import { assertOwnerOrigin, readBody, requireOwnerSession } from './owner-auth.ts';

/** Proposed limits (spec section 3): per owner and global; the counters live in memory, one plane process in v1. */
export const LIMITS = {
  noncePerOwner: { limit: 5, windowMs: 10 * 60_000 },
  verifyPerOwner: { limit: 10, windowMs: 10 * 60_000 },
  nonceGlobal: { limit: 60, windowMs: 60_000 },
} as const;

export interface RateLimit {
  readonly key: string;
  readonly limit: number;
  readonly windowMs: number;
}

export interface RateLimiter {
  /** Records a hit; false when the key is over its limit in the window (the hit is not counted then). */
  hit(key: string, limit: number, windowMs: number, nowMs: number): boolean;
  /** Checks every limit first; records the hit on all of them only when none is over. */
  hitAll(limits: readonly RateLimit[], nowMs: number): boolean;
}

export function createRateLimiter(): RateLimiter {
  const hits = new Map<string, number[]>();
  const recent = (key: string, windowMs: number, nowMs: number) => (hits.get(key) ?? []).filter((t) => t > nowMs - windowMs);
  return {
    hitAll(limits, nowMs) {
      if (limits.some((l) => recent(l.key, l.windowMs, nowMs).length >= l.limit)) return false;
      for (const l of limits) hits.set(l.key, [...recent(l.key, l.windowMs, nowMs), nowMs]);
      return true;
    },
    hit(key, limit, windowMs, nowMs) {
      const recent = (hits.get(key) ?? []).filter((t) => t > nowMs - windowMs);
      if (recent.length >= limit) {
        hits.set(key, recent);
        return false;
      }
      recent.push(nowMs);
      hits.set(key, recent);
      if (hits.size > 10_000) {
        for (const [k, v] of hits) if (v.every((t) => t <= nowMs - windowMs)) hits.delete(k);
      }
      return true;
    },
  };
}

function toAppError(err: unknown): unknown {
  return err instanceof OwnerSessionError ? new AppError(err.code) : err;
}

export interface PhoenixSessionRouteDeps {
  readonly auth: PlaneConfig['ownerAuth'];
  readonly store: Store;
  readonly service: OwnerSessionService | null;
  readonly now: () => number;
  readonly limiter?: RateLimiter;
}

export function phoenixSessionRoutes(deps: PhoenixSessionRouteDeps): Hono {
  const { auth, store, service, now } = deps;
  const limiter = deps.limiter ?? createRateLimiter();
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    if (!auth) throw new AppError('not_implemented', 'Wallet sign-in is not configured.');
    assertOwnerOrigin(c, auth);
    if (c.req.method === 'POST' && c.req.header('Content-Type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
      throw new AppError('validation_failed', 'Send an application/json request.');
    }
    if (!service) throw new AppError('not_implemented', 'Phoenix sign-in is not available.');
    await next();
  });
  app.use('*', bodyLimit({ maxSize: 4096, onError: () => { throw new AppError('validation_failed'); } }));
  const svc = (): OwnerSessionService => {
    if (!service) throw new AppError('not_implemented');
    return service;
  };

  app.post('/nonce', async (c) => {
    const { owner, tokenHash } = await requireOwnerSession(c, store, now());
    const t = now();
    if (!limiter.hitAll([{ key: 'nonce:' + owner, ...LIMITS.noncePerOwner }, { key: 'nonce:*', ...LIMITS.nonceGlobal }], t)) {
      throw new AppError('rate_limited');
    }
    try {
      return c.json(ok(await svc().startNonce(owner, tokenHash)));
    } catch (err) {
      throw toAppError(err);
    }
  });

  app.post('/verify', async (c) => {
    const { owner, tokenHash } = await requireOwnerSession(c, store, now());
    if (!limiter.hit('verify:' + owner, LIMITS.verifyPerOwner.limit, LIMITS.verifyPerOwner.windowMs, now())) throw new AppError('rate_limited');
    const body = await readBody(c);
    if (typeof body.signature !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(body.signature)) throw new AppError('validation_failed');
    try {
      return c.json(ok({ status: await svc().verify(owner, tokenHash, body.signature) }));
    } catch (err) {
      throw toAppError(err);
    }
  });

  app.get('/', async (c) => {
    const { owner } = await requireOwnerSession(c, store, now());
    return c.json(ok(await svc().describe(owner)));
  });

  return app;
}

/**
 * The deploy hook (spec section 3). Deploy prepare calls it after inserting its `preparing` agent row. Neutral Carry
 * and Regime Switch need an active session; Grid does not. With the feature off, a swapping strategy is refused.
 */
export async function requirePhoenixSession(service: OwnerSessionService | null, owner: string, strategy: string): Promise<void> {
  const needs = strategy === 'neutral-carry' || strategy === 'regime';
  if (!needs) return;
  if (!service) throw new AppError('phoenix_session_missing');
  let ok: boolean;
  try {
    ok = await service.hasRequiredSession(owner, strategy);
  } catch {
    throw new AppError('venue_unavailable'); // a lock timeout or a database error: try again, not sign again
  }
  if (!ok) throw new AppError('phoenix_session_missing');
}

/** The answer of POST /v1/agents/:id/stop while the session is lost (spec section 5): the agent keeps holding. */
export const STOP_NEEDS_PHOENIX_SIGN_IN = 'Sign in to Phoenix again to stop your agent.';
