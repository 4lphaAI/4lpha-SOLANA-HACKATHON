// The owner-session encryption key (docs/specs/phoenix-owner-session.md section 4.2). Node's crypto only, so the
// config module can parse the key without pulling the Phoenix SDK or the Solana libraries into dependency graphs
// that must stay free of them (test/paper-guard.test.ts).
import { createHash } from 'node:crypto';

/** The only Phoenix host the owner session runs against. */
export const PINNED_PHOENIX_API = 'https://perp-api.phoenix.trade';

const KEY_BYTES = 32;

export interface SessionKey {
  readonly id: string;
  readonly bytes: Buffer;
}

export interface SessionKeys {
  readonly current: SessionKey;
  /** Decrypts only; the next write re-encrypts with the current key. */
  readonly previous: SessionKey | null;
}

export class SessionKeyError extends Error {
  override readonly name = 'SessionKeyError';
}

/**
 * Strict base64 (decode then re-encode must give the same string: Node's decoder skips bad characters) of exactly
 * 32 bytes. The key id is the first 8 hex characters of SHA-256 over the key.
 */
export function parseSessionKey(value: string): SessionKey {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) throw new SessionKeyError('the key is not base64');
  const bytes = Buffer.from(value, 'base64');
  if (bytes.toString('base64') !== value) throw new SessionKeyError('the key is not canonical base64');
  if (bytes.length !== KEY_BYTES) throw new SessionKeyError('the key must be exactly 32 bytes');
  return { id: createHash('sha256').update(bytes).digest('hex').slice(0, 8), bytes };
}
