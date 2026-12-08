// The owner's Phoenix sign-in for Arbitrage (docs/API.md "Phoenix session"): Phoenix builds a collateral swap only for
// a session of the owner's wallet, so the owner signs Phoenix's login message once, before the start. It is a
// message, it moves nothing. The browser checks the exact four lines before the wallet is asked.
import { getBase58Decoder } from '@solana/kit';
import { getWalletAccountFeature, type UiWalletAccount } from '@wallet-standard/react';
import { getWalletAccountForUiWalletAccount } from '@wallet-standard/ui-registry';

export type PhoenixSessionStatus = 'active' | 'lost' | 'none' | 'unavailable';

/** Shown before the message (the plane's proposed copy; the web side owns it). */
export const PHOENIX_SIGN_IN_COPY = 'One Phoenix sign-in so Phoenix can build your swaps. A message: it moves nothing.';
/** The longer explanation, as the button's tooltip. */
export const PHOENIX_SIGN_IN_DETAIL =
  "4lpha keeps this sign-in encrypted and renews it while your agent runs; it ends when the agent stops or you revoke.";

/** Phoenix's login message: exactly four lines for this wallet, with a nonce and an expiry at most an hour ahead. */
export function phoenixLoginMessageOk(message: string, owner: string, nowMs: number): boolean {
  const lines = typeof message === 'string' ? message.split('\n') : [];
  if (lines.length !== 4) return false;
  const [head, wallet, nonce, expires] = lines as [string, string, string, string];
  if (head !== 'phoenix-wallet-login-v1' || wallet !== 'wallet:' + owner) return false;
  if (!/^nonce:[A-Za-z0-9_-]{8,128}$/.test(nonce)) return false;
  const m = /^expires_at:(.+)$/.exec(expires);
  const at = m ? Date.parse(m[1]!) : NaN;
  return Number.isFinite(at) && at > nowMs && at - nowMs <= 60 * 60_000;
}

export interface PhoenixSessionApi {
  phoenixSessionNonce(): Promise<{ message: string; expiresAt: string }>;
  phoenixSessionVerify(signature: string): Promise<{ status: string }>;
}

/** Asks Phoenix (through the plane) for a login message, checks it, has the wallet sign it and sends the signature. */
export async function phoenixSignIn(account: UiWalletAccount, api: PhoenixSessionApi, current: () => boolean, nowMs = Date.now()): Promise<void> {
  const { message } = await api.phoenixSessionNonce();
  if (!current()) throw new Error('The wallet or request changed. Nothing was signed.');
  if (!phoenixLoginMessageOk(message, account.address, nowMs)) throw new Error('The Phoenix sign-in message did not match this wallet. Nothing was signed.');
  const feature = getWalletAccountFeature(account, 'solana:signMessage') as {
    signMessage: (v: unknown) => Promise<{ signature: Uint8Array; signedMessage: Uint8Array }[]>;
  };
  const bytes = new TextEncoder().encode(message);
  const [result] = await feature.signMessage({ account: getWalletAccountForUiWalletAccount(account), message: bytes });
  if (!current() || !result || result.signedMessage.length !== bytes.length || result.signedMessage.some((b, i) => b !== bytes[i])) {
    throw new Error('The wallet changed the Phoenix sign-in message. Nothing was sent.');
  }
  await api.phoenixSessionVerify(getBase58Decoder().decode(result.signature));
}
