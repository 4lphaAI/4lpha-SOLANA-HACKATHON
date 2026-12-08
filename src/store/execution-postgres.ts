// Postgres ExecutionStore (docs/specs/executor.md). One wallet per owner (primary key) and one row per attempt key
// (primary key), so a message can only ever be journaled once. Exercised only when TEST_DATABASE_URL is set.
import pg from 'pg';
import type { AgentTxPurpose, AgentWallet } from '../signer/privy/types.ts';
import { type AttemptPatch, type AttemptStatus, type ExecutionStore, ExecutionStoreConflict, type TxAttempt } from './execution.ts';

export const EXECUTION_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS agent_wallets (
  owner      text PRIMARY KEY,
  wallet_id  text NOT NULL UNIQUE,
  address    text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS tx_attempts (
  attempt_key            text PRIMARY KEY,
  agent_id               text NOT NULL,
  purpose                text NOT NULL,
  intent_id              text NOT NULL,
  step                   text NOT NULL,
  blockhash              text NOT NULL,
  last_valid_block_height numeric(30, 0) NOT NULL,
  fee_bound_lamports     numeric(30, 0) NOT NULL CHECK (fee_bound_lamports >= 0),
  signature              text UNIQUE,
  status                 text NOT NULL,
  slot                   numeric(30, 0),
  error                  text,
  created_at             timestamptz NOT NULL,
  updated_at             timestamptz NOT NULL
);
ALTER TABLE tx_attempts ADD COLUMN IF NOT EXISTS placed jsonb, ADD COLUMN IF NOT EXISTS grid_checkpoint text;
CREATE UNIQUE INDEX IF NOT EXISTS tx_attempts_grid_action ON tx_attempts (agent_id, intent_id) WHERE grid_checkpoint IS NOT NULL;
-- Futures DCA: the confirmed transaction's index in its block (docs/specs/futures-dca.md section 4.1).
ALTER TABLE tx_attempts ADD COLUMN IF NOT EXISTS transaction_index integer CHECK (transaction_index IS NULL OR transaction_index >= 0);
CREATE INDEX IF NOT EXISTS tx_attempts_agent_status ON tx_attempts (agent_id, status, created_at);
-- One step per agent across processes: at most one open attempt per agent.
CREATE UNIQUE INDEX IF NOT EXISTS tx_attempts_one_open_per_agent ON tx_attempts (agent_id) WHERE status IN ('prepared', 'sending', 'unknown');
`;

interface AttemptRow {
  attempt_key: string;
  agent_id: string;
  purpose: string;
  intent_id: string;
  step: string;
  blockhash: string;
  last_valid_block_height: string;
  fee_bound_lamports: string;
  signature: string | null;
  status: string;
  slot: string | null;
  error: string | null;
  grid_checkpoint: string | null;
  placed: TxAttempt['placed'] | null;
  transaction_index: number | null;
  created_at: Date;
  updated_at: Date;
}

const toAttempt = (r: AttemptRow): TxAttempt => ({
  attemptKey: r.attempt_key,
  agentId: r.agent_id,
  purpose: r.purpose as AgentTxPurpose,
  intentId: r.intent_id,
  step: r.step,
  blockhash: r.blockhash,
  lastValidBlockHeight: r.last_valid_block_height,
  feeBoundLamports: r.fee_bound_lamports,
  signature: r.signature,
  status: r.status as AttemptStatus,
  slot: r.slot,
  error: r.error,
  ...(r.grid_checkpoint ? { gridCheckpoint: r.grid_checkpoint } : {}),
  ...(r.placed ? { placed: r.placed } : {}),
  ...(r.transaction_index !== null && r.transaction_index !== undefined ? { transactionIndex: r.transaction_index } : {}),
  createdAt: r.created_at.toISOString(),
  updatedAt: r.updated_at.toISOString(),
});

const isUniqueViolation = (err: unknown): boolean =>
  typeof err === 'object' && err !== null && (err as { code?: unknown }).code === '23505';

export async function createPostgresExecutionStore(pool: pg.Pool, migrate = true): Promise<ExecutionStore> {
  if (migrate) await pool.query(EXECUTION_SCHEMA_SQL);
  return {
    kind: 'postgres',
    async getAgentWallet(owner) {
      const res = await pool.query<{ owner: string; wallet_id: string; address: string }>(
        'SELECT owner, wallet_id, address FROM agent_wallets WHERE owner = $1', [owner],
      );
      const r = res.rows[0];
      return r ? { owner: r.owner, walletId: r.wallet_id, address: r.address } : null;
    },
    async insertAgentWallet(w: AgentWallet) {
      await pool.query(
        'INSERT INTO agent_wallets (owner, wallet_id, address) VALUES ($1,$2,$3) ON CONFLICT (owner) DO NOTHING',
        [w.owner, w.walletId, w.address],
      );
      const res = await pool.query<{ owner: string; wallet_id: string; address: string }>(
        'SELECT owner, wallet_id, address FROM agent_wallets WHERE owner = $1', [w.owner],
      );
      const r = res.rows[0];
      if (!r) throw new Error('agent wallet insert returned no row');
      return { owner: r.owner, walletId: r.wallet_id, address: r.address };
    },
    async insertAttempt(a) {
      try {
        await pool.query(
          `INSERT INTO tx_attempts (attempt_key, agent_id, purpose, intent_id, step, blockhash, last_valid_block_height,
             fee_bound_lamports, signature, status, slot, error, created_at, updated_at, grid_checkpoint, placed, transaction_index)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
          [a.attemptKey, a.agentId, a.purpose, a.intentId, a.step, a.blockhash, a.lastValidBlockHeight, a.feeBoundLamports,
            a.signature, a.status, a.slot, a.error, a.createdAt, a.updatedAt, a.gridCheckpoint ?? null, a.placed ? JSON.stringify(a.placed) : null,
            a.transactionIndex ?? null],
        );
      } catch (err) {
        if (isUniqueViolation(err)) throw new ExecutionStoreConflict('attempt exists');
        throw err;
      }
    },
    async getAttempt(key) {
      const res = await pool.query<AttemptRow>('SELECT * FROM tx_attempts WHERE attempt_key = $1', [key]);
      const r = res.rows[0];
      return r ? toAttempt(r) : null;
    },
    async updateAttempt(key, expected, patch: AttemptPatch) {
      const sets: string[] = [];
      const vals: unknown[] = [];
      const add = (col: string, v: unknown) => {
        vals.push(v);
        sets.push(`${col} = $${vals.length}`);
      };
      if (patch.status !== undefined) add('status', patch.status);
      if (patch.signature !== undefined) add('signature', patch.signature);
      if (patch.slot !== undefined) add('slot', patch.slot);
      if (patch.placed !== undefined) add('placed', JSON.stringify(patch.placed));
      if (patch.error !== undefined) add('error', patch.error);
      if (patch.transactionIndex !== undefined) add('transaction_index', patch.transactionIndex);
      add('updated_at', new Date().toISOString());
      vals.push(key, expected);
      let res: pg.QueryResult<AttemptRow>;
      try {
        res = await pool.query<AttemptRow>(
          `UPDATE tx_attempts SET ${sets.join(', ')} WHERE attempt_key = $${vals.length - 1} AND status = $${vals.length} RETURNING *`,
          vals,
        );
      } catch (err) {
        if (isUniqueViolation(err)) throw new ExecutionStoreConflict('signature exists');
        throw err;
      }
      const r = res.rows[0];
      if (!r) throw new ExecutionStoreConflict('attempt status changed');
      return toAttempt(r);
    },
    async listAttempts({ agentId, statuses }) {
      const res = await pool.query<AttemptRow>(
        `SELECT * FROM tx_attempts WHERE ($1::text IS NULL OR agent_id = $1) AND status = ANY($2::text[]) ORDER BY created_at ASC`,
        [agentId ?? null, [...statuses]],
      );
      return res.rows.map(toAttempt);
    },
    async feeSpentLamports(agentId, sinceIso) {
      const res = await pool.query<{ sum: string }>(
        `SELECT COALESCE(SUM(fee_bound_lamports), 0)::text AS sum FROM tx_attempts
         WHERE ($1::text IS NULL OR agent_id = $1) AND created_at >= $2
           AND status IN ('sending', 'confirmed', 'failed_on_chain', 'expired', 'unknown')`,
        [agentId, sinceIso],
      );
      return BigInt(res.rows[0]?.sum ?? '0');
    },
    async maxSettledSlot(agentId) {
      const res = await pool.query<{ max: string | null }>(
        "SELECT MAX(slot)::text AS max FROM tx_attempts WHERE agent_id = $1 AND status IN ('confirmed', 'failed_on_chain')",
        [agentId],
      );
      const m = res.rows[0]?.max ?? null;
      return m === null ? null : BigInt(m);
    },
  };
}
