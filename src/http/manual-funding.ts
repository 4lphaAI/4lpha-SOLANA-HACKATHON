import { Hono } from 'hono';
import {
  address,
  assertIsSignatureBytes,
  getBase58Encoder,
  getPublicKeyFromAddress,
  isSignature,
  verifySignature,
} from '@solana/kit';
import { AppError, ok } from './envelope.ts';
import type { AppDeps } from './app.ts';
import { mainTraderAddress, ownerUsdcAccount } from '../venue/phoenix/owner-ops/addresses.ts';
import { identityHash } from '../chain/deploy/service.ts';
import { unsignedWireBase64 } from '../chain/transactions.ts';
import type { OwnerOpsWriter } from '../store/owner-ops.ts';
import { BuildRefusal } from '../venue/phoenix/owner-ops/build.ts';

export function fundingAmount(raw: unknown) {
  if (typeof raw !== 'string' || !/^([1-9]\d{0,13}|0)(\.\d{1,6})?$/.test(raw))
    throw new AppError('validation_failed', 'Enter a USDC amount with up to six decimals.');
  const [whole, fraction = ''] = raw.split('.');
  const amount = BigInt(whole! + fraction.padEnd(6, '0'));
  if (amount <= 0n || amount >= 1n << 64n)
    throw new AppError('validation_failed', 'Enter a valid positive USDC amount.');
  return amount;
}
export function setupMessage(domain: string, owner: string, nonce: string, expiresAt: string) {
  return [
    'Setup Phoenix Account',
    'I authorize 4lpha to open my Phoenix account only. 4lpha pays the setup fee.',
    'Wallet: ' + owner,
    'Site: https://' + domain,
    'Network: Solana mainnet',
    'Nonce: ' + nonce,
    'Expires: ' + expiresAt,
  ].join('\n');
}
/** Mounted behind manualRoutes session, same-origin and body-size middleware. */
export function fundingRoutes(deps: AppDeps) {
  const app = new Hono<{ Variables: { owner: string; sessionHash: string } }>();
  const walletFunds = async (owner: string) =>
    (await deps.manual!.venue.rpc.tokenAccountBalance(await ownerUsdcAccount(owner))) ?? 0n;
  const solRefusal = async (owner: string) => {
    const cost = await deps.manual!.venue.depositCost(owner).catch(() => null);
    const message = cost && cost.suggestedTopUpSol !== '0'
      ? `Add ${cost.suggestedTopUpSol} SOL to your wallet for fees and rent, then refresh.`
      : 'The wallet could not cover the SOL fee or account rent. Refresh your SOL balance.';
    return new AppError('validation_failed', message);
  };
  const checkEnabled = () => {
    if (!deps.manual!.enabled || deps.config.flags.killSwitch)
      throw new AppError('strategy_disabled', 'Manual funding is disabled.');
  };
  async function checkOwner(owner: string, w: OwnerOpsWriter) {
    const [account, agents] = await Promise.all([deps.manual!.venue.fundingState(owner), w.agentsOfOwner(owner)]);
    if (agents.some((a) => a.state !== 'stopped') || account.delegated) throw new AppError('manual_locked');
    return account;
  }
  app.get('/status', async (c) => {
    const owner = c.get('owner'),
      d = deps.manual!;
    const [a, balance, canSponsor, agents] = await Promise.all([
      d.venue.fundingState(owner),
      walletFunds(owner),
      d.sponsor?.available() ?? false,
      deps.store.listAgentsByOwner(owner, new Date(deps.now()).toISOString()),
    ]);
    const activated = a.depositEnabled && (await d.venue.fundingState(owner, 'finalized')).depositEnabled;
    const quoteRequested = activated && c.req.query('solCost') === '1';
    const solCost = quoteRequested ? await d.venue.depositCost(owner).catch(() => null) : undefined;
    return c.json(
      ok({
        owner,
        registered: a.registered,
        activated,
        finalizing: a.depositEnabled && !activated,
        walletUsdcMicro: String(balance),
        walletAssertions: d.walletAssertions === true,
        solCost,
        manualLocked: a.delegated || agents.some((x) => x.state !== 'stopped'),
        canSponsor,
        enabled: d.enabled && !deps.config.flags.killSwitch,
      }),
    );
  });
  app.post('/challenge', async (c) => {
    checkEnabled();
    const owner = c.get('owner'),
      d = deps.manual!;
    return c.json(
      ok(
        await d.ops.withOwnerLock(owner, async (w) => {
          const a = await checkOwner(owner, w);
          if (a.depositEnabled)
            return {
              status: (await d.venue.fundingState(owner, 'finalized')).depositEnabled ? 'ready' : 'opening',
            };
          if ((await w.openOperationsOfOwner(owner)).length) throw new AppError('operation_pending');
          if (!d.sponsor || !d.setupChallenges || !(await d.sponsor.available()))
            throw new AppError('venue_unavailable', 'Sponsored setup is unavailable.');
          const { nonce, expiresAt } = await d.setupChallenges.issue(owner, c.get('sessionHash'), deps.now());
          return {
            status: 'signature_required',
            nonce,
            expiresAt,
            message: setupMessage(deps.config.ownerAuth!.domain, owner, nonce, expiresAt),
          };
        }),
      ),
    );
  });
  app.post('/open', async (c) => {
    checkEnabled();
    const owner = c.get('owner'),
      d = deps.manual!;
    const body = await c.req.json().catch(() => null);
    return c.json(
      ok(
        await d.ops.withOwnerLock(owner, async (w) => {
          const a = await checkOwner(owner, w);
          if (a.depositEnabled)
            return {
              status: (await d.venue.fundingState(owner, 'finalized')).depositEnabled ? 'ready' : 'opening',
            };
          if ((await w.openOperationsOfOwner(owner)).length) throw new AppError('operation_pending');
          if (!d.sponsor || !d.setupChallenges || !(await d.sponsor.available()))
            throw new AppError('venue_unavailable', 'Sponsored opening is unavailable.');
          const { nonce, expiresAt, signature } = body ?? {};
          if (
            typeof nonce !== 'string' ||
            !/^[0-9a-f]{32}$/.test(nonce) ||
            typeof expiresAt !== 'string' ||
            !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(expiresAt) ||
            typeof signature !== 'string' ||
            signature.length > 88 ||
            !isSignature(signature)
          )
            throw new AppError('validation_failed', 'Sign the setup request in your wallet.');
          const expires = Date.parse(expiresAt);
          if (!Number.isFinite(expires) || expires <= deps.now())
            throw new AppError('expired', 'Setup request expired. Sign again.');
          const bytes = getBase58Encoder().encode(signature);
          assertIsSignatureBytes(bytes);
          const message = setupMessage(deps.config.ownerAuth!.domain, owner, nonce, expiresAt);
          if (
            !(await verifySignature(
              await getPublicKeyFromAddress(address(owner)),
              bytes,
              new TextEncoder().encode(message),
            ))
          )
            throw new AppError('unauthorized', 'Wallet setup signature did not match.');
          if (!(await d.setupChallenges.consume(owner, c.get('sessionHash'), nonce, expires, deps.now())))
            throw new AppError(
              'expired',
              'Setup request expired or was already used. Refresh the account status.',
            );
          return { status: await d.sponsor.open(owner) };
        }),
      ),
    );
  });
  app.post('/prepare', async (c) => {
    checkEnabled();
    const owner = c.get('owner'),
      d = deps.manual!,
      body = await c.req.json().catch(() => null);
    const amount = fundingAmount(body?.amount),
      id = body?.requestId;
    if (
      typeof id !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)
    )
      throw new AppError('validation_failed');
    const operationId = 'manual_' + id,
      kind = 'manual_deposit' as const,
      amountMicro = String(amount),
      hash = identityHash(owner, 0, kind, { amountMicro });
    const result = await d.ops.withOwnerLock(owner, async (w) => {
      if (await w.depositNeedsReview(owner)) throw new AppError('operation_pending', 'A previous deposit needs balance reconciliation before you can deposit again.');
      const old = await d.ops.getOperation(operationId);
      if (old) {
        if (old.owner !== owner || old.requestHash !== hash || old.status !== 'awaiting_signatures')
          throw new AppError('operation_pending');
        if (deps.now() >= Date.parse(old.expiresAt)) throw new AppError('expired');
      }
      const a = await checkOwner(owner, w);
      if (!a.depositEnabled) throw new AppError('trader_not_activated', 'Open your Phoenix account first.');
      if ((await walletFunds(owner)) < amount)
        throw new AppError('validation_failed', 'The wallet USDC account has insufficient funds.');
      if ((await d.venue.rpc.lamports(owner)) <= 0n)
        throw await solRefusal(owner);
      if (old) return old.prepared;
      if ((await w.openOperationsOfOwner(owner)).length) throw new AppError('operation_pending');
      const trader = await mainTraderAddress(owner);
      const [boundary] = await d.venue.rpc.signatures(trader, { limit: 1 });
      if (!boundary)
        throw new AppError('venue_unavailable', 'Phoenix registration is finalizing. Try again shortly.');
      let fm;
      try {
        fm = await d.venue.buildDeposit(owner, amount);
      } catch (e) {
        if (e instanceof BuildRefusal) {
          if (e.reason === 'wallet_sol') throw await solRefusal(owner);
          if (e.reason === 'wallet_usdc')
            throw new AppError('validation_failed', 'Insufficient wallet USDC for this deposit.');
          if (e.reason === 'trader_not_activated')
            throw new AppError('trader_not_activated', 'Phoenix has not enabled deposits for this account.');
          if (e.reason === 'too_large')
            throw new AppError('validation_failed', 'The deposit transaction exceeds the Solana size limit.');
          throw new AppError('validation_failed', 'Phoenix deposit preflight failed. Nothing was sent.');
        }
        throw e;
      }
      const t = deps.now(),
        at = new Date(t).toISOString(),
        expiresAt = new Date(t + 60_000).toISOString();
      const response = {
        operationId,
        kind,
        bindDeposit: true,
        walletAssertions: d.walletAssertions === true,
        owner,
        amountMicro,
        expiresAt,
        transactions: [{ id: 'manual-1', base64: unsignedWireBase64(fm.messageBytes) }],
      };
      await w.insertOwnerOperation({
        operationId,
        kind,
        owner,
        agentId: '',
        requestHash: hash,
        status: 'awaiting_signatures',
        createdAt: at,
        updatedAt: at,
        expiresAt,
        baseline: {
          traderExists: true,
          positionAuthority: owner,
          quoteCollateralRaw: null,
          latestTraderSignature: boundary.signature,
          readAtSlot: String(boundary.slot),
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
    return c.json(ok(result));
  });
  return app;
}
