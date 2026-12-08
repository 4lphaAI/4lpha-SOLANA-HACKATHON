import { createHash } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, openSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import type pg from 'pg';
import type { Market } from '../domain/markets.ts';
import type { GridPlan } from '../strategies/grid/plan.ts';
import type { GridFrame } from './grid.ts';
import { ORDER_TTL_SLOTS } from '../strategies/grid/config.ts';

export interface GridSession {
  readonly owner: string;
  readonly walletId: string;
  readonly delegate: string;
  readonly market: Market;
  readonly plan: GridPlan;
  readonly frame: GridFrame;
  readonly previewAtMs?: number;
}

// Strings such as an opaque fill cursor must round-trip even when they look like integers.
function encode(s: GridSession): string {
  const data = JSON.stringify(s, (_k, v: unknown) => typeof v === 'bigint' ? { bigint: String(v) } : v);
  return JSON.stringify({ version: 1, sha256: digest(data), data });
}

const digest = (s: string) => createHash('sha256').update(s).digest('hex');

function decode(raw: string): GridSession {
  const { version, sha256, data } = JSON.parse(raw) as Record<string, unknown>;
  if (version !== 1 || typeof data !== 'string' || sha256 !== digest(data)) throw new Error('Invalid Grid checkpoint');
  return JSON.parse(data, (_k, v: unknown) => {
    if (v && typeof v === 'object' && 'bigint' in v && typeof v.bigint === 'string') return BigInt(v.bigint);
    return v;
  }) as GridSession;
}

/**
 * The stored form of a Grid plan (agents.plan, docs/specs/deploy-builder.md section 2, step 6): plain JSON with every
 * big integer as a decimal string. Agent mode compares a rebuilt plan with the stored one in this form.
 */
export function gridPlanJson(plan: GridPlan): Record<string, unknown> {
  return JSON.parse(JSON.stringify(plan, (_k, v: unknown) => typeof v === 'bigint' ? v.toString() : v)) as Record<string, unknown>;
}

/** Agent mode keys a ledger by the agent id (one ledger per deployment); the key must be a safe name. */
export function agentLedgerKey(agentId: string): string {
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(agentId)) throw new Error('Invalid agent id');
  return 'agent-' + agentId;
}

/**
 * Smart Switch's Grid legs (ledger keys agent-<id>-leg<n>), display only: each live leg's last valuation, when the leg
 * belongs to this agent (owner, agent key, market). Null when any leg is contaminated, so the run is not valued.
 */
export async function readLiveGridLegValuations(pool: pg.Pool, agent: import('../store/types.ts').AgentRecord) {
  try {
    const result = await pool.query<{ key: string; checkpoint: string }>(
      'SELECT owner AS key, checkpoint FROM grid_worker_ledgers WHERE starts_with(owner, $1) AND live=true', [agentLedgerKey(agent.agentId) + '-leg']);
    const values = new Map<string, NonNullable<GridFrame['valuation']>>();
    for (const row of result.rows) {
      const s = decode(row.checkpoint);
      if (s.owner !== agent.owner || s.delegate !== agent.agentKey || s.market !== agent.market) continue;
      if (s.frame.valuationContaminated) return null;
      if (s.frame.valuation) values.set(row.key, s.frame.valuation);
    }
    return values;
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === '42P01') return new Map<string, NonNullable<GridFrame['valuation']>>();
    throw err;
  }
}

/** The dashboard only reads the live row. It never takes the worker lock or creates a ledger. */
export async function readLiveGridSession(pool: pg.Pool, agent: import('../store/types.ts').AgentRecord) {
  try {
    const result = await pool.query<{ checkpoint: string }>(
      'SELECT checkpoint FROM grid_worker_ledgers WHERE owner=$1 AND live=true', [agentLedgerKey(agent.agentId)]);
    if (!result.rows[0]) return null;
    const session = decode(result.rows[0].checkpoint);
    if (session.owner !== agent.owner || session.delegate !== agent.agentKey || session.market !== agent.market ||
        session.plan.amountMicro !== agent.depositedMicro || session.frame.valuationContaminated) return null;
    return session;
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === '42P01') return null;
    throw err;
  }
}

export function watchComplete(f: GridFrame): boolean {
  return f.terminalSlot !== null && f.observedSlot >= f.terminalSlot + ORDER_TTL_SLOTS;
}

export interface GridLedgerStore {
  load(preview?: boolean): Promise<GridSession | null>;
  save(session: GridSession, newDecision?: boolean): Promise<void>;
  otherAllocations(market: Market): Promise<bigint>;
}

/** Retry only the final atomic rename. Never repeat a journal mutation. */
export async function renameJournal(tmp: string, path: string, rename = renameSync, attempts = 3) {
  for (let i = 1; ; i++) {
    try { rename(tmp, path); return; } catch (error) {
      if (i >= attempts || !retryableRename(error)) throw error;
      await delay(50);
    }
  }
}

export function retryableRename(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error && (error.code === 'EPERM' || error.code === 'EBUSY');
}

/**
 * The caller holds the file-journal lock throughout the run, including reads, writes and sends. `key` defaults to the
 * owner (standalone mode); agent mode passes agentLedgerKey(agentId), so each deployment has its own ledger file.
 */
export function fileGridLedger(dir: string, owner: string, live: boolean, key: string = owner): GridLedgerStore {
  const prefix = live ? 'live-' : 'dry-';
  const path = join(dir, prefix + key + '.grid.json');
  return {
    async load(preview = false) {
      const target = preview ? join(dir, 'dry-' + key + '.grid.json') : path;
      return existsSync(target) ? decode(readFileSync(target, 'utf8')) : null;
    },
    async save(session, newDecision = false) {
      const previous = existsSync(path) ? readFileSync(path, 'utf8') : null;
      if (previous) decode(previous);
      const decisions = previous ? (JSON.parse(previous) as { decisions: string[] }).decisions : [];
      const checkpoint = encode(session);
      if (newDecision) decisions.push(checkpoint);
      const body = JSON.stringify({ ...JSON.parse(checkpoint) as Record<string, unknown>, decisions });
      const tmp = path + '.tmp';
      const fd = openSync(tmp, 'w', 0o600);
      try {
        writeFileSync(fd, body);
        fsyncSync(fd);
      } finally { closeSync(fd); }
      await renameJournal(tmp, path);
      if (process.platform !== 'win32') {
        const directory = openSync(dir, 'r');
        try { fsyncSync(directory); } finally { closeSync(directory); }
      }
    },
    async otherAllocations(market) {
      let used = 0n;
      for (const name of readdirSync(dir)) {
        if (!/^live-[1-9A-HJ-NP-Za-km-z]{32,44}\.grid\.json$/.test(name)) continue;
        const s = decode(readFileSync(join(dir, name), 'utf8'));
        if (s.owner !== owner && s.market === market && !watchComplete(s.frame)) used += s.plan.amountMicro;
      }
      return used;
    },
  };
}

/**
 * The dedicated session also holds the owner lock across hosts. A lost connection cannot write a new decision.
 * `key` defaults to the owner (standalone mode); agent mode passes agentLedgerKey(agentId): the lock and the ledger
 * row are then per deployment, so an older deployment's unfinished ledger does not block a new one.
 */
export async function postgresGridLedger(db: pg.PoolClient, owner: string, live: boolean, key: string = owner): Promise<GridLedgerStore> {
  const lock = await db.query<{ ok: boolean }>('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS ok', ['grid:' + key]);
  if (!lock.rows[0]?.ok) throw new Error('Another Grid worker holds this owner');
  const row = key;
  await db.query(`CREATE TABLE IF NOT EXISTS grid_worker_ledgers (
    owner text NOT NULL, live boolean NOT NULL, market text NOT NULL, allocation numeric NOT NULL,
    checkpoint text NOT NULL, PRIMARY KEY (owner, live))`);
  await db.query(`CREATE TABLE IF NOT EXISTS grid_worker_decisions (
    owner text NOT NULL, live boolean NOT NULL, deploy_slot numeric NOT NULL, action_id text NOT NULL,
    checkpoint text NOT NULL, PRIMARY KEY(owner,live,deploy_slot,action_id))`);
  return {
    async load(preview = false) {
      const q = await db.query<{ checkpoint: string }>('SELECT checkpoint FROM grid_worker_ledgers WHERE owner=$1 AND live=$2', [row, preview ? false : live]);
      return q.rows[0] ? decode(q.rows[0].checkpoint) : null;
    },
    async save(s, newDecision = false) {
      await db.query(`WITH decision AS (
        INSERT INTO grid_worker_decisions(owner,live,deploy_slot,action_id,checkpoint)
        SELECT $1::text,$2::boolean,$6::numeric,$7::text,$5::text WHERE $8::boolean
      ) INSERT INTO grid_worker_ledgers(owner, live, market, allocation, checkpoint) VALUES($1,$2,$3,$4,$5)
        ON CONFLICT (owner,live) DO UPDATE SET market=excluded.market, allocation=excluded.allocation, checkpoint=excluded.checkpoint`,
        [row, live, s.market, String(watchComplete(s.frame) ? 0n : s.plan.amountMicro), encode(s),
          String(s.frame.ledger.startSlot), s.frame.action?.actionId ?? null, newDecision]);
    },
    async otherAllocations(market) {
      // G2 can be a standalone deploy. Count both the plane and standalone reservations once per owner.
      const q = await db.query<{ used: string }>(`SELECT coalesce(sum(amount),0)::text AS used FROM (
        SELECT owner,max(allocation) AS amount FROM (
          SELECT owner,allocation FROM grid_worker_ledgers WHERE live AND market=$1 AND owner<>$2
          UNION ALL SELECT owner,deposited_micro FROM agents WHERE market=$1 AND owner<>$2 AND state<>'stopped'
        ) allocations GROUP BY owner
      ) owners`, [market, owner]);
      return BigInt(q.rows[0]!.used);
    },
  };
}

/** A ledger kept in memory only: the dry preview of agent mode, which never writes the plane store or a live ledger. */
export function memoryGridLedger(): GridLedgerStore {
  let current: string | null = null;
  return {
    async load(preview = false) { return preview || current === null ? null : decode(current); },
    async save(session) { current = encode(session); },
    async otherAllocations() { return 0n; },
  };
}
