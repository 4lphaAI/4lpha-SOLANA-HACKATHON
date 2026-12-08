import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  assertIsSignatureBytes, getBase58Encoder, getPublicKeyFromAddress, isAddress, isSignature, verifySignature,
} from '@solana/kit';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { PlaneConfig } from '../config/env.ts';
import type { Store } from '../store/types.ts';
import { AppError, ok } from './envelope.ts';

const CHALLENGE_MS = 5 * 60_000;
const SESSION_MS = 24 * 60 * 60_000;
const CHALLENGE = '__Host-4lpha-challenge';
const SESSION = '__Host-4lpha-session';
const COOKIE = { path: '/', httpOnly: true, secure: true, sameSite: 'Lax' } as const;

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function signInMessage(domain: string, wallet: string, nonce: string, issued: number): string {
  return [
    domain + ' wants you to sign in with your Solana account:', wallet, '',
    'Sign in to 4lpha SOL. This message authorizes no transactions.', '',
    'URI: https://' + domain, 'Version: 1', 'Chain ID: mainnet', 'Nonce: ' + nonce,
    'Issued At: ' + new Date(issued).toISOString(), 'Expiration Time: ' + new Date(issued + CHALLENGE_MS).toISOString(),
  ].join('\n');
}

export async function readBody(c: Context): Promise<Record<string, unknown>> {
  let data: unknown;
  try { data = await c.req.json(); } catch { throw new AppError('validation_failed'); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new AppError('validation_failed');
  return data as Record<string, unknown>;
}

function walletAddress(value: unknown) {
  if (typeof value !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value) || !isAddress(value)) {
    throw new AppError('validation_failed', 'Invalid wallet address.');
  }
  return value;
}

function sessionHash(c: Context): string | null {
  const token = getCookie(c, SESSION);
  return token && /^[0-9a-f]{64}$/.test(token) ? digest(token) : null;
}

/** Owner actions use the owner resolved from the server-side session. */
export async function requireSessionOwner(c: Context, store: Store, nowMs: number): Promise<string> {
  return (await requireOwnerSession(c, store, nowMs)).owner;
}

/** The owner and the hash of their 4lpha session token (a Phoenix nonce is bound to it). */
export async function requireOwnerSession(c: Context, store: Store, nowMs: number): Promise<{ readonly owner: string; readonly tokenHash: string }> {
  const hash = sessionHash(c);
  const owner = hash && await store.sessionOwner(hash, nowMs);
  if (!hash || !owner) throw new AppError('unauthorized');
  return { owner, tokenHash: hash };
}

/** The same-origin rule of every owner route: a foreign Origin or a cross-site fetch is refused. */
export function assertOwnerOrigin(c: Context, auth: NonNullable<PlaneConfig['ownerAuth']>): string | undefined {
  const origin = c.req.header('Origin');
  if ((origin !== undefined && origin !== 'https://' + auth.domain) || c.req.header('Sec-Fetch-Site') === 'cross-site') {
    throw new AppError('unauthorized');
  }
  return origin;
}

export function ownerAuthRoutes(auth: PlaneConfig['ownerAuth'], store: Store, now: () => number, onLogout?: (tokenHash: string) => Promise<void>) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    if (!auth) throw new AppError('not_implemented', 'Wallet sign-in is not configured.');
    const origin = assertOwnerOrigin(c, auth);
    // When a server client has no Origin, require a non-form request, including for bodyless logout.
    if ((!origin || !c.req.path.endsWith('/logout')) &&
        c.req.header('Content-Type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
      throw new AppError('validation_failed', 'Send an application/json request.');
    }
    await next();
  });
  if (!auth) return app;
  const { domain, secret } = auth;
  app.use('*', bodyLimit({ maxSize: 4096, onError: () => { throw new AppError('validation_failed'); } }));
  app.post('/nonce', async (c) => {
    const wallet = walletAddress((await readBody(c)).wallet);
    const issued = now();
    const nonce = randomBytes(16).toString('hex');
    const message = signInMessage(domain, wallet, nonce, issued);
    const mac = createHmac('sha256', secret).update(message).digest('hex');
    setCookie(c, CHALLENGE, [issued, nonce, mac].join('.'), { ...COOKIE, maxAge: CHALLENGE_MS / 1000 });
    return c.json(ok({ message, expiresAt: new Date(issued + CHALLENGE_MS).toISOString() }));
  });
  app.post('/verify', async (c) => {
    const body = await readBody(c);
    const wallet = walletAddress(body.wallet);
    if (typeof body.message !== 'string' || typeof body.signature !== 'string' ||
        !/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(body.signature) || !isSignature(body.signature)) {
      throw new AppError('validation_failed');
    }
    const parts = /^(\d{1,13})\.([0-9a-f]{32})\.([0-9a-f]{64})$/.exec(getCookie(c, CHALLENGE) ?? '');
    if (!parts) throw new AppError('unauthorized');
    const issued = Number(parts[1]);
    const message = signInMessage(domain, wallet, parts[2]!, issued);
    const mac = createHmac('sha256', secret).update(message).digest();
    if (body.message !== message || !timingSafeEqual(mac, Buffer.from(parts[3]!, 'hex'))) throw new AppError('unauthorized');
    const signature = Uint8Array.from(getBase58Encoder().encode(body.signature));
    assertIsSignatureBytes(signature);
    const key = await getPublicKeyFromAddress(wallet);
    if (!await verifySignature(key, signature, Buffer.from(message))) throw new AppError('unauthorized');
    const verifiedAt = now();
    if (issued > verifiedAt || issued + CHALLENGE_MS <= verifiedAt) throw new AppError('expired');
    const token = randomBytes(32).toString('hex');
    const created = await store.createOwnerSession(digest(message), digest(token), wallet, verifiedAt + SESSION_MS, verifiedAt);
    if (!created) throw new AppError('unauthorized');
    deleteCookie(c, CHALLENGE, COOKIE);
    setCookie(c, SESSION, token, { ...COOKIE, maxAge: SESSION_MS / 1000 });
    return c.json(ok({ owner: wallet }));
  });
  app.post('/logout', async (c) => {
    const hash = sessionHash(c);
    if (hash) await store.revokeOwnerSession(hash);
    if (hash && onLogout) await onLogout(hash).catch(() => undefined); // pending Phoenix nonces of this session

    deleteCookie(c, SESSION, COOKIE);
    deleteCookie(c, CHALLENGE, COOKIE);
    return c.json(ok(null));
  });
  // The session's owner from the store alone, no venue read: the web's check before it sends an owner transaction, so
  // a Phoenix rate limit is never mistaken for a missing sign-in.
  app.get('/session', async (c) => c.json(ok({ owner: await requireSessionOwner(c, store, now()) })));
  return app;
}
