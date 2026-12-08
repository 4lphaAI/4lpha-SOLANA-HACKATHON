// Persistence for the Smart Switch worker state (docs/specs/regime-switch-worker.md section 8). One row per agent and
// run kind (live or dry). The worker holds an advisory lock on its dedicated connection for the whole run, so a second
// worker for the same agent cannot write. The dashboard only reads the live row.
import type pg from 'pg';
import { decodeRegimeState, type RegimeWorkerState } from '../strategies/regime/state.ts';

export interface RegimeStateStore {
  load(): Promise<RegimeWorkerState | null>;
  save(state: RegimeWorkerState): Promise<void>;
}

const SCHEMA = `CREATE TABLE IF NOT EXISTS regime_worker_state (
  agent text NOT NULL, live boolean NOT NULL, body text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (agent, live))`;

export function memoryRegimeState(initial: RegimeWorkerState | null = null): RegimeStateStore & { current(): RegimeWorkerState | null } {
  let body: string | null = initial ? JSON.stringify(initial) : null;
  return {
    async load() { return body === null ? null : JSON.parse(body) as RegimeWorkerState; },
    async save(state) { body = JSON.stringify(state); },
    current() { return body === null ? null : JSON.parse(body) as RegimeWorkerState; },
  };
}

export async function postgresRegimeState(db: pg.PoolClient, agentId: string, live: boolean): Promise<RegimeStateStore> {
  const lock = await db.query<{ ok: boolean }>('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS ok', ['regime:' + agentId + ':' + live]);
  if (!lock.rows[0]?.ok) throw new Error('Another Smart Switch worker holds this agent');
  await db.query(SCHEMA);
  return {
    async load() {
      const q = await db.query<{ body: string }>('SELECT body FROM regime_worker_state WHERE agent=$1 AND live=$2', [agentId, live]);
      return q.rows[0] ? decodeRegimeState(q.rows[0].body, agentId) : null;
    },
    async save(state) {
      await db.query(`INSERT INTO regime_worker_state(agent, live, body, updated_at) VALUES($1,$2,$3, now())
        ON CONFLICT (agent, live) DO UPDATE SET body=excluded.body, updated_at=excluded.updated_at`, [agentId, live, JSON.stringify(state)]);
    },
  };
}

/** The live state for the agent view (display only); null when no worker ran or the table does not exist yet. */
export async function readLiveRegimeState(pool: pg.Pool, agentId: string): Promise<RegimeWorkerState | null> {
  try {
    const q = await pool.query<{ body: string }>('SELECT body FROM regime_worker_state WHERE agent=$1 AND live=true', [agentId]);
    return q.rows[0] ? decodeRegimeState(q.rows[0].body, agentId) : null;
  } catch {
    return null;
  }
}
