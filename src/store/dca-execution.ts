// Futures DCA worker persistence (docs/specs/futures-dca.md v0.4.1 sections 3.7, 5 and 7; build condition B1).
// FULL-CHAIN ITEM. The worker writes its frame (engine ledger, last decision, journal links) every tick, before the
// executor's journal row for a new action. A settlement is committed atomically WITH the frame it belongs to:
//
// - a `take_profit` settlement is the economic settlement of a bound round, keyed uniquely by (deploymentId, roundNo);
//   it carries its position ids (unique across the deployment), K before and after, the cooldown origin and the
//   round_net_loss hold flag; K before must equal the committed K, so a stale or replayed-out-of-order commit fails;
// - an `open_unfilled` cleanup is keyed by the confirmed open's signature, never by the round number (B1): a proven
//   unfilled open and the later profitable open of the same round number never collide.
//
// Replaying an identical commit is idempotent (a crash after the commit, before the worker learned it); a different
// commit under a taken key throws DcaSettlementConflict. Three backends: memory (tests, dry agent mode), a file
// journal (supervised runs of 20 USDC or less), Postgres (anything unattended).
import { createHash } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, openSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type pg from 'pg';
import type { Market } from '../domain/markets.ts';
import type { DcaAction, DcaAgentPhase, DcaAttemptOutcome, DcaRoundPhase, DcaSettlement, DcaWants } from '../strategies/futures-dca/io.ts';
import { renameJournal } from '../workers/grid-ledger.ts';
import type { RunValuation } from './run-valuation.ts';

/** The journal outcome of an attempt as the worker relays it: the outcome plus the confirmed slot when known. */
export interface DcaJournalOutcome {
  readonly outcome: DcaAttemptOutcome;
  readonly confirmedSlot: bigint | null;
}

/** What the worker persists every tick. The engine ledger is kept as its own JSON (engine.ts helpers). */
export interface DcaFrame {
  readonly ledgerJson: string;
  readonly observedSlot: bigint;
  /** The slot of the first terminal tick; the final watch runs one ORDER_TTL_SLOTS after it. */
  readonly terminalSlot: bigint | null;
  /** The decision journal: the action of the open attempt, kept across no-action ticks while it is pending. */
  readonly action: DcaAction | null;
  readonly immediate: DcaJournalOutcome | null;
  /** The last decision's public state, for logs, status and the next tick's reads. */
  readonly phase: DcaAgentPhase;
  readonly roundPhase: DcaRoundPhase;
  readonly roundNo: number;
  readonly heldReason: string | null;
  readonly wants: DcaWants;
  /** The trade-history cursor after the last tick that was saved (the engine deduplicates by trade key anyway). */
  readonly tradeCursor: string | null;
  /** The terminal status reported a positively foreign position left alone (spec 5.5, R57). */
  readonly foreignPositionLeft: boolean;
  /**
   * Display only, as Grid's frame: the account equity this tick read at its slot, for the agent's equity and PnL on the
   * dashboard. Null when the read gave no equity or the run was contaminated by foreign activity.
   */
  readonly valuation?: RunValuation | null;
  readonly valuationContaminated?: boolean;
  /** When the last foreign evidence was seen (worker clock): a round opened after it starts clean again. */
  readonly contaminatedAtMs?: number | null;
}

/** The fixed identity of one deployment plus its frame. */
export interface DcaSession {
  readonly deploymentId: string;
  readonly agentId: string;
  readonly owner: string;
  readonly walletId: string;
  readonly delegate: string;
  readonly market: Market;
  /** The normalized draft the owner approved (validate.ts DcaNormalizedDraft), as plain JSON. */
  readonly draft: Readonly<Record<string, unknown>>;
  readonly amountMicro: bigint;
  readonly startSlot: bigint;
  /** USDC the owner had in the account beyond the allocation at deploy (agent equity = account equity - baseline). */
  readonly baselineMicro: bigint;
  readonly frame: DcaFrame;
  readonly previewAtMs?: number;
}

export const EMPTY_WANTS: DcaWants = { positionIds: [], openJoins: [], positionsSinceSlot: null, orderRows: [], orderSeqs: [] };

export class DcaSettlementConflict extends Error {
  override readonly name = 'DcaSettlementConflict';
}

export interface DcaLedgerStore {
  load(preview?: boolean): Promise<DcaSession | null>;
  /** Writes the frame; `newDecision` also appends it to the decision journal (an action is about to be executed). */
  save(session: DcaSession, newDecision?: boolean): Promise<void>;
  /**
   * Commits `settlement` and `session` in one atomic write. 'committed' the first time; 'replayed' when the identical
   * settlement is already committed (the session is still written). Throws DcaSettlementConflict otherwise.
   */
  commitSettlement(settlement: DcaSettlement, session: DcaSession): Promise<'committed' | 'replayed'>;
  /** Committed settlements of this deployment, oldest first. */
  settlements(): Promise<readonly DcaSettlement[]>;
  /** The committed accounted capital K (spec 3.7): the allocation plus every committed round net. */
  committedK(): Promise<bigint>;
  /** Allocations of other live Futures DCA deployments in the market (the worker's self-excluded cap input). */
  otherAllocations(market: Market): Promise<bigint>;
}

// ---------------------------------------------------------------------------------------------- encoding

const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const replacer = (_k: string, v: unknown) => (typeof v === 'bigint' ? { bigint: String(v) } : v);
const reviver = (_k: string, v: unknown) => (v && typeof v === 'object' && 'bigint' in v && typeof v.bigint === 'string' ? BigInt(v.bigint) : v);

export function encodeDcaSession(s: DcaSession): string {
  const data = JSON.stringify(s, replacer);
  return JSON.stringify({ version: 1, sha256: digest(data), data });
}

export function decodeDcaSession(raw: string): DcaSession {
  const { version, sha256, data } = JSON.parse(raw) as Record<string, unknown>;
  if (version !== 1 || typeof data !== 'string' || sha256 !== digest(data)) throw new Error('Invalid Futures DCA checkpoint');
  return JSON.parse(data, reviver) as DcaSession;
}

const encodeSettlement = (s: DcaSettlement) => JSON.stringify(s, replacer);
export const decodeSettlement = (raw: string) => JSON.parse(raw, reviver) as DcaSettlement;

/**
 * The dashboard's read of a hosted agent's live ledger (key agentLedgerKey(agentId)) and its settlements. It never
 * takes the worker's lock or creates a table: before the first worker run there is nothing to read (null).
 */
export async function readLiveDcaLedger(pool: pg.Pool, key: string): Promise<{ session: DcaSession; settlements: DcaSettlement[] } | null> {
  try {
    const q = await pool.query<{ checkpoint: string }>('SELECT checkpoint FROM dca_worker_ledgers WHERE deployment=$1 AND live=true', [key]);
    if (!q.rows[0]) return null;
    const s = await pool.query<{ body: string }>('SELECT body FROM dca_settlements WHERE deployment=$1 AND live=true ORDER BY ord', [key]);
    return { session: decodeDcaSession(q.rows[0].checkpoint), settlements: s.rows.map((r) => decodeSettlement(r.body)) };
  } catch (e) {
    if (e instanceof Error && 'code' in e && e.code === '42P01') return null; // no worker has run yet: the tables do not exist
    throw e;
  }
}

/** The unique key of a settlement (B1). */
export function settlementKey(s: DcaSettlement): string {
  return s.kind === 'take_profit' ? 'tp:' + s.deploymentId + ':' + s.roundNo : 'unfilled:' + s.openSignature;
}

/** Field-by-field identity, independent of key order. */
function sameSettlement(a: DcaSettlement, b: DcaSettlement): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'open_unfilled' && b.kind === 'open_unfilled') return a.openSignature === b.openSignature && a.roundNo === b.roundNo;
  if (a.kind === 'take_profit' && b.kind === 'take_profit') {
    return a.deploymentId === b.deploymentId && a.roundNo === b.roundNo && a.netMicro === b.netMicro && a.kBeforeMicro === b.kBeforeMicro &&
      a.kAfterMicro === b.kAfterMicro && a.closedAtMs === b.closedAtMs && a.netLossHold === b.netLossHold &&
      a.positionIds.length === b.positionIds.length && a.positionIds.every((id, i) => id === b.positionIds[i]);
  }
  return false;
}

/**
 * Decides one commit against what is already committed (shared by every backend, so the rules are identical).
 * Returns the new list, or 'replayed'. Throws DcaSettlementConflict.
 */
export function applySettlement(existing: readonly DcaSettlement[], s: DcaSettlement, amountMicro: bigint, deploymentId: string): DcaSettlement[] | 'replayed' {
  const key = settlementKey(s);
  const same = existing.find((e) => settlementKey(e) === key);
  if (same) {
    if (sameSettlement(same, s)) return 'replayed';
    throw new DcaSettlementConflict('a different settlement is committed under ' + key);
  }
  if (s.kind === 'take_profit') {
    if (s.deploymentId !== deploymentId) throw new DcaSettlementConflict('settlement of another deployment');
    if (!Number.isSafeInteger(s.roundNo) || s.roundNo < 1) throw new DcaSettlementConflict('invalid round number');
    if (s.positionIds.length === 0 || new Set(s.positionIds).size !== s.positionIds.length) throw new DcaSettlementConflict('position ids must be unique and present');
    const used = new Set(existing.flatMap((e) => (e.kind === 'take_profit' ? e.positionIds : [])));
    if (s.positionIds.some((id) => used.has(id))) throw new DcaSettlementConflict('a position id is already settled');
    const k = kOf(existing, amountMicro);
    if (s.kBeforeMicro !== k) throw new DcaSettlementConflict('K before differs from the committed K');
    if (s.kAfterMicro !== s.kBeforeMicro + s.netMicro) throw new DcaSettlementConflict('K after is not K before plus the net');
    if (s.netLossHold !== s.netMicro < 0n) throw new DcaSettlementConflict('the net-loss hold must follow the sign of the net');
    const lastRound = Math.max(0, ...existing.flatMap((e) => (e.kind === 'take_profit' ? [e.roundNo] : [])));
    if (s.roundNo !== lastRound + 1) throw new DcaSettlementConflict('round numbers settle in order');
  } else if (!/^[1-9A-HJ-NP-Za-km-z]{43,88}$/.test(s.openSignature)) {
    throw new DcaSettlementConflict('an unfilled cleanup needs its open signature');
  }
  return [...existing, s];
}

/** K = the allocation plus every committed take-profit net (spec 3.7). */
export function kOf(settlements: readonly DcaSettlement[], amountMicro: bigint): bigint {
  return settlements.reduce((k, s) => (s.kind === 'take_profit' ? k + s.netMicro : k), amountMicro);
}

/** The final watch is complete one order lifetime after the terminal slot (Grid's rule). */
export function dcaWatchComplete(f: DcaFrame, ttlSlots: bigint): boolean {
  return f.terminalSlot !== null && f.observedSlot >= f.terminalSlot + ttlSlots;
}

// ---------------------------------------------------------------------------------------------- memory

export interface MemoryDcaBacking {
  session: string | null;
  settlements: DcaSettlement[];
}

/** In memory. Pass a shared `backing` to simulate a restart over the same storage in tests. */
export function memoryDcaLedger(backing: MemoryDcaBacking = { session: null, settlements: [] }): DcaLedgerStore {
  return {
    async load(preview = false) { return preview || backing.session === null ? null : decodeDcaSession(backing.session); },
    async save(session) { backing.session = encodeDcaSession(session); },
    async commitSettlement(settlement, session) {
      const r = applySettlement(backing.settlements, settlement, session.amountMicro, session.deploymentId);
      if (r !== 'replayed') backing.settlements = r;
      backing.session = encodeDcaSession(session);
      return r === 'replayed' ? 'replayed' : 'committed';
    },
    async settlements() { return [...backing.settlements]; },
    async committedK() {
      const s = backing.session ? decodeDcaSession(backing.session) : null;
      return kOf(backing.settlements, s?.amountMicro ?? 0n);
    },
    async otherAllocations() { return 0n; },
  };
}

// ---------------------------------------------------------------------------------------------- file journal

interface FileBody {
  readonly checkpoint: string;
  readonly decisions: readonly string[];
  readonly settlements: readonly string[];
}

/**
 * One file per deployment key: the checkpoint, the decision journal and the settlements, written by one atomic rename,
 * so a settlement and its frame land together or not at all. The caller holds the journal lock for the whole run.
 */
export function fileDcaLedger(dir: string, key: string, live: boolean, ttlSlots: bigint): DcaLedgerStore {
  if (!/^[A-Za-z0-9_:.-]{1,120}$/.test(key) || key.includes('..')) throw new Error('Invalid ledger key');
  const safe = key.replaceAll(':', '_');
  const path = join(dir, (live ? 'live-' : 'dry-') + safe + '.dca.json');
  const read = (target: string): FileBody | null => {
    if (!existsSync(target)) return null;
    const body = JSON.parse(readFileSync(target, 'utf8')) as FileBody;
    decodeDcaSession(body.checkpoint);
    return body;
  };
  const write = async (body: FileBody) => {
    const tmp = path + '.tmp';
    const fd = openSync(tmp, 'w', 0o600);
    try {
      writeFileSync(fd, JSON.stringify(body));
      fsyncSync(fd);
    } finally { closeSync(fd); }
    await renameJournal(tmp, path);
    if (process.platform !== 'win32') {
      const directory = openSync(dir, 'r');
      try { fsyncSync(directory); } finally { closeSync(directory); }
    }
  };
  return {
    async load(preview = false) {
      const body = read(preview ? join(dir, 'dry-' + safe + '.dca.json') : path);
      return body ? decodeDcaSession(body.checkpoint) : null;
    },
    async save(session, newDecision = false) {
      const prev = read(path);
      const checkpoint = encodeDcaSession(session);
      await write({ checkpoint, decisions: [...(prev?.decisions ?? []), ...(newDecision ? [checkpoint] : [])], settlements: prev?.settlements ?? [] });
    },
    async commitSettlement(settlement, session) {
      const prev = read(path);
      const existing = (prev?.settlements ?? []).map(decodeSettlement);
      const r = applySettlement(existing, settlement, session.amountMicro, session.deploymentId);
      const settlements = r === 'replayed' ? prev?.settlements ?? [] : r.map(encodeSettlement);
      await write({ checkpoint: encodeDcaSession(session), decisions: prev?.decisions ?? [], settlements });
      return r === 'replayed' ? 'replayed' : 'committed';
    },
    async settlements() { return (read(path)?.settlements ?? []).map(decodeSettlement); },
    async committedK() {
      const body = read(path);
      if (!body) return 0n;
      return kOf(body.settlements.map(decodeSettlement), decodeDcaSession(body.checkpoint).amountMicro);
    },
    async otherAllocations(market) {
      let used = 0n;
      for (const name of readdirSync(dir)) {
        if (!name.startsWith('live-') || !name.endsWith('.dca.json') || name === 'live-' + safe + '.dca.json') continue;
        const body = JSON.parse(readFileSync(join(dir, name), 'utf8')) as FileBody;
        const s = decodeDcaSession(body.checkpoint);
        if (s.market === market && !dcaWatchComplete(s.frame, ttlSlots)) used += s.amountMicro;
      }
      return used;
    },
  };
}

// ---------------------------------------------------------------------------------------------- Postgres

/**
 * The dedicated connection holds an advisory lock on the deployment for the whole run, so a second worker cannot
 * write. Settlements and the frame are written in one transaction.
 */
export async function postgresDcaLedger(db: pg.PoolClient, key: string, live: boolean, ttlSlots: bigint): Promise<DcaLedgerStore> {
  const lock = await db.query<{ ok: boolean }>('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS ok', ['dca:' + key]);
  if (!lock.rows[0]?.ok) throw new Error('Another Futures DCA worker holds this deployment');
  await db.query(`CREATE TABLE IF NOT EXISTS dca_worker_ledgers (
    deployment text NOT NULL, live boolean NOT NULL, market text NOT NULL, allocation numeric NOT NULL,
    checkpoint text NOT NULL, PRIMARY KEY (deployment, live))`);
  await db.query(`CREATE TABLE IF NOT EXISTS dca_worker_decisions (
    deployment text NOT NULL, live boolean NOT NULL, seq bigserial NOT NULL, checkpoint text NOT NULL,
    PRIMARY KEY (deployment, live, seq))`);
  // The settlement key is unique (B1); a position id is settled at most once per deployment.
  await db.query(`CREATE TABLE IF NOT EXISTS dca_settlements (
    deployment text NOT NULL, live boolean NOT NULL, settlement_key text NOT NULL, ord bigserial NOT NULL,
    body text NOT NULL, PRIMARY KEY (deployment, live, settlement_key))`);
  await db.query(`CREATE TABLE IF NOT EXISTS dca_settled_positions (
    deployment text NOT NULL, live boolean NOT NULL, position_id text NOT NULL, settlement_key text NOT NULL,
    PRIMARY KEY (deployment, live, position_id))`);
  const listSettlements = async (): Promise<DcaSettlement[]> => {
    const q = await db.query<{ body: string }>('SELECT body FROM dca_settlements WHERE deployment=$1 AND live=$2 ORDER BY ord', [key, live]);
    return q.rows.map((r) => decodeSettlement(r.body));
  };
  const writeLedger = (s: DcaSession) => db.query(`INSERT INTO dca_worker_ledgers(deployment, live, market, allocation, checkpoint) VALUES($1,$2,$3,$4,$5)
    ON CONFLICT (deployment, live) DO UPDATE SET market=excluded.market, allocation=excluded.allocation, checkpoint=excluded.checkpoint`,
    [key, live, s.market, String(dcaWatchComplete(s.frame, ttlSlots) ? 0n : s.amountMicro), encodeDcaSession(s)]);
  const load = async (preview = false): Promise<DcaSession | null> => {
    const q = await db.query<{ checkpoint: string }>('SELECT checkpoint FROM dca_worker_ledgers WHERE deployment=$1 AND live=$2', [key, preview ? false : live]);
    return q.rows[0] ? decodeDcaSession(q.rows[0].checkpoint) : null;
  };
  return {
    load,
    async save(s, newDecision = false) {
      await db.query('BEGIN');
      try {
        await writeLedger(s);
        if (newDecision) await db.query('INSERT INTO dca_worker_decisions(deployment, live, checkpoint) VALUES($1,$2,$3)', [key, live, encodeDcaSession(s)]);
        await db.query('COMMIT');
      } catch (e) {
        await db.query('ROLLBACK').catch(() => undefined);
        throw e;
      }
    },
    async commitSettlement(settlement, session) {
      await db.query('BEGIN');
      try {
        await db.query('SELECT 1 FROM dca_worker_ledgers WHERE deployment=$1 AND live=$2 FOR UPDATE', [key, live]);
        const r = applySettlement(await listSettlements(), settlement, session.amountMicro, session.deploymentId);
        if (r !== 'replayed') {
          const sk = settlementKey(settlement);
          await db.query('INSERT INTO dca_settlements(deployment, live, settlement_key, body) VALUES($1,$2,$3,$4)', [key, live, sk, encodeSettlement(settlement)]);
          if (settlement.kind === 'take_profit') {
            for (const id of settlement.positionIds) {
              await db.query('INSERT INTO dca_settled_positions(deployment, live, position_id, settlement_key) VALUES($1,$2,$3,$4)', [key, live, id, sk]);
            }
          }
        }
        await writeLedger(session);
        await db.query('COMMIT');
        return r === 'replayed' ? 'replayed' : 'committed';
      } catch (e) {
        await db.query('ROLLBACK').catch(() => undefined);
        if (e instanceof Error && 'code' in e && e.code === '23505') throw new DcaSettlementConflict('settlement key or position id already committed');
        throw e;
      }
    },
    async settlements() { return listSettlements(); },
    async committedK() {
      const s = await load();
      return kOf(await listSettlements(), s?.amountMicro ?? 0n);
    },
    async otherAllocations(market) {
      const q = await db.query<{ used: string }>(`SELECT coalesce(sum(allocation),0)::text AS used FROM dca_worker_ledgers
        WHERE live AND market=$1 AND deployment<>$2`, [market, key]);
      return BigInt(q.rows[0]!.used);
    },
  };
}
