// The four Phoenix auth calls the plane makes for an owner session (docs/specs/phoenix-owner-session.md section 4.4).
// A stateless SDK auth client (no session manager: it persists, refreshes and clears nothing by itself) for nonce,
// login and refresh; the plane's own fetch for logout, which needs the bearer. Only the pinned host, only these
// paths. Errors are classified by code (section 4.7); messages from Phoenix are never logged.
import { PhoenixAuthClient, PhoenixAuthError, toSnapshot, type AuthSession } from '@ellipsis-labs/rise';
import { PINNED_PHOENIX_API } from './key.ts';
import type { PhoenixLoginNonce } from './message.ts';

export { PINNED_PHOENIX_API };
export const AUTH_TIMEOUT_MS = 10_000;
export const ALLOWED_AUTH_PATHS = ['/v1/auth/nonce', '/v1/auth/login/wallet', '/v1/auth/refresh', '/v1/auth/logout'] as const;

/** The SDK's session snapshot, with the session id required. Holds secrets: never log or return it. */
export interface SessionSnapshot {
  readonly sessionId: string;
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly popKey: string;
  readonly accessJti: string;
  readonly expiresAt: number;
  readonly refreshExpiresAt: number;
  readonly counter: string;
}

export interface PhoenixAuthApi {
  nonce(owner: string): Promise<PhoenixLoginNonce>;
  login(owner: string, signatureBase58: string, nonceId: string): Promise<SessionSnapshot>;
  refresh(refreshToken: string): Promise<SessionSnapshot>;
  logout(accessToken: string): Promise<void>;
}

/** The fixed list of reasons a session row can carry when lost (never the upstream string). */
export const LOST_REASONS = ['invalid_refresh_token', 'refresh_expired', 'session_missing', 'account_deletion_pending', 'unknown_4xx'] as const;
export type LostReason = (typeof LOST_REASONS)[number];

export type CallClass = 'terminal' | 'retry_once' | 'transient' | 'unknown_4xx';

export class PhoenixCallError extends Error {
  override readonly name = 'PhoenixCallError';
  readonly cls: CallClass;
  /** Set for `terminal` and `unknown_4xx`. */
  readonly lostReason: LostReason | null;
  /** An answer the SDK could not use, or another surprise worth an operator's look. */
  readonly alert: boolean;
  readonly status: number | null;
  constructor(cls: CallClass, opts: { lostReason?: LostReason | null; alert?: boolean; status?: number | null } = {}) {
    super(`phoenix auth call: ${cls}`);
    this.cls = cls;
    this.lostReason = opts.lostReason ?? null;
    this.alert = opts.alert ?? false;
    this.status = opts.status ?? null;
  }
}

const TERMINAL_ON_REFRESH = new Set<string>(['invalid_refresh_token', 'refresh_expired', 'session_missing', 'account_deletion_pending']);
const RETRY_ONCE = new Set<string>(['access_jti_mismatch', 'invalid_access_token', 'authz_refresh_required', 'missing_bearer_token']);

/** Section 4.7, by code first and status second. */
export function classify(err: unknown, op: 'refresh' | 'swap' | 'other'): PhoenixCallError {
  if (err instanceof PhoenixCallError) return err;
  if (err instanceof PhoenixAuthError) {
    const status = err.status ?? null;
    if (op === 'refresh' && TERMINAL_ON_REFRESH.has(err.code)) {
      return new PhoenixCallError('terminal', { lostReason: err.code as LostReason, status });
    }
    if (op === 'swap' && err.code === 'session_missing') return new PhoenixCallError('terminal', { lostReason: 'session_missing', status });
    if (RETRY_ONCE.has(err.code)) return new PhoenixCallError('retry_once', { status });
    if (err.code === 'rate_limited' || status === 429) return new PhoenixCallError('transient', { status });
    if (status !== null && status >= 500) return new PhoenixCallError('transient', { status });
    if (err.code === 'timeout') return new PhoenixCallError('transient', { status });
    if (err.code === 'network_error') {
      // The SDK also reports a 200 whose body fails its schema as network_error; Phoenix may have rotated already.
      const cause = err.cause;
      // A body that is not JSON (SyntaxError) counts too: Phoenix may have rotated already.
      const schemaFailure = cause instanceof Error && (cause.name === 'ZodError' || cause.name === 'SyntaxError');
      return new PhoenixCallError('transient', { status, alert: schemaFailure });
    }
    if (status !== null && status >= 400 && status < 500) return new PhoenixCallError('unknown_4xx', { lostReason: 'unknown_4xx', status, alert: true });
    return new PhoenixCallError('transient', { status, alert: true });
  }
  // A plain Error from the SDK's response handling (for example a JWT without sid, jti or exp): a 200 the plane
  // cannot use. Transient with an alert, never lost silently.
  return new PhoenixCallError('transient', { alert: true });
}

function snapshotOf(session: AuthSession): SessionSnapshot {
  const s = toSnapshot(session);
  if (!s.sessionId) throw new Error('the Phoenix session has no id');
  return { ...s, sessionId: s.sessionId };
}

/** The real adapter. Refuses any host but the pinned one. */
export function createPhoenixAuthApi(apiUrl: string, fetchImpl: typeof fetch = (input, init) => fetch(input, init)): PhoenixAuthApi {
  if (apiUrl !== PINNED_PHOENIX_API) throw new Error('the Phoenix owner session runs only against the pinned Phoenix host');
  const client = new PhoenixAuthClient({ apiUrl, timeout: AUTH_TIMEOUT_MS });
  return {
    async nonce(owner) {
      try {
        const r = await client.getWalletNonce(owner);
        return { nonceId: r.nonce_id, message: r.message, expiresAt: r.expires_at };
      } catch (err) {
        throw classify(err, 'other');
      }
    },
    async login(owner, signatureBase58, nonceId) {
      try {
        return snapshotOf(await client.loginWithWalletSignature(owner, signatureBase58, nonceId));
      } catch (err) {
        throw classify(err, 'other');
      }
    },
    async refresh(refreshToken) {
      try {
        return snapshotOf(await client.refresh(refreshToken));
      } catch (err) {
        throw classify(err, 'refresh');
      }
    },
    async logout(accessToken) {
      let res: Response;
      try {
        res = await fetchImpl(`${PINNED_PHOENIX_API}/v1/auth/logout`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
        });
      } catch {
        throw new PhoenixCallError('transient');
      }
      if (!res.ok) throw new PhoenixCallError(res.status >= 500 || res.status === 429 ? 'transient' : 'unknown_4xx', { status: res.status });
    },
  };
}
