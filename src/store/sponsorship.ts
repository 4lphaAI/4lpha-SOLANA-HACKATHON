import type pg from 'pg';

export interface RegistrationAttempt {
  signature: string;
  wire: string;
  lastHeight: string;
}
export const sponsorshipSchema = `CREATE TABLE IF NOT EXISTS manual_registrations (
  signature text PRIMARY KEY, owner text NOT NULL, payer text NOT NULL, wire text NOT NULL,
  last_height bigint NOT NULL, sequence bigserial UNIQUE, last_relay timestamptz NOT NULL DEFAULT now());
  CREATE INDEX IF NOT EXISTS manual_registration_owner ON manual_registrations(owner,sequence DESC)`;

export function registrationJournal(pool: pg.Pool) {
  return {
    async latest(owner: string): Promise<RegistrationAttempt | null> {
      const r = await pool.query<RegistrationAttempt>(
        'SELECT signature,wire,last_height::text AS "lastHeight" FROM manual_registrations WHERE owner=$1 ORDER BY sequence DESC LIMIT 1',
        [owner],
      );
      return r.rows[0] ?? null;
    },
    async reserve(
      owner: string,
      payer: string,
      limit: number,
      previous: string | null,
      build: () => Promise<RegistrationAttempt>,
    ) {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await c.query("SELECT pg_advisory_xact_lock(hashtextextended('4lpha:manual-registration',0))");
        const prior = await c.query<{ signature: string }>(
          'SELECT signature FROM manual_registrations WHERE owner=$1 ORDER BY sequence DESC LIMIT 1',
          [owner],
        );
        if ((prior.rows[0]?.signature ?? null) !== previous) throw new Error('registration_pending');
        const count = await c.query<{ used: string }>(
          'SELECT count(*) AS used FROM manual_registrations WHERE payer=$1',
          [payer],
        );
        if (!Number.isSafeInteger(limit) || limit < 1 || Number(count.rows[0]?.used) >= limit)
          throw new Error('sponsor_budget');
        const attempt = await build();
        await c.query(
          'INSERT INTO manual_registrations(signature,owner,payer,wire,last_height) VALUES($1,$2,$3,$4,$5)',
          [attempt.signature, owner, payer, attempt.wire, attempt.lastHeight],
        );
        await c.query('COMMIT');
        return attempt;
      } catch (e) {
        await c.query('ROLLBACK');
        throw e;
      } finally {
        c.release();
      }
    },
    async repeat(signature: string) {
      const r = await pool.query(
        "UPDATE manual_registrations SET last_relay=now() WHERE signature=$1 AND last_relay < now()-interval '20 seconds' RETURNING signature",
        [signature],
      );
      return r.rowCount === 1;
    },
  };
}
