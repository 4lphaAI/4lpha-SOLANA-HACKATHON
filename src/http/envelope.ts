// The response envelope of docs/API.md: { data, error?, meta? }. Errors are sanitized: a code from the
// contract enum and a plain sentence, never a stack, an upstream message, a key or an RPC URL.

export type ErrorCode =
  | 'manual_locked'
  | 'validation_failed'
  | 'not_found'
  | 'unauthorized'
  | 'cap_reached'
  | 'strategy_disabled'
  | 'agent_exists'
  | 'main_account_not_empty'
  | 'phoenix_session_missing'
  | 'trader_not_activated'
  | 'account_delegated'
  | 'agent_not_stopped'
  | 'operation_pending'
  | 'expired'
  | 'venue_unavailable'
  | 'rate_limited'
  | 'not_implemented'
  | 'internal'
  // Owner-signed swaps (docs/specs/owner-swaps.md section 5).
  | 'swap_in_flight'
  | 'swap_in_expired'
  | 'worker_not_ready'
  | 'swap_cooldown'
  | 'entry_not_eligible'
  | 'market_not_ready'
  | 'swap_unusable';

export type HttpStatus = 200 | 400 | 401 | 403 | 404 | 409 | 410 | 429 | 500 | 501 | 503;

const DEFAULT_STATUS: Record<ErrorCode, HttpStatus> = {
  manual_locked: 409,
  validation_failed: 400,
  not_found: 404,
  unauthorized: 401,
  cap_reached: 409,
  strategy_disabled: 403,
  agent_exists: 409,
  main_account_not_empty: 409,
  phoenix_session_missing: 409,
  trader_not_activated: 409,
  account_delegated: 409,
  agent_not_stopped: 409,
  operation_pending: 409,
  expired: 410,
  venue_unavailable: 503,
  rate_limited: 429,
  not_implemented: 501,
  internal: 500,
  swap_in_flight: 409,
  swap_in_expired: 409,
  worker_not_ready: 409,
  swap_cooldown: 409,
  entry_not_eligible: 409,
  market_not_ready: 409,
  swap_unusable: 409,
};

const DEFAULT_MESSAGE: Record<ErrorCode, string> = {
  manual_locked: 'An agent is active or your main account is still delegated. Stop and revoke before trading by hand.',
  validation_failed: 'The request is not valid.',
  not_found: 'Not found.',
  unauthorized: 'Sign in with your wallet first.',
  cap_reached: 'This strategy is full for now.',
  strategy_disabled: 'This strategy is not available right now.',
  agent_exists: 'You already have an active agent. Stop it first.',
  main_account_not_empty: 'Your main Phoenix account holds positions or orders. Close them first.',
  phoenix_session_missing: 'Sign in to Phoenix for 4lpha first.',
  trader_not_activated: 'Your wallet has no active Phoenix account yet. Activate it on phoenix.trade with this wallet, then try again.',
  account_delegated: 'Your Phoenix account already lets another key trade. Revoke it first.',
  agent_not_stopped: 'Stop your agent first.',
  operation_pending: 'Another action for your account is in progress. Try again in a moment.',
  expired: 'This request has expired. Start again.',
  venue_unavailable: 'Phoenix data is not available right now. Try again shortly.',
  rate_limited: 'Too many requests. Try again shortly.',
  not_implemented: 'This action is not available yet.',
  internal: 'Something went wrong on our side.',
  swap_in_flight: 'A swap you signed is still landing. Try again in a minute or two. Revoke always works.',
  swap_in_expired: 'The time to sign the swap has passed. Stop the agent, then withdraw.',
  worker_not_ready: 'The agent is not ready to hedge yet. Try again in a moment.',
  swap_cooldown: 'Phoenix holds a fresh deposit for a few more minutes before it can be swapped. Try again shortly.',
  entry_not_eligible: 'Funding no longer meets the entry rules. Your USDC stays in your account: stop the agent, then withdraw.',
  market_not_ready: 'Swaps for this market are not enabled yet.',
  swap_unusable: 'Phoenix returned a swap 4lpha could not verify. Nothing was prepared. Try again shortly.',
};

export interface ErrorBody {
  readonly code: ErrorCode;
  readonly message: string;
}

export interface Envelope<T> {
  readonly data: T | null;
  readonly error?: ErrorBody;
  readonly meta?: Record<string, unknown>;
}

/** An error that is safe to show: its message is written by us, never copied from upstream. */
export class AppError extends Error {
  override readonly name = 'AppError';
  readonly code: ErrorCode;
  readonly status: HttpStatus;
  /** Written by us (field errors, deploy spec section 10); never upstream text. */
  readonly meta?: Record<string, unknown>;
  constructor(code: ErrorCode, message?: string, status?: HttpStatus, meta?: Record<string, unknown>) {
    super(message ?? DEFAULT_MESSAGE[code]);
    this.code = code;
    this.status = status ?? DEFAULT_STATUS[code];
    if (meta) this.meta = meta;
  }
}

export function ok<T>(data: T, meta?: Record<string, unknown>): Envelope<T> {
  return meta && Object.keys(meta).length > 0 ? { data, meta } : { data };
}

export function fail(err: unknown): { status: HttpStatus; body: Envelope<null> } {
  if (err instanceof AppError) {
    return { status: err.status, body: { data: null, error: { code: err.code, message: err.message }, ...(err.meta ? { meta: err.meta } : {}) } };
  }
  return { status: 500, body: { data: null, error: { code: 'internal', message: DEFAULT_MESSAGE.internal } } };
}
