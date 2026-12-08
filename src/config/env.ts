// Plane configuration. The variable names are listed in .env.example; values come from the process environment.
// Log describeConfig(), never the configuration itself.
import { parseSessionKey, PINNED_PHOENIX_API, type SessionKeys } from '../venue/phoenix/owner-session/key.ts';

export type Network = 'mainnet-beta';

/**
 * The owner's Phoenix session (docs/specs/phoenix-owner-session.md section 3). Off, with a reason, unless the key is
 * valid, the Phoenix host is the pinned one and no PHOENIX_DEBUG* variable is set. The store must also be Postgres
 * (checked at wiring). Holds the encryption keys: never log or serialize it.
 */
export type PhoenixSessionEnv = { readonly keys: SessionKeys; readonly offReason: null } | { readonly keys: null; readonly offReason: string };

export interface FeatureFlags {
  /** Strategy flags are on only when the variable is exactly "1" (fail closed). */
  readonly neutralCarry: boolean;
  readonly grid: boolean;
  readonly regime: boolean;
  /** Futures DCA (docs/specs/futures-dca.md section 9): on only when STRATEGY_FUTURES_DCA_ENABLED is exactly "1". Absent reads as off. */
  readonly futuresDca?: boolean;
  /** Engaged unless the variable is unset, empty or exactly "0" (fail closed). */
  readonly killSwitch: boolean;
}

/**
 * The agent signer's settings (docs/specs/signer-privy.md). Null unless every value is set; a partial set is a
 * ConfigError (fail closed). Holds secrets: never log or serialize it (describeConfig reports presence only).
 */
export interface SignerEnvConfig {
  readonly privyAppId: string;
  readonly privyAppSecret: string;
  readonly privyAuthorizationKey: string;
  readonly privyPolicyId: string;
  readonly privyOwnerQuorumId: string;
  readonly privySignerQuorumId: string;
  readonly feePayerSecret: string;
}

/**
 * The HTTP process's wallet-creation settings (docs/specs/deploy-builder.md v0.7 section 7): enough to create and read
 * Privy agent wallets, never to sign. Set only by loadHttpConfig.
 */
export interface WalletProvisionerConfig {
  readonly privyAppId: string;
  readonly privyAppSecret: string;
  readonly privyPolicyId: string;
  readonly privyOwnerQuorumId: string;
  readonly privySignerQuorumId: string;
  readonly feePayerAddress: string;
}

export interface PlaneConfig {
  readonly signer: SignerEnvConfig | null;
  /** HTTP only: null in worker configuration (loadConfig). */
  readonly walletProvisioner: WalletProvisionerConfig | null;
  /** HTTP only: OWNER_ACTIONS_ENABLED exactly "1" (fail closed). Deploy needs it; exits never do. */
  readonly ownerActionsEnabled: boolean;
  readonly phoenixSession: PhoenixSessionEnv;
  readonly ownerAuth: { readonly domain: string; readonly secret: string } | null;
  readonly port: number;
  readonly network: Network;
  readonly phoenixApiUrl: string;
  readonly hyperliquidApiUrl: string;
  readonly solanaRpcUrl: string | null;
  readonly databaseUrl: string | null;
  readonly flags: FeatureFlags;
  /**
   * AGENT_MAX_USDC (operator ruling 12): the largest agent amount this server deploys and hosts, from the local
   * launcher's cap. Null when unset (the strategy limits apply). Validation, deploy and GET /v1/strategies use it.
   */
  readonly agentMaxMicro?: bigint | null;
}

export class ConfigError extends Error {
  override readonly name = 'ConfigError';
}

type Env = Readonly<Record<string, string | undefined>>;

function flagOn(v: string | undefined): boolean {
  return v === '1';
}

function killSwitchEngaged(v: string | undefined): boolean {
  if (v === undefined) return false;
  const t = v.trim();
  return !(t === '' || t === '0');
}

function httpsUrl(name: string, v: string | undefined, fallback: string | null): string | null {
  const raw = v === undefined || v.trim() === '' ? fallback : v.trim();
  if (raw === null) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ConfigError(`${name} is not a valid URL`);
  }
  if (u.protocol !== 'https:') throw new ConfigError(`${name} must use https`);
  return raw.replace(/\/+$/, '');
}

function port(v: string | undefined): number {
  if (v === undefined || v.trim() === '') return 8787;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new ConfigError('PORT must be an integer from 1 to 65535');
  return n;
}

export function loadConfig(env: Env): PlaneConfig {
  const databaseUrl = env.DATABASE_URL?.trim() ? env.DATABASE_URL.trim() : null;
  const phoenixApiUrl = httpsUrl('PHOENIX_API_URL', env.PHOENIX_API_URL, 'https://perp-api.phoenix.trade') ?? '';
  return {
    signer: signerConfig(env),
    walletProvisioner: null,
    ownerActionsEnabled: false,
    phoenixSession: phoenixSessionConfig(env, phoenixApiUrl),
    ownerAuth: ownerAuth(env),
    port: port(env.PORT),
    network: 'mainnet-beta',
    phoenixApiUrl,
    hyperliquidApiUrl: httpsUrl('HYPERLIQUID_API_URL', env.HYPERLIQUID_API_URL, 'https://api.hyperliquid.xyz') ?? '',
    solanaRpcUrl: httpsUrl('SOLANA_RPC_URL', env.SOLANA_RPC_URL, null),
    databaseUrl,
    agentMaxMicro: agentMax(env.AGENT_MAX_USDC),
    flags: {
      neutralCarry: flagOn(env.STRATEGY_NEUTRAL_CARRY_ENABLED),
      grid: flagOn(env.STRATEGY_GRID_ENABLED),
      regime: flagOn(env.STRATEGY_REGIME_ENABLED),
      futuresDca: flagOn(env.STRATEGY_FUTURES_DCA_ENABLED),
      killSwitch: killSwitchEngaged(env.KILL_SWITCH),
    },
  };
}

function agentMax(v: string | undefined): bigint | null {
  const t = v?.trim() ?? '';
  if (t === '') return null;
  const m = /^(\d{1,7})(?:\.(\d{1,6}))?$/.exec(t);
  if (!m) throw new ConfigError('AGENT_MAX_USDC must be a USDC amount such as 20');
  const micro = BigInt(m[1]!) * 1_000_000n + BigInt((m[2] ?? '').padEnd(6, '0'));
  if (micro <= 0n) throw new ConfigError('AGENT_MAX_USDC must be above zero');
  return micro;
}

function ownerAuth(env: Env): PlaneConfig['ownerAuth'] {
  const domain = env.SIWS_DOMAIN?.trim().toLowerCase();
  const secret = env.SESSION_SECRET;
  if (!domain && !secret) return null;
  if (!domain || !/^[a-z0-9.-]+(:[0-9]+)?$/.test(domain) || URL.parse('https://' + domain)?.host !== domain) {
    throw new ConfigError('SIWS_DOMAIN must be the public HTTPS host, optionally with a port');
  }
  if (!secret || Buffer.byteLength(secret.trim()) < 32) throw new ConfigError('SESSION_SECRET must be at least 32 bytes');
  return { domain, secret };
}

const SIGNER_VARS = [
  'PRIVY_APP_ID', 'PRIVY_APP_SECRET', 'PRIVY_AUTHORIZATION_KEY', 'PRIVY_POLICY_ID', 'PRIVY_OWNER_QUORUM_ID', 'PRIVY_SIGNER_QUORUM_ID', 'FEE_PAYER_SECRET',
] as const;

const SIGNING_SECRETS = ['PRIVY_AUTHORIZATION_KEY', 'FEE_PAYER_SECRET'] as const;
const PROVISIONER_VARS = ['PRIVY_APP_ID', 'PRIVY_APP_SECRET', 'PRIVY_POLICY_ID', 'PRIVY_OWNER_QUORUM_ID', 'PRIVY_SIGNER_QUORUM_ID', 'FEE_PAYER_ADDRESS'] as const;

function signerConfig(env: Env): SignerEnvConfig | null {
  const v = SIGNER_VARS.map((n) => env[n]?.trim() ?? '');
  const set = v.filter((x) => x !== '').length;
  if (set === 0) return null;
  // The wallet-creation values alone (no signing secret) are the HTTP process's environment, not a partial signer.
  if (SIGNING_SECRETS.every((n) => (env[n]?.trim() ?? '') === '')) return null;
  if (set !== SIGNER_VARS.length) {
    const missing = SIGNER_VARS.filter((_, i) => v[i] === '');
    throw new ConfigError(`signer settings are incomplete: ${missing.join(', ')} not set`);
  }
  const [privyAppId, privyAppSecret, privyAuthorizationKey, privyPolicyId, privyOwnerQuorumId, privySignerQuorumId, feePayerSecret] = v as [string, string, string, string, string, string, string];
  if (privyOwnerQuorumId === privySignerQuorumId) throw new ConfigError('PRIVY_OWNER_QUORUM_ID and PRIVY_SIGNER_QUORUM_ID must differ');
  return { privyAppId, privyAppSecret, privyAuthorizationKey, privyPolicyId, privyOwnerQuorumId, privySignerQuorumId, feePayerSecret };
}

/**
 * The HTTP plane's loader (deploy spec v0.7 section 7): refuses to start when a signing secret is present, whatever
 * the deploy flag, and reads the wallet-creation block. Workers keep loadConfig.
 */
export function loadHttpConfig(env: Env): PlaneConfig {
  const present = SIGNING_SECRETS.filter((n) => (env[n]?.trim() ?? '') !== '');
  if (present.length) {
    throw new ConfigError(`${present.join(' and ')} must not be set for the HTTP plane; run it with its own environment file`);
  }
  const base = loadConfig(env);
  return { ...base, walletProvisioner: provisionerConfig(env), ownerActionsEnabled: env.OWNER_ACTIONS_ENABLED === '1' };
}

function provisionerConfig(env: Env): WalletProvisionerConfig | null {
  const v = PROVISIONER_VARS.map((n) => env[n]?.trim() ?? '');
  const set = v.filter((x) => x !== '').length;
  if (set === 0) return null;
  if (set !== PROVISIONER_VARS.length) {
    throw new ConfigError(`wallet provisioner settings are incomplete: ${PROVISIONER_VARS.filter((_, i) => v[i] === '').join(', ')} not set`);
  }
  const [privyAppId, privyAppSecret, privyPolicyId, privyOwnerQuorumId, privySignerQuorumId, feePayerAddress] = v as [string, string, string, string, string, string];
  if (privyOwnerQuorumId === privySignerQuorumId) throw new ConfigError('PRIVY_OWNER_QUORUM_ID and PRIVY_SIGNER_QUORUM_ID must differ');
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(feePayerAddress)) throw new ConfigError('FEE_PAYER_ADDRESS must be a Solana address');
  return { privyAppId, privyAppSecret, privyPolicyId, privyOwnerQuorumId, privySignerQuorumId, feePayerAddress };
}

function phoenixSessionConfig(env: Env, phoenixApiUrl: string): PhoenixSessionEnv {
  const off = (offReason: string): PhoenixSessionEnv => ({ keys: null, offReason });
  const raw = env.PHOENIX_SESSION_KEY?.trim() ?? '';
  if (raw === '') return off('PHOENIX_SESSION_KEY is unset');
  if (phoenixApiUrl !== PINNED_PHOENIX_API) return off('PHOENIX_API_URL is not the pinned Phoenix host');
  if (Object.keys(env).some((k) => k.startsWith('PHOENIX_DEBUG'))) return off('a PHOENIX_DEBUG variable is set');
  let current;
  try {
    current = parseSessionKey(raw);
  } catch {
    return off('PHOENIX_SESSION_KEY is not 32 bytes of canonical base64');
  }
  const prevRaw = env.PHOENIX_SESSION_KEY_PREVIOUS?.trim() ?? '';
  let previous = null;
  if (prevRaw !== '') {
    try {
      previous = parseSessionKey(prevRaw);
    } catch {
      return off('PHOENIX_SESSION_KEY_PREVIOUS is not 32 bytes of canonical base64');
    }
    if (previous.id === current.id) previous = null;
  }
  return { keys: { current, previous }, offReason: null };
}

/** What may be logged about the config: presence only, never values (RPC URLs carry keys). */
export function describeConfig(c: PlaneConfig): Record<string, string | number | boolean> {
  return {
    port: c.port,
    network: c.network,
    solanaRpc: c.solanaRpcUrl ? 'set' : 'unset',
    signer: c.signer ? 'set' : 'unset',
    walletProvisioner: c.walletProvisioner ? 'set' : 'unset',
    ownerActions: c.ownerActionsEnabled,
    phoenixSession: c.phoenixSession.keys ? 'key set' : 'off',
    database: c.databaseUrl ? 'postgres' : 'memory',
    neutralCarry: c.flags.neutralCarry,
    grid: c.flags.grid,
    regime: c.flags.regime,
    futuresDca: c.flags.futuresDca === true,
    killSwitch: c.flags.killSwitch,
  };
}
