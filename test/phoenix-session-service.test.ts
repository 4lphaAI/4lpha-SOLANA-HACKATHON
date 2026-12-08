// The owner-session service over the in-memory store and a fake Phoenix auth (docs/specs/phoenix-owner-session.md
// sections 3 to 5 and 7). Real Postgres semantics are in phoenix-session-postgres.test.ts.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PhoenixCallError, type SessionSnapshot } from '../src/venue/phoenix/owner-session/auth-api.ts';
import { open } from '../src/venue/phoenix/owner-session/crypto.ts';
import {
  createOwnerSessionService,
  OwnerSessionError,
  OwnerSessionNotActive,
  REFRESH_AHEAD_MS,
  SWEEP_AFTER_MS,
  UNKNOWN_4XX_SPAN_MS,
} from '../src/venue/phoenix/owner-session/service.ts';
import { captureLog, fakeAuth, memorySessionStore, ownerWallet, testKeys } from './helpers/owner-session.ts';

async function setup() {
  let clock = Date.UTC(2026, 11, 4, 10);
  const now = () => clock;
  const store = memorySessionStore();
  const auth = fakeAuth(now);
  const keys = testKeys();
  const logs = captureLog();
  const service = createOwnerSessionService({ store, auth, keys, now, log: logs.log });
  const wallet = await ownerWallet();
  const owner = wallet.address;
  const signIn = async (hash = 'h1') => {
    const n = await service.startNonce(owner, hash);
    return service.verify(owner, hash, await wallet.sign(n.message));
  };
  const snapshot = (): SessionSnapshot => {
    const row = store.rows.get(owner);
    assert.ok(row);
    return JSON.parse(open(keys, owner, row.sessionId, row.sealed)) as SessionSnapshot;
  };
  return { store, auth, keys, logs, service, wallet, owner, signIn, snapshot, now, advance: (ms: number) => { clock += ms; } };
}

const code = (c: string) => (e: unknown) => e instanceof OwnerSessionError && e.code === c;

describe('owner session: nonce and verify', () => {
  it('signs in: the row is encrypted, the nonce is single use', async () => {
    const t = await setup();
    const n = await t.service.startNonce(t.owner, 'h1');
    const sig = await t.wallet.sign(n.message);
    assert.equal(await t.service.verify(t.owner, 'h1', sig), 'active');
    assert.equal(await t.service.status(t.owner), 'active');
    const row = t.store.rows.get(t.owner);
    assert.ok(row);
    assert.ok(!row.sealed.ciphertext.toString('utf8').includes('access-'));
    assert.equal(t.snapshot().sessionId, row.sessionId);
    const d = await t.service.describe(t.owner);
    assert.equal(d.status, 'active');
    assert.ok(d.refreshExpiresAt);
    await assert.rejects(t.service.verify(t.owner, 'h1', sig), code('unauthorized'), 'replayed nonce');
  });

  it('refuses a bad signature, another wallet, another 4lpha session, and an expired nonce', async () => {
    const t = await setup();
    const other = await ownerWallet();
    let n = await t.service.startNonce(t.owner, 'h1');
    await assert.rejects(t.service.verify(t.owner, 'h1', await t.wallet.sign(n.message + 'x')), code('unauthorized'), 'other bytes');
    n = await t.service.startNonce(t.owner, 'h1');
    await assert.rejects(t.service.verify(t.owner, 'h1', await other.sign(n.message)), code('unauthorized'), 'other wallet');
    n = await t.service.startNonce(t.owner, 'h1');
    await assert.rejects(t.service.verify(t.owner, 'h2', await t.wallet.sign(n.message)), code('unauthorized'), 'other session');
    await assert.rejects(t.service.verify(other.address, 'h1', await other.sign(n.message)), code('unauthorized'), 'owner mismatch');
    n = await t.service.startNonce(t.owner, 'h1');
    t.advance(301_000);
    await assert.rejects(t.service.verify(t.owner, 'h1', await t.wallet.sign(n.message)), code('expired'));
    assert.equal(await t.service.status(t.owner), 'none');
  });

  it('returns expiresAt in ISO form while the message keeps Phoenix bytes', async () => {
    const t = await setup();
    const n = await t.service.startNonce(t.owner, 'h1');
    assert.match(n.expiresAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.match(n.message, /\nexpires_at:\S+\+00:00$/);
  });

  it('an unknown COMMIT on verify: kept when it landed, logged out when it did not', async () => {
    const t = await setup();
    t.store.failCommits.push('landed');
    assert.equal(await t.signIn(), 'active');
    assert.equal(await t.service.status(t.owner), 'active');
    assert.deepEqual(t.auth.calls.logout, [], 'the stored session was not logged out');
    const t2 = await setup();
    t2.store.failCommits.push('lost');
    await assert.rejects(t2.signIn(), code('venue_unavailable'));
    assert.equal(t2.auth.calls.logout.length, 1, 'the unstored session was logged out');
    assert.equal(await t2.service.status(t2.owner), 'none');
  });

  it('a second nonce replaces the first', async () => {
    const t = await setup();
    const first = await t.service.startNonce(t.owner, 'h1');
    await t.service.startNonce(t.owner, 'h1');
    await assert.rejects(t.service.verify(t.owner, 'h1', await t.wallet.sign(first.message)), code('unauthorized'));
  });

  it('refuses a malformed Phoenix message without storing a nonce, and maps Phoenix failures', async () => {
    const t = await setup();
    t.auth.nextNonce = { nonceId: 'nonce-1234abcd', expiresAt: new Date(t.now() + 300_000).toISOString(), message: 'please sign anything' };
    await assert.rejects(t.service.startNonce(t.owner, 'h1'), code('venue_unavailable'));
    assert.equal(t.store.nonces.size, 0);
    assert.ok(t.logs.lines.some((l) => l.event === 'phoenix_login_message_refused'));
    t.auth.loginError = new PhoenixCallError('unknown_4xx', { lostReason: 'unknown_4xx', status: 401 });
    await assert.rejects(t.signIn(), code('unauthorized'));
    t.auth.loginError = new PhoenixCallError('transient', { status: 503 });
    await assert.rejects(t.signIn(), code('venue_unavailable'));
  });

  it('a new verify replaces the row (created_at reset) and logs the old session out; a failed logout does not fail it', async () => {
    const t = await setup();
    await t.signIn();
    const first = t.snapshot();
    const firstCreated = t.store.rows.get(t.owner)?.createdAt;
    t.advance(60_000);
    t.auth.logoutErrors.push(new PhoenixCallError('transient', { status: 503 }));
    assert.equal(await t.signIn(), 'active');
    assert.notEqual(t.snapshot().sessionId, first.sessionId);
    assert.deepEqual(t.auth.calls.logout, [first.accessToken]);
    assert.ok((t.store.rows.get(t.owner)?.createdAt ?? 0) > (firstCreated ?? 0));
  });
});

describe('owner session: status, ready and refresh', () => {
  it('status makes no Phoenix call; ready makes exactly one refresh', async () => {
    const t = await setup();
    assert.equal(await t.service.status(t.owner), 'none');
    assert.equal(await t.service.ready(t.owner), 'none');
    await t.signIn();
    await t.service.status(t.owner);
    assert.equal(t.auth.calls.refresh.length, 0);
    assert.equal(await t.service.ready(t.owner), 'active');
    assert.equal(t.auth.calls.refresh.length, 1);
  });

  it('the seam answers unavailable instead of throwing when the store fails', async () => {
    const t = await setup();
    await t.signIn();
    const broken = {
      ...t.store,
      read: async () => { throw new Error('connection refused'); },
      withRowLock: async () => { throw new Error('connection refused'); },
    };
    const s = createOwnerSessionService({ store: broken, auth: t.auth, keys: t.keys, now: t.now, log: t.logs.log });
    assert.equal(await s.status(t.owner), 'unavailable');
    assert.equal(await s.ready(t.owner), 'unavailable');
    assert.equal((await s.describe(t.owner)).status, 'unavailable');
    await assert.rejects(s.withAccessToken(t.owner, async () => 1), OwnerSessionNotActive);
    assert.ok(t.logs.lines.some((l) => l.event === 'phoenix_session_error'));
  });

  it('a wrong key shows unavailable, never lost', async () => {
    const t = await setup();
    await t.signIn();
    const other = createOwnerSessionService({ store: t.store, auth: t.auth, keys: testKeys(), now: t.now, log: t.logs.log });
    assert.equal(await other.status(t.owner), 'unavailable');
    assert.equal(await other.ready(t.owner), 'unavailable');
    assert.equal(t.store.rows.get(t.owner)?.status, 'active');
    assert.equal((await other.describe(t.owner)).status, 'unavailable');
  });

  it('withAccessToken refreshes only near expiry, once for concurrent callers, and runs after the commit', async () => {
    const t = await setup();
    await t.signIn();
    const seen: string[] = [];
    await t.service.withAccessToken(t.owner, async (a) => { seen.push(a); });
    assert.equal(t.auth.calls.refresh.length, 0);
    t.advance(14 * 60_000);
    await Promise.all([1, 2, 3].map(() => t.service.withAccessToken(t.owner, async (a) => { seen.push(a); })));
    assert.equal(t.auth.calls.refresh.length, 1, 'one refresh for three concurrent callers');
    assert.equal(new Set(seen.slice(1)).size, 1);
    // Inside fn the lock is free: another transaction on the same owner completes.
    await t.service.withAccessToken(t.owner, async () => {
      await t.store.withRowLock(t.owner, 'update', async () => undefined);
    });
    await assert.rejects(t.service.withAccessToken('So11111111111111111111111111111111111111112', async () => 1), OwnerSessionNotActive);
  });

  it('terminal refresh codes mark the session lost; ready after that makes no call', async () => {
    const t = await setup();
    await t.signIn();
    t.auth.refreshErrors.push(new PhoenixCallError('terminal', { lostReason: 'session_missing', status: 404 }));
    assert.equal(await t.service.ready(t.owner), 'lost');
    assert.equal(t.store.rows.get(t.owner)?.lostReason, 'session_missing');
    assert.equal(await t.service.status(t.owner), 'lost');
    const calls = t.auth.calls.refresh.length;
    assert.equal(await t.service.ready(t.owner), 'lost');
    assert.equal(t.auth.calls.refresh.length, calls);
    assert.equal(await t.service.hasRequiredSession(t.owner, 'neutral-carry'), false);
  });

  it('an expired refresh token is lost without a Phoenix call', async () => {
    const t = await setup();
    await t.signIn();
    t.advance(7 * 86_400_000 + 1);
    assert.equal(await t.service.status(t.owner), 'lost');
    assert.equal(await t.service.ready(t.owner), 'lost');
    assert.equal(t.auth.calls.refresh.length, 0);
    assert.equal(t.store.rows.get(t.owner)?.lostReason, 'refresh_expired');
  });

  it('transient failures leave the row as it was; an unusable answer raises an alert', async () => {
    const t = await setup();
    await t.signIn();
    const before = t.store.rows.get(t.owner);
    t.auth.refreshErrors.push(new PhoenixCallError('transient', { status: 503 }), new PhoenixCallError('transient', { alert: true }));
    assert.equal(await t.service.ready(t.owner), 'unavailable');
    assert.equal(await t.service.ready(t.owner), 'unavailable');
    assert.equal(t.store.rows.get(t.owner), before);
    assert.ok(t.logs.lines.some((l) => l.event === 'phoenix_refresh_alert'));
    assert.equal(await t.service.ready(t.owner), 'active');
  });

  it('unknown 4xx: lost only after 3 in a row over at least 10 minutes; a success resets the count', async () => {
    const t = await setup();
    await t.signIn();
    const u = () => new PhoenixCallError('unknown_4xx', { lostReason: 'unknown_4xx', status: 418, alert: true });
    t.auth.refreshErrors.push(u(), u(), u());
    for (let i = 0; i < 3; i++) assert.equal(await t.service.ready(t.owner), 'unavailable');
    assert.equal(t.store.rows.get(t.owner)?.failureCount, 3);
    assert.equal(await t.service.ready(t.owner), 'active');
    assert.equal(t.store.rows.get(t.owner)?.failureCount, 0);
    t.auth.refreshErrors.push(u(), u(), u());
    await t.service.ready(t.owner);
    t.advance(UNKNOWN_4XX_SPAN_MS / 2);
    await t.service.ready(t.owner);
    t.advance(UNKNOWN_4XX_SPAN_MS / 2);
    assert.equal(await t.service.ready(t.owner), 'lost');
    assert.equal(t.store.rows.get(t.owner)?.lostReason, 'unknown_4xx');
  });
});

describe('owner session: a write that fails after Phoenix rotated (N1)', () => {
  it('retries the write in a new transaction, guarded by the old ciphertext', async () => {
    const t = await setup();
    await t.signIn();
    t.store.failPuts.push('write');
    assert.equal(await t.service.ready(t.owner), 'active');
    assert.equal(t.auth.calls.refresh.length, 1);
    const last = t.snapshot();
    assert.equal(last.refreshToken, `refresh-${last.sessionId}-${last.refreshToken.split('-').pop()}`);
    assert.equal(await t.service.ready(t.owner), 'active', 'the stored refresh token is the rotated one');
  });

  it('a commit that landed is recognised on re-read; a lost commit is rewritten', async () => {
    const t = await setup();
    await t.signIn();
    t.store.failCommits.push('landed');
    assert.equal(await t.service.ready(t.owner), 'active');
    t.store.failCommits.push('lost');
    assert.equal(await t.service.ready(t.owner), 'active');
    assert.equal(t.auth.calls.refresh.length, 2);
    assert.equal(await t.service.ready(t.owner), 'active');
  });

  it('when the guarded write fails too, the last step writes the rotated pair first: no extra Phoenix call (L1)', async () => {
    const t = await setup();
    await t.signIn();
    const old = t.snapshot().refreshToken;
    t.store.failPuts.push('write', 'write');
    assert.equal(await t.service.ready(t.owner), 'active');
    assert.deepEqual(t.auth.calls.refresh, [old]);
    assert.equal(await t.service.ready(t.owner), 'active', 'the stored refresh token is the rotated one');
  });

  it('only when that write fails as well, resends the old token inside the reuse window', async () => {
    const t = await setup();
    await t.signIn();
    const old = t.snapshot().refreshToken;
    t.store.failPuts.push('write', 'write', 'write');
    assert.equal(await t.service.ready(t.owner), 'active');
    assert.deepEqual(t.auth.calls.refresh, [old, old]);
    assert.equal(await t.service.ready(t.owner), 'active');
  });

  it('outside the reuse window that resend is terminal: lost', async () => {
    const t = await setup();
    await t.signIn();
    t.auth.reuseWindow = false;
    t.store.failPuts.push('write', 'write', 'write');
    assert.equal(await t.service.ready(t.owner), 'lost');
    assert.equal(t.store.rows.get(t.owner)?.lostReason, 'invalid_refresh_token');
  });
});

describe('owner session: end, sweep, daily refresh, deploy hook', () => {
  it('endPhoenixSession logs out and deletes; refresh-then-logout when the access token expired; a failed logout still deletes', async () => {
    const t = await setup();
    await t.signIn();
    const snap = t.snapshot();
    await t.service.endPhoenixSession(t.owner);
    assert.deepEqual(t.auth.calls.logout, [snap.accessToken]);
    assert.equal(t.store.rows.size, 0);
    await t.signIn('h2');
    t.advance(20 * 60_000);
    t.auth.logoutErrors.push(new PhoenixCallError('transient', { status: 503 }));
    await t.service.endPhoenixSession(t.owner);
    assert.equal(t.auth.calls.refresh.length, 1, 'refreshed to get a bearer for the logout');
    assert.equal(t.store.rows.size, 0);
    await t.service.endPhoenixSession(t.owner); // nothing left: no error
  });

  it('an end keeps the session while the owner has a live swapping agent (a new deploy), in either order', async () => {
    const t = await setup();
    await t.signIn();
    t.store.liveAgents.add(t.owner); // agent B's preparing row exists
    await t.service.endPhoenixSession(t.owner);
    assert.equal(await t.service.status(t.owner), 'active');
    assert.deepEqual(t.auth.calls.logout, []);
    // Reverse order: the new verify landed first, then the stale end of agent A runs.
    const n = await t.service.startNonce(t.owner, 'h3');
    await t.service.verify(t.owner, 'h3', await t.wallet.sign(n.message));
    const fresh = t.snapshot().sessionId;
    await t.service.endPhoenixSession(t.owner);
    assert.equal(t.snapshot().sessionId, fresh);
  });

  it('endPhoenixSession answers, never throws, when the store fails; the sweep is the backstop', async () => {
    const t = await setup();
    await t.signIn();
    const broken = { ...t.store, withRowLock: async () => { throw new Error('lock timeout'); } };
    const s = createOwnerSessionService({ store: broken, auth: t.auth, keys: t.keys, now: t.now, log: t.logs.log });
    await s.endPhoenixSession(t.owner);
    assert.ok(t.logs.lines.some((l) => l.event === 'phoenix_session_end_failed'));
  });

  it('an unreadable row: a new verify replaces it, an end deletes it', async () => {
    const t = await setup();
    await t.signIn();
    t.store.corrupt.add(t.owner);
    assert.equal(await t.service.ready(t.owner), 'unavailable');
    await t.service.endPhoenixSession(t.owner);
    assert.equal(t.store.rows.size, 0, 'deleted');
    t.store.corrupt.clear();
    await t.signIn('h4');
    t.store.corrupt.add(t.owner);
    const n = await t.service.startNonce(t.owner, 'h5');
    assert.equal(await t.service.verify(t.owner, 'h5', await t.wallet.sign(n.message)), 'active');
    t.store.corrupt.clear();
    assert.equal(await t.service.status(t.owner), 'active');
  });

  it('an unknown COMMIT on verify whose re-read also fails: 503, and the new session is not logged out', async () => {
    const t = await setup();
    t.store.failCommits.push('landed');
    const realRead = t.store.read.bind(t.store);
    let failReads = 1;
    t.store.read = async (owner: string) => {
      if (failReads-- > 0) throw new Error('connection refused');
      return realRead(owner);
    };
    await assert.rejects(t.signIn(), code('venue_unavailable'));
    assert.deepEqual(t.auth.calls.logout, []);
  });

  it('a verify racing an end leaves exactly one consistent state', async () => {
    const t = await setup();
    await t.signIn();
    const n = await t.service.startNonce(t.owner, 'h9');
    const sig = await t.wallet.sign(n.message);
    await Promise.all([t.service.endPhoenixSession(t.owner), t.service.verify(t.owner, 'h9', sig)]);
    const row = t.store.rows.get(t.owner);
    assert.ok(row, 'end ran first and deleted the old session, then verify wrote the new one');
    assert.equal(await t.service.status(t.owner), 'active');
  });

  it('the sweep ends sessions without a live swapping agent after an hour, and re-checks inside the lock', async () => {
    const t = await setup();
    await t.signIn();
    assert.equal(await t.service.sweep(), 0, 'too young');
    t.advance(SWEEP_AFTER_MS + 1);
    t.store.onLocked = async (owner) => { t.store.liveAgents.add(owner); };
    assert.equal(await t.service.sweep(), 0, 'an agent appeared between the listing and the lock');
    assert.equal(t.store.rows.size, 1);
    t.store.onLocked = null;
    t.store.liveAgents.clear();
    assert.equal(await t.service.sweep(), 1);
    assert.equal(t.store.rows.size, 0);
  });

  it('the daily refresh renews only owners with a live swapping agent whose token expires within 3 days', async () => {
    const t = await setup();
    await t.signIn();
    assert.equal(await t.service.refreshDue(), 0);
    t.advance(7 * 86_400_000 - REFRESH_AHEAD_MS + 60_000);
    assert.equal(await t.service.refreshDue(), 0, 'no live agent');
    t.store.liveAgents.add(t.owner);
    assert.equal(await t.service.refreshDue(), 1);
    assert.equal(await t.service.refreshDue(), 0, 'renewed: no longer due');
  });

  it('the deploy hook: Grid needs no session; Neutral Carry and Regime Switch need an active one', async () => {
    const t = await setup();
    assert.equal(await t.service.hasRequiredSession(t.owner, 'grid'), true);
    assert.equal(await t.service.hasRequiredSession(t.owner, 'neutral-carry'), false);
    assert.equal(await t.service.hasRequiredSession(t.owner, 'regime'), false);
    await t.signIn();
    assert.equal(await t.service.hasRequiredSession(t.owner, 'neutral-carry'), true);
  });

  it('logs no token, key, signature or nonce id', async () => {
    const t = await setup();
    const n = await t.service.startNonce(t.owner, 'h1');
    const sig = await t.wallet.sign(n.message);
    await t.service.verify(t.owner, 'h1', sig);
    t.auth.refreshErrors.push(new PhoenixCallError('transient', { alert: true }));
    await t.service.ready(t.owner);
    await t.service.ready(t.owner);
    await t.service.endPhoenixSession(t.owner);
    const text = t.logs.text();
    assert.ok(t.logs.lines.length > 0);
    const nonceId = /\nnonce:([^\n]+)\n/.exec(n.message)?.[1];
    assert.ok(nonceId);
    for (const secret of ['access-', 'refresh-', nonceId, sig, t.keys.current.bytes.toString('base64')]) {
      assert.ok(!text.includes(secret), `log must not contain ${secret.slice(0, 12)}`);
    }
  });
});
