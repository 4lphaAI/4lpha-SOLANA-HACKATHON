// Postgres adapter of the owner-session store (docs/specs/phoenix-owner-session.md sections 4.1 and 4.6).
// - Its own pool of at most 2 connections, so a slow refresh never starves the main pool.
// - Every read-then-write runs in one transaction on one checked-out client, under a transaction-scoped advisory
//   lock on the owner (released at COMMIT or ROLLBACK on that same connection; it also covers a row that does not
//   exist yet). Session-level advisory locks are never used: through a pool they can lock on one connection and
//   unlock on another, and PgBouncer transaction pooling breaks them.
// - `put` runs under a SAVEPOINT: Postgres refuses every command in an aborted transaction, so a retry needs
//   ROLLBACK TO SAVEPOINT first. A lost connection ends the transaction: SessionWriteError, retried by the caller.
import pg from 'pg';
import { LOST_REASONS, type LostReason } from './auth-api.ts';
import {
  CorruptSessionRow,
  type OwnerSessionStore,
  type PendingNonce,
  SessionCommitError,
  SessionLockTimeout,
  type SessionRow,
  type SessionTx,
  SessionWriteError,
  SWAPPING_STRATEGIES,
} from './store.ts';

export const PHOENIX_SESSION_SCHEMA = `
CREATE TABLE IF NOT EXISTS phoenix_sessions (
  owner              text PRIMARY KEY,
  session_id         text NOT NULL,
  status             text NOT NULL CHECK (status IN ('active', 'lost')),
  lost_reason        text,
  key_id             text NOT NULL,
  iv                 bytea NOT NULL,
  ciphertext         bytea NOT NULL,
  tag                bytea NOT NULL,
  access_expires_at  bigint NOT NULL,
  refresh_expires_at bigint NOT NULL,
  failure_count      integer NOT NULL DEFAULT 0,
  first_failure_at   bigint,
  created_at         bigint NOT NULL,
  updated_at         bigint NOT NULL
);
CREATE TABLE IF NOT EXISTS phoenix_nonces (
  session_token_hash text PRIMARY KEY,
  owner              text NOT NULL,
  nonce_id           text NOT NULL,
  message            text NOT NULL,
  expires_at         bigint NOT NULL
);
`;

/** The transaction can stay open about 50 s (a 10 s call, a 30 s rate-limit sleep, a 10 s retry). */
export const MIN_SERVER_TIMEOUT_MS = 60_000;
export const LOCK_TIMEOUT = '15s';
export const POOL_CONNECTION_TIMEOUT_MS = 15_000;

type Row = Record<string, unknown>;
export interface PgResult { readonly rows: readonly Row[]; readonly rowCount: number | null }
export interface PgClientLike {
  query(text: string, values?: readonly unknown[]): Promise<PgResult>;
  release(destroy?: boolean): void;
}
export interface PgPoolLike {
  connect(): Promise<PgClientLike>;
  query(text: string, values?: readonly unknown[]): Promise<PgResult>;
  end(): Promise<void>;
}

export class SessionStoreConfigError extends Error {
  override readonly name = 'SessionStoreConfigError';
}

const pgCode = (err: unknown): string | null =>
  typeof err === 'object' && err !== null && typeof (err as { code?: unknown }).code === 'string' ? (err as { code: string }).code : null;


function num(v: unknown): number {
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN;
  if (!Number.isFinite(n)) throw new Error('corrupt phoenix session row');
  return n;
}

function buf(v: unknown): Buffer {
  if (!Buffer.isBuffer(v)) throw new Error('corrupt phoenix session row');
  return v;
}

function str(v: unknown): string {
  if (typeof v !== 'string') throw new Error('corrupt phoenix session row');
  return v;
}

function toRow(r: Row): SessionRow {
  const status = str(r.status);
  if (status !== 'active' && status !== 'lost') throw new Error('corrupt phoenix session row');
  const lost = r.lost_reason === null || r.lost_reason === undefined ? null : str(r.lost_reason);
  if (lost !== null && !(LOST_REASONS as readonly string[]).includes(lost)) throw new Error('corrupt phoenix session row');
  return {
    owner: str(r.owner),
    sessionId: str(r.session_id),
    status,
    lostReason: lost as LostReason | null,
    sealed: { keyId: str(r.key_id), iv: buf(r.iv), ciphertext: buf(r.ciphertext), tag: buf(r.tag) },
    accessExpiresAt: num(r.access_expires_at),
    refreshExpiresAt: num(r.refresh_expires_at),
    failureCount: num(r.failure_count),
    firstFailureAt: r.first_failure_at === null || r.first_failure_at === undefined ? null : num(r.first_failure_at),
    createdAt: num(r.created_at),
    updatedAt: num(r.updated_at),
  };
}

function toNonce(r: Row): PendingNonce {
  return { sessionTokenHash: str(r.session_token_hash), owner: str(r.owner), nonceId: str(r.nonce_id), message: str(r.message), expiresAt: num(r.expires_at) };
}

const rowValues = (s: SessionRow): unknown[] => [
  s.owner, s.sessionId, s.status, s.lostReason, s.sealed.keyId, s.sealed.iv, s.sealed.ciphertext, s.sealed.tag,
  s.accessExpiresAt, s.refreshExpiresAt, s.failureCount, s.firstFailureAt, s.createdAt, s.updatedAt,
];

const UPSERT = `INSERT INTO phoenix_sessions (owner, session_id, status, lost_reason, key_id, iv, ciphertext, tag,
  access_expires_at, refresh_expires_at, failure_count, first_failure_at, created_at, updated_at)
VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
ON CONFLICT (owner) DO UPDATE SET session_id = EXCLUDED.session_id, status = EXCLUDED.status, lost_reason = EXCLUDED.lost_reason,
  key_id = EXCLUDED.key_id, iv = EXCLUDED.iv, ciphertext = EXCLUDED.ciphertext, tag = EXCLUDED.tag,
  access_expires_at = EXCLUDED.access_expires_at, refresh_expires_at = EXCLUDED.refresh_expires_at,
  failure_count = EXCLUDED.failure_count, first_failure_at = EXCLUDED.first_failure_at,
  created_at = EXCLUDED.created_at, updated_at = EXCLUDED.updated_at`;

const GUARDED_UPDATE = `UPDATE phoenix_sessions SET session_id = $2, status = $3, lost_reason = $4, key_id = $5, iv = $6,
  ciphertext = $7, tag = $8, access_expires_at = $9, refresh_expires_at = $10, failure_count = $11, first_failure_at = $12,
  created_at = $13, updated_at = $14
WHERE owner = $1 AND updated_at = $15 AND iv = $16`;

const LIVE_AGENT = `SELECT 1 FROM agents WHERE owner = $1 AND state <> 'stopped' AND strategy_id = ANY($2::text[]) LIMIT 1`;

/** A row the adapter cannot parse: CorruptSessionRow, with the session id when that column is readable. */
function parseRow(r: Row): SessionRow {
  try {
    return toRow(r);
  } catch {
    throw new CorruptSessionRow(typeof r.session_id === 'string' ? r.session_id : null);
  }
}

/**
 * Exported for the statement-sequence tests; production uses createPostgresSessionStore. `pool` runs the locked
 * transactions; `reads` (default: the same pool) runs the unlocked reads and the nonce statements, so a refresh
 * holding a connection across a Phoenix call never starves them.
 */
export function sessionStoreOnPool(pool: PgPoolLike, reads: PgPoolLike = pool): OwnerSessionStore {
  function makeTx(client: PgClientLike, owner: string): SessionTx {
    return {
      async get() {
        const res = await client.query('SELECT * FROM phoenix_sessions WHERE owner = $1', [owner]);
        const r = res.rows[0];
        return r ? parseRow(r) : null;
      },
      async put(row, expect) {
        if (row.owner !== owner) throw new Error('a session row can only be written under its own owner lock');
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            await client.query('SAVEPOINT phoenix_put');
          } catch {
            throw new SessionWriteError('the connection is gone', true);
          }
          try {
            const res = expect
              ? await client.query(GUARDED_UPDATE, [...rowValues(row), expect.updatedAt, expect.iv])
              : await client.query(UPSERT, rowValues(row));
            await client.query('RELEASE SAVEPOINT phoenix_put');
            return expect ? res.rowCount === 1 : true;
          } catch {
            try {
              await client.query('ROLLBACK TO SAVEPOINT phoenix_put');
            } catch {
              throw new SessionWriteError('the connection is gone', true);
            }
          }
        }
        throw new SessionWriteError('the write failed three times');
      },
      async delete(sessionId) {
        const res = await client.query('DELETE FROM phoenix_sessions WHERE owner = $1 AND session_id = $2', [owner, sessionId]);
        return res.rowCount === 1;
      },
      async hasLiveSwappingAgent() {
        const res = await client.query(LIVE_AGENT, [owner, [...SWAPPING_STRATEGIES]]);
        return (res.rowCount ?? 0) > 0;
      },
    };
  }

  return {
    async withRowLock(owner, mode, fn) {
      let client: PgClientLike;
      try {
        client = await pool.connect();
      } catch {
        // A pool timeout, a refused or dropped connection: all transient for the caller.
        throw new SessionLockTimeout('no database connection');
      }
      let destroy = false;
      try {
        await client.query('BEGIN');
        await client.query(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`);
        const lock = mode === 'update' ? 'pg_advisory_xact_lock' : 'pg_advisory_xact_lock_shared';
        await client.query(`SELECT ${lock}(hashtextextended($1, 0))`, ['phoenix-session:' + owner]);
        const result = await fn(makeTx(client, owner));
        try {
          await client.query('COMMIT');
        } catch {
          destroy = true;
          throw new SessionCommitError('commit failed or its outcome is unknown');
        }
        return result;
      } catch (err) {
        if (!(err instanceof SessionCommitError)) {
          try {
            await client.query('ROLLBACK');
          } catch {
            destroy = true;
          }
        }
        if (err instanceof SessionWriteError) destroy = true;
        if (pgCode(err) === '55P03') throw new SessionLockTimeout('lock wait timed out');
        throw err;
      } finally {
        client.release(destroy);
      }
    },
    async read(owner) {
      const res = await reads.query('SELECT * FROM phoenix_sessions WHERE owner = $1', [owner]);
      const r = res.rows[0];
      return r ? parseRow(r) : null;
    },
    async putNonce(n, nowMs) {
      await reads.query('DELETE FROM phoenix_nonces WHERE expires_at <= $1', [nowMs]);
      await reads.query(
        `INSERT INTO phoenix_nonces (session_token_hash, owner, nonce_id, message, expires_at) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (session_token_hash) DO UPDATE SET owner = EXCLUDED.owner, nonce_id = EXCLUDED.nonce_id,
           message = EXCLUDED.message, expires_at = EXCLUDED.expires_at`,
        [n.sessionTokenHash, n.owner, n.nonceId, n.message, n.expiresAt],
      );
    },
    async takeNonce(sessionTokenHash) {
      const res = await reads.query('DELETE FROM phoenix_nonces WHERE session_token_hash = $1 RETURNING *', [sessionTokenHash]);
      const r = res.rows[0];
      return r ? toNonce(r) : null;
    },
    async deleteNonces(sessionTokenHash) {
      await reads.query('DELETE FROM phoenix_nonces WHERE session_token_hash = $1', [sessionTokenHash]);
    },
    async ownersDueForRefresh(beforeMs) {
      const res = await reads.query(
        `SELECT s.owner FROM phoenix_sessions s WHERE s.status = 'active' AND s.refresh_expires_at < $1
           AND EXISTS (SELECT 1 FROM agents a WHERE a.owner = s.owner AND a.state <> 'stopped' AND a.strategy_id = ANY($2::text[]))`,
        [beforeMs, [...SWAPPING_STRATEGIES]],
      );
      return res.rows.map((r) => str(r.owner));
    },
    async ownersToSweep(createdBeforeMs) {
      const res = await reads.query(
        `SELECT s.owner FROM phoenix_sessions s WHERE s.created_at < $1
           AND NOT EXISTS (SELECT 1 FROM agents a WHERE a.owner = s.owner AND a.state <> 'stopped' AND a.strategy_id = ANY($2::text[]))`,
        [createdBeforeMs, [...SWAPPING_STRATEGIES]],
      );
      return res.rows.map((r) => str(r.owner));
    },
    async close() {
      await pool.end();
      if (reads !== pool) await reads.end();
    },
  };
}

/** Refuses (SessionStoreConfigError) when a server timeout could cut a refresh transaction short. */
export async function checkServerTimeouts(pool: PgPoolLike): Promise<void> {
  const res = await pool.query(
    // transaction_timeout exists from Postgres 17; on older servers it is simply absent from the answer.
    `SELECT name, setting FROM pg_settings WHERE name IN ('statement_timeout', 'idle_in_transaction_session_timeout', 'transaction_timeout')`,
  );
  for (const r of res.rows) {
    const ms = num(r.setting);
    if (ms !== 0 && ms < MIN_SERVER_TIMEOUT_MS) {
      throw new SessionStoreConfigError(`${str(r.name)} is below 60 s; the Phoenix session feature stays off`);
    }
  }
}

type ErrorLog = (event: string, errorName: string) => void;

/**
 * Wraps a pg pool. Without an 'error' listener, a dropped idle connection (pool) or a socket that dies while a
 * client is checked out (client) emits an unhandled 'error' and ends the Node process, before any recovery can run.
 * With the listeners, the pending query rejects instead and the SessionWriteError / SessionCommitError path runs.
 */
function wrapPool(pool: pg.Pool, onError: ErrorLog, label: string): PgPoolLike {
  pool.on('error', (err) => onError(`phoenix_session_pool_error_${label}`, err.name));
  return {
    connect: async () => {
      const c = await pool.connect();
      const listener = (err: Error) => onError(`phoenix_session_client_error_${label}`, err.name);
      c.on('error', listener);
      return {
        query: (text, values) => c.query(text, values === undefined ? undefined : [...values]),
        release: (destroy) => {
          c.removeListener('error', listener);
          c.release(destroy);
        },
      };
    },
    query: (text, values) => pool.query(text, values === undefined ? undefined : [...values]),
    end: () => pool.end(),
  };
}

/**
 * The production store: same database as the plane. Two small pools: one for the locked transactions (they can
 * stay open across a Phoenix call), one for the unlocked reads and nonces. The `agents` table must exist.
 */
export async function createPostgresSessionStore(databaseUrl: string, onError: ErrorLog = () => undefined): Promise<OwnerSessionStore> {
  const opts = { connectionString: databaseUrl, max: 2, connectionTimeoutMillis: POOL_CONNECTION_TIMEOUT_MS };
  const lockPool = new pg.Pool(opts);
  const readPool = new pg.Pool(opts);
  const locks = wrapPool(lockPool, onError, 'lock');
  const reads = wrapPool(readPool, onError, 'read');
  try {
    await reads.query(PHOENIX_SESSION_SCHEMA);
    await checkServerTimeouts(reads);
  } catch (err) {
    await Promise.allSettled([lockPool.end(), readPool.end()]);
    throw err;
  }
  return sessionStoreOnPool(locks, reads);
}
