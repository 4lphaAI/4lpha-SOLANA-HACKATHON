// Postgres Store. The schema enforces one active agent per owner (ruling 7) with a partial unique index,
// so a race between two deploys cannot create two. Not yet exercised against a database in CI: the shared
// store tests run against it only when TEST_DATABASE_URL is set.
import type { CarryCheckpoint } from './carry.ts';
import pg from 'pg';
import { isMarket, isStrategyId, type Market } from '../domain/markets.ts';
import {
  type ActivityKind,
  type ActivityRecord,
  type AgentRecord,
  type AgentPatch,
  type AgentState,
  type CarrySwapState,
  type HeldReason,
  type OperationKind,
  type OperationRecord,
  type OperationStatus,
  type OperationBaseline,
  type OperationHint,
  type OperationIntent,
  type OperationScan,
  type OperationTx,
  type Store,
  StoreConflictError,
  SwapInFlightError,
} from './types.ts';

export type { AgentRow, OperationRow };
export { toAgent, toOperation };

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS owner_sessions (
  challenge_hash text PRIMARY KEY,
  token_hash text UNIQUE,
  owner text NOT NULL,
  expires_ms bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS owner_sessions_expiry ON owner_sessions (expires_ms);
CREATE TABLE IF NOT EXISTS agents (
  agent_id        text PRIMARY KEY,
  owner           text NOT NULL,
  portfolio_index smallint NOT NULL DEFAULT 0 CHECK (portfolio_index = 0),
  subaccount_index smallint NOT NULL DEFAULT 0 CHECK (subaccount_index = 0),
  agent_key       text NOT NULL,
  state           text NOT NULL,
  held_reason     text,
  strategy_id     text NOT NULL,
  market          text NOT NULL,
  preset          text NOT NULL,
  params          jsonb NOT NULL DEFAULT '{}'::jsonb,
  deposited_micro numeric(30, 0) NOT NULL CHECK (deposited_micro >= 0),
  created_at      timestamptz NOT NULL,
  started_at      timestamptz,
  stopped_at      timestamptz,
  updated_at      timestamptz NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS agents_one_active_per_owner ON agents (owner) WHERE state <> 'stopped';
CREATE INDEX IF NOT EXISTS agents_market_active ON agents (market) WHERE state <> 'stopped';
CREATE TABLE IF NOT EXISTS activity (
  seq       bigserial PRIMARY KEY,
  agent_id  text NOT NULL REFERENCES agents (agent_id),
  t         timestamptz NOT NULL,
  kind      text NOT NULL,
  text      text NOT NULL,
  signature text
);
CREATE INDEX IF NOT EXISTS activity_agent_seq ON activity (agent_id, seq DESC);
ALTER TABLE agents ADD COLUMN IF NOT EXISTS paused_from jsonb;
ALTER TABLE agents ADD COLUMN IF NOT EXISTS resume_token text;
ALTER TABLE activity ADD COLUMN IF NOT EXISTS receipt text;
CREATE UNIQUE INDEX IF NOT EXISTS activity_agent_receipt ON activity(agent_id,receipt);
CREATE TABLE IF NOT EXISTS carry_checkpoints (
  agent_id text PRIMARY KEY REFERENCES agents(agent_id),
  checkpoint jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS operations (
  operation_id text PRIMARY KEY,
  kind         text NOT NULL,
  agent_id     text NOT NULL,
  owner        text NOT NULL,
  status       text NOT NULL,
  request_hash text NOT NULL,
  baseline     jsonb NOT NULL,
  transactions jsonb NOT NULL,
  expires_at   timestamptz NOT NULL,
  created_at   timestamptz NOT NULL,
  updated_at   timestamptz NOT NULL
);
ALTER TABLE agents ADD COLUMN IF NOT EXISTS generation integer;
ALTER TABLE agents ADD COLUMN IF NOT EXISTS control_revision integer NOT NULL DEFAULT 0;
ALTER TABLE agents ADD COLUMN IF NOT EXISTS draft jsonb;
ALTER TABLE agents ADD COLUMN IF NOT EXISTS plan jsonb;
CREATE UNIQUE INDEX IF NOT EXISTS agents_owner_generation ON agents (owner, generation) WHERE generation IS NOT NULL;
ALTER TABLE operations ADD COLUMN IF NOT EXISTS identity_hash text;
ALTER TABLE operations ADD COLUMN IF NOT EXISTS intent jsonb;
ALTER TABLE operations ADD COLUMN IF NOT EXISTS prepared jsonb;
ALTER TABLE operations ADD COLUMN IF NOT EXISTS hints jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE operations ADD COLUMN IF NOT EXISTS observed jsonb;
ALTER TABLE operations ADD COLUMN IF NOT EXISTS scan jsonb;
ALTER TABLE operations ADD COLUMN IF NOT EXISTS landed_signature text;
ALTER TABLE agents ADD COLUMN IF NOT EXISTS carry_swap jsonb;
CREATE TABLE IF NOT EXISTS carry_heartbeats (
  agent_id   text PRIMARY KEY REFERENCES agents(agent_id),
  generation integer NOT NULL,
  seen_ms    bigint NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS operations_landed_signature ON operations (landed_signature) WHERE landed_signature IS NOT NULL;
CREATE INDEX IF NOT EXISTS operations_owner_open ON operations (owner) WHERE status IN ('unpublished', 'awaiting_signatures', 'submitted');
`;

interface AgentRow {
  agent_id: string;
  owner: string;
  agent_key: string;
  state: string;
  held_reason: string | null;
  paused_from: NonNullable<AgentRecord['pausedFrom']> | null;
  resume_token: string | null;
  strategy_id: string;
  market: string;
  preset: string;
  params: Record<string, number>;
  deposited_micro: string;
  created_at: Date;
  started_at: Date | null;
  stopped_at: Date | null;
  updated_at: Date;
  generation?: number | null;
  control_revision?: number | null;
  draft?: Record<string, unknown> | null;
  plan?: Record<string, unknown> | null;
  carry_swap?: CarrySwapState | null;
}

interface ActivityRow {
  seq: string;
  agent_id: string;
  t: Date;
  kind: string;
  text: string;
  signature: string | null;
}

interface OperationRow {
  operation_id: string;
  kind: string;
  agent_id: string;
  owner: string;
  status: string;
  request_hash: string;
  baseline: OperationBaseline;
  transactions: OperationTx[];
  expires_at: Date;
  created_at: Date;
  updated_at: Date;
  identity_hash?: string | null;
  intent?: OperationIntent | null;
  prepared?: Record<string, unknown> | null;
  hints?: OperationHint[] | null;
  observed?: Record<string, unknown> | null;
  scan?: OperationScan | null;
  landed_signature?: string | null;
}

const iso =(d: Date | null): string | null => (d === null ? null : d.toISOString());

function toAgent(r: AgentRow): AgentRecord {
  if (!isStrategyId(r.strategy_id) || !isMarket(r.market)) throw new Error('corrupt agent row');
  return {
    agentId: r.agent_id,
    owner: r.owner,
    portfolioIndex: 0,
    subaccountIndex: 0,
    agentKey: r.agent_key,
    state: r.state as AgentState,
    heldReason: r.held_reason as HeldReason | null,
    pausedFrom: r.paused_from ?? null,
    resumeToken: r.resume_token ?? null,
    strategyId: r.strategy_id,
    market: r.market,
    preset: r.preset,
    params: r.params,
    depositedMicro: BigInt(r.deposited_micro),
    createdAt: r.created_at.toISOString(),
    startedAt: iso(r.started_at),
    stoppedAt: iso(r.stopped_at),
    updatedAt: r.updated_at.toISOString(),
    ...(r.generation === null || r.generation === undefined ? {} : { generation: r.generation }),
    controlRevision: r.control_revision ?? 0,
    draft: r.draft ?? null,
    plan: r.plan ?? null,
    carrySwap: r.carry_swap ?? null,
  };
}

function toActivity(r: ActivityRow): ActivityRecord {
  return { seq: Number(r.seq), agentId: r.agent_id, t: r.t.toISOString(), kind: r.kind as ActivityKind, text: r.text, signature: r.signature };
}

function toOperation(r: OperationRow): OperationRecord {
  return {
    operationId: r.operation_id,
    kind: r.kind as OperationKind,
    agentId: r.agent_id,
    owner: r.owner,
    status: r.status as OperationStatus,
    requestHash: r.request_hash,
    baseline: r.baseline,
    transactions: r.transactions,
    expiresAt: r.expires_at.toISOString(),
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
    ...(r.identity_hash ? { identityHash: r.identity_hash } : {}),
    ...(r.intent ? { intent: r.intent } : {}),
    prepared: r.prepared ?? null,
    hints: r.hints ?? [],
    observed: r.observed ?? null,
    scan: r.scan ?? null,
    landedSignature: r.landed_signature ?? null,
  };
}

/** The SET list of an agent patch (the same columns as updateAgent), parameters from $1. */
function agentPatchSqlLocal(patch: AgentPatch): { sets: string[]; vals: unknown[] } {
  const sets: string[] = [];
  const vals: unknown[] = [];
  const add = (col: string, v: unknown) => { vals.push(v); sets.push(`${col} = $${vals.length}`); };
  if (patch.state !== undefined) {
    add('state', patch.state);
    sets.push(`control_revision = control_revision + (CASE WHEN state = $${vals.length} THEN 0 ELSE 1 END)`);
  }
  if (patch.heldReason !== undefined) add('held_reason', patch.heldReason);
  if (patch.startedAt !== undefined) add('started_at', patch.startedAt);
  if (patch.stoppedAt !== undefined) add('stopped_at', patch.stoppedAt);
  if (patch.pausedFrom !== undefined) add('paused_from', patch.pausedFrom);
  if (patch.resumeToken !== undefined) add('resume_token', patch.resumeToken);
  if (patch.carrySwap !== undefined) add('carry_swap', patch.carrySwap ? JSON.stringify(patch.carrySwap) : null);
  sets.push("updated_at = GREATEST(date_trunc('milliseconds',clock_timestamp()),updated_at + interval '1 millisecond')");
  return { sets, vals };
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === '23505';
}

export async function createPostgresStore(databaseUrl: string, onError: (errorName: string) => void = () => undefined, migrate = true): Promise<Store> {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 5 });
  // Without a listener, an idle connection that drops emits an unhandled 'error' and ends the process.
  pool.on('error', (err) => onError(err.name));
  if (migrate) await pool.query(SCHEMA_SQL);

  return {
    kind: 'postgres',
    async beatCarry(agentId, generation, atMs) {
      await pool.query(
        'INSERT INTO carry_heartbeats (agent_id, generation, seen_ms) VALUES ($1,$2,$3) ON CONFLICT (agent_id) DO UPDATE SET generation = EXCLUDED.generation, seen_ms = EXCLUDED.seen_ms',
        [agentId, generation, atMs]);
    },
    async carryBeat(agentId) {
      const r = await pool.query<{ generation: number; seen_ms: string }>('SELECT generation, seen_ms FROM carry_heartbeats WHERE agent_id = $1', [agentId]);
      const row = r.rows[0];
      return row ? { generation: row.generation, atMs: Number(row.seen_ms) } : null;
    },
    async hasOpenSwapOperation(agentId) {
      const r = await pool.query(
        `SELECT 1 FROM operations WHERE agent_id = $1 AND kind IN ('swap_in', 'swap_out')
           AND status IN ('unpublished', 'awaiting_signatures', 'submitted') LIMIT 1`, [agentId]);
      return (r.rowCount ?? 0) > 0;
    },
    async updateAgentUnlessSwapOpen(agentId, patch, expectedState) {
      // One transaction: the agent row lock first, then a fresh statement sees any swap operation committed before
      // the lock was granted (the swap publication takes the same row lock; docs/specs/owner-swaps.md section 3.1).
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const cur = await client.query<AgentRow>('SELECT * FROM agents WHERE agent_id = $1 FOR UPDATE', [agentId]);
        const row = cur.rows[0];
        if (!row) { await client.query('ROLLBACK'); return null; }
        if (row.state !== expectedState) throw new StoreConflictError('state_changed');
        const open = await client.query(
          `SELECT 1 FROM operations WHERE agent_id = $1 AND kind IN ('swap_in', 'swap_out')
             AND status IN ('unpublished', 'awaiting_signatures', 'submitted') LIMIT 1`, [agentId]);
        if (open.rowCount) throw new SwapInFlightError();
        const { sets, vals } = agentPatchSqlLocal(patch);
        vals.push(agentId);
        const res = await client.query<AgentRow>(`UPDATE agents SET ${sets.join(', ')} WHERE agent_id = $${vals.length} RETURNING *`, vals);
        await client.query('COMMIT');
        return res.rows[0] ? toAgent(res.rows[0]) : null;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        if (isUniqueViolation(err)) throw new StoreConflictError('agent_exists');
        throw err;
      } finally {
        client.release();
      }
    },
    async lockCarry(id) {
      const client = await pool.connect();
      let lost = false;
      let released = false;
      const disconnect = () => { lost = true; };
      client.on('error', disconnect);
      client.on('end', disconnect);
      function release() {
        if (released) return;
        released = true;
        client.removeListener('end', disconnect);
        client.removeListener('error', disconnect);
        client.release(true); // closing the dedicated session releases all its locks
      }
      try {
        const res = await client.query<{ ok: boolean }>('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS ok', ['carry:' + id]);
        if (!res.rows[0]?.ok) { release(); return null; }
        return {
          async check() {
            if (lost || released) throw new Error('carry_lock_lost');
            try { await client.query('SELECT 1'); } catch { lost = true; throw new Error('carry_lock_lost'); }
          },
          async release() { release(); },
        };
      } catch (err) { release(); throw err; }
    },
    async getCarry(id) {
      const result = await pool.query<{ checkpoint: CarryCheckpoint }>('SELECT checkpoint FROM carry_checkpoints WHERE agent_id=$1', [id]);
      return result.rows[0]?.checkpoint ?? null;
    },
    async commitCarry(expected, patch, checkpoint) {
      const a = { ...expected, ...patch };
      const result = await pool.query<AgentRow>(`WITH changed AS (
        UPDATE agents SET state=$4, held_reason=$5, stopped_at=$6, paused_from=$8, resume_token=$9,
          started_at=$10, carry_swap=$11::jsonb, control_revision = control_revision + (CASE WHEN state = $4 THEN 0 ELSE 1 END),
          updated_at=GREATEST(date_trunc('milliseconds',clock_timestamp()),updated_at + interval '1 millisecond')
        WHERE agent_id=$1 AND state=$2 AND updated_at=$3 RETURNING *
      ), saved AS (
        INSERT INTO carry_checkpoints(agent_id,checkpoint) SELECT agent_id,$7::jsonb FROM changed
        ON CONFLICT(agent_id) DO UPDATE SET checkpoint=EXCLUDED.checkpoint RETURNING agent_id
      ) SELECT changed.* FROM changed JOIN saved USING(agent_id)`,
        [a.agentId, expected.state, expected.updatedAt, a.state, a.heldReason, a.stoppedAt, JSON.stringify(checkpoint),
          a.pausedFrom ?? null, a.resumeToken ?? null, a.startedAt, a.carrySwap ? JSON.stringify(a.carrySwap) : null]);
      if (!result.rows[0]) throw new StoreConflictError('state_changed');
      return toAgent(result.rows[0]);
    },
    async createOwnerSession(challenge, tokenHash, owner, expiresMs, nowMs) {
      await pool.query('DELETE FROM owner_sessions WHERE expires_ms <= $1', [nowMs]);
      const result = await pool.query(
        'INSERT INTO owner_sessions (challenge_hash, token_hash, owner, expires_ms) VALUES ($1,$2,$3,$4) ON CONFLICT (challenge_hash) DO NOTHING',
        [challenge, tokenHash, owner, expiresMs],
      );
      return result.rowCount === 1;
    },
    async sessionOwner(tokenHash, nowMs) {
      const result = await pool.query<{ owner: string }>(
        'SELECT owner FROM owner_sessions WHERE token_hash = $1 AND expires_ms > $2', [tokenHash, nowMs],
      );
      return result.rows[0]?.owner ?? null;
    },
    async revokeOwnerSession(tokenHash) {
      await pool.query('UPDATE owner_sessions SET token_hash = NULL WHERE token_hash = $1', [tokenHash]);
    },
    async runningCounts() {
      const result = await pool.query<{ strategyId: AgentRecord['strategyId']; market: Market; count: number; agentIds: string[] }>(
        `SELECT strategy_id AS "strategyId", market, count(*)::integer AS count,
                array_agg(agent_id ORDER BY started_at DESC NULLS LAST, agent_id) AS "agentIds"
         FROM agents WHERE state IN ('running', 'held') GROUP BY strategy_id, market ORDER BY strategy_id, market`,
      );
      return result.rows;
    },
    async listAgentsByOwner(owner, stoppedSince) {
      const res = await pool.query<AgentRow>(
        `SELECT * FROM agents WHERE owner = $1 AND (state <> 'stopped' OR stopped_at >= $2) ORDER BY created_at DESC`,
        [owner, stoppedSince],
      );
      return res.rows.map(toAgent);
    },
    async getAgent(agentId) {
      const res = await pool.query<AgentRow>('SELECT * FROM agents WHERE agent_id = $1', [agentId]);
      const row = res.rows[0];
      return row ? toAgent(row) : null;
    },
    async insertAgent(a) {
      try {
        await pool.query(
          `INSERT INTO agents (agent_id, owner, agent_key, state, held_reason, strategy_id, market, preset, params,
             deposited_micro, created_at, started_at, stopped_at, updated_at, paused_from, resume_token, generation, draft, plan, carry_swap)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)`,
          [a.agentId, a.owner, a.agentKey, a.state, a.heldReason, a.strategyId, a.market, a.preset, JSON.stringify(a.params),
            a.depositedMicro.toString(), a.createdAt, a.startedAt, a.stoppedAt, a.updatedAt, a.pausedFrom ?? null, a.resumeToken ?? null,
            a.generation ?? null, a.draft ? JSON.stringify(a.draft) : null, a.plan ? JSON.stringify(a.plan) : null,
            a.carrySwap ? JSON.stringify(a.carrySwap) : null],
        );
      } catch (err) {
        if (isUniqueViolation(err)) throw new StoreConflictError('agent_exists');
        throw err;
      }
    },
    async updateAgent(agentId, patch, expectedState) {
      const sets: string[] = [];
      const vals: unknown[] = [];
      const add = (col: string, v: unknown) => {
        vals.push(v);
        sets.push(`${col} = $${vals.length}`);
      };
      if (patch.state !== undefined) {
        add('state', patch.state);
        // Any state change invalidates a risk-adding send decided before it (deploy spec section 6, beginSend).
        sets.push(`control_revision = control_revision + (CASE WHEN state = $${vals.length} THEN 0 ELSE 1 END)`);
      }
      if (patch.heldReason !== undefined) add('held_reason', patch.heldReason);
      if (patch.startedAt !== undefined) add('started_at', patch.startedAt);
      if (patch.stoppedAt !== undefined) add('stopped_at', patch.stoppedAt);
      if (patch.pausedFrom !== undefined) add('paused_from', patch.pausedFrom);
      if (patch.resumeToken !== undefined) add('resume_token', patch.resumeToken);
      if (patch.carrySwap !== undefined) add('carry_swap', patch.carrySwap ? JSON.stringify(patch.carrySwap) : null);
      sets.push("updated_at = GREATEST(date_trunc('milliseconds',clock_timestamp()),updated_at + interval '1 millisecond')");
      vals.push(agentId);
      let where = `agent_id = $${vals.length}`;
      if (expectedState !== undefined) {
        vals.push(expectedState);
        where += ` AND state = $${vals.length}`;
      }
      try {
        const res = await pool.query<AgentRow>(`UPDATE agents SET ${sets.join(', ')} WHERE ${where} RETURNING *`, vals);
        const row = res.rows[0];
        if (row) return toAgent(row);
      } catch (err) {
        if (isUniqueViolation(err)) throw new StoreConflictError('agent_exists');
        throw err;
      }
      const exists = await pool.query('SELECT 1 FROM agents WHERE agent_id = $1', [agentId]);
      if (exists.rowCount && expectedState !== undefined) throw new StoreConflictError('state_changed');
      return null;
    },
    async appendActivity(input) {
      const res = await pool.query<ActivityRow>(
        'INSERT INTO activity (agent_id, t, kind, text, signature, receipt) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (agent_id,receipt) DO UPDATE SET receipt=EXCLUDED.receipt RETURNING *',
        [input.agentId, input.t, input.kind, input.text, input.signature, input.receipt ?? null],
      );
      const row = res.rows[0];
      if (!row) throw new Error('insert returned no row');
      return toActivity(row);
    },
    async listActivity(agentId, cursor, limit) {
      const before = cursor === null ? null : Number(cursor);
      const res = await pool.query<ActivityRow>(
        `SELECT * FROM activity WHERE agent_id = $1 AND ($2::bigint IS NULL OR seq < $2::bigint) ORDER BY seq DESC LIMIT $3`,
        [agentId, before, limit + 1],
      );
      const items = res.rows.map(toActivity);
      const page = items.slice(0, limit);
      const last = page[page.length - 1];
      return { items: page, nextCursor: items.length > limit && last ? String(last.seq) : null };
    },
    async getOperation(operationId) {
      const res = await pool.query<OperationRow>('SELECT * FROM operations WHERE operation_id = $1', [operationId]);
      const row = res.rows[0];
      return row ? toOperation(row) : null;
    },
    async insertOperation(op) {
      try {
        await pool.query(
          `INSERT INTO operations (operation_id, kind, agent_id, owner, status, request_hash, baseline, transactions, expires_at, created_at, updated_at,
             identity_hash, intent, prepared, hints)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
          [op.operationId, op.kind, op.agentId, op.owner, op.status, op.requestHash, JSON.stringify(op.baseline), JSON.stringify(op.transactions), op.expiresAt, op.createdAt, op.updatedAt,
            op.identityHash ?? null, op.intent ? JSON.stringify(op.intent) : null, op.prepared ? JSON.stringify(op.prepared) : null, JSON.stringify(op.hints ?? [])],
        );
      } catch (err) {
        if (isUniqueViolation(err)) throw new StoreConflictError('state_changed');
        throw err;
      }
    },
    async updateOperation(operationId, expectedStatus, patch) {
      const res = await pool.query<OperationRow>(
        `UPDATE operations SET status = $1, transactions = $2, updated_at = $3,
           hints = COALESCE($6::jsonb, hints), observed = COALESCE($7::jsonb, observed), scan = COALESCE($8::jsonb, scan),
           landed_signature = COALESCE($9, landed_signature)
         WHERE operation_id = $4 AND status = $5 RETURNING *`,
        [patch.status, JSON.stringify(patch.transactions), patch.updatedAt, operationId, expectedStatus,
          patch.hints ? JSON.stringify(patch.hints) : null, patch.observed ? JSON.stringify(patch.observed) : null,
          patch.scan ? JSON.stringify(patch.scan) : null, patch.landedSignature ?? null],
      );
      const row = res.rows[0];
      if (!row) throw new StoreConflictError('state_changed');
      return toOperation(row);
    },
    async activeDepositsMicro(market: Market, reservedSince: string) {
      const res = await pool.query<{ sum: string | null }>(
        `SELECT COALESCE(SUM(deposited_micro), 0)::text AS sum FROM agents
         WHERE market = $1 AND state <> 'stopped' AND (state <> 'preparing' OR created_at >= $2)`,
        [market, reservedSince],
      );
      return BigInt(res.rows[0]?.sum ?? '0');
    },
    async close() {
      await pool.end();
    },
  };
}
