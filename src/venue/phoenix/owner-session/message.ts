// Phoenix's wallet login message, checked before the owner is asked to sign it (docs/specs/phoenix-owner-session.md
// section 3). One anchored ASCII shape; anything else means a changed or compromised nonce endpoint, and nothing is
// shown to the owner. The format was confirmed on 2026-12-04 (test/fixtures/phoenix/auth-nonce.json).

export interface PhoenixLoginNonce {
  readonly nonceId: string;
  readonly message: string;
  readonly expiresAt: string;
}

export const MESSAGE_MAX_BYTES = 256;
export const MIN_AHEAD_MS = 60_000;
export const MAX_AHEAD_MS = 330_000;

const NONCE = /^[A-Za-z0-9_-]{8,128}$/;
const RFC3339 = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/;
// Printable ASCII and LF only: no CR, no other control character, nothing outside ASCII.
const ALLOWED_CHARS = /^[\x20-\x7e\n]*$/;

export class LoginMessageError extends Error {
  override readonly name = 'LoginMessageError';
  readonly reason: string;
  constructor(reason: string) {
    super(`login message refused: ${reason}`);
    this.reason = reason;
  }
}

/** Milliseconds since the epoch for a strict RFC 3339 time (fraction cut to milliseconds), or null. */
export function parseRfc3339(value: string): number | null {
  const m = RFC3339.exec(value);
  if (!m) return null;
  const [, y, mo, d, h, mi, s, frac, zone] = m as unknown as [string, string, string, string, string, string, string, string | undefined, string];
  const year = Number(y), month = Number(mo), day = Number(d), hour = Number(h), minute = Number(mi), second = Number(s);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return null;
  const ms = frac === undefined ? 0 : Number(frac.slice(0, 3).padEnd(3, '0'));
  const utc = Date.UTC(year, month - 1, day, hour, minute, second, ms);
  const check = new Date(utc);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null;
  if (zone === 'Z') return utc;
  const sign = zone.startsWith('-') ? -1 : 1;
  const oh = Number(zone.slice(1, 3)), om = Number(zone.slice(4, 6));
  if (oh > 23 || om > 59) return null;
  return utc - sign * (oh * 60 + om) * 60_000;
}

/** Throws LoginMessageError unless the message is exactly Phoenix's four-line login message for `owner`. */
export function checkLoginMessage(nonce: PhoenixLoginNonce, owner: string, nowMs: number): { readonly expiresAtMs: number } {
  const { message, nonceId, expiresAt } = nonce;
  if (typeof message !== 'string' || typeof nonceId !== 'string' || typeof expiresAt !== 'string') throw new LoginMessageError('shape');
  if (Buffer.byteLength(message, 'utf8') > MESSAGE_MAX_BYTES) throw new LoginMessageError('length');
  if (!ALLOWED_CHARS.test(message)) throw new LoginMessageError('characters');
  const lines = message.split('\n');
  if (lines.length !== 4) throw new LoginMessageError('line_count');
  if (lines[0] !== 'phoenix-wallet-login-v1') throw new LoginMessageError('line_1');
  if (lines[1] !== 'wallet:' + owner) throw new LoginMessageError('wallet');
  if (!NONCE.test(nonceId) || lines[2] !== 'nonce:' + nonceId) throw new LoginMessageError('nonce');
  if (lines[3] !== 'expires_at:' + expiresAt) throw new LoginMessageError('expires_at');
  const expiresAtMs = parseRfc3339(expiresAt);
  if (expiresAtMs === null) throw new LoginMessageError('expires_at_format');
  const ahead = expiresAtMs - nowMs;
  if (ahead < MIN_AHEAD_MS || ahead > MAX_AHEAD_MS) throw new LoginMessageError('expires_at_window');
  return { expiresAtMs };
}
