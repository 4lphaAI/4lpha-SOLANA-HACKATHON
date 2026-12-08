// The owner's Phoenix session (docs/specs/phoenix-owner-session.md). The only module that holds Phoenix tokens.
// It never writes agent rows: the worker reads status() each tick and ready() before a swap sequence.
// Logs carry error classes, HTTP statuses and public addresses only; never a token, a key, a signature or a nonce id.
import { assertIsSignatureBytes, getBase58Encoder, getPublicKeyFromAddress, isAddress, verifySignature } from '@solana/kit';
import { classify, type LostReason, type PhoenixAuthApi, PhoenixCallError, type SessionSnapshot } from './auth-api.ts';
import { open, seal, type Sealed, type SessionKeys } from './crypto.ts';
import { checkLoginMessage, LoginMessageError } from './message.ts';
import { CorruptSessionRow, type OwnerSessionStore, SessionCommitError, SessionLockTimeout, type SessionRow, SessionWriteError } from './store.ts';

export type PhoenixSessionStatus = 'active' | 'lost' | 'none' | 'unavailable';

/** What the Neutral Carry live worker and the swap source need (spec sections 4.4 and 5). */
export interface OwnerSessionGate {
  /** Reads and decrypts the row; no Phoenix call. */
  status(owner: string): Promise<PhoenixSessionStatus>;
  /** Forces a refresh under the lock, then answers. Rotates the refresh token: call it before a swap sequence only. */
  ready(owner: string): Promise<PhoenixSessionStatus>;
  /** Logout and delete, when an agent reaches `stopped` by any path. */
  endPhoenixSession(owner: string): Promise<void>;
}

export type OwnerSessionErrorCode = 'unauthorized' | 'expired' | 'venue_unavailable' | 'phoenix_session_missing';
export class OwnerSessionError extends Error {
  override readonly name = 'OwnerSessionError';
  readonly code: OwnerSessionErrorCode;
  constructor(code: OwnerSessionErrorCode) {
    super(code);
    this.code = code;
  }
}

/** The access token is refreshed on use when it has less than this left. */
export const ACCESS_MIN_LEFT_MS = 2 * 60_000;
/** The daily worker refreshes sessions whose refresh token expires within this. */
export const REFRESH_AHEAD_MS = 3 * 86_400_000;
/** The sweep ends sessions without a live swapping agent after this. */
export const SWEEP_AFTER_MS = 60 * 60_000;
/** Unknown 4xx refresh failures: lost after this many in a row, over at least this long. */
export const UNKNOWN_4XX_LIMIT = 3;
export const UNKNOWN_4XX_SPAN_MS = 10 * 60_000;
/** An access token with less than this left is not used for a logout. */
const LOGOUT_MIN_LEFT_MS = 30_000;

export type SessionLog = (level: 'info' | 'warn' | 'error', event: string, fields?: Record<string, string | number | boolean>) => void;

export interface OwnerSessionDeps {
  readonly store: OwnerSessionStore;
  readonly auth: PhoenixAuthApi;
  readonly keys: SessionKeys;
  readonly now: () => number;
  readonly log: SessionLog;
}

export interface OwnerSessionService extends OwnerSessionGate {
  startNonce(owner: string, sessionTokenHash: string): Promise<{ readonly message: string; readonly expiresAt: string }>;
  verify(owner: string, sessionTokenHash: string, signatureBase58: string): Promise<'active'>;
  /** For GET /v1/phoenix-session: never token material. */
  describe(owner: string): Promise<{ readonly status: PhoenixSessionStatus; readonly refreshExpiresAt?: string }>;
  /** True when the strategy needs no session (Grid) or the owner has an active one; reads under the shared lock. */
  hasRequiredSession(owner: string, strategy: string): Promise<boolean>;
  /** Runs `fn` with a valid access token, after the refresh transaction committed. Never hands out the refresh token. */
  withAccessToken<T>(owner: string, fn: (accessToken: string) => Promise<T>): Promise<T>;
  /** Daily worker: refreshes due sessions of owners with a live swapping agent. Returns how many it refreshed. */
  refreshDue(): Promise<number>;
  /** Ends sessions without a live swapping agent after an hour. Returns how many it ended. */
  sweep(): Promise<number>;
  forgetNonces(sessionTokenHash: string): Promise<void>;
}

export class OwnerSessionNotActive extends Error {
  override readonly name = 'OwnerSessionNotActive';
  readonly status: PhoenixSessionStatus;
  constructor(status: PhoenixSessionStatus) {
    super(`phoenix session ${status}`);
    this.status = status;
  }
}

interface RefreshOutcome {
  readonly status: PhoenixSessionStatus;
  readonly accessToken?: string;
}

const NEEDS_SESSION = new Set(['neutral-carry', 'regime']);

export function createOwnerSessionService(deps: OwnerSessionDeps): OwnerSessionService {
  const { store, auth, keys, now, log } = deps;

  const decode = (row: SessionRow): SessionSnapshot => {
    const parsed: unknown = JSON.parse(open(keys, row.owner, row.sessionId, row.sealed));
    const s = parsed as Partial<SessionSnapshot>;
    if (typeof s.accessToken !== 'string' || typeof s.refreshToken !== 'string' || typeof s.sessionId !== 'string' ||
        typeof s.expiresAt !== 'number' || typeof s.refreshExpiresAt !== 'number' || s.sessionId !== row.sessionId) {
      throw new Error('corrupt session payload');
    }
    return s as SessionSnapshot;
  };

  const tryDecode = (row: SessionRow): SessionSnapshot | null => {
    try {
      return decode(row);
    } catch (err) {
      log('error', 'phoenix_session_unreadable', { owner: row.owner, error: err instanceof Error ? err.name : 'unknown' });
      return null;
    }
  };

  const activeRow = (owner: string, snap: SessionSnapshot, createdAt: number, at: number): SessionRow => ({
    owner,
    sessionId: snap.sessionId,
    status: 'active',
    lostReason: null,
    sealed: seal(keys, owner, snap.sessionId, JSON.stringify(snap)),
    accessExpiresAt: snap.expiresAt,
    refreshExpiresAt: snap.refreshExpiresAt,
    failureCount: 0,
    firstFailureAt: null,
    createdAt,
    updatedAt: at,
  });

  const lostRow = (row: SessionRow, reason: LostReason, at: number): SessionRow => ({ ...row, status: 'lost', lostReason: reason, updatedAt: at });

  const sameSealed = (a: Sealed, b: Sealed) => a.keyId === b.keyId && a.iv.equals(b.iv) && a.tag.equals(b.tag);

  async function logoutBestEffort(snap: SessionSnapshot, owner: string): Promise<void> {
    try {
      let access = snap.accessToken;
      if (snap.expiresAt - now() < LOGOUT_MIN_LEFT_MS) {
        if (snap.refreshExpiresAt <= now()) return;
        access = (await auth.refresh(snap.refreshToken)).accessToken;
      }
      await auth.logout(access);
    } catch (err) {
      log('warn', 'phoenix_logout_failed', { owner, cls: err instanceof PhoenixCallError ? err.cls : 'unknown' });
    }
  }

  /** A refresh failure inside the lock (section 4.7). */
  async function onRefreshError(put: (r: SessionRow) => Promise<boolean>, row: SessionRow, err: PhoenixCallError): Promise<RefreshOutcome> {
    const at = now();
    if (err.alert) log('error', 'phoenix_refresh_alert', { owner: row.owner, cls: err.cls, status: err.status ?? 0 });
    if (err.cls === 'terminal' && err.lostReason) {
      await put(lostRow(row, err.lostReason, at));
      log('warn', 'phoenix_session_lost', { owner: row.owner, reason: err.lostReason });
      return { status: 'lost' };
    }
    if (err.cls === 'unknown_4xx') {
      const first = row.firstFailureAt ?? at;
      const count = row.failureCount + 1;
      if (count >= UNKNOWN_4XX_LIMIT && at - first >= UNKNOWN_4XX_SPAN_MS) {
        await put(lostRow({ ...row, failureCount: count, firstFailureAt: first }, 'unknown_4xx', at));
        log('error', 'phoenix_session_lost', { owner: row.owner, reason: 'unknown_4xx' });
        return { status: 'lost' };
      }
      await put({ ...row, failureCount: count, firstFailureAt: first, updatedAt: at });
      return { status: 'unavailable' };
    }
    return { status: 'unavailable' };
  }

  /**
   * The write of a rotated pair did not land (or COMMIT is unknown). Phoenix has already rotated: the pair in memory
   * is the only valid one. First a guarded write in a new transaction; then a refresh with the old token, which the
   * docs say returns the same new pair within a short window.
   */
  async function recoverAfterRotation(owner: string, prev: SessionRow, next: SessionSnapshot, written: Sealed): Promise<RefreshOutcome> {
    log('warn', 'phoenix_session_write_retry', { owner });
    try {
      return await store.withRowLock(owner, 'update', async (tx) => {
        const row = await tx.get();
        if (row && sameSealed(row.sealed, written)) return { status: 'active', accessToken: next.accessToken };
        if (row && row.updatedAt === prev.updatedAt && row.sealed.iv.equals(prev.sealed.iv)) {
          const ok = await tx.put(activeRow(owner, next, prev.createdAt, now()), { updatedAt: prev.updatedAt, iv: prev.sealed.iv });
          if (ok) return { status: 'active', accessToken: next.accessToken };
        }
        // Another process wrote in between, or the row is gone: take what is there.
        if (!row) return { status: 'none' };
        if (row.status === 'lost') return { status: 'lost' };
        const theirs = tryDecode(row);
        return theirs ? { status: 'active', accessToken: theirs.accessToken } : { status: 'unavailable' };
      });
    } catch (err) {
      if (!(err instanceof SessionWriteError || err instanceof SessionCommitError || err instanceof SessionLockTimeout)) throw err;
    }
    // Last try, in a new transaction: first write the rotated pair still in memory (guarded by the old row; ruled
    // 2026-12-04, audit L1); only if that write fails while the connection still works, resend the old refresh
    // token inside Phoenix's reuse window.
    const old = tryDecode(prev);
    if (!old) return { status: 'unavailable' };
    try {
      return await store.withRowLock(owner, 'update', async (tx) => {
        const row = await tx.get();
        if (!row || row.updatedAt !== prev.updatedAt || !row.sealed.iv.equals(prev.sealed.iv)) {
          if (!row) return { status: 'none' };
          const theirs = row.status === 'active' ? tryDecode(row) : null;
          return theirs ? { status: 'active', accessToken: theirs.accessToken } : { status: row.status === 'lost' ? 'lost' : 'unavailable' };
        }
        try {
          if (await tx.put(activeRow(owner, next, prev.createdAt, now()), { updatedAt: prev.updatedAt, iv: prev.sealed.iv })) {
            return { status: 'active', accessToken: next.accessToken };
          }
        } catch (e) {
          if (!(e instanceof SessionWriteError) || e.connectionLost) throw e;
        }
        let again: SessionSnapshot;
        try {
          again = await auth.refresh(old.refreshToken);
        } catch (e) {
          return onRefreshError((r) => tx.put(r), row, classify(e, 'refresh'));
        }
        await tx.put(activeRow(owner, again, prev.createdAt, now()));
        return { status: 'active', accessToken: again.accessToken };
      });
    } catch (err) {
      log('error', 'phoenix_session_write_failed', { owner, error: err instanceof Error ? err.name : 'unknown' });
      return { status: 'unavailable' };
    }
  }

  async function refreshUnderLock(owner: string, force: boolean): Promise<RefreshOutcome> {
    let rotated: { prev: SessionRow; next: SessionSnapshot; written: Sealed } | null = null;
    try {
      return await store.withRowLock(owner, 'update', async (tx): Promise<RefreshOutcome> => {
        const row = await tx.get();
        if (!row) return { status: 'none' };
        if (row.status === 'lost') return { status: 'lost' };
        const snap = tryDecode(row);
        if (!snap) return { status: 'unavailable' };
        const at = now();
        if (row.refreshExpiresAt <= at) {
          await tx.put(lostRow(row, 'refresh_expired', at));
          log('warn', 'phoenix_session_lost', { owner, reason: 'refresh_expired' });
          return { status: 'lost' };
        }
        if (!force && snap.expiresAt - at > ACCESS_MIN_LEFT_MS) return { status: 'active', accessToken: snap.accessToken };
        let next: SessionSnapshot;
        try {
          next = await auth.refresh(snap.refreshToken);
        } catch (err) {
          return onRefreshError((r) => tx.put(r), row, classify(err, 'refresh'));
        }
        const fresh = activeRow(owner, next, row.createdAt, now());
        rotated = { prev: row, next, written: fresh.sealed };
        await tx.put(fresh);
        return { status: 'active', accessToken: next.accessToken };
      });
    } catch (err) {
      const r = rotated as { prev: SessionRow; next: SessionSnapshot; written: Sealed } | null;
      if ((err instanceof SessionWriteError || err instanceof SessionCommitError) && r) {
        return recoverAfterRotation(owner, r.prev, r.next, r.written).catch((e: unknown): RefreshOutcome => {
          log('error', 'phoenix_session_write_failed', { owner, error: e instanceof Error ? e.name : 'unknown' });
          return { status: 'unavailable' };
        });
      }
      if (err instanceof SessionLockTimeout || err instanceof SessionWriteError || err instanceof SessionCommitError) {
        log('warn', 'phoenix_session_busy', { owner, error: err.name });
        return { status: 'unavailable' };
      }
      // The seam answers, it does not throw: a database that is down or a corrupt row holds the agent, it does not
      // kill the worker's loop.
      log('error', 'phoenix_session_error', { owner, error: err instanceof Error ? err.name : 'unknown' });
      return { status: 'unavailable' };
    }
  }

  async function readRow(owner: string): Promise<SessionRow | null | 'error'> {
    try {
      return await store.read(owner);
    } catch (err) {
      log('error', 'phoenix_session_error', { owner, error: err instanceof Error ? err.name : 'unknown' });
      return 'error';
    }
  }

  const service: OwnerSessionService = {
    async status(owner) {
      const row = await readRow(owner);
      if (row === 'error') return 'unavailable';
      if (!row) return 'none';
      if (row.status === 'lost') return 'lost';
      if (!tryDecode(row)) return 'unavailable';
      if (row.refreshExpiresAt <= now()) return 'lost';
      return 'active';
    },

    async ready(owner) {
      return (await refreshUnderLock(owner, true)).status;
    },

    async withAccessToken(owner, fn) {
      const r = await refreshUnderLock(owner, false);
      if (r.status !== 'active' || !r.accessToken) throw new OwnerSessionNotActive(r.status);
      return fn(r.accessToken); // after the commit: withRowLock has returned
    },

    async hasRequiredSession(owner, strategy) {
      if (!NEEDS_SESSION.has(strategy)) return true;
      return store.withRowLock(owner, 'share', async (tx) => {
        const row = await tx.get();
        return row !== null && row.status === 'active' && row.refreshExpiresAt > now() && tryDecode(row) !== null;
      });
    },

    async endPhoenixSession(owner) {
      // The seam answers, it does not throw: the hourly sweep ends the session later if this fails now.
      try {
        await endSession(owner, false);
      } catch (err) {
        log('error', 'phoenix_session_end_failed', { owner, error: err instanceof Error ? err.name : 'unknown' });
      }
    },

    async startNonce(owner, sessionTokenHash) {
      let nonce;
      try {
        nonce = await auth.nonce(owner);
      } catch (err) {
        log('warn', 'phoenix_nonce_failed', { owner, cls: err instanceof PhoenixCallError ? err.cls : 'unknown' });
        throw new OwnerSessionError('venue_unavailable');
      }
      let expiresAtMs: number;
      try {
        expiresAtMs = checkLoginMessage(nonce, owner, now()).expiresAtMs;
      } catch (err) {
        log('error', 'phoenix_login_message_refused', { owner, reason: err instanceof LoginMessageError ? err.reason : 'unknown' });
        throw new OwnerSessionError('venue_unavailable');
      }
      await store.putNonce({ sessionTokenHash, owner, nonceId: nonce.nonceId, message: nonce.message, expiresAt: expiresAtMs }, now());
      // The message bytes stay exactly as Phoenix sent them (the owner signs them); the separate field uses the same
      // ISO format as /v1/auth/nonce, which every browser parses.
      return { message: nonce.message, expiresAt: new Date(expiresAtMs).toISOString() };
    },

    async verify(owner, sessionTokenHash, signatureBase58) {
      if (!isAddress(owner)) throw new OwnerSessionError('unauthorized');
      let signature: Uint8Array;
      try {
        signature = Uint8Array.from(getBase58Encoder().encode(signatureBase58));
        assertIsSignatureBytes(signature);
      } catch {
        throw new OwnerSessionError('unauthorized');
      }
      const pending = await store.takeNonce(sessionTokenHash); // consumed before any Phoenix call
      if (!pending || pending.owner !== owner) throw new OwnerSessionError('unauthorized');
      if (pending.expiresAt <= now()) throw new OwnerSessionError('expired');
      const key = await getPublicKeyFromAddress(owner);
      if (!await verifySignature(key, signature, Buffer.from(pending.message, 'utf8'))) throw new OwnerSessionError('unauthorized');
      let snap: SessionSnapshot;
      try {
        snap = await auth.login(owner, signatureBase58, pending.nonceId);
      } catch (err) {
        const cls = err instanceof PhoenixCallError ? err.cls : 'unknown';
        log('warn', 'phoenix_login_failed', { owner, cls });
        throw new OwnerSessionError(cls === 'unknown_4xx' ? 'unauthorized' : 'venue_unavailable');
      }
      let replaced: SessionSnapshot | null = null;
      try {
        await store.withRowLock(owner, 'update', async (tx) => {
          let prev: SessionRow | null = null;
          try {
            prev = await tx.get();
          } catch (e) {
            if (!(e instanceof CorruptSessionRow)) throw e; // an unreadable row is replaced below
          }
          replaced = prev ? tryDecode(prev) : null;
          const at = now();
          await tx.put(activeRow(owner, snap, at, at)); // a replace resets created_at
        });
      } catch (err) {
        // An unknown COMMIT may have landed: re-read first, and keep the new session if the row carries it.
        const landed = err instanceof SessionCommitError ? await readRow(owner) : null;
        if (landed === 'error') {
          // Cannot tell whether it landed: do not log the new session out (it may be the stored one).
          log('error', 'phoenix_session_store_unknown', { owner });
          throw new OwnerSessionError('venue_unavailable');
        }
        if (!(landed && landed.sessionId === snap.sessionId && landed.status === 'active')) {
          log('error', 'phoenix_session_store_failed', { owner, error: err instanceof Error ? err.name : 'unknown' });
          await logoutBestEffort(snap, owner);
          throw new OwnerSessionError('venue_unavailable');
        }
      }
      const old = replaced as SessionSnapshot | null;
      if (old && old.sessionId !== snap.sessionId) await logoutBestEffort(old, owner);
      log('info', 'phoenix_session_active', { owner });
      return 'active';
    },

    async describe(owner) {
      const row = await readRow(owner);
      if (row === 'error') return { status: 'unavailable' };
      if (!row) return { status: 'none' };
      if (row.status === 'lost' || row.refreshExpiresAt <= now()) return { status: 'lost' };
      if (!tryDecode(row)) return { status: 'unavailable' };
      return { status: 'active', refreshExpiresAt: new Date(row.refreshExpiresAt).toISOString() };
    },

    async refreshDue() {
      const owners = await store.ownersDueForRefresh(now() + REFRESH_AHEAD_MS);
      let n = 0;
      for (const owner of owners) {
        try {
          if ((await refreshUnderLock(owner, true)).status === 'active') n++;
        } catch (err) {
          log('error', 'phoenix_refresh_due_failed', { owner, error: err instanceof Error ? err.name : 'unknown' });
        }
      }
      return n;
    },

    async sweep() {
      const owners = await store.ownersToSweep(now() - SWEEP_AFTER_MS);
      let n = 0;
      for (const owner of owners) {
        try {
          if (await endSession(owner, true)) n++;
        } catch (err) {
          log('error', 'phoenix_sweep_failed', { owner, error: err instanceof Error ? err.name : 'unknown' });
        }
      }
      return n;
    },

    async forgetNonces(sessionTokenHash) {
      await store.deleteNonces(sessionTokenHash);
    },
  };

  /**
   * Under the owner's lock: re-check, logout, delete by session id. True when a row was deleted.
   * Both paths keep the session while the owner has a live swapping agent: a new deploy (its `preparing` row
   * counts) may already depend on a session signed after the old agent stopped. Callers end the session after
   * writing `stopped`, so the agent that stopped never counts.
   */
  async function endSession(owner: string, sweeping: boolean): Promise<boolean> {
    return store.withRowLock(owner, 'update', async (tx) => {
      let row: SessionRow | null;
      try {
        row = await tx.get();
      } catch (err) {
        // An unreadable row (for example after a version change) is deleted, so the owner can sign in again.
        if (err instanceof CorruptSessionRow && err.sessionId !== null && !await tx.hasLiveSwappingAgent()) {
          log('error', 'phoenix_session_corrupt_deleted', { owner });
          return tx.delete(err.sessionId);
        }
        throw err;
      }
      if (!row) return false;
      if (sweeping && row.createdAt >= now() - SWEEP_AFTER_MS) return false;
      if (await tx.hasLiveSwappingAgent()) return false;
      const snap = tryDecode(row);
      if (snap) await logoutBestEffort(snap, owner);
      const deleted = await tx.delete(row.sessionId);
      if (deleted) log('info', 'phoenix_session_ended', { owner, sweep: sweeping });
      return deleted;
    });
  }

  return service;
}
