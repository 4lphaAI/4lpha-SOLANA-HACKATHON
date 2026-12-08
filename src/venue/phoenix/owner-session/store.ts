// The storage port of the owner session (docs/specs/phoenix-owner-session.md sections 4.1 and 4.6). Production uses
// the Postgres adapter (./postgres.ts); there is no memory adapter in src/ on purpose: with the memory store the
// feature is off. The in-memory fake for tests lives in test/helpers/.
import type { LostReason } from './auth-api.ts';
import type { Sealed } from './crypto.ts';

export interface SessionRow {
  readonly owner: string;
  readonly sessionId: string;
  readonly status: 'active' | 'lost';
  readonly lostReason: LostReason | null;
  readonly sealed: Sealed;
  readonly accessExpiresAt: number;
  readonly refreshExpiresAt: number;
  /** Consecutive unknown 4xx refresh failures (section 4.7). */
  readonly failureCount: number;
  readonly firstFailureAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface PendingNonce {
  readonly sessionTokenHash: string;
  readonly owner: string;
  readonly nonceId: string;
  readonly message: string;
  readonly expiresAt: number;
}

/** The write did not land and this transaction cannot take another try: retry in a new transaction. */
export class SessionWriteError extends Error {
  override readonly name = 'SessionWriteError';
  /** True when the connection itself is gone: nothing more can run in this transaction. */
  readonly connectionLost: boolean;
  constructor(message: string, connectionLost = false) {
    super(message);
    this.connectionLost = connectionLost;
  }
}

/** COMMIT failed or its outcome is unknown: re-read the row before anything else. */
export class SessionCommitError extends Error {
  override readonly name = 'SessionCommitError';
}

/** A lock wait ran out, or no database connection could be had (timeout or refused): transient. */
export class SessionLockTimeout extends Error {
  override readonly name = 'SessionLockTimeout';
}

/** The owner's row exists but cannot be parsed (for example after a version change). It may be replaced or deleted. */
export class CorruptSessionRow extends Error {
  override readonly name = 'CorruptSessionRow';
  /** The row's session id when that column was readable. */
  readonly sessionId: string | null;
  constructor(sessionId: string | null) {
    super('corrupt phoenix session row');
    this.sessionId = sessionId;
  }
}

/** Runs inside one transaction that holds the owner's lock. */
export interface SessionTx {
  get(): Promise<SessionRow | null>;
  /**
   * Without `expect`: insert or replace the owner's row. With `expect`: update only if the row still has that
   * `updatedAt` and IV, and return false otherwise. Throws SessionWriteError when it gives up.
   */
  put(row: SessionRow, expect?: { readonly updatedAt: number; readonly iv: Buffer }): Promise<boolean>;
  /** Deletes the owner's row only if it still carries this session id. */
  delete(sessionId: string): Promise<boolean>;
  /** A Neutral Carry or Regime Switch agent of this owner that is not stopped. */
  hasLiveSwappingAgent(): Promise<boolean>;
}

export interface OwnerSessionStore {
  /** `update` takes the owner's lock exclusively; `share` waits for an exclusive holder and blocks none of its kind. */
  withRowLock<T>(owner: string, mode: 'update' | 'share', fn: (tx: SessionTx) => Promise<T>): Promise<T>;
  /** An unlocked read, for `status()`. */
  read(owner: string): Promise<SessionRow | null>;
  /** One pending nonce per 4lpha session: a new one replaces the old; expired ones are dropped. */
  putNonce(nonce: PendingNonce, nowMs: number): Promise<void>;
  /** Atomic consume: a second call for the same session finds nothing. */
  takeNonce(sessionTokenHash: string): Promise<PendingNonce | null>;
  deleteNonces(sessionTokenHash: string): Promise<void>;
  /** Active sessions of owners with a live swapping agent whose refresh token expires before `beforeMs`. */
  ownersDueForRefresh(beforeMs: number): Promise<readonly string[]>;
  /** Sessions created before `createdBeforeMs` whose owner has no live swapping agent. */
  ownersToSweep(createdBeforeMs: number): Promise<readonly string[]>;
  close(): Promise<void>;
}

/** Strategies that swap collateral and therefore keep a session alive. Grid does not. */
export const SWAPPING_STRATEGIES = ['neutral-carry', 'regime'] as const;
