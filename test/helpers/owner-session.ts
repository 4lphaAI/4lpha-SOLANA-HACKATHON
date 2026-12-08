// Test doubles for the owner's Phoenix session. The in-memory store lives here, never in src/, so production cannot
// wire it (with the memory store the feature is off). It serializes each owner's transactions like the advisory
// lock, stages writes until "commit", and lets a test inject write and commit failures.
import { randomBytes } from 'node:crypto';
import { generateKeyPair, getAddressFromPublicKey, getBase58Decoder, signBytes } from '@solana/kit';
import { type PhoenixAuthApi, PhoenixCallError, type SessionSnapshot } from '../../src/venue/phoenix/owner-session/auth-api.ts';
import { parseSessionKey, type SessionKeys } from '../../src/venue/phoenix/owner-session/crypto.ts';
import type { PhoenixLoginNonce } from '../../src/venue/phoenix/owner-session/message.ts';
import {
  CorruptSessionRow,
  type OwnerSessionStore,
  type PendingNonce,
  SessionCommitError,
  type SessionRow,
  SessionWriteError,
} from '../../src/venue/phoenix/owner-session/store.ts';

export function testKeys(): SessionKeys {
  return { current: parseSessionKey(randomBytes(32).toString('base64')), previous: null };
}

export interface MemorySessionStore extends OwnerSessionStore {
  readonly rows: Map<string, SessionRow>;
  readonly nonces: Map<string, PendingNonce>;
  readonly liveAgents: Set<string>;
  /** Each entry fails one `put`: `write` throws SessionWriteError (the transaction is gone). */
  readonly failPuts: Array<'write'>;
  /** Each entry fails one commit: `lost` discards the writes, `landed` applies them, both throw SessionCommitError. */
  readonly failCommits: Array<'lost' | 'landed'>;
  /** Called inside every transaction after the lock is taken (to interleave another actor). */
  onLocked: ((owner: string) => Promise<void>) | null;
  /** Owners whose row reads as corrupt (CorruptSessionRow) inside a transaction, like a row the adapter cannot parse. */
  readonly corrupt: Set<string>;
  transactions: number;
}

export function memorySessionStore(): MemorySessionStore {
  const rows = new Map<string, SessionRow>();
  const nonces = new Map<string, PendingNonce>();
  const liveAgents = new Set<string>();
  const tails = new Map<string, Promise<void>>();

  async function acquire(owner: string): Promise<() => void> {
    const prev = tails.get(owner) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => { release = r; });
    tails.set(owner, prev.then(() => mine));
    await prev;
    return release;
  }

  const store: MemorySessionStore = {
    rows,
    nonces,
    liveAgents,
    failPuts: [],
    failCommits: [],
    onLocked: null,
    corrupt: new Set<string>(),
    transactions: 0,
    async withRowLock(owner, _mode, fn) {
      const release = await acquire(owner);
      store.transactions++;
      try {
        if (store.onLocked) await store.onLocked(owner);
        let staged: SessionRow | null = rows.get(owner) ?? null;
        let dirty = false;
        const result = await fn({
          async get() {
            if (staged && store.corrupt.has(owner)) throw new CorruptSessionRow(staged.sessionId);
            return staged;
          },
          async put(row, expect) {
            if (store.failPuts.length) {
              store.failPuts.shift();
              throw new SessionWriteError('injected');
            }
            if (expect && (!staged || staged.updatedAt !== expect.updatedAt || !staged.sealed.iv.equals(expect.iv))) return false;
            staged = row;
            dirty = true;
            return true;
          },
          async delete(sessionId) {
            if (!staged || staged.sessionId !== sessionId) return false;
            staged = null;
            dirty = true;
            return true;
          },
          async hasLiveSwappingAgent() {
            return liveAgents.has(owner);
          },
        });
        const apply = () => {
          if (!dirty) return;
          if (staged) rows.set(owner, staged);
          else rows.delete(owner);
        };
        const commit = store.failCommits.shift();
        if (commit === 'landed') {
          apply();
          throw new SessionCommitError('injected');
        }
        if (commit === 'lost') throw new SessionCommitError('injected');
        apply();
        return result;
      } finally {
        release();
      }
    },
    async read(owner) {
      return rows.get(owner) ?? null;
    },
    async putNonce(n, nowMs) {
      for (const [k, v] of nonces) if (v.expiresAt <= nowMs) nonces.delete(k);
      nonces.set(n.sessionTokenHash, n);
    },
    async takeNonce(hash) {
      const n = nonces.get(hash) ?? null;
      nonces.delete(hash);
      return n;
    },
    async deleteNonces(hash) {
      nonces.delete(hash);
    },
    async ownersDueForRefresh(beforeMs) {
      return [...rows.values()].filter((r) => r.status === 'active' && r.refreshExpiresAt < beforeMs && liveAgents.has(r.owner)).map((r) => r.owner);
    },
    async ownersToSweep(createdBeforeMs) {
      return [...rows.values()].filter((r) => r.createdAt < createdBeforeMs && !liveAgents.has(r.owner)).map((r) => r.owner);
    },
    async close() {},
  };
  return store;
}

export interface FakeAuth extends PhoenixAuthApi {
  readonly calls: { nonce: number; login: number; refresh: string[]; logout: string[] };
  /** Each entry is thrown by one refresh call, in order. */
  readonly refreshErrors: unknown[];
  /** Each entry is thrown by one logout call. */
  readonly logoutErrors: unknown[];
  /** Overrides the next nonce answer. */
  nextNonce: PhoenixLoginNonce | null;
  loginError: unknown;
  /** Resending the previous refresh token returns the same new pair (Phoenix's reuse window). */
  reuseWindow: boolean;
  /** Await this before a refresh resolves (to interleave). */
  refreshGate: Promise<void> | null;
}

export function fakeAuth(now: () => number): FakeAuth {
  let seq = 0;
  // sid -> the current and previous refresh tokens, and the last pair issued
  const live = new Map<string, { current: string; previous: string | null; last: SessionSnapshot }>();
  const issue = (sessionId: string): SessionSnapshot => {
    seq++;
    return {
      sessionId,
      accessToken: `access-${sessionId}-${seq}`,
      refreshToken: `refresh-${sessionId}-${seq}`,
      popKey: 'cG9w',
      accessJti: `jti-${seq}`,
      expiresAt: now() + 15 * 60_000,
      refreshExpiresAt: now() + 7 * 86_400_000,
      counter: '0',
    };
  };
  const auth: FakeAuth = {
    calls: { nonce: 0, login: 0, refresh: [], logout: [] },
    refreshErrors: [],
    logoutErrors: [],
    nextNonce: null,
    loginError: null,
    reuseWindow: true,
    refreshGate: null,
    async nonce(owner) {
      auth.calls.nonce++;
      if (auth.nextNonce) {
        const n = auth.nextNonce;
        auth.nextNonce = null;
        return n;
      }
      const nonceId = `nonce-${randomBytes(8).toString('hex')}`;
      const expiresAt = new Date(now() + 300_000).toISOString().replace('Z', '000000+00:00');
      return { nonceId, expiresAt, message: `phoenix-wallet-login-v1\nwallet:${owner}\nnonce:${nonceId}\nexpires_at:${expiresAt}` };
    },
    async login() {
      auth.calls.login++;
      if (auth.loginError) throw auth.loginError;
      const sid = `sid-${seq + 1}`;
      const snap = issue(sid);
      live.set(sid, { current: snap.refreshToken, previous: null, last: snap });
      return snap;
    },
    async refresh(token) {
      auth.calls.refresh.push(token);
      if (auth.refreshGate) await auth.refreshGate;
      if (auth.refreshErrors.length) throw auth.refreshErrors.shift();
      for (const [sid, state] of live) {
        if (state.current === token) {
          const snap = issue(sid);
          live.set(sid, { current: snap.refreshToken, previous: token, last: snap });
          return snap;
        }
        if (state.previous === token && auth.reuseWindow) return state.last;
      }
      throw new PhoenixCallError('terminal', { lostReason: 'invalid_refresh_token', status: 401 });
    },
    async logout(access) {
      auth.calls.logout.push(access);
      if (auth.logoutErrors.length) throw auth.logoutErrors.shift();
    },
  };
  return auth;
}

export async function ownerWallet() {
  const keys = await generateKeyPair();
  const address = await getAddressFromPublicKey(keys.publicKey);
  const sign = async (message: string, key = keys.privateKey) => getBase58Decoder().decode(await signBytes(key, Buffer.from(message, 'utf8')));
  return { address, sign, privateKey: keys.privateKey };
}

/** Collects log lines; `text()` is everything logged, for "no secret in logs" checks. */
export function captureLog() {
  const lines: Array<{ level: string; event: string; fields: Record<string, string | number | boolean> | undefined }> = [];
  return {
    lines,
    log: (level: 'info' | 'warn' | 'error', event: string, fields?: Record<string, string | number | boolean>) => { lines.push({ level, event, fields }); },
    text: () => JSON.stringify(lines),
  };
}
