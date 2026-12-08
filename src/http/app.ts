// The plane's HTTP API (docs/API.md v0.2). Public reads, drafts/validate and owner sign-in are live;
// owner actions answer 501 not_implemented until the signer and deploy builder pass their full-chain review.
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { createDisplayEstimates } from '../venue/phoenix/display-estimates.ts';
import { isAddress } from '@solana/kit';
import type { WalletReader } from '../chain/wallet.ts';
import type { PlaneConfig } from '../config/env.ts';
import { isMarket, isStrategyId, MARKETS, type Market } from '../domain/markets.ts';
import { formatScaled } from '../lib/decimal.ts';
import { SWAP_ASSETS } from '../venue/phoenix/owner-ops/swap-price.ts';
import { dailyAverages, hourlySeries, type FundingInterval, type FundingSource, type MarketDataService } from '../services/market-data.ts';
import { backtestFor } from '../strategies/backtest.ts';
import { strategyCatalog } from '../strategies/catalog.ts';
import { validateStrategyDraft } from '../strategies/validate.ts';
import type { GridHistory } from '../strategies/grid/history.ts';
import { simulatedDistribution } from '../strategies/grid/backtest.ts';
import { simulateDcaHistory } from '../strategies/futures-dca/validate.ts';
import { isActiveState, type AgentRecord, type Store } from '../store/types.ts';
import { VenueError } from '../venue/phoenix/types.ts';
import type { createOwnerAccountReader } from '../venue/phoenix/owner-account.ts';
import { AppError, fail, ok } from './envelope.ts';
import { assertOwnerOrigin, ownerAuthRoutes, requireSessionOwner } from './owner-auth.ts';
import { manualMarketRoutes } from './manual-market-data.ts';
import { phoenixSessionRoutes } from './phoenix-session.ts';
import { ownerOpsRoutes } from './owner-ops.ts';
import { manualRoutes, type ManualDeps } from './manual-orders.ts';
import type { OwnerOperations } from '../chain/deploy/types.ts';
import { MIN_SOL_TO_START_LAMPORTS } from '../chain/deploy/service.ts';
import type { OwnerSessionService } from '../venue/phoenix/owner-session/service.ts';

export const PLANE_VERSION = '0.1.0';

const DAY_MS = 86_400_000;
const HISTORY_DAYS = 30;
/** A `preparing` agent reserves cap room for this long (about the life of its start transaction, with margin). */
const CAP_RESERVATION_MS = 10 * 60_000;
const FUNDING_LIMITS: Record<FundingInterval, { defaultDays: number; maxDays: number }> = {
  '1h': { defaultDays: 7, maxDays: 31 },
  '1d': { defaultDays: 90, maxDays: 400 },
};

export type LogFn = (level: 'info' | 'warn' | 'error', event: string, fields?: Record<string, unknown>) => void;

export interface AppDeps {
  readonly agentPerformance?: (a: AgentRecord) => Promise<import('../services/agent-performance.ts').Performance | null>;
  /** Futures DCA: the hosted worker's round status for the agent view (display only). */
  readonly dcaStatus?: (a: AgentRecord) => Promise<import('../strategies/futures-dca/status.ts').DcaStatusView | null>;
  /** Smart Switch: the hosted worker's mode and last decision for the agent view (display only). */
  readonly regimeStatus?: (a: AgentRecord) => Promise<import('../strategies/regime/state.ts').RegimeStatusView | null>;
  readonly manual?: ManualDeps | null;
  readonly ownerAccount: ReturnType<typeof createOwnerAccountReader> | null;
  readonly config: PlaneConfig;
  readonly marketData: MarketDataService;
  readonly store: Store;
  readonly wallets: WalletReader | null;
  readonly now: () => number;
  readonly log: LogFn;
  /** The owner's Phoenix session (docs/specs/phoenix-owner-session.md); null or absent when the feature is off. */
  readonly phoenixSession?: OwnerSessionService | null;
  /** Grid price history for simulating free ranges (docs/specs/grid.md section 7); absent means Grid refuses free ranges. */
  readonly gridHistory?: ReadonlyMap<Market, GridHistory>;
  /** Owner operations (deploy spec v0.7); null or absent answers 501. */
  readonly ownerOps?: OwnerOperations | null;
  /** The one market usage function (deploy spec section 2.3); absent falls back to the store's reservation query. */
  readonly marketUsage?: ((market: Market) => Promise<bigint>) | null;
}

/** Strips URLs (RPC URLs carry keys) and caps length before anything reaches a log line. */
export function redact(message: string): string {
  return message.replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '<url>').slice(0, 300);
}

/**
 * Error names and HTTP statuses only. Upstream messages are never logged: a key echoed outside a URL would
 * survive any redaction.
 */
function causeChain(err: unknown): string {
  const parts: string[] = [];
  let cur: unknown = err;
  for (let i = 0; i < 4 && cur instanceof Error; i++) {
    const status = (cur as { status?: unknown }).status;
    parts.push(typeof status === 'number' ? `${cur.name}(${status})` : cur.name);
    cur = cur.cause;
  }
  return parts.join(' <- ');
}

/** Neutral Carry's owner-signed swap record for the web (docs/specs/owner-swaps.md section 5), whole tokens. */
function swapView(a: AgentRecord) {
  const s = a.carrySwap;
  if (!s) return null;
  const d = SWAP_ASSETS[a.market].decimals;
  return {
    phase: s.phase, owned: formatScaled(BigInt(s.ownedSpotAtoms), d), remaining: formatScaled(BigInt(s.remainingOwnedAtoms), d),
    unattributed: formatScaled(BigInt(s.unattributedAtoms), d), receiptMismatch: s.receiptMismatch,
    hedgeIncompleteSince: s.hedgeIncompleteSince, swapInDeadline: s.swapInDeadline,
  };
}

async function agentView(a: AgentRecord, asOf: string, read?: AppDeps['agentPerformance'], dcaStatus?: AppDeps['dcaStatus'],
  regimeStatus?: AppDeps['regimeStatus']) {
  const valuation = await read?.(a).catch(() => null);
  // Futures DCA: the hosted worker's round status (display only); null for other strategies or before a worker ran.
  const dca = a.strategyId === 'futures-dca' && dcaStatus ? await dcaStatus(a).catch(() => null) : null;
  // Smart Switch: the hosted worker's mode and last decision (display only).
  const regime = a.strategyId === 'regime' && regimeStatus ? await regimeStatus(a).catch(() => null) : null;
  return {
    agentId: a.agentId,
    owner: a.owner,
    account: { portfolioIndex: a.portfolioIndex, subaccountIndex: a.subaccountIndex },
    agentKey: a.agentKey,
    state: a.state,
    heldReason: a.heldReason,
    strategyId: a.strategyId,
    market: a.market,
    preset: a.preset,
    params: a.params,
    ...(a.strategyId === 'futures-dca' && (a.draft?.side === 'short' || a.draft?.side === 'long') ? { side: a.draft.side } : {}),
    ...(a.strategyId === 'grid' ? { range: publicGridRange(a.draft?.range), stops: publicGridRange(a.draft?.stops) } : {}),
    startedAt: a.startedAt,
    stoppedAt: a.stoppedAt,
    depositedMicro: a.depositedMicro.toString(),
    equityMicro: valuation?.equityMicro ?? null,
    pnlMicro: valuation?.pnlMicro ?? null,
    valuationAt: valuation?.valuationAt ?? null,
    finalEquity: valuation?.final ?? false,
    fundingEarnedMicro: null,
    feesPaidMicro: null,
    bufferMicro: null,
    marginHealth: null,
    positions: [],
    collateral: [],
    swap: swapView(a),
    dca,
    regime,
    asOf,
  };
}

function publicGridRange(value: unknown) {
  if (!value || typeof value !== 'object' || !('lowerPrice' in value) || typeof value.lowerPrice !== 'string' ||
      !('upperPrice' in value) || typeof value.upperPrice !== 'string') return null;
  return { lowerPrice: value.lowerPrice, upperPrice: value.upperPrice,
    ...('gridCount' in value && typeof value.gridCount === 'number' ? { gridCount: value.gridCount } : {}) };
}

const LIVE_AGENT_FIELDS_MISSING = {
  fundingEarnedMicro: 'Live agent state comes with the agent worker.',
  feesPaidMicro: 'Live agent state comes with the agent worker.',
  bufferMicro: 'Live agent state comes with the agent worker.',
  marginHealth: 'Live agent state comes with the agent worker.',
};

/** The validator behind drafts/validate, shared with the deploy re-validation (deploy spec section 2, step 5). */
export function createDraftValidator(deps: Pick<AppDeps, 'config' | 'marketData' | 'store' | 'now' | 'gridHistory' | 'marketUsage'>) {
  const { config, marketData, store, now } = deps;
  // Smart Switch: one 960-bar candle read per market per minute (the form validates on every edit; Phoenix rate-limits).
  const candleCache = new Map<string, { at: number; bars: Promise<readonly import('../venue/phoenix/types.ts').CandleBar[]> }>();
  const regimeCandles = (m: Market, fromMs: number, toMs: number) => {
    const to = Math.ceil(toMs / 60_000) * 60_000;
    const key = `${m}:${fromMs}:${to}`;
    const hit = candleCache.get(key);
    if (hit && now() - hit.at < 60_000) return hit.bars;
    if (candleCache.size > 32) candleCache.clear();
    const bars = marketData.candles(m, '1h', fromMs, to);
    bars.catch(() => candleCache.delete(key));
    candleCache.set(key, { at: now(), bars });
    return bars;
  };
  return (body: unknown) => validateStrategyDraft(body, {
    regimeCandles,
    flags: config.flags,
    agentMaxMicro: config.agentMaxMicro ?? null,
    nowMs: now(),
    snapshot: async (m: Market) => (await marketData.snapshots()).get(m),
    phoenixFunding: (m, fromMs, toMs) => marketData.fundingHistory(m, 'phoenix', fromMs, toMs),
    platformUsedMicro: (m) => (deps.marketUsage ? deps.marketUsage(m) : store.activeDepositsMicro(m, new Date(now() - CAP_RESERVATION_MS).toISOString())),
    simulateGrid: (m, req) => simulatedDistribution(deps.gridHistory?.get(m), m, req),
    // Futures DCA (docs/specs/futures-dca.md section 8.2): the same stored hourly history.
    simulateDca: (m, setup) => simulateDcaHistory(deps.gridHistory?.get(m), setup),
  });
}

export function createApp(deps: AppDeps): Hono {
  const { config, marketData, store, wallets, now, log } = deps;
  const app = new Hono();
  const json = (c: Context, body: unknown, status: 200 | 400 = 200) => c.json(body as object, status);

  app.onError((err, c) => {
    if (err instanceof VenueError) {
      log('warn', 'venue_error', { venue: err.venue, operation: err.operation, detail: causeChain(err.cause) });
      const f = fail(new AppError('venue_unavailable'));
      return c.json(f.body, f.status);
    }
    if (!(err instanceof AppError)) log('error', 'unhandled_error', { path: c.req.path, detail: causeChain(err) });
    const f = fail(err);
    return c.json(f.body, f.status);
  });
  app.notFound((c) => {
    const f = fail(new AppError('not_found'));
    return c.json(f.body, f.status);
  });

  // ---- public reads ----
  app.route('/v1/markets', manualMarketRoutes(marketData, now));
  const displayEstimates = config.solanaRpcUrl && deps.manual
    ? createDisplayEstimates(config.solanaRpcUrl, config.phoenixApiUrl, now) : null;
  const previewLimit = bodyLimit({ maxSize: 4096, onError: () => { throw new AppError('validation_failed'); } });
  async function display(c: Context, owner: string | null) {
    c.header('Cache-Control', 'private, no-store');
    if (!displayEstimates) throw new AppError('venue_unavailable');
    const input: unknown = await c.req.json().catch(() => null);
    try { return c.json(ok(await displayEstimates(input, owner))); }
    catch (e) { if (e instanceof AppError) throw e; throw new AppError('venue_unavailable', 'Preview data unavailable.'); }
  }
  app.post('/v1/markets/order-preview', previewLimit, c => display(c, null));
  app.post('/v1/owners/:owner/order-preview', previewLimit, async c => {
    c.header('Cache-Control', 'private, no-store');
    if (!config.ownerAuth) throw new AppError('unauthorized');
    assertOwnerOrigin(c, config.ownerAuth);
    const owner = await requireSessionOwner(c, store, now());
    if (owner !== c.req.param('owner')) throw new AppError('unauthorized', 'This session belongs to a different wallet.', 403);
    return display(c, owner);
  });
  app.post('/v1/markets/order-estimate', bodyLimit({maxSize:4096, onError:()=>{throw new AppError('validation_failed');}}), async c => {
    c.header('Cache-Control','no-store');
    if (!deps.manual) throw new AppError('venue_unavailable');
    const estimate=await deps.manual.venue.estimate(await c.req.json().catch(()=>null));
    return c.json(ok(estimate));
  });
  app.get('/v1/health', (c) => json(c, ok({ ok: true, version: PLANE_VERSION, network: config.network })));

  app.get('/v1/markets', async (c) => {
    const views = await marketData.marketViews();
    const missing = MARKETS.filter((m) => !views.some((v) => v.symbol === m));
    return json(c, ok(views, missing.length ? { missing: { markets: `Not listed by Phoenix right now: ${missing.join(', ')}.` } } : undefined));
  });

  app.get('/v1/markets/:symbol/funding', async (c) => {
    const symbol = c.req.param('symbol');
    if (!isMarket(symbol)) throw new AppError('not_found', 'Unknown market.');
    const source = (c.req.query('source') ?? 'phoenix') as FundingSource;
    const interval = (c.req.query('interval') ?? '1h') as FundingInterval;
    if (source !== 'phoenix' && source !== 'hyperliquid') throw new AppError('validation_failed', 'source must be phoenix or hyperliquid.');
    if (interval !== '1h' && interval !== '1d') throw new AppError('validation_failed', 'interval must be 1h or 1d.');
    const limits = FUNDING_LIMITS[interval];
    const toMs = now();
    let fromMs = toMs - limits.defaultDays * DAY_MS;
    const fromParam = c.req.query('from');
    if (fromParam !== undefined) {
      const parsed = Date.parse(fromParam);
      if (!Number.isFinite(parsed)) throw new AppError('validation_failed', 'from must be an ISO 8601 time.');
      fromMs = parsed;
    }
    const earliest = toMs - limits.maxDays * DAY_MS;
    const clamped = fromMs < earliest;
    if (clamped) fromMs = earliest;
    if (fromMs >= toMs) throw new AppError('validation_failed', 'from must be in the past.');
    const points = await marketData.fundingHistory(symbol, source, fromMs, toMs);
    const series = interval === '1h' ? hourlySeries(points) : dailyAverages(points);
    const meta: Record<string, unknown> = { from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString() };
    if (clamped) meta.clamped = `from was moved to the earliest allowed time (${limits.maxDays} days for interval ${interval}).`;
    if (source === 'hyperliquid') meta.label = 'Hyperliquid funding, a history proxy; 4lpha does not trade on Hyperliquid.';
    return json(c, ok({ symbol, source, interval, points: series }, meta));
  });

  app.get('/v1/strategies', (c) => json(c, ok(strategyCatalog(config.flags, config.agentMaxMicro ?? null))));

  app.get('/v1/strategies/:id/backtest', (c) => {
    const id = c.req.param('id');
    if (!isStrategyId(id)) throw new AppError('not_found', 'Unknown strategy.');
    const r = backtestFor(id);
    return json(c, ok(r.data, r.meta));
  });

  app.get('/v1/marketplace/running', async (c) => {
    c.header('Cache-Control', 'no-store');
    return json(c, ok(await store.runningCounts()));
  });

  app.get('/v1/owners/:owner/agents', async (c) => {
    const owner = c.req.param('owner');
    if (!isAddress(owner)) throw new AppError('validation_failed', 'Not a Solana address.');
    const since = new Date(now() - HISTORY_DAYS * DAY_MS).toISOString();
    const asOf = new Date(now()).toISOString();
    const agents = await store.listAgentsByOwner(owner, since);
    const views = await Promise.all(agents.map(a => agentView(a, asOf, deps.agentPerformance, deps.dcaStatus, deps.regimeStatus)));
    return json(c, ok(views, agents.length ? { missing: LIVE_AGENT_FIELDS_MISSING } : undefined));
  });

  app.get('/v1/agents/:agentId', async (c) => {
    const a = await store.getAgent(c.req.param('agentId'));
    if (!a) throw new AppError('not_found', 'Unknown agent.');
    const view = await agentView(a, new Date(now()).toISOString(), deps.agentPerformance, deps.dcaStatus, deps.regimeStatus);
    return json(c, ok(view, { missing: { ...LIVE_AGENT_FIELDS_MISSING, ...(view.equityMicro === null ? { equityMicro: 'No verified valuation for this run.' } : {}) } }));
  });

  app.get('/v1/agents/:agentId/activity', async (c) => {
    const agentId = c.req.param('agentId');
    const a = await store.getAgent(agentId);
    if (!a) throw new AppError('not_found', 'Unknown agent.');
    const cursor = c.req.query('cursor') ?? null;
    if (cursor !== null && !/^[0-9]{1,18}$/.test(cursor)) throw new AppError('validation_failed', 'Invalid cursor.');
    const page = await store.listActivity(agentId, cursor, 50);
    return json(
      c,
      ok({ items: page.items.map((i) => ({ t: i.t, kind: i.kind, text: i.text, signature: i.signature })), nextCursor: page.nextCursor }),
    );
  });

  app.get('/v1/wallets/:owner/balances', async (c) => {
    const owner = c.req.param('owner');
    if (!isAddress(owner)) throw new AppError('validation_failed', 'Not a Solana address.');
    if (!wallets) throw new AppError('venue_unavailable', 'Wallet balances are not available right now.');
    const b = await wallets.balances(owner);
    return json(
      c,
      ok(
        { owner, usdcMicro: b.usdcMicro.toString(), solLamports: b.solLamports.toString(), minSolLamportsToStart: MIN_SOL_TO_START_LAMPORTS.toString(), asOf: new Date(now()).toISOString() },
      ),
    );
  });

  // ---- copilot support ----
  // Built once, so its 1-minute Smart Switch candle cache is shared by every request (a validator per request
  // would read Phoenix candles on every call to this public route).
  const validateDraftBody = createDraftValidator(deps);
  app.post('/v1/drafts/validate', bodyLimit({ maxSize: 16 * 1024, onError: () => { throw new AppError('validation_failed', 'The request is too large.'); } }), async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      throw new AppError('validation_failed', 'Send a JSON object.');
    }
    const result = await validateDraftBody(body);
    return json(c, ok(result));
  });

  const phoenixSession = deps.phoenixSession ?? null;
  app.route('/v1/auth', ownerAuthRoutes(config.ownerAuth, store, now, phoenixSession ? (hash) => phoenixSession.forgetNonces(hash) : undefined));
  app.route('/v1/phoenix-session', phoenixSessionRoutes({ auth: config.ownerAuth, store, service: phoenixSession, now }));
  app.get('/v1/owners/:owner/account', async (c) => {
    c.header('Cache-Control', 'private, no-store');
    if (!config.ownerAuth) throw new AppError('unauthorized');
    const owner = await requireSessionOwner(c, store, now());
    if (owner !== c.req.param('owner')) throw new AppError('unauthorized', 'This session belongs to a different wallet.', 403);
    if (!deps.ownerAccount) throw new AppError('venue_unavailable', 'The account reader is unavailable.');
    const [account, agents] = await Promise.all([
      deps.ownerAccount(owner), store.listAgentsByOwner(owner, new Date(now()).toISOString()),
    ]);
    const active = agents.find((agent) => isActiveState(agent.state));
    const { delegated, ...fields } = account;
    const missing: Record<string, string> = {};
    if (fields.orders.length) missing['orders.placedAt'] = 'Phoenix omits placement time from the open order snapshot.';
    if (fields.triggers.some((t) => t.size === null)) missing['triggers.size'] = 'This trigger has no fixed token size in the snapshot.';
    if (fields.positions.some((p) => p.liquidationPrice === null)) missing['positions.liquidationPrice'] = 'No liquidation price for this position at the current cross-account state.';
    if (fields.positions.some((p) => p.leverage === null)) missing['positions.leverage'] = 'Effective leverage requires positive equity.';
    return c.json(ok({ owner, account: { portfolioIndex: 0, subaccountIndex: 0 }, ...fields,
      manualLocked: Boolean(active) || delegated, lockedByAgentId: active?.agentId ?? null, asOf: new Date(now()).toISOString(),
      orderWalletAssertions: deps.manual?.orderWalletAssertions === true,
    }, Object.keys(missing).length ? { missing } : undefined));
  });
  // Owner operations (docs/specs/deploy-builder.md v0.7): 501 until their dependencies are wired.
  app.route('/v1/manual', manualRoutes(deps));
  for(const tab of ['fills','funding','orders/history']) app.get('/v1/owners/:owner/'+tab, async c=>{
    c.header('Cache-Control','private, no-store');
    if(!config.ownerAuth || await requireSessionOwner(c,store,now())!==c.req.param('owner')) throw new AppError('unauthorized');
    if(!deps.manual) throw new AppError('venue_unavailable');
    const cursor=c.req.query('cursor');
    if(cursor && cursor.length>512) throw new AppError('validation_failed');
    return c.json(ok(await deps.manual.venue.history(c.req.param('owner')!,tab,cursor)));
  });
  app.route('/v1', ownerOpsRoutes({ auth: config.ownerAuth, store, ops: deps.ownerOps ?? null, session: phoenixSession, now }));

  return app;
}
