// Encryption of the stored Phoenix session (docs/specs/phoenix-owner-session.md section 4.2). AES-256-GCM, a new
// random 12-byte IV on every encryption, and a length-prefixed AAD that binds the row to its owner, its Phoenix
// session id and its key id. This protects database dumps and backups, not a compromised server: the key sits in
// the same process as DATABASE_URL. The key itself is parsed in ./key.ts (no SDK, no @solana/kit).
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { address, getAddressEncoder } from '@solana/kit';
import type { SessionKeys } from './key.ts';

export { parseSessionKey, SessionKeyError, type SessionKey, type SessionKeys } from './key.ts';

const AAD_LABEL = '4lpha-phoenix-session-v1';
const IV_BYTES = 12;
const TAG_BYTES = 16;

export interface Sealed {
  readonly keyId: string;
  readonly iv: Buffer;
  readonly ciphertext: Buffer;
  readonly tag: Buffer;
}

/** Raised for any decrypt failure: unknown key id, wrong key, tampered data, moved row. Never marks a session lost. */
export class SessionDecryptError extends Error {
  override readonly name = 'SessionDecryptError';
}

function lengthPrefixed(parts: readonly Uint8Array[]): Buffer {
  const chunks: Buffer[] = [];
  for (const p of parts) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(p.length);
    chunks.push(len, Buffer.from(p));
  }
  return Buffer.concat(chunks);
}

function aad(owner: string, sessionId: string, keyId: string): Buffer {
  const ownerBytes = Uint8Array.from(getAddressEncoder().encode(address(owner)));
  return lengthPrefixed([Buffer.from(AAD_LABEL, 'utf8'), ownerBytes, Buffer.from(sessionId, 'utf8'), Buffer.from(keyId, 'utf8')]);
}

export function seal(keys: SessionKeys, owner: string, sessionId: string, plaintext: string): Sealed {
  const key = keys.current;
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key.bytes, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(aad(owner, sessionId, key.id));
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return { keyId: key.id, iv, ciphertext, tag: cipher.getAuthTag() };
}

export function open(keys: SessionKeys, owner: string, sessionId: string, sealed: Sealed): string {
  const key = sealed.keyId === keys.current.id ? keys.current : sealed.keyId === keys.previous?.id ? keys.previous : null;
  if (!key) throw new SessionDecryptError('unknown key id');
  if (sealed.iv.length !== IV_BYTES || sealed.tag.length !== TAG_BYTES) throw new SessionDecryptError('malformed row');
  try {
    const decipher = createDecipheriv('aes-256-gcm', key.bytes, sealed.iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(aad(owner, sessionId, key.id));
    decipher.setAuthTag(sealed.tag);
    return Buffer.concat([decipher.update(sealed.ciphertext), decipher.final()]).toString('utf8');
  } catch {
    throw new SessionDecryptError('decrypt failed');
  }
}
