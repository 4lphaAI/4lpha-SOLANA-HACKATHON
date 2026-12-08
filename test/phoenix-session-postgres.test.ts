// The Postgres adapter of the owner session (docs/specs/phoenix-owner-session.md section 4.6).
// Offline: a scripted client asserts the exact statement sequence (lock, savepoint, rollback, commit, release).
// With TEST_DATABASE_URL (a disposable database): real locking across two store instances and real savepoint
// recovery. Without it those tests are skipped; they are written but have not run on this machine.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import pg from 'pg';
import {
  checkServerTimeouts,
  createPostgresSessionStore,
  type PgClientLike,
  type PgPoolLike,
  type PgResult,
  SessionStoreConfigError,
  sessionStoreOnPool,
} from '../src/venue/phoenix/owner-session/postgres.ts';
import { createOwnerSessionService } from '../src/venue/phoenix/owner-session/service.ts';
import { SessionCommitError, SessionLockTimeout, type SessionRow, SessionWriteError } from '../src/venue/phoenix/owner-session/store.ts';
import { createPostgresStore } from '../src/store/postgres.ts';
import { captureLog, fakeAuth, ownerWallet, testKeys } from './helpers/owner-session.ts';

type Responder = (text: string, values: readonly unknown[] | undefined) => PgResult | Error;

function scripted(respond: Responder) {
  const log: string[] = [];
  const full: string[] = [];
  const released: boolean[] = [];
  const short = (t: string) => t.trim().split(/\s+/).slice(0, 4).join(' ');
  const run = async (text: string, values?: readonly unknown[]) => {
    log.push(short(text));
    full.push(text);
    const r = respond(text, values);
    if (r instanceof Error) throw r;
    return r;
  };
  const client: PgClientLike = { query: run, release: (d) => { released.push(Boolean(d)); } };
  const pool: PgPoolLike = { connect: async () => client, query: run, end: async () => {} };
  return { pool, log, full, released };
}

const OK: PgResult = { rows: [], rowCount: 0 };
const ONE: PgResult = { rows: [], rowCount: 1 };
const OWNER = 'So11111111111111111111111111111111111111112';
const row = (): SessionRow => ({
  owner: OWNER, sessionId: 'sid-1', status: 'active', lostReason: null,
  sealed: { keyId: 'k', iv: Buffer.alloc(12, 1), ciphertext: Buffer.from('c'), tag: Buffer.alloc(16, 2) },
  accessExpiresAt: 1, refreshExpiresAt: 2, failureCount: 0, firstFailureAt: null, createdAt: 3, updatedAt: 4,
});
const pgError = (code: string) => Object.assign(new Error('pg'), { code });

describe('owner session Postgres adapter: statement sequence (offline)', () => {
  it('locks in one transaction, writes under a savepoint, commits, releases', async () => {
    const s = scripted((t) => (t.startsWith('INSERT') ? ONE : OK));
    const store = sessionStoreOnPool(s.pool);
    await store.withRowLock(OWNER, 'update', async (tx) => { await tx.get(); await tx.put(row()); });
    assert.deepEqual(s.log, [
      'BEGIN', 'SET LOCAL lock_timeout =', 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
      'SELECT * FROM phoenix_sessions', 'SAVEPOINT phoenix_put', 'INSERT INTO phoenix_sessions (owner,', 'RELEASE SAVEPOINT phoenix_put', 'COMMIT',
    ]);
    assert.equal(s.full[1], "SET LOCAL lock_timeout = '15s'");
    assert.deepEqual(s.released, [false]);
  });

  it('the shared mode takes the shared advisory lock', async () => {
    const s = scripted(() => OK);
    await sessionStoreOnPool(s.pool).withRowLock(OWNER, 'share', async (tx) => tx.get());
    assert.ok(s.log.includes('SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))'));
  });

  it('a failed write rolls back to the savepoint before retrying', async () => {
    let fails = 1;
    const s = scripted((t) => (t.startsWith('INSERT') ? (fails-- > 0 ? pgError('40001') : ONE) : OK));
    await sessionStoreOnPool(s.pool).withRowLock(OWNER, 'update', async (tx) => { await tx.put(row()); });
    assert.deepEqual(s.log.slice(3), [
      'SAVEPOINT phoenix_put', 'INSERT INTO phoenix_sessions (owner,', 'ROLLBACK TO SAVEPOINT phoenix_put',
      'SAVEPOINT phoenix_put', 'INSERT INTO phoenix_sessions (owner,', 'RELEASE SAVEPOINT phoenix_put', 'COMMIT',
    ]);
  });

  it('a lost connection gives SessionWriteError and destroys the client', async () => {
    const s = scripted((t) => (t.startsWith('INSERT') || t.startsWith('ROLLBACK') ? new Error('Connection terminated') : OK));
    await assert.rejects(sessionStoreOnPool(s.pool).withRowLock(OWNER, 'update', async (tx) => tx.put(row())), SessionWriteError);
    assert.deepEqual(s.released, [true]);
  });

  it('a lock wait timeout is SessionLockTimeout; a pool connect timeout too', async () => {
    const s = scripted((t) => (t.includes('advisory') ? pgError('55P03') : OK));
    await assert.rejects(sessionStoreOnPool(s.pool).withRowLock(OWNER, 'update', async () => 1), SessionLockTimeout);
    assert.ok(s.log.includes('ROLLBACK'));
    const pool: PgPoolLike = { connect: async () => { throw new Error('timeout exceeded when trying to connect'); }, query: async () => OK, end: async () => {} };
    await assert.rejects(sessionStoreOnPool(pool).withRowLock(OWNER, 'update', async () => 1), SessionLockTimeout);
  });

  it('a failed COMMIT is SessionCommitError, with no ROLLBACK after it and the client destroyed', async () => {
    const s = scripted((t) => (t === 'COMMIT' ? new Error('Connection terminated') : OK));
    await assert.rejects(sessionStoreOnPool(s.pool).withRowLock(OWNER, 'update', async () => 1), SessionCommitError);
    assert.equal(s.log[s.log.length - 1], 'COMMIT');
    assert.deepEqual(s.released, [true]);
  });

  it('the guarded write compares updated_at and IV; delete is guarded by the session id', async () => {
    let seen: readonly unknown[] = [];
    const s = scripted((t, v) => {
      if (t.startsWith('UPDATE')) { seen = v ?? []; return OK; }
      if (t.startsWith('DELETE')) { seen = v ?? []; return ONE; }
      return OK;
    });
    const store = sessionStoreOnPool(s.pool);
    const wrote = await store.withRowLock(OWNER, 'update', async (tx) => tx.put(row(), { updatedAt: 4, iv: Buffer.alloc(12, 1) }));
    assert.equal(wrote, false);
    assert.equal(seen.length, 16);
    assert.equal(seen[14], 4);
    await store.withRowLock(OWNER, 'update', async (tx) => tx.delete('sid-1'));
    assert.deepEqual(seen, [OWNER, 'sid-1']);
  });

  it('refuses the feature when a server timeout is below 60 s', async () => {
    const settings = (stmt: string, idle: string) => scripted(() => ({ rows: [{ name: 'statement_timeout', setting: stmt }, { name: 'idle_in_transaction_session_timeout', setting: idle }], rowCount: 2 })).pool;
    await checkServerTimeouts(settings('0', '0'));
    await checkServerTimeouts(settings('60000', '120000'));
    await assert.rejects(checkServerTimeouts(settings('30000', '0')), SessionStoreConfigError);
    await assert.rejects(checkServerTimeouts(settings('0', '10000')), SessionStoreConfigError);
  });
});

const pgUrl = process.env.TEST_DATABASE_URL;
describe('owner session Postgres adapter: real database', { skip: pgUrl ? false : 'set TEST_DATABASE_URL to a disposable database to run it' }, () => {
  it('two store instances: concurrent refreshes make one Phoenix call; a savepoint recovers in the same transaction', async () => {
    const url = pgUrl as string;
    const main = await createPostgresStore(url); // creates the agents table
    const a = await createPostgresSessionStore(url);
    const b = await createPostgresSessionStore(url);
    try {
      let clock = Date.now();
      const now = () => clock;
      const auth = fakeAuth(now);
      const keys = testKeys();
      const wallet = await ownerWallet();
      const sa = createOwnerSessionService({ store: a, auth, keys, now, log: captureLog().log });
      const sb = createOwnerSessionService({ store: b, auth, keys, now, log: captureLog().log });
      const n = await sa.startNonce(wallet.address, 'pg-h1');
      await sa.verify(wallet.address, 'pg-h1', await wallet.sign(n.message));
      clock += 14 * 60_000;
      const seen = await Promise.all([sa, sb, sa, sb].map((s) => s.withAccessToken(wallet.address, async (t) => t)));
      assert.equal(auth.calls.refresh.length, 1);
      assert.equal(new Set(seen).size, 1);
      // Savepoint recovery: a CHECK violation, then a good write, in one transaction.
      const good = await a.read(wallet.address);
      assert.ok(good);
      await a.withRowLock(wallet.address, 'update', async (tx) => {
        await assert.rejects(tx.put({ ...good, status: 'bogus' as 'active' }), SessionWriteError);
        assert.equal(await tx.put({ ...good, updatedAt: good.updatedAt + 1 }), true);
      });
      assert.equal((await b.read(wallet.address))?.updatedAt, good.updatedAt + 1);
      await sa.endPhoenixSession(wallet.address);
      assert.equal(await b.read(wallet.address), null);
    } finally {
      await a.close();
      await b.close();
      await main.close();
    }
  });

  it('a connection killed mid-refresh does not crash the process; the new-transaction retry stores the rotated pair (audit H1)', async () => {
    const url = pgUrl as string;
    const main = await createPostgresStore(url);
    const errors: string[] = [];
    const store = await createPostgresSessionStore(url, (event) => { errors.push(event); });
    const killer = new pg.Client({ connectionString: url });
    await killer.connect();
    try {
      const now = () => Date.now();
      const auth = fakeAuth(now);
      const wallet = await ownerWallet();
      const s = createOwnerSessionService({ store, auth, keys: testKeys(), now, log: captureLog().log });
      const n = await s.startNonce(wallet.address, 'pg-h2');
      await s.verify(wallet.address, 'pg-h2', await wallet.sign(n.message));
      let release!: () => void;
      auth.refreshGate = new Promise<void>((r) => { release = r; });
      const pending = s.ready(wallet.address); // holds the owner lock, idle in transaction, waiting on "Phoenix"
      const idle = `SELECT count(*)::int AS n FROM pg_stat_activity WHERE state = 'idle in transaction' AND pid <> pg_backend_pid()`;
      for (let i = 0; i < 100; i++) {
        const r = await killer.query<{ n: number }>(idle);
        if ((r.rows[0]?.n ?? 0) > 0) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      await killer.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE state = 'idle in transaction' AND pid <> pg_backend_pid()`);
      await new Promise((r) => setTimeout(r, 200));
      auth.refreshGate = null;
      release(); // Phoenix answers with the rotated pair after the connection died
      assert.equal(await pending, 'active');
      assert.equal(auth.calls.refresh.length, 1);
      assert.equal(await s.ready(wallet.address), 'active', 'the stored refresh token is the rotated one');
      assert.ok(errors.some((e) => e.startsWith('phoenix_session_client_error')), 'the client error was caught, not thrown');
    } finally {
      await killer.end();
      await store.close();
      await main.close();
    }
  });
});
