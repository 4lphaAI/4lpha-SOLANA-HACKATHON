import { Hono } from 'hono';
import { identityHash } from '../chain/deploy/service.ts';
import { unsignedWireBase64 } from '../chain/transactions.ts';
import type { OperationRecord } from '../store/types.ts';
import type { OwnerOpsWriter } from '../store/owner-ops.ts';
import { mainTraderAddress } from '../venue/phoenix/owner-ops/addresses.ts';
import type { AppDeps } from './app.ts';
import { AppError, ok } from './envelope.ts';
import { fundingAmount } from './manual-funding.ts';
import { BuildRefusal } from '../venue/phoenix/owner-ops/build.ts';

type Deps = NonNullable<AppDeps['manual']>;
async function allow(owner: string, w: OwnerOpsWriter, d: Deps, amount: bigint, fee: string) {
  if (!d.enabled) throw new AppError('strategy_disabled', 'Manual withdrawals are disabled.');
  if ((await w.agentsOfOwner(owner)).some(a => a.state !== 'stopped')) throw new AppError('manual_locked');
  if (await w.depositNeedsReview(owner) || await w.orderNeedsReview(owner)) throw new AppError('operation_pending', 'A previous transaction needs reconciliation.');
  const state = await d.venue.withdrawalState(owner);
  if (state.owner !== owner || !state.registered || state.delegated) throw new AppError('manual_locked');
  if (state.reason || amount > BigInt(state.availableMicro)) throw new AppError('validation_failed', state.reason ?? 'Withdrawable USDC changed. Refresh the amount.');
  if (BigInt(state.feeMicro) > BigInt(fee)) throw new AppError('validation_failed', 'The Phoenix fee changed. Refresh the amount.');
}

export function manualWithdrawRoutes(deps: AppDeps) {
  const app = new Hono<{ Variables: { owner: string; sessionHash: string } }>();
  const d = deps.manual!;
  app.get('/status', async c => {
    const owner = c.get('owner');
    const [state, agents] = await Promise.all([d.venue.withdrawalState(owner), deps.store.listAgentsByOwner(owner, new Date(deps.now() - 30 * 86400000).toISOString())]);
    const active = agents.find(a => a.state !== 'stopped');
    const manualLocked = state.delegated || !!active;
    const agentView = active ? 'running' : state.delegated && agents.some(a => a.state === 'stopped') ? 'history' : null;
    return c.json(ok({ ...state, phoenixAvailableMicro: state.availableMicro, agentView, manualLocked, enabled: d.enabled, walletAssertions: !!d.withdrawWalletAssertions,
      ...(manualLocked ? { availableMicro: '0', reason: active ? 'Manual withdrawal is locked while the agent is active.'
        : 'Trading access is still delegated. Revoke access to enable manual withdrawal.' } : {}) }));
  });
  app.post('/prepare', async c => {
    const b = await c.req.json().catch(() => null);
    if (!b || Object.keys(b).some(k => !['amount', 'feeMicro', 'feeShown', 'requestId'].includes(k)) ||
        typeof b.feeMicro !== 'string' || !/^\d{1,20}$/.test(b.feeMicro) || typeof b.requestId !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(b.requestId)) throw new AppError('validation_failed');
    const amount = fundingAmount(b.amount), amountMicro = String(amount), owner = c.get('owner'), feeMicro: string = b.feeMicro;
    const operationId = 'manual_' + b.requestId, kind = 'manual_withdraw' as const;
    return c.json(ok(await d.ops.withOwnerLock(owner, async w => {
      if (await d.ops.getOperation(operationId) || (await w.openOperationsOfOwner(owner)).length) throw new AppError('operation_pending');
      await allow(owner, w, d, amount, feeMicro);
      const [boundary] = await d.venue.rpc.signatures(await mainTraderAddress(owner), { limit: 1 });
      if (!boundary) throw new AppError('venue_unavailable');
      let fm;
      try { fm = await d.venue.buildWithdrawal(owner, amount); }
      catch (err) {
        if (!(err instanceof BuildRefusal)) throw err;
        throw new AppError('validation_failed', err.reason === 'wallet_sol' ? 'Add SOL to your wallet for the fee and account rent.'
          : 'Phoenix could not execute this withdrawal. Refresh the amount.');
      }
      const now = deps.now(), at = new Date(now).toISOString(), expiresAt = new Date(now + 60000).toISOString();
      const response = { operationId, kind, owner, amountMicro, feeMicro, expiresAt, walletAssertions: d.withdrawWalletAssertions === true && b.feeShown === true,
        transactions: [{ id: 'manual-1', base64: unsignedWireBase64(fm.messageBytes) }] };
      await w.insertOwnerOperation({ operationId, kind, owner, agentId: '', requestHash: identityHash(owner, 0, kind, { amountMicro, feeMicro }),
        status: 'awaiting_signatures', createdAt: at, updatedAt: at, expiresAt, prepared: response,
        baseline: { traderExists: true, positionAuthority: owner, quoteCollateralRaw: null, latestTraderSignature: boundary.signature,
          readAtSlot: String(boundary.slot), boundary: { signature: boundary.signature, slot: String(boundary.slot) } },
        transactions: [{ id: 'manual-1', messageHash: fm.messageHash, lastValidBlockHeight: String(fm.lastValidBlockHeight), signature: null, landed: false, error: null }] });
      return response;
    })));
  });
  return app;
}

export async function submitWithdrawal(d: Deps, w: OwnerOpsWriter, op: OperationRecord, wire: string, now: () => number) {
  const signed = await d.venue.readSignedDeposit(op.owner, wire);
  const tx = op.transactions[0]!;
  if (tx.depositBinding) {
    if (signed.hash === tx.depositBinding.hash && signed.signature === tx.depositBinding.signature) return { signature: signed.signature };
    throw new AppError('operation_pending');
  }
  const p = op.prepared;
  if (!p || op.status !== 'awaiting_signatures' || op.hints?.length || now() >= Date.parse(op.expiresAt)) throw new AppError('expired');
  if (!d.enabled || (signed.hash !== tx.messageHash && !(p.walletAssertions === true && d.withdrawWalletAssertions))) throw new AppError('strategy_disabled');
  const stored = Array.isArray(p.transactions) && p.transactions.length === 1 ? p.transactions[0]?.base64 : null;
  if (typeof stored !== 'string' || typeof p.amountMicro !== 'string' || typeof p.feeMicro !== 'string') throw new AppError('validation_failed');
  const amount = BigInt(p.amountMicro);
  await d.venue.checkWithdrawal(op.owner, amount, BigInt(p.feeMicro), stored, tx.messageHash, signed);
  await allow(op.owner, w, d, amount, p.feeMicro);
  if (now() >= Date.parse(op.expiresAt) || tx.lastValidBlockHeight === null || await d.venue.rpc.blockHeight('confirmed') > BigInt(tx.lastValidBlockHeight)) throw new AppError('expired');
  await d.ops.bindDeposit(op.operationId, tx.messageHash, { hash: signed.hash, signature: signed.signature, messageBase64: signed.messageBase64 }, new Date(now()).toISOString());
  try { await d.venue.broadcast(signed.candidate.wire); } catch { /* The journal owns the signed identity until reconciliation. */ }
  return { signature: signed.signature };
}
