// Owner action routes (docs/specs/deploy-builder.md v0.7 sections 1, 2, 4, 5 and 6): deploy, withdraw and revoke
// prepare and confirm, the operation status, and pause, resume and stop. Each route takes the owner from the session,
// applies the owner-route rules (same Origin, JSON, 16 KB, private no-store) and never signs or sends.
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { OwnerOperations } from '../chain/deploy/types.ts';
import type { PlaneConfig } from '../config/env.ts';
import type { AgentRecord, Store } from '../store/types.ts';
import type { OwnerSessionGate } from '../workers/owner-session-gate.ts';
import { HedgeInProgressError, requestPause, requestResume, requestStop } from '../workers/control.ts';
import { SwapInFlightError } from '../store/types.ts';
import { AppError, ok } from './envelope.ts';
import { assertOwnerOrigin, readBody, requireSessionOwner } from './owner-auth.ts';

export interface OwnerOpsRouteDeps {
  readonly auth: PlaneConfig['ownerAuth'];
  readonly store: Store;
  /** Null when the infrastructure is missing (Postgres, the plane RPC): every route answers 501. */
  readonly ops: OwnerOperations | null;
  readonly session: Pick<OwnerSessionGate, 'status'> | null;
  readonly now: () => number;
}

function agentControlView(a: AgentRecord) {
  return { agentId: a.agentId, state: a.state, heldReason: a.heldReason, strategyId: a.strategyId, market: a.market, updatedAt: a.updatedAt };
}

export function ownerOpsRoutes(d: OwnerOpsRouteDeps): Hono {
  const app = new Hono();
  // Middleware is attached per route: a sub-app '*' middleware would also run for every other /v1 route.
  const guard = async (c: Context, next: () => Promise<void>) => {
    c.header('Cache-Control', 'private, no-store');
    if (!d.auth) throw new AppError('not_implemented', 'Wallet sign-in is not configured.');
    assertOwnerOrigin(c, d.auth);
    if (c.req.method === 'POST' && c.req.header('Content-Type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
      throw new AppError('validation_failed', 'Send an application/json request.');
    }
    if (!d.ops) throw new AppError('not_implemented');
    await next();
  };
  const limit = bodyLimit({ maxSize: 16 * 1024, onError: () => { throw new AppError('validation_failed', 'The request is too large.'); } });

  const owner = (c: Context) => requireSessionOwner(c, d.store, d.now());
  const ops = (): OwnerOperations => {
    if (!d.ops) throw new AppError('not_implemented');
    return d.ops;
  };
  const confirmBody = async (c: Context) => {
    const body = await readBody(c);
    if (typeof body.operationId !== 'string' || !/^op_[0-9a-f-]{36}$/.test(body.operationId)) throw new AppError('validation_failed', 'Send the operationId.');
    return { operationId: body.operationId, signatures: body.signatures };
  };
  const ownedAgent = async (c: Context, who: string) => {
    const a = await d.store.getAgent(c.req.param('agentId') ?? '');
    if (!a || a.owner !== who) throw new AppError('not_found', 'Unknown agent.');
    return a;
  };

  app.post('/deploy/prepare', guard, limit, async (c) => {
    const who = await owner(c);
    return c.json(ok(await ops().prepareDeploy(who, await readBody(c))));
  });
  app.post('/deploy/confirm', guard, limit, async (c) => {
    const who = await owner(c);
    const b = await confirmBody(c);
    return c.json(ok(await ops().confirm(who, 'deploy', null, b.operationId, b.signatures)));
  });
  app.get('/operations/:id', guard, async (c) => {
    const who = await owner(c);
    return c.json(ok(await ops().status(who, c.req.param('id') ?? '')));
  });
  // Ruling 12: the owner-signed transaction of a deploy, withdraw or revoke, exact or Solflare's checked change.
  app.post('/operations/:id/submit', guard, limit, async (c) => {
    const who = await owner(c);
    const id = c.req.param('id') ?? '';
    const body = await readBody(c);
    if (!/^op_[0-9a-f-]{36}$/.test(id) || typeof body.wire !== 'string' || !/^[A-Za-z0-9+/=]{80,1644}$/.test(body.wire)) {
      throw new AppError('validation_failed', 'Send the transaction your wallet signed.');
    }
    return c.json(ok(await ops().submit(who, id, body.wire)));
  });

  app.post('/agents/:agentId/withdraw/prepare', guard, limit, async (c) => {
    const who = await owner(c);
    const a = await ownedAgent(c, who);
    return c.json(ok(await ops().prepareWithdraw(who, a.agentId, await readBody(c))));
  });
  app.post('/agents/:agentId/withdraw/confirm', guard, limit, async (c) => {
    const who = await owner(c);
    const a = await ownedAgent(c, who);
    const b = await confirmBody(c);
    return c.json(ok(await ops().confirm(who, 'withdraw', a.agentId, b.operationId, b.signatures)));
  });
  app.post('/agents/:agentId/revoke/prepare', guard, limit, async (c) => {
    const who = await owner(c);
    const a = await ownedAgent(c, who);
    return c.json(ok(await ops().prepareRevoke(who, a.agentId)));
  });
  app.post('/agents/:agentId/revoke/confirm', guard, limit, async (c) => {
    const who = await owner(c);
    const a = await ownedAgent(c, who);
    const b = await confirmBody(c);
    return c.json(ok(await ops().confirm(who, 'revoke', a.agentId, b.operationId, b.signatures)));
  });

  /** Owner-signed swaps (docs/specs/owner-swaps.md ruling 9): the control refusals as 409s. */
  const swapControl = async <T>(run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (e) {
      if (e instanceof SwapInFlightError) throw new AppError('swap_in_flight');
      if (e instanceof HedgeInProgressError) throw new AppError('swap_in_flight', 'The agent is placing its hedge. Try again in a minute. Revoke always works.');
      throw e;
    }
  };

  // Owner-signed swaps (docs/specs/owner-swaps.md section 3): the direction comes from the agent's swap phase.
  app.post('/agents/:agentId/swap/prepare', guard, limit, async (c) => {
    const who = await owner(c);
    const a = await ownedAgent(c, who);
    return c.json(ok(await ops().prepareSwap(who, a.agentId)));
  });
  app.post('/agents/:agentId/swap/confirm', guard, limit, async (c) => {
    const who = await owner(c);
    const a = await ownedAgent(c, who);
    const b = await confirmBody(c);
    return c.json(ok(await ops().confirm(who, 'swap', a.agentId, b.operationId, b.signatures)));
  });

  // Controls: requests the worker carries out (section 6). Never blocked by a flag or the kill switch.
  app.post('/agents/:agentId/pause', guard, limit, async (c) => {
    const who = await owner(c);
    const a = await ownedAgent(c, who);
    const next = await swapControl(() => requestPause(d.store, a.agentId));
    return c.json(ok(agentControlView(next ?? a)));
  });
  app.post('/agents/:agentId/resume', guard, limit, async (c) => {
    const who = await owner(c);
    const a = await ownedAgent(c, who);
    const next = await requestResume(d.store, a.agentId);
    return c.json(ok(agentControlView(next ?? a)));
  });
  app.post('/agents/:agentId/stop', guard, limit, async (c) => {
    const who = await owner(c);
    const a = await ownedAgent(c, who);
    // Smart Switch needs the session only while its Arbitrage leg holds a swap record (stage 2); stage 1 never swaps.
    const swapping = a.strategyId === 'neutral-carry' || (a.strategyId === 'regime' && !!a.carrySwap && a.carrySwap.phase !== 'done');
    if (swapping && d.session && (await d.session.status(who)) === 'lost') {
      throw new AppError('phoenix_session_missing', 'Sign in to Phoenix again to stop your agent.');
    }
    const next = await swapControl(() => requestStop(d.store, a.agentId));
    return c.json(ok(agentControlView(next ?? a)));
  });
  return app;
}
