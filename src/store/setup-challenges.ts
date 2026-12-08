import { randomBytes } from 'node:crypto';
import type pg from 'pg';

const lifetime = 5 * 60_000;
export interface SetupChallenges {
  issue(owner: string, session: string, now: number): Promise<{ nonce: string; expiresAt: string }>;
  consume(owner: string, session: string, nonce: string, expires: number, now: number): Promise<boolean>;
}
export const setupChallengeSchema = `CREATE TABLE IF NOT EXISTS manual_setup_challenges (
  owner text NOT NULL, session_hash text NOT NULL, nonce text NOT NULL, expires_ms bigint NOT NULL,
  PRIMARY KEY (owner,session_hash));
  CREATE INDEX IF NOT EXISTS manual_setup_challenges_expiry ON manual_setup_challenges(expires_ms)`;

export function setupChallenges(pool: pg.Pool): SetupChallenges {
  return {
    async issue(owner, session, now) {
      const nonce = randomBytes(16).toString('hex'),
        expires = now + lifetime;
      await pool.query('DELETE FROM manual_setup_challenges WHERE expires_ms <= $1', [now]);
      await pool.query(
        `INSERT INTO manual_setup_challenges(owner, session_hash, nonce, expires_ms) VALUES($1,$2,$3,$4)
        ON CONFLICT(owner,session_hash) DO UPDATE SET nonce=EXCLUDED.nonce, expires_ms=EXCLUDED.expires_ms`,
        [owner, session, nonce, expires],
      );
      return { nonce, expiresAt: new Date(expires).toISOString() };
    },
    async consume(owner, session, nonce, expires, now) {
      const r = await pool.query(
        `DELETE FROM manual_setup_challenges
        WHERE owner=$1 AND session_hash=$2 AND nonce=$3 AND expires_ms=$4 AND expires_ms>$5`,
        [owner, session, nonce, expires, now],
      );
      return r.rowCount === 1;
    },
  };
}
