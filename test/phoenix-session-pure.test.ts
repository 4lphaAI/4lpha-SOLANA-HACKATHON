// The owner session's pure parts: the login message check (on the real nonce answer captured 2026-12-04) and the
// session encryption (docs/specs/phoenix-owner-session.md sections 3 and 4.2).
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { open, parseSessionKey, seal, SessionDecryptError, SessionKeyError } from '../src/venue/phoenix/owner-session/crypto.ts';
import { checkLoginMessage, LoginMessageError, parseRfc3339 } from '../src/venue/phoenix/owner-session/message.ts';
import { testKeys } from './helpers/owner-session.ts';

const FIX = JSON.parse(readFileSync(new URL('./fixtures/phoenix/auth-nonce.json', import.meta.url), 'utf8')) as {
  walletPubkey: string; response: { nonce_id: string; message: string; expires_at: string };
};
const REAL = { nonceId: FIX.response.nonce_id, message: FIX.response.message, expiresAt: FIX.response.expires_at };
const OWNER = FIX.walletPubkey;
const EXPIRES = parseRfc3339(REAL.expiresAt) as number;
const NOW = EXPIRES - 300_000;

const refused = (fn: () => unknown, reason: string) =>
  assert.throws(fn, (e: unknown) => e instanceof LoginMessageError && e.reason === reason, reason);

describe('Phoenix login message check', () => {
  it('accepts the real nonce answer (nonce equals nonce_id; 9 fraction digits and +00:00)', () => {
    assert.ok(EXPIRES > 0);
    assert.equal(checkLoginMessage(REAL, OWNER, NOW).expiresAtMs, EXPIRES);
  });

  it('parses RFC 3339 strictly', () => {
    assert.equal(parseRfc3339('2026-12-04T09:35:56Z'), Date.UTC(2026, 11, 4, 9, 35, 56));
    assert.equal(parseRfc3339('2026-12-04T16:35:56.5+07:00'), Date.UTC(2026, 11, 4, 9, 35, 56, 500));
    for (const bad of ['2026-12-04 09:35:56Z', '2026-02-30T00:00:00Z', '2026-12-04T09:35:56.1234567890Z', '2026-12-04T24:00:00Z', '2026-12-04T09:35:56']) {
      assert.equal(parseRfc3339(bad), null, bad);
    }
  });

  it('refuses every variation', () => {
    const lines = REAL.message.split('\n');
    const withLines = (ls: string[]) => ({ ...REAL, message: ls.join('\n') });
    refused(() => checkLoginMessage(withLines(['phoenix-wallet-login-v2', ...lines.slice(1)]), OWNER, NOW), 'line_1');
    refused(() => checkLoginMessage(REAL, 'So11111111111111111111111111111111111111112', NOW), 'wallet');
    refused(() => checkLoginMessage(withLines([...lines, 'extra']), OWNER, NOW), 'line_count');
    refused(() => checkLoginMessage({ ...REAL, message: REAL.message + '\n' }, OWNER, NOW), 'line_count');
    refused(() => checkLoginMessage({ ...REAL, message: REAL.message.replace(/\n/g, '\r\n') }, OWNER, NOW), 'characters');
    refused(() => checkLoginMessage({ ...REAL, message: REAL.message.replace('nonce:', 'nonce: ') }, OWNER, NOW), 'characters');
    refused(() => checkLoginMessage({ ...REAL, message: REAL.message.replace('wallet:', 'wallet:‮') }, OWNER, NOW), 'characters');
    refused(() => checkLoginMessage({ ...REAL, nonceId: 'other-nonce-value' }, OWNER, NOW), 'nonce');
    const badNonce = 'nonce with spaces!';
    refused(() => checkLoginMessage({ ...REAL, nonceId: badNonce, message: REAL.message.replace(REAL.nonceId, badNonce) }, OWNER, NOW), 'nonce');
    refused(() => checkLoginMessage({ ...REAL, expiresAt: '2026-12-04T09:35:56Z' }, OWNER, NOW), 'expires_at');
    refused(() => checkLoginMessage(REAL, OWNER, EXPIRES - 30_000), 'expires_at_window');
    refused(() => checkLoginMessage(REAL, OWNER, EXPIRES - 400_000), 'expires_at_window');
    refused(() => checkLoginMessage({ ...REAL, message: REAL.message + 'x'.repeat(200) }, OWNER, NOW), 'length');
  });
});

describe('Phoenix session encryption', () => {
  const owner = OWNER;
  it('round trips, with a new IV on every encryption of the same row', () => {
    const keys = testKeys();
    const a = seal(keys, owner, 'sid-1', '{"x":1}');
    const b = seal(keys, owner, 'sid-1', '{"x":1}');
    assert.equal(open(keys, owner, 'sid-1', a), '{"x":1}');
    assert.equal(a.iv.length, 12);
    assert.equal(a.tag.length, 16);
    assert.notDeepEqual(a.iv, b.iv);
    assert.notDeepEqual(a.ciphertext, b.ciphertext);
  });

  it('fails on a tampered tag or ciphertext, a wrong key, and a row moved to another owner or session', () => {
    const keys = testKeys();
    const s = seal(keys, owner, 'sid-1', 'secret');
    const flip = (b: Buffer) => { const c = Buffer.from(b); c[0] = (c[0] ?? 0) ^ 1; return c; };
    assert.throws(() => open(keys, owner, 'sid-1', { ...s, tag: flip(s.tag) }), SessionDecryptError);
    assert.throws(() => open(keys, owner, 'sid-1', { ...s, ciphertext: flip(s.ciphertext) }), SessionDecryptError);
    assert.throws(() => open(testKeys(), owner, 'sid-1', s), SessionDecryptError);
    assert.throws(() => open(keys, 'So11111111111111111111111111111111111111112', 'sid-1', s), SessionDecryptError);
    assert.throws(() => open(keys, owner, 'sid-2', s), SessionDecryptError);
  });

  it('decrypts with the previous key; a new encryption uses the current one', () => {
    const old = testKeys();
    const s = seal(old, owner, 'sid-1', 'secret');
    const rotated = { current: testKeys().current, previous: old.current };
    assert.equal(open(rotated, owner, 'sid-1', s), 'secret');
    assert.equal(seal(rotated, owner, 'sid-1', 'secret').keyId, rotated.current.id);
  });

  it('parses the key strictly: canonical base64 of exactly 32 bytes', () => {
    const good = randomBytes(32).toString('base64');
    const k = parseSessionKey(good);
    assert.equal(k.bytes.length, 32);
    assert.match(k.id, /^[0-9a-f]{8}$/);
    assert.throws(() => parseSessionKey(randomBytes(31).toString('base64')), SessionKeyError);
    assert.throws(() => parseSessionKey(randomBytes(32).toString('hex')), SessionKeyError);
    assert.throws(() => parseSessionKey(good.slice(0, -2) + '!='), SessionKeyError);
    assert.throws(() => parseSessionKey(good.replace(/=$/, '')), SessionKeyError);
  });
});
