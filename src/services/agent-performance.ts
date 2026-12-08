import type pg from 'pg';
import type { AgentRecord, Store } from '../store/types.ts';
import type { RunValuation } from '../store/run-valuation.ts';
import { TtlCache } from '../lib/ttl-cache.ts';
import { agentLedgerKey, readLiveGridLegValuations, readLiveGridSession, type GridSession } from '../workers/grid-ledger.ts';
import { readLiveDcaLedger } from '../store/dca-execution.ts';
import { readLiveRegimeState } from '../store/regime-state.ts';
import type { RegimeWorkerState } from '../strategies/regime/state.ts';

interface Deployment {
  opening: string; slot: string; signature: string; executed: boolean;
}
export interface Performance {
  equityMicro: string;
  pnlMicro: string;
  valuationAt: string;
  final: boolean;
}

export function valueRun(a: AgentRecord, d: Deployment, mark: RunValuation | null, netTransfers: bigint | null): Performance | null {
  if (!a.startedAt) return null;
  if (!d.executed) {
    return { equityMicro: String(a.depositedMicro), pnlMicro: '0', valuationAt: a.stoppedAt ?? a.startedAt, final: a.state === 'stopped' };
  }
  if (!mark || netTransfers === null || BigInt(mark.slot) < BigInt(d.slot) || Date.parse(mark.at) < Date.parse(a.startedAt) ||
      (a.stoppedAt && Date.parse(mark.at) > Date.parse(a.stoppedAt))) return null;
  const outside = BigInt(d.opening) - a.depositedMicro;
  if (outside < 0n) return null;
  const equity = BigInt(mark.accountMicro) - outside - netTransfers;
  return { equityMicro: String(equity), pnlMicro: String(equity - a.depositedMicro), valuationAt: mark.at,
    final: a.state === 'stopped' && mark.terminal };
}

/**
 * Futures DCA: the hosted worker's last valuation from its live ledger (agentLedgerKey), only when the ledger belongs to
 * this agent (owner, agent key, market, amount) and the run is not contaminated, as Grid's live session read.
 */
export async function liveDcaValuation(pool: pg.Pool, a: AgentRecord): Promise<RunValuation | null> {
  const live = await readLiveDcaLedger(pool, agentLedgerKey(a.agentId));
  if (!live) return null;
  const s = live.session;
  if (s.owner !== a.owner || s.delegate !== a.agentKey || s.market !== a.market || s.amountMicro !== a.depositedMicro || s.frame.valuationContaminated) return null;
  return s.frame.valuation ?? null;
}

/**
 * Smart Switch: the valuation of its current leg only (each is the whole main account at its slot, like a Grid or
 * Arbitrage run): the Arbitrage leg's carry checkpoint in carry mode, the current Grid leg's ledger in grid mode, none
 * while flat (no leg values the account then). Null when any leg latched foreign activity.
 */
export async function regimeValuation(pool: pg.Pool, store: Pick<Store, 'getCarry'>, a: AgentRecord,
  readState: (pool: pg.Pool, agentId: string) => Promise<Pick<RegimeWorkerState, 'mode' | 'legNo' | 'leg'> | null> = readLiveRegimeState): Promise<RunValuation | null> {
  const [state, carry, legs] = await Promise.all([readState(pool, a.agentId), store.getCarry(a.agentId), readLiveGridLegValuations(pool, a)]);
  if (!state || carry?.valuationContaminated || legs === null) return null;
  if (state.mode === 'carry') return carry?.valuation ?? null;
  if (state.mode === 'grid') return legs.get(agentLedgerKey(a.agentId) + '-leg' + (state.leg?.no ?? state.legNo)) ?? null;
  return null;
}

interface VenueReads {
  cashFlow(owner: string, start: bigint, end: bigint, signature: string): Promise<bigint | null>;
  archivedGrid(session: GridSession, attempts: { signature: string; placed: { orderSeq: string }[] | null }[]): Promise<bigint | null>;
}
export function createAgentPerformance(pool: pg.Pool, store: Store, venue: VenueReads) {
  const cache = new TtlCache();
  // A final valuation (a stopped run, flat after its final watch) cannot change: it is kept instead of re-reading
  // Phoenix's history every 10 s for every agent in History (Phoenix rate-limits this machine's reads, 2026-12-07).
  const finals = new Map<string, Performance>();
  return async (a: AgentRecord): Promise<Performance | null> => {
    const key = a.agentId + ':' + a.updatedAt;
    const kept = finals.get(key);
    if (kept) return kept;
    const p = await compute(a, key);
    if (p?.final && a.state === 'stopped') {
      if (finals.size >= 500) finals.delete(finals.keys().next().value!);
      finals.set(key, p);
    }
    return p;
  };
  function compute(a: AgentRecord, key: string): Promise<Performance | null> {
    return cache.get(key, 10_000, async () => {
    if (!a.startedAt) return null;
    const q = await pool.query<Deployment>(`SELECT COALESCE(observed->>'openingQuoteMicro',
      ((baseline->>'quoteCollateralRaw')::numeric + (intent->>'depositMicro')::numeric)::text) AS opening,
      CASE WHEN observed->>'openingQuoteMicro' IS NOT NULL THEN observed->>'readAtSlot' ELSE transactions->0->>'slot' END AS slot,
      transactions->0->>'signature' AS signature,
      EXISTS (SELECT 1 FROM tx_attempts t WHERE t.agent_id=o.agent_id AND t.status IN ('sending','confirmed','unknown')) AS executed
      FROM operations o WHERE agent_id=$1 AND owner=$2 AND kind='deploy' AND status='confirmed'
      AND intent->>'agentKey'=$3 AND transactions->0->>'landed'='true' LIMIT 2`, [a.agentId, a.owner, a.agentKey]);
    const d = q.rows[0];
    if (q.rows.length !== 1 || !d || ![d.opening, d.slot].every(v => typeof v === 'string' && /^\d+$/.test(v)) || !d.signature) return null;
    if (!d.executed) return valueRun(a, d, null, null);
    const grid = a.strategyId === 'grid' ? await readLiveGridSession(pool, a) : null;
    const mark = a.strategyId === 'neutral-carry' ? (await store.getCarry(a.agentId))?.valuation
      : a.strategyId === 'futures-dca' ? await liveDcaValuation(pool, a)
      : a.strategyId === 'regime' ? await regimeValuation(pool, store, a) : grid?.frame.valuation;
    if (!mark && grid && a.state === 'stopped' && a.stoppedAt && !('valuation' in grid.frame)) {
      const journal = await pool.query<{ signature: string; placed: { orderSeq: string }[] | null }>(
        'SELECT signature, placed FROM tx_attempts WHERE agent_id=$1 AND status=\'confirmed\'', [a.agentId]);
      const net = await venue.archivedGrid(grid, journal.rows);
      if (net !== null) return { equityMicro: String(a.depositedMicro + net), pnlMicro: String(net), final: true, valuationAt: a.stoppedAt };
    }
    if (!mark) return null;
    const net = await venue.cashFlow(a.owner, BigInt(d.slot), BigInt(mark.slot), d.signature);
    return valueRun(a, d, mark, net);
    });
  }
}
