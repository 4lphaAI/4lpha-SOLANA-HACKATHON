// The one module that talks to Privy (docs/specs/signer-privy.md sections 5 and 6). It exposes only the two calls
// the plane needs: create an agent wallet, and sign a Solana transaction through the signer quorum S. No export,
// no message signing, no sign-and-send: a repository guard refuses those calls anywhere in src/.
import { PrivyClient } from '@privy-io/node';

export interface PrivyWalletInfo {
  readonly id: string;
  readonly address: string;
  readonly chainType: string;
  readonly ownerId: string | null;
  readonly policyIds: readonly string[];
  readonly additionalSigners: readonly { readonly signerId: string; readonly overridePolicyIds: readonly string[] }[];
}

export interface PrivyApi {
  createSolanaWallet(input: {
    readonly ownerId: string;
    readonly policyId: string;
    readonly signerId: string;
    readonly idempotencyKey: string;
  }): Promise<PrivyWalletInfo>;
  /** Signs the unsigned wire transaction (base64) and returns Privy's signed wire transaction (base64). */
  signSolanaTransaction(walletId: string, input: { readonly transactionBase64: string; readonly idempotencyKey: string }): Promise<string>;
}

/** A Privy failure, reduced to what the signer may act on; Privy's text never leaves this module. */
export class PrivyCallError extends Error {
  override readonly name = 'PrivyCallError';
  readonly status: number | null;
  readonly policyViolation: boolean;
  constructor(status: number | null, policyViolation: boolean) {
    super(policyViolation ? 'policy_violation' : `privy_error_${status ?? 'network'}`);
    this.status = status;
    this.policyViolation = policyViolation;
  }
}

/** G6: Privy's policy denial is HTTP 400 with a body naming `policy_violation`. */
export function classifyPrivyError(err: unknown): PrivyCallError {
  const e = err as { status?: unknown; error?: unknown; message?: unknown };
  const status = typeof e?.status === 'number' ? e.status : null;
  let body = '';
  try {
    body = JSON.stringify(e?.error ?? '');
  } catch {
    body = '';
  }
  const policyViolation = status === 400 && /policy_violation/i.test(body);
  return new PrivyCallError(status, policyViolation);
}

/** Wallet creation and reading only (docs/specs/deploy-builder.md v0.7 section 7): the HTTP process's Privy client. */
export interface PrivyWalletApi {
  createSolanaWallet: PrivyApi['createSolanaWallet'];
  getWallet(walletId: string): Promise<PrivyWalletInfo>;
}

function walletInfo(w: { id: string; address: string; chain_type: unknown; owner_id: string | null; policy_ids: readonly string[];
  additional_signers?: readonly { signer_id: string; override_policy_ids?: readonly string[] | null }[] | null }): PrivyWalletInfo {
  return {
    id: w.id,
    address: w.address,
    chainType: String(w.chain_type),
    ownerId: w.owner_id,
    policyIds: [...w.policy_ids],
    additionalSigners: (w.additional_signers ?? []).map((s) => ({ signerId: s.signer_id, overridePolicyIds: [...(s.override_policy_ids ?? [])] })),
  };
}

/** Needs no authorization key: wallet creation with an owner quorum and reads use the app credentials only. */
export function createPrivyWalletClient(appId: string, appSecret: string): PrivyWalletApi {
  const privy = new PrivyClient({ appId, appSecret });
  return {
    async createSolanaWallet({ ownerId, policyId, signerId, idempotencyKey }) {
      try {
        return walletInfo(await privy.wallets().create({
          chain_type: 'solana',
          owner_id: ownerId,
          policy_ids: [policyId],
          additional_signers: [{ signer_id: signerId, override_policy_ids: [policyId] }],
          idempotency_key: idempotencyKey,
        }));
      } catch (err) {
        throw classifyPrivyError(err);
      }
    },
    async getWallet(walletId) {
      try {
        return walletInfo(await privy.wallets().get(walletId));
      } catch (err) {
        throw classifyPrivyError(err);
      }
    },
  };
}

export interface PrivyCredentials {
  readonly appId: string;
  readonly appSecret: string;
  /** The signer quorum's P-256 authorization key (base64 PKCS8), optionally prefixed "wallet-auth:". */
  readonly authorizationKey: string;
}

export function createPrivyApi(creds: PrivyCredentials): PrivyApi {
  const privy = new PrivyClient({ appId: creds.appId, appSecret: creds.appSecret });
  const authorization_context = { authorization_private_keys: [creds.authorizationKey.replace(/^wallet-auth:/, '').trim()] };
  return {
    async createSolanaWallet({ ownerId, policyId, signerId, idempotencyKey }) {
      try {
        const w = await privy.wallets().create({
          chain_type: 'solana',
          owner_id: ownerId,
          policy_ids: [policyId],
          additional_signers: [{ signer_id: signerId, override_policy_ids: [policyId] }],
          idempotency_key: idempotencyKey,
        });
        return {
          id: w.id,
          address: w.address,
          chainType: String(w.chain_type),
          ownerId: w.owner_id,
          policyIds: [...w.policy_ids],
          additionalSigners: (w.additional_signers ?? []).map((s) => ({ signerId: s.signer_id, overridePolicyIds: [...(s.override_policy_ids ?? [])] })),
        };
      } catch (err) {
        throw classifyPrivyError(err);
      }
    },
    async signSolanaTransaction(walletId, { transactionBase64, idempotencyKey }) {
      try {
        const r = await privy.wallets().solana().signTransaction(walletId, {
          transaction: transactionBase64,
          authorization_context,
          idempotency_key: idempotencyKey,
        });
        return r.signed_transaction;
      } catch (err) {
        throw classifyPrivyError(err);
      }
    },
  };
}
