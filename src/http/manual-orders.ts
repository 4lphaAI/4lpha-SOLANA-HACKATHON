import { Hono } from 'hono';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { bodyLimit } from 'hono/body-limit';
import { AppError, ok } from './envelope.ts';
import { assertOwnerOrigin, requireOwnerSession } from './owner-auth.ts';
import type { AppDeps } from './app.ts';
import type { ManualVenue } from '../venue/phoenix/manual.ts';
import { readDraft } from '../venue/phoenix/manual-quote.ts';
import { mainTraderAddress } from '../venue/phoenix/owner-ops/addresses.ts';
import { unsignedWireBase64 } from '../chain/transactions.ts';
import { canonicalJson, identityHash } from '../chain/deploy/service.ts';
import { OwnerBusyError, OwnerOpsSaturatedError, type OwnerOpsStore, type OwnerOpsWriter } from '../store/owner-ops.ts';
import type { OperationKind, OperationRecord } from '../store/types.ts';
import { fundingRoutes } from './manual-funding.ts';
import { manualWithdrawRoutes, submitWithdrawal } from './manual-withdraw.ts';
import { isPhoenixRateLimit, PHOENIX_BUSY } from '../venue/phoenix/rate-limit.ts';
import type { localSponsor } from '../services/sponsor-client.ts';
import type { SetupChallenges } from '../store/setup-challenges.ts';

export interface ManualDeps {
  venue: ManualVenue;
  ops: OwnerOpsStore;
  enabled: boolean;
  walletAssertions?: boolean;
  withdrawWalletAssertions?: boolean;
  /** MANUAL_SOLFLARE_ORDER_ASSERTIONS (docs/specs/solflare-orders.md), off by default, independent of deposits. */
  orderWalletAssertions?: boolean;
  sponsor?: ReturnType<typeof localSponsor> | undefined;
  setupChallenges?: SetupChallenges | undefined;
}
/** A Phoenix 429 becomes a plain busy answer. Route handlers apply it; Hono hands handler errors to onError first. */
function busy(e: unknown): never {
  if (isPhoenixRateLimit(e)) throw new AppError('venue_unavailable', PHOENIX_BUSY);
  throw e;
}
export function manualRoutes(deps: AppDeps) {
  const proof = (owner: string, draft: unknown, ticket: unknown, trigger: unknown, expires: number) =>
    createHmac('sha256', deps.config.ownerAuth!.secret)
      .update('4lpha/manual/quote/v1\0')
      .update(canonicalJson({ owner, draft, ticket, trigger, expires }))
      .digest('hex');
  const app = new Hono<{ Variables: { owner: string; sessionHash: string } }>();
  app.use(
    '*',
    bodyLimit({
      maxSize: 8192,
      onError: () => {
        throw new AppError('validation_failed');
      },
    }),
  );
  app.use('*', async (c, next) => {
    c.header('Cache-Control', 'private, no-store');
    if (!deps.config.ownerAuth) throw new AppError('unauthorized');
    assertOwnerOrigin(c, deps.config.ownerAuth);
    if (c.req.method === 'POST' && c.req.header('content-type')?.split(';')[0] !== 'application/json')
      throw new AppError('validation_failed');
    const session = await requireOwnerSession(c, deps.store, deps.now());
    c.set('owner', session.owner);
    c.set('sessionHash', session.tokenHash);
    if (!deps.manual || !deps.ownerOps)
      throw new AppError('venue_unavailable', 'Manual trading is not configured.');
    try {
      await next();
    } catch (e) {
      if (e instanceof OwnerBusyError) throw new AppError('operation_pending');
      if (e instanceof OwnerOpsSaturatedError)
        throw new AppError('venue_unavailable', 'Too many pending requests.');
      if (isPhoenixRateLimit(e))
        throw new AppError('venue_unavailable', PHOENIX_BUSY);
      throw e;
    }
  });
  app.route('/funding', fundingRoutes(deps));
  app.route('/funding/withdraw', manualWithdrawRoutes(deps));
  app.get('/conditionals', async (c) => c.json(ok(await deps.manual!.venue.conditionals(c.get('owner')))));
  app.get('/pending', async (c) =>
    c.json(
      ok(
        await deps.manual!.ops.withOwnerLock(c.get('owner'), async (w) => {
          const open = await w.openOperationsOfOwner(c.get('owner'));
          return open.find((op) => op.kind.startsWith('manual_'))?.operationId ?? null;
        }),
      ),
    ),
  );
  app.post('/orders/validate', async (c) => {
    const owner = c.get('owner');
    const draft = readDraft(await c.req.json().catch(() => null));
    if (
      (await deps.store.listAgentsByOwner(owner, new Date(deps.now()).toISOString())).some(
        (a) => a.state !== 'stopped',
      )
    )
      throw new AppError('manual_locked');
    const preview = await deps.manual!.venue.preview(owner, draft).catch(busy);
    const expires = deps.now() + 60_000;
    return c.json(
      ok({
        ...preview,
        expires,
        proof: proof(owner, draft, preview.ticket, preview.trigger, expires),
        enabled: deps.manual!.enabled && !(deps.config.flags.killSwitch && draft.action === 'order'),
        // The review shows Solflare's possible extra fee before Sign (spec, capability and fee disclosure).
        walletAssertions: deps.manual!.orderWalletAssertions === true,
      }),
    );
  });
  app.post('/confirm', async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body.operationId !== 'string') throw new AppError('validation_failed');
    const owner = c.get('owner'),
      op = await deps.manual!.ops.getOperation(body.operationId);
    if (!op || op.owner !== owner || !op.kind.startsWith('manual_')) throw new AppError('not_found');
    const { operation } = await deps.ownerOps!.confirm(owner, op.kind, null, op.operationId, body.signatures);
    return c.json(ok(operation));
  });
  app.post('/submit', async (c) => {
    const owner = c.get('owner'),
      d = deps.manual!;
    const body = await c.req.json().catch(() => null);
    if (
      !body ||
      typeof body.operationId !== 'string' ||
      typeof body.wire !== 'string' ||
      !/^[A-Za-z0-9+/=]{80,1644}$/.test(body.wire)
    )
      throw new AppError('validation_failed');
    return c.json(
      ok(
        await d.ops.withOwnerLock(owner, async (w) => {
          const op = await d.ops.getOperation(body.operationId);
          if (!op || op.owner !== owner || !op.kind.startsWith('manual_')) throw new AppError('not_found');
          if (op.kind === 'manual_withdraw') return submitWithdrawal(d, w, op, body.wire, deps.now).catch(busy);
          if (op.kind !== 'manual_deposit' && op.prepared?.bindOrder === true) return submitBoundOrder(w, op, owner, body.wire).catch(busy);
          const tx = op.transactions[0]!;
          const deposit = op.kind === 'manual_deposit' && op.prepared?.bindDeposit === true
            ? await d.venue.readSignedDeposit(owner, body.wire) : null;
          const signature = deposit?.signature ?? await d.venue.checkSigned(owner, body.wire, tx.messageHash);
          if (deposit && tx.depositBinding) {
            if (tx.depositBinding.hash === deposit.hash && tx.depositBinding.signature === signature) return { signature };
            throw new AppError('operation_pending', 'A different version is already bound to this deposit.');
          }
          if (op.status !== 'awaiting_signatures' || op.hints?.some((h) => h.signature === signature)) {
            if (deposit) throw new AppError('expired');
            return { signature };
          }
          if (
            !d.enabled ||
            ((op.kind === 'manual_order' || op.kind === 'manual_deposit') && deps.config.flags.killSwitch)
          )
            throw new AppError('strategy_disabled');
          if (deposit && deposit.hash !== tx.messageHash) {
            const p = op.prepared!;
            if (Date.parse(op.expiresAt) <= deps.now()) throw new AppError('expired');
            const wire = Array.isArray(p.transactions) && p.transactions.length === 1 ? p.transactions[0]?.base64 : null;
            if (typeof wire !== 'string' || typeof p.amountMicro !== 'string') throw new AppError('validation_failed');
            try {
              if (d.walletAssertions !== true || p.walletAssertions !== true) throw new AppError('validation_failed', 'Wallet-changed deposits are disabled.');
              await d.venue.verifyDepositVariant(owner, BigInt(p.amountMicro), wire, tx.messageHash, deposit);
            } catch (e) {
              const m = deposit.candidate.m;
              await d.ops.rememberDepositRefusal(op.operationId, { hash: deposit.hash, count: m.instructions.length,
                lengths: m.instructions.slice(0,64).map(ix => ix.data?.length ?? 0),
                programs: [...new Set(m.instructions.map(ix => m.staticAccounts[ix.programAddressIndex]!))].slice(0,32) });
              throw e;
            }
          }
          if (deposit && (!d.enabled || deps.config.flags.killSwitch ||
              (deposit.hash !== tx.messageHash && d.walletAssertions !== true))) throw new AppError('strategy_disabled');
          const account =
            op.kind === 'manual_deposit'
              ? { ...(await d.venue.fundingState(owner)), positions: [] }
              : await d.venue.account(owner);
          if ((await w.agentsOfOwner(owner)).some((a) => a.state !== 'stopped') || account.delegated)
            throw new AppError('manual_locked');
          if (!account.registered) throw new AppError('trader_not_activated');
          const approved = op.prepared?.ticket as import('../venue/phoenix/manual-quote.ts').Ticket | undefined;
          if (op.kind === 'manual_deposit' && !account.depositEnabled) throw new AppError('trader_not_activated');
          if (!approved && op.kind !== 'manual_deposit')
            throw new AppError('validation_failed', 'Order review unavailable.');
          if (
            approved?.action === 'close' &&
            !account.positions.some(
              (p) =>
                p.symbol === approved.symbol &&
                p.size === approved.size &&
                (p.side === 'long') === (approved.side === 'sell'),
            )
          )
            throw new AppError('validation_failed', 'The position changed. Review the close again.');
          if (approved?.action === 'cancelTrigger') {
            const group = (await d.venue.conditionals(owner)).find(
              (t) => t.symbol === approved.symbol && t.id === approved.id,
            );
            if (!group || canonicalJson(group) !== canonicalJson(op.prepared?.trigger))
              throw new AppError('validation_failed', 'The triggers changed. Review them again.');
          }
          if (
            deps.now() >= Date.parse(op.expiresAt) ||
            (await d.venue.rpc.blockHeight('confirmed')) > BigInt(tx.lastValidBlockHeight!)
          )
            throw new AppError('expired');
          // Persist the exact signature before the sole broadcast. A timeout or a crash is reconciled by signature/hash.
          if (deposit) await d.ops.bindDeposit(op.operationId, tx.messageHash, {
            hash: deposit.hash, signature, messageBase64: deposit.messageBase64,
          }, new Date(deps.now()).toISOString());
          else await d.ops.addHints(
            op.operationId,
            [{ txId: tx.id, signature, status: 'pending' }],
            new Date(deps.now()).toISOString(),
          );
          try {
            await d.venue.broadcast(deposit?.candidate.wire ?? body.wire);
          } catch {
            /* pending until finalized or expired */
          }
          return { signature };
        }),
      ),
    );
  });
  /**
   * docs/specs/solflare-orders.md. One path for exact and Solflare-changed messages of a bindOrder record: verify,
   * simulate a changed one, re-check every live gate, bind atomically, then the sole broadcast of the decoded bytes.
   */
  async function submitBoundOrder(w: OwnerOpsWriter, op: OperationRecord, owner: string, wire: string) {
    const d = deps.manual!, tx = op.transactions[0]!, p = op.prepared!;
    const signed = await d.venue.readSignedOrder(owner, wire);
    if (tx.depositBinding) {
      if (tx.depositBinding.hash === signed.hash && tx.depositBinding.signature === signed.signature) return { signature: signed.signature };
      throw new AppError('operation_pending', 'A different version is already bound to this order.');
    }
    if (op.status !== 'awaiting_signatures' || op.hints?.length) throw new AppError('expired');
    const live = (changed: boolean) => d.enabled && !(op.kind === 'manual_order' && deps.config.flags.killSwitch) &&
      (!changed || (d.orderWalletAssertions === true && p.walletAssertions === true));
    const changed = signed.hash !== tx.messageHash;
    if (!live(false)) throw new AppError('strategy_disabled');
    if (changed) {
      if (Date.parse(op.expiresAt) <= deps.now()) throw new AppError('expired');
      const stored = Array.isArray(p.transactions) && p.transactions.length === 1 ? p.transactions[0]?.base64 : null;
      try {
        if (!live(true)) throw new AppError('validation_failed', 'Wallet-changed orders are disabled.');
        if (typeof stored !== 'string' || typeof p.createConditions !== 'boolean') throw new AppError('validation_failed');
        await d.venue.verifyOrderVariant(owner, stored, tx.messageHash, p.createConditions, signed);
      } catch (e) {
        const m = signed.candidate.m;
        await d.ops.rememberDepositRefusal(op.operationId, { hash: signed.hash, count: m.instructions.length,
          lengths: m.instructions.slice(0, 64).map(ix => ix.data?.length ?? 0),
          programs: [...new Set(m.instructions.map(ix => m.staticAccounts[ix.programAddressIndex]!))].slice(0, 32) });
        throw e;
      }
    }
    // Freshness and every live gate after the simulation, immediately before the bind.
    const account = await d.venue.account(owner);
    if ((await w.agentsOfOwner(owner)).some((a) => a.state !== 'stopped') || account.delegated) throw new AppError('manual_locked');
    if (!account.registered) throw new AppError('trader_not_activated');
    const approved = p.ticket as import('../venue/phoenix/manual-quote.ts').Ticket | undefined;
    if (!approved) throw new AppError('validation_failed', 'Order review unavailable.');
    if (approved.action === 'close' && !account.positions.some((x) => x.symbol === approved.symbol && x.size === approved.size &&
        (x.side === 'long') === (approved.side === 'sell'))) throw new AppError('validation_failed', 'The position changed. Review the close again.');
    if (approved.action === 'cancel' && !account.orders.some((o) => o.symbol === approved.symbol && o.orderId === approved.id))
      throw new AppError('validation_failed', 'The order changed. Review the cancel again.');
    if (approved.action === 'cancelTrigger') {
      const group = (await d.venue.conditionals(owner)).find((t) => t.symbol === approved.symbol && t.id === approved.id);
      if (!group || canonicalJson(group) !== canonicalJson(p.trigger)) throw new AppError('validation_failed', 'The triggers changed. Review them again.');
    }
    if (!live(changed)) throw new AppError('strategy_disabled');
    if (deps.now() >= Date.parse(op.expiresAt) || (await d.venue.rpc.blockHeight('confirmed')) > BigInt(tx.lastValidBlockHeight!))
      throw new AppError('expired');
    // The bind is the only gate to the broadcast. A timeout after it stays pending; it is never resent under a new identity.
    await d.ops.bindDeposit(op.operationId, tx.messageHash, { hash: signed.hash, signature: signed.signature,
      messageBase64: signed.messageBase64 }, new Date(deps.now()).toISOString());
    try {
      await d.venue.broadcast(signed.candidate.wire);
    } catch {
      /* pending until finalized or expired */
    }
    return { signature: signed.signature };
  }
  const paths = [
    '/orders/prepare',
    '/positions/:target/close/prepare',
    '/orders/:target/cancel/prepare',
    '/triggers/:target/cancel/prepare',
  ] as const;
  for (const path of paths)
    app.post(path, async (c) => {
      const owner = c.get('owner'),
        d = deps.manual!;
      const body = await c.req.json().catch(() => null);
      if (
        !body ||
        typeof body.requestId !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.requestId)
      )
        throw new AppError('validation_failed', 'An order request ID is required.');
      const draft = readDraft(body.draft);
      const expectedAction =
        path === paths[0] ? 'order' : path === paths[1] ? 'close' : path === paths[2] ? 'cancel' : 'cancelTrigger';
      if (
        draft.action !== expectedAction ||
        (draft.action !== 'order' &&
          c.req.param('target') !== (draft.action === 'close' ? draft.symbol : draft.id))
      )
        throw new AppError('validation_failed');
      if (!d.enabled || (deps.config.flags.killSwitch && draft.action === 'order'))
        throw new AppError('strategy_disabled', 'Manual order placement is disabled.');
      const kind: OperationKind =
        draft.action === 'order' ? 'manual_order' : draft.action === 'close' ? 'manual_close' : 'manual_cancel';
      const operationId = 'manual_' + body.requestId;
      const hash = identityHash(owner, 0, kind, { draft, ticket: body.ticket, trigger: body.trigger ?? null });
      const prepared = await d.ops.withOwnerLock(owner, async (w) => {
        if ((await w.agentsOfOwner(owner)).some((a) => a.state !== 'stopped')) throw new AppError('manual_locked');
        const previous = await d.ops.getOperation(operationId);
        if (
          previous &&
          (previous.owner !== owner || previous.requestHash !== hash || previous.status !== 'awaiting_signatures')
        )
          throw new AppError('operation_pending');
        if ((await w.openOperationsOfOwner(owner)).some((op) => op.operationId !== operationId))
          throw new AppError('operation_pending');
        if (await w.orderNeedsReview(owner))
          throw new AppError('operation_pending', 'A previous order needs review before you can trade again.');
        if (
          typeof body.expires !== 'number' ||
          deps.now() >= body.expires ||
          typeof body.proof !== 'string' ||
          !/^[0-9a-f]{64}$/.test(body.proof) ||
          !timingSafeEqual(
            Buffer.from(body.proof, 'hex'),
            Buffer.from(proof(owner, draft, body.ticket, body.trigger ?? null, body.expires), 'hex'),
          )
        )
          throw new AppError('validation_failed', 'This review has changed or expired. Review a fresh quote.');
        const checked = await d.venue.preview(owner, draft, body.ticket).catch(busy);
        if (identityHash(owner, 0, kind, { draft, ticket: checked.ticket, trigger: checked.trigger }) !== hash)
          throw new AppError('validation_failed', 'The price or order changed. Review a fresh quote.');
        // Served once: an honest client asks the wallet once per operation (spec, binding and settlement).
        if (previous) throw new AppError('operation_pending', 'This order was already prepared. Review it again.');
        const trader = await mainTraderAddress(owner);
        const [boundary] = await d.venue.rpc.signatures(trader, { limit: 1 });
        if (!boundary) throw new AppError('venue_unavailable', 'Cannot establish account history for this order.');
        const { fm, slot, createConditions } = await d.venue.build(owner, checked.ticket).catch(busy);
        const at = new Date(deps.now()).toISOString(),
          expiresAt = new Date(deps.now() + 60_000).toISOString();
        const response = {
          operationId,
          kind,
          expiresAt,
          slot,
          ticket: checked.ticket,
          trigger: checked.trigger,
          transactions: [{ id: 'manual-1', base64: unsignedWireBase64(fm.messageBytes) }],
          // Every new order record is bound once, exact or changed; changes need the flag and a displayed fee.
          bindOrder: true,
          createConditions,
          walletAssertions: d.orderWalletAssertions === true && body.feeShown === true,
        };
        await w.insertOwnerOperation({
          operationId,
          kind,
          owner,
          agentId: '',
          status: 'awaiting_signatures',
          requestHash: hash,
          createdAt: at,
          updatedAt: at,
          expiresAt,
          baseline: {
            traderExists: true,
            positionAuthority: owner,
            quoteCollateralRaw: null,
            latestTraderSignature: boundary.signature,
            readAtSlot: slot,
            boundary: { signature: boundary.signature, slot: String(boundary.slot) },
          },
          prepared: response,
          transactions: [
            {
              id: 'manual-1',
              messageHash: fm.messageHash,
              lastValidBlockHeight: String(fm.lastValidBlockHeight),
              signature: null,
              landed: false,
              error: null,
            },
          ],
        });
        return response;
      });
      return c.json(ok(prepared));
    });
  return app;
}
