// Postgres owner-operation store (docs/specs/deploy-builder.md v0.7 sections 1, 2, 2.3, 4, 6 and 8). Shares the
// database of the plane store (agents, operations, activity) and the execution store (tx_attempts). Every write that
// must be atomic runs in one transaction on one client; the owner lock is a session advisory lock on a dedicated
// client that also carries every write of that prepare. Exercised only when TEST_DATABASE_URL is set.
import pg from 'pg';
import type { Market } from '../domain/markets.ts';
import { EXECUTION_SCHEMA_SQL } from './execution-postgres.ts';
import { ExecutionStoreConflict } from './execution.ts';
import {
  type AgentChange,
  CapReachedError,
  type DeploymentCaps,
  MAX_LOCKED_PREPARES,
  OwnerBusyError,
  type OwnerOpsStore,
  type OwnerOpsWriter,
  OwnerOpsSaturatedError,
  type SendFence,
  type SettleResult,
  sendFence,
  swapGuardHolds,
  swapPublishAllowed,
  type SwapPublishGuard,
} from './owner-ops.ts';
import { type AgentRow, type OperationRow, SCHEMA_SQL, toAgent, toOperation } from './postgres.ts';
import {
  type ActivityInput,
  type AgentPatch,
  type AgentRecord,
  type CarrySwapState,
  OPEN_OPERATION_STATUSES,
  type OperationHint,
  type OperationPatch,
  type OperationRecord,
  type OperationScan,
  type OperationStatus,
  StoreConflictError,
} from './types.ts';

type Queryable = Pick<pg.PoolClient, 'query'>;

const isUniqueViolation = (err: unknown): boolean =>
  typeof err === 'object' && err !== null && (err as { code?: unknown }).code === '23505';

/** Process-wide count of owner-locked prepares (deploy spec section 1: at most 3 per process). */
let lockedPrepares = 0;

const OPEN = [...OPEN_OPERATION_STATUSES];
const UPDATED_AT = "GREATEST(date_trunc('milliseconds',clock_timestamp()),updated_at + interval '1 millisecond')";

async function insertOperationRow(q: Queryable, op: OperationRecord): Promise<void> {
  await q.query(
    `INSERT INTO operations (operation_id, kind, agent_id, owner, status, request_hash, baseline, transactions, expires_at, created_at, updated_at,
       identity_hash, intent, prepared, hints, observed, scan, landed_signature)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
    [op.operationId, op.kind, op.agentId, op.owner, op.status, op.requestHash, JSON.stringify(op.baseline), JSON.stringify(op.transactions),
      op.expiresAt, op.createdAt, op.updatedAt, op.identityHash ?? null, op.intent ? JSON.stringify(op.intent) : null,
      op.prepared ? JSON.stringify(op.prepared) : null, JSON.stringify(op.hints ?? []), op.observed ? JSON.stringify(op.observed) : null,
      op.scan ? JSON.stringify(op.scan) : null, op.landedSignature ?? null],
  );
}

async function insertAgentRow(q: Queryable, a: AgentRecord): Promise<void> {
  await q.query(
    `INSERT INTO agents (agent_id, owner, agent_key, state, held_reason, strategy_id, market, preset, params,
       deposited_micro, created_at, started_at, stopped_at, updated_at, paused_from, resume_token, generation, control_revision, draft, plan)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)`,
    [a.agentId, a.owner, a.agentKey, a.state, a.heldReason, a.strategyId, a.market, a.preset, JSON.stringify(a.params),
      a.depositedMicro.toString(), a.createdAt, a.startedAt, a.stoppedAt, a.updatedAt, a.pausedFrom ?? null, a.resumeToken ?? null,
      a.generation ?? null, a.controlRevision ?? 0, a.draft ? JSON.stringify(a.draft) : null, a.plan ? JSON.stringify(a.plan) : null],
  );
}

async function usageMicro(q: Queryable, market: Market, excludeAgentId: string | null): Promise<bigint> {
  const res = await q.query<{ sum: string | null }>(
    `SELECT COALESCE(SUM(deposited_micro), 0)::text AS sum FROM agents
     WHERE market = $1 AND state <> 'stopped' AND ($2::text IS NULL OR agent_id <> $2::text)`,
    [market, excludeAgentId],
  );
  return BigInt(res.rows[0]?.sum ?? '0');
}

/** The agent patch as SQL (same rules as the plane store's updateAgent: a state change bumps control_revision). */
function agentPatchSql(patch: AgentPatch, firstParam: number): { sets: string[]; vals: unknown[] } {
  const sets: string[] = [];
  const vals: unknown[] = [];
  const add = (col: string, v: unknown) => {
    vals.push(v);
    sets.push(`${col} = $${firstParam + vals.length - 1}`);
  };
  if (patch.state !== undefined) {
    add('state', patch.state);
    sets.push(`control_revision = control_revision + (CASE WHEN state = $${firstParam + vals.length - 1} THEN 0 ELSE 1 END)`);
  }
  if (patch.heldReason !== undefined) add('held_reason', patch.heldReason);
  if (patch.startedAt !== undefined) add('started_at', patch.startedAt);
  if (patch.stoppedAt !== undefined) add('stopped_at', patch.stoppedAt);
  if (patch.pausedFrom !== undefined) add('paused_from', patch.pausedFrom);
  if (patch.resumeToken !== undefined) add('resume_token', patch.resumeToken);
  if (patch.carrySwap !== undefined) add('carry_swap', patch.carrySwap ? JSON.stringify(patch.carrySwap) : null);
  sets.push(`updated_at = ${UPDATED_AT}`);
  return { sets, vals };
}

async function rollback(client: pg.PoolClient): Promise<boolean> {
  try {
    await client.query('ROLLBACK');
    return true;
  } catch {
    return false;
  }
}

export async function createPostgresOwnerOps(databaseUrl: string, onError: (errorName: string) => void = () => undefined, migrate = true): Promise<OwnerOpsStore> {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 10 });
  // Without a listener, an idle connection that drops emits an unhandled 'error' and ends the process.
  pool.on('error', (err) => onError(err.name));
  if (migrate) {
    await pool.query(SCHEMA_SQL);
    await pool.query(EXECUTION_SCHEMA_SQL);
  }

  /**
   * One transaction on a fresh client. A failed ROLLBACK, or an error in an unknown state, destroys the client
   * instead of returning it to the pool.
   */
  async function inTransaction<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    let broken = false;
    const onClientError = () => { broken = true; };
    client.on('error', onClientError);
    try {
      await client.query('BEGIN');
      try {
        const out = await fn(client);
        await client.query('COMMIT');
        return out;
      } catch (err) {
        if (!(await rollback(client))) broken = true;
        throw err;
      }
    } catch (err) {
      if (!(err instanceof StoreConflictError || err instanceof CapReachedError || err instanceof ExecutionStoreConflict)) broken = broken || isConnectionError(err);
      throw err;
    } finally {
      client.removeListener('error', onClientError);
      client.release(broken ? true : undefined);
    }
  }

  function writer(client: pg.PoolClient, markDirty: (dirty: boolean) => void): OwnerOpsWriter {
    return {
      async depositNeedsReview(owner) {
        const result = await client.query(`SELECT 1 FROM operations WHERE owner=$1 AND kind='manual_deposit'
          AND observed->>'depositNeedsReview'='true' AND observed->>'depositBalanceReconciled' IS DISTINCT FROM 'true' LIMIT 1`, [owner]);
        return result.rowCount === 1;
      },
      async orderNeedsReview(owner) {
        const result = await client.query(`SELECT 1 FROM operations WHERE owner=$1
          AND kind IN ('manual_order','manual_close','manual_cancel','manual_withdraw')
          AND observed->>'orderNeedsReview'='true' AND observed->>'orderReconciled' IS DISTINCT FROM 'true' LIMIT 1`, [owner]);
        return result.rowCount === 1;
      },
      async agentsOfOwner(owner) {
        const res = await client.query<AgentRow>(
          'SELECT * FROM agents WHERE owner = $1 ORDER BY generation DESC NULLS LAST, created_at DESC', [owner]);
        return res.rows.map(toAgent);
      },
      async openOperationsOfOwner(owner) {
        const res = await client.query<OperationRow>(
          'SELECT * FROM operations WHERE owner = $1 AND status = ANY($2::text[]) ORDER BY created_at ASC', [owner, OPEN]);
        return res.rows.map(toOperation);
      },
      async maxLastValidOfOlderAgents(owner, generation) {
        const res = await client.query<{ m: string | null }>(
          `SELECT MAX(t.last_valid_block_height)::text AS m FROM tx_attempts t JOIN agents a ON a.agent_id = t.agent_id
           WHERE a.owner = $1 AND (a.generation IS NULL OR a.generation < $2)`,
          [owner, generation],
        );
        const m = res.rows[0]?.m ?? null;
        return m === null ? null : BigInt(m);
      },
      async insertDeployment(agent, operation, caps: DeploymentCaps) {
        if (agent.generation === undefined) throw new TypeError('a deployment needs a generation');
        markDirty(true);
        await client.query('BEGIN');
        try {
          await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['market:' + agent.market]);
          const used = await usageMicro(client, agent.market, null);
          const after = used + agent.depositedMicro;
          if (after > caps.allStrategyCapMicro || (caps.strategyCapMicro !== null && after > caps.strategyCapMicro)) throw new CapReachedError();
          const gen = await client.query<{ g: number }>('SELECT COALESCE(MAX(generation), 0)::int AS g FROM agents WHERE owner = $1', [agent.owner]);
          if ((gen.rows[0]?.g ?? 0) + 1 !== agent.generation) throw new StoreConflictError('agent_exists');
          try {
            await insertAgentRow(client, agent);
            await insertOperationRow(client, operation);
          } catch (err) {
            if (isUniqueViolation(err)) throw new StoreConflictError('agent_exists');
            throw err;
          }
          await client.query('COMMIT');
          markDirty(false);
        } catch (err) {
          if (await rollback(client)) markDirty(false);
          throw err;
        }
      },
      async insertOwnerOperation(operation) {
        try {
          await insertOperationRow(client, operation);
        } catch (err) {
          if (isUniqueViolation(err)) throw new StoreConflictError('state_changed');
          throw err;
        }
      },
      async insertSwapOperation(operation, guard: SwapPublishGuard) {
        markDirty(true);
        await client.query('BEGIN');
        try {
          // The agent row lock first (Stop, Pause and the timeout take it too), then fresh statements.
          const a = await client.query<AgentRow>('SELECT * FROM agents WHERE agent_id = $1 FOR UPDATE', [guard.agentId]);
          if (!swapPublishAllowed(a.rows[0] ? toAgent(a.rows[0]) : null, guard)) throw new StoreConflictError('state_changed');
          const open = await client.query('SELECT 1 FROM operations WHERE owner = $1 AND status = ANY($2::text[]) LIMIT 1', [operation.owner, OPEN]);
          if (open.rowCount) throw new OwnerBusyError();
          try {
            await insertOperationRow(client, operation);
          } catch (err) {
            if (isUniqueViolation(err)) throw new StoreConflictError('state_changed');
            throw err;
          }
          await client.query('COMMIT');
          markDirty(false);
        } catch (err) {
          if (await rollback(client)) markDirty(false);
          throw err;
        }
      },
    };
  }

  async function updateOperationRow(q: Queryable, id: string, expected: OperationStatus, patch: OperationPatch): Promise<OperationRecord> {
    let res: pg.QueryResult<OperationRow>;
    try {
      res = await q.query<OperationRow>(
        `UPDATE operations SET status = $1, transactions = $2, updated_at = $3,
           hints = COALESCE($6::jsonb, hints), observed = COALESCE($7::jsonb, observed), scan = COALESCE($8::jsonb, scan),
           landed_signature = COALESCE($9, landed_signature)
         WHERE operation_id = $4 AND status = $5 RETURNING *`,
        [patch.status, JSON.stringify(patch.transactions), patch.updatedAt, id, expected,
          patch.hints ? JSON.stringify(patch.hints) : null, patch.observed ? JSON.stringify(patch.observed) : null,
          patch.scan ? JSON.stringify(patch.scan) : null, patch.landedSignature ?? null],
      );
    } catch (err) {
      if (isUniqueViolation(err)) throw new StoreConflictError('state_changed');
      throw err;
    }
    const row = res.rows[0];
    if (!row) throw new StoreConflictError('state_changed');
    return toOperation(row);
  }

  async function applyAgentChange(q: Queryable, change: AgentChange): Promise<boolean> {
    const cur = await q.query<{ state: string; carry_swap: CarrySwapState | null }>('SELECT state, carry_swap FROM agents WHERE agent_id = $1 FOR UPDATE', [change.agentId]);
    const state = cur.rows[0]?.state;
    if (state === undefined || !change.fromStates.some((s) => s === state)) return false;
    if (!swapGuardHolds(change, cur.rows[0]?.carry_swap ?? null)) return false;
    const { sets, vals } = agentPatchSql(change.patch, 1);
    vals.push(change.agentId);
    await q.query(`UPDATE agents SET ${sets.join(', ')} WHERE agent_id = $${vals.length}`, vals);
    return true;
  }

  async function insertActivity(q: Queryable, input: ActivityInput): Promise<void> {
    await q.query(
      'INSERT INTO activity (agent_id, t, kind, text, signature, receipt) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (agent_id, receipt) DO NOTHING',
      [input.agentId, input.t, input.kind, input.text, input.signature, input.receipt ?? null],
    );
  }

  return {
    kind: 'postgres',

    async withOwnerLock(owner, fn, opts) {
      // A recovery revoke is exempt from the process limit so it never waits behind other owners (audit finding 1).
      const counted = !opts?.exempt;
      if (counted && lockedPrepares >= MAX_LOCKED_PREPARES) throw new OwnerOpsSaturatedError();
      if (counted) lockedPrepares++;
      const key = 'owner:' + owner;
      let client: pg.PoolClient | undefined;
      let broken = false;
      let dirty = false;
      let locked = false;
      const onClientError = () => { broken = true; };
      try {
        client = await pool.connect();
        client.on('error', onClientError);
        const res = await client.query<{ ok: boolean }>('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS ok', [key]);
        if (!res.rows[0]?.ok) throw new OwnerBusyError();
        locked = true;
        return await fn(writer(client, (d) => { dirty = d; }));
      } catch (err) {
        if (isConnectionError(err)) broken = true;
        throw err;
      } finally {
        if (client) {
          if (dirty && !(await rollback(client))) broken = true;
          if (locked && !broken) {
            try {
              const r = await client.query<{ ok: boolean }>('SELECT pg_advisory_unlock(hashtextextended($1, 0)) AS ok', [key]);
              if (!r.rows[0]?.ok) broken = true;
            } catch {
              broken = true;
            }
          }
          client.removeListener('error', onClientError);
          // Destroying the session releases every advisory lock it held.
          client.release(broken || dirty ? true : undefined);
        }
        if (counted) lockedPrepares--;
      }
    },

    async getOperation(operationId) {
      const res = await pool.query<OperationRow>('SELECT * FROM operations WHERE operation_id = $1', [operationId]);
      const row = res.rows[0];
      return row ? toOperation(row) : null;
    },

    async listOpenOperations(limit) {
      const res = await pool.query<OperationRow>(
        'SELECT * FROM operations WHERE status = ANY($1::text[]) ORDER BY created_at ASC LIMIT $2', [OPEN, limit]);
      return res.rows.map(toOperation);
    },

    async publishOperation(operationId, updatedAt) {
      const res = await pool.query<OperationRow>(
        `UPDATE operations SET status = 'awaiting_signatures', updated_at = $2 WHERE operation_id = $1 AND status = 'unpublished' RETURNING *`,
        [operationId, updatedAt]);
      const row = res.rows[0];
      if (!row) throw new StoreConflictError('state_changed');
      return toOperation(row);
    },

    async settleOperation(operationId, expected, patch, change, activity): Promise<SettleResult> {
      return inTransaction(async (client) => {
        const operation = await updateOperationRow(client, operationId, expected, patch);
        const agentApplied = change ? await applyAgentChange(client, change) : false;
        for (const item of activity) await insertActivity(client, item);
        return { operation, agentApplied };
      });
    },

    async addHints(operationId, hints: readonly OperationHint[], updatedAt) {
      const res = await pool.query<OperationRow>(
        `UPDATE operations SET hints = $2::jsonb, updated_at = $3,
           status = CASE WHEN status = 'awaiting_signatures' THEN 'submitted' ELSE status END
         WHERE operation_id = $1 AND status IN ('awaiting_signatures', 'submitted') RETURNING *`,
        [operationId, JSON.stringify(hints), updatedAt]);
      const row = res.rows[0];
      if (!row) throw new StoreConflictError('state_changed');
      return toOperation(row);
    },

    async rememberDepositRefusal(id, evidence) {
      await pool.query(`UPDATE operations SET transactions=jsonb_set(transactions,'{0,depositRefusal}',$2::jsonb)
        WHERE operation_id=$1 AND kind IN ('manual_deposit','manual_withdraw','manual_order','manual_close','manual_cancel','deploy','withdraw','revoke')
          AND status='awaiting_signatures' AND transactions#>'{0,depositRefusal}' IS NULL`,
        [id, JSON.stringify(evidence)]);
    },
    async bindDeposit(id, preparedHash, binding, at) {
      const result = await pool.query(`UPDATE operations SET status='submitted', updated_at=$4,
        transactions=jsonb_set(transactions,'{0,depositBinding}',$3::jsonb),
        hints=jsonb_build_array(jsonb_build_object('txId', transactions#>>'{0,id}', 'signature', $5::text, 'status', 'pending'))
        WHERE operation_id=$1 AND kind IN ('manual_deposit','manual_withdraw','manual_order','manual_close','manual_cancel','deploy','withdraw','revoke','swap_in','swap_out')
          AND transactions#>>'{0,messageHash}'=$2 AND transactions#>'{0,depositBinding}' IS NULL
          AND ((status='awaiting_signatures' AND hints='[]'::jsonb)
            OR (kind IN ('deploy','withdraw','revoke','swap_in','swap_out') AND status='submitted' AND jsonb_array_length(hints) > 0
              AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(hints) h WHERE h->>'signature' IS DISTINCT FROM $5::text)))
          AND expires_at > $4::timestamptz AND expires_at > clock_timestamp()`, [id, preparedHash, JSON.stringify(binding), at,
        binding.signature]);
      if (result.rowCount !== 1) throw new StoreConflictError('state_changed');
    },
    async saveScan(operationId, expected, scan: OperationScan, updatedAt) {
      const res = await pool.query<OperationRow>(
        'UPDATE operations SET scan = $3::jsonb, updated_at = $4 WHERE operation_id = $1 AND status = $2 RETURNING *',
        [operationId, expected, JSON.stringify(scan), updatedAt]);
      const row = res.rows[0];
      if (!row) throw new StoreConflictError('state_changed');
      return toOperation(row);
    },

    async marketUsageMicro(market, excludeAgentId) {
      return usageMicro(pool, market, excludeAgentId ?? null);
    },

    async currentAgent(owner) {
      const res = await pool.query<AgentRow>(
        'SELECT * FROM agents WHERE owner = $1 AND generation IS NOT NULL ORDER BY generation DESC LIMIT 1', [owner]);
      const row = res.rows[0];
      return row ? toAgent(row) : null;
    },

    async beginSend({ agentId, decidedRevision, purpose, attemptKey, signature, updatedAt }): Promise<SendFence> {
      return inTransaction(async (client) => {
        const a = await client.query<AgentRow>('SELECT * FROM agents WHERE agent_id = $1 FOR UPDATE', [agentId]);
        const row = a.rows[0];
        if (!row) return { ok: false, reason: 'unknown_agent' } as const;
        const agent = toAgent(row);
        const g = await client.query<{ g: number | null }>('SELECT MAX(generation)::int AS g FROM agents WHERE owner = $1', [agent.owner]);
        const fence = sendFence(agent, g.rows[0]?.g ?? null, purpose, decidedRevision);
        if (!fence.ok) return fence;
        const t = await client.query<{ agent_id: string; purpose: string; status: string }>(
          'SELECT agent_id, purpose, status FROM tx_attempts WHERE attempt_key = $1 FOR UPDATE', [attemptKey]);
        const attempt = t.rows[0];
        if (!attempt || attempt.agent_id !== agentId || attempt.purpose !== purpose) {
          return { ok: false, reason: 'unknown_agent' } as const;
        }
        if (attempt.status !== 'prepared') throw new ExecutionStoreConflict('attempt status changed');
        try {
          const u = await client.query(
            `UPDATE tx_attempts SET status = 'sending', signature = $2, updated_at = $3 WHERE attempt_key = $1 AND status = 'prepared'`,
            [attemptKey, signature, updatedAt]);
          if (u.rowCount !== 1) throw new ExecutionStoreConflict('attempt status changed');
        } catch (err) {
          if (isUniqueViolation(err)) throw new ExecutionStoreConflict('signature exists');
          throw err;
        }
        return fence;
      });
    },

    async close() {
      await pool.end();
    },
  };
}

/** A broken connection (no SQLSTATE): the client must not go back to the pool. */
function isConnectionError(err: unknown): boolean {
  if (err instanceof OwnerBusyError || err instanceof StoreConflictError || err instanceof CapReachedError || err instanceof ExecutionStoreConflict) return false;
  const code = typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined;
  return typeof code !== 'string' || /^(08|57P0)/.test(code);
}
