// The Futures DCA signer's own durable state (docs/specs/futures-dca.md v0.4.1 section 6). FULL-CHAIN ITEM.
//
// One document per deployment, versioned: every transition reads the document, changes it, and writes it back only
// if the version is still the one it read (compare-and-set). A whole transition (a predecessor move with the committed
// capital, the reservations of a placement, a stop latch) is therefore one atomic write, and replaying the same
// transition after a restart changes nothing (each operation below is idempotent). The engine's ledger is never this
// document: the signer keeps its own state (spec 6, "the signer reads for itself").
//
// Memory for tests; Postgres in production (exercised only when TEST_DATABASE_URL is set, as the execution store).
import pg from 'pg';

/** The exclusive predecessor state of a deployment (R58). */
export type DcaPredecessor =
  | { readonly s: 'untouched' }
  | {
      readonly s: 'pending';
      readonly roundNo: number;
      readonly attemptKey: string;
      readonly anchorTicks: bigint;
      readonly capitalMicro: bigint;
      readonly roundStartEquityMicro: bigint;
      readonly baseLots: bigint;
      /** The Phoenix instruction ordinal of the base IOC in the open's message (for the zero-fill join). */
      readonly baseOrdinal: number;
      readonly worstLossMicro: bigint;
      readonly equityFloorMicro: bigint;
      readonly signedAtMs: number;
    }
  | {
      readonly s: 'activated';
      readonly roundNo: number;
      readonly attemptKey: string;
      readonly openSignature: string;
      readonly openSlot: bigint;
      readonly anchorTicks: bigint;
      readonly capitalMicro: bigint;
      readonly roundStartEquityMicro: bigint;
      readonly worstLossMicro: bigint;
      readonly equityFloorMicro: bigint;
      readonly positionId: string;
      /** The bound position's chain sequence, stored only while it was the open position in the market. */
      readonly positionSequence: number | null;
      readonly activatedAtMs: number;
      /** Why retirement is blocked, when a check positively failed (landing identity, allocation). */
      readonly blocked: string | null;
    }
  | { readonly s: 'retired_unfilled'; readonly roundNo: number; readonly lastAttemptKey: string }
  | {
      readonly s: 'retired_take_profit';
      readonly roundNo: number;
      readonly retiredAtMs: number;
      readonly netMicro: bigint;
      /** The operator cleared the `round_net_loss` hold of a negative round (ruling 6). */
      readonly netLossCleared: boolean;
    }
  | { readonly s: 'retired_terminal'; readonly roundNo: number; readonly reason: string };

/** A signed add order (R65): live while `filledLots` is null, terminal once it is set. */
export interface DcaReservation {
  readonly clientOrderId: bigint;
  readonly roundNo: number;
  readonly slot: number;
  readonly attempt: number;
  readonly attemptKey: string;
  /** The Phoenix instruction ordinal of this order in its message (the signer's own placement join, B8). */
  readonly phoenixOrdinal: number;
  readonly side: 'buy' | 'sell';
  readonly priceTicks: bigint;
  readonly signedLots: bigint;
  /** The order sequence, once the signer's own correlation bound it (B8). */
  readonly orderSeq: bigint | null;
  /** Terminal evidence: the lots it filled over its life. */
  readonly filledLots: bigint | null;
  /**
   * The expiry slot the signer signed for this order (the inspector matched it byte for byte): the chain fingerprint
   * that binds the add when Phoenix's order history never lists it (F8b). Absent in reservations signed before
   * 2026-12-07; those are never bound from the chain.
   */
  readonly lastValidSlot?: bigint;
}

/** A conditional order the signer recorded as ours from its own chain read after our placement confirmed (R41). */
export interface DcaOwnedConditional {
  readonly index: number;
  readonly sequenceNumber: bigint;
  readonly positionSequence: number;
  readonly attemptKey: string;
}

/** Legs we signed and have not yet found on chain: the join that records ownership after confirmation. */
export interface DcaExpectedConditional {
  readonly attemptKey: string;
  readonly kind: 'bracket' | 'stop';
  readonly takeProfit: { readonly triggerTicks: bigint; readonly executionTicks: bigint } | null;
  readonly stopLoss: { readonly triggerTicks: bigint; readonly executionTicks: bigint };
}

/** An exit we signed: used for the floor rule's follow-up, the backup freeze and the landing identity (R61). */
export interface DcaSignedExit {
  readonly attemptKey: string;
  readonly reason: 'take_profit' | 'round_close' | 'dca_close';
  readonly positionSequence: number;
  readonly roundNo: number;
}

export interface DcaSignerDoc {
  readonly predecessor: DcaPredecessor;
  /** The signer's own committed accounted capital K (spec 3.7); null until the first open initializes it. */
  readonly kMicro: bigint | null;
  /** The last basis the signer verified at a reconciled boundary, with when it first verified it. */
  readonly lastBasis: { readonly sequence: number; readonly num: bigint; readonly den: bigint; readonly atMs: number } | null;
  /** Durable stop authorizations per position sequence (R55); retired when that position is flat. */
  readonly stopLatches: readonly { readonly sequence: number; readonly reason: string; readonly atMs: number }[];
  /** Durable backup freezes per position sequence (B3). */
  readonly freezes: readonly { readonly sequence: number; readonly atMs: number }[];
  readonly reservations: readonly DcaReservation[];
  readonly ownedConditionals: readonly DcaOwnedConditional[];
  readonly expectedConditionals: readonly DcaExpectedConditional[];
  readonly signedExits: readonly DcaSignedExit[];
  /** Owned residual positions found by the signer (opening trade is an owned add fill), with their chain sequence. */
  readonly residuals: readonly { readonly positionId: string; readonly roundNo: number; readonly sequence: number | null }[];
}

export const EMPTY_DCA_SIGNER_DOC: DcaSignerDoc = {
  predecessor: { s: 'untouched' }, kMicro: null, lastBasis: null, stopLatches: [], freezes: [], reservations: [],
  ownedConditionals: [], expectedConditionals: [], signedExits: [], residuals: [],
};

export class DcaSignerConflict extends Error {
  override readonly name = 'DcaSignerConflict';
}

export interface DcaSignerStore {
  readonly kind: 'memory' | 'postgres';
  /** The document and its version; version 0 and the empty document when the deployment is untouched. */
  load(deploymentId: string): Promise<{ readonly version: number; readonly doc: DcaSignerDoc }>;
  /** Writes `doc` only if the stored version is still `expectedVersion`; returns the new version. */
  save(deploymentId: string, expectedVersion: number, doc: DcaSignerDoc): Promise<number>;
}

/** JSON with bigints as `n:` decimal strings, so the document survives Postgres jsonb and restarts exactly. */
export function encodeDoc(doc: DcaSignerDoc): string {
  return JSON.stringify(doc, (_k, v: unknown) => (typeof v === 'bigint' ? 'n:' + v.toString() : v));
}

export function decodeDoc(json: string): DcaSignerDoc {
  return JSON.parse(json, (_k, v: unknown) => (typeof v === 'string' && /^n:-?\d+$/.test(v) ? BigInt(v.slice(2)) : v)) as DcaSignerDoc;
}

/**
 * Apply `change` atomically: load, change, save with compare-and-set, retrying a lost race a few times with a fresh
 * read. `change` must be a pure function of the document (it may run more than once); it returns the next document,
 * or null for "nothing to write".
 */
export async function mutateDoc(store: DcaSignerStore, deploymentId: string,
  change: (doc: DcaSignerDoc) => DcaSignerDoc | null, attempts = 5): Promise<DcaSignerDoc> {
  for (let i = 0; i < attempts; i++) {
    const { version, doc } = await store.load(deploymentId);
    const next = change(doc);
    if (next === null) return doc;
    try {
      await store.save(deploymentId, version, next);
      return next;
    } catch (err) {
      if (!(err instanceof DcaSignerConflict) || i === attempts - 1) throw err;
    }
  }
  throw new DcaSignerConflict('signer state kept changing');
}

export function createMemoryDcaSignerStore(): DcaSignerStore {
  const rows = new Map<string, { version: number; json: string }>();
  return {
    kind: 'memory',
    async load(id) {
      const r = rows.get(id);
      return r ? { version: r.version, doc: decodeDoc(r.json) } : { version: 0, doc: EMPTY_DCA_SIGNER_DOC };
    },
    async save(id, expected, doc) {
      const cur = rows.get(id)?.version ?? 0;
      if (cur !== expected) throw new DcaSignerConflict('signer state version changed');
      rows.set(id, { version: cur + 1, json: encodeDoc(doc) });
      return cur + 1;
    },
  };
}

export const DCA_SIGNER_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS dca_signer_state (
  deployment_id text PRIMARY KEY,
  version       integer NOT NULL CHECK (version > 0),
  doc           text NOT NULL,
  updated_at    timestamptz NOT NULL DEFAULT now()
);
`;

export async function createPostgresDcaSignerStore(pool: pg.Pool, migrate = true): Promise<DcaSignerStore> {
  if (migrate) await pool.query(DCA_SIGNER_SCHEMA_SQL);
  return {
    kind: 'postgres',
    async load(id) {
      const res = await pool.query<{ version: number; doc: string }>('SELECT version, doc FROM dca_signer_state WHERE deployment_id = $1', [id]);
      const r = res.rows[0];
      return r ? { version: r.version, doc: decodeDoc(r.doc) } : { version: 0, doc: EMPTY_DCA_SIGNER_DOC };
    },
    async save(id, expected, doc) {
      const json = encodeDoc(doc);
      if (expected === 0) {
        const res = await pool.query(
          'INSERT INTO dca_signer_state (deployment_id, version, doc) VALUES ($1, 1, $2) ON CONFLICT (deployment_id) DO NOTHING', [id, json]);
        if (res.rowCount !== 1) throw new DcaSignerConflict('signer state version changed');
        return 1;
      }
      const res = await pool.query(
        'UPDATE dca_signer_state SET version = version + 1, doc = $3, updated_at = now() WHERE deployment_id = $1 AND version = $2',
        [id, expected, json]);
      if (res.rowCount !== 1) throw new DcaSignerConflict('signer state version changed');
      return expected + 1;
    },
  };
}
