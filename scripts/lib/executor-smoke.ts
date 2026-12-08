// Live smoke for the agent executor (docs/specs/executor.md section 8). The CLI is scripts/executor-smoke.ts; this
// module holds the logic with its dependencies injected, so the offline tests run it with fakes.
//
// Modes:
// - dry run (default): reads the chain, reports readiness, then runs open_short, close_position and cancel_stops
//   through the REAL executor, signer and inspector up to the Privy call. In this mode Privy is a stub that throws,
//   the fee payer is an address with no key, and send always throws: nothing can be signed or sent. A step whose
//   state the account does not have yet (not delegated to the Privy wallet, no position, no stop) runs against a
//   labelled virtual state, and its simulation is reported as not meaningful.
// - --live (the operator's go): open_short for ONE lot of SOL with its position stop, a read-only probe that must
//   show the short and exactly one stop mapped to SOL, then flatten (close, cancel this market's stops), then a
//   final read that must show no position and no occupied conditional order index.
// - --cleanup [--live]: for a run that stopped half way. Live: the executor's flatten, through Privy. Dry: the two
//   steps through the stubs (shape check).
// - --reconcile: settles the journal's open attempts from the chain. Signs and sends nothing.
//
// The journal is a write-through file (memory store plus a synchronous write on every change), so an attempt's
// signature is on disk before its send. A live run refuses to start while the journal holds an open attempt.
// Never prints a secret or the RPC URL.
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { address, createSolanaRpc } from '@solana/kit';
import { getConditionalOrderCollectionDecoder, type PhoenixClient, Side } from '@ellipsis-labs/rise';
import type { ChainRpc, SimulationResult, WaitOptions } from '../../src/chain/sender.ts';
import { createChainRpc } from '../../src/chain/sender.ts';
import { loadConfig } from '../../src/config/env.ts';
import type { Market } from '../../src/domain/markets.ts';
import { createAgentExecutor, type AgentExecutor, type MarkSource, type StepOutcome, type FlattenResult } from '../../src/executor/executor.ts';
import { unavailableSwapSource } from '../../src/executor/swap.ts';
import { parseScaled, formatScaled } from '../../src/lib/decimal.ts';
import { type FeePayer, loadFeePayer } from '../../src/signer/privy/fee-payer.ts';
import { createPrivyApi, type PrivyApi, type PrivyCredentials } from '../../src/signer/privy/privy-client.ts';
import { createPrivyAgentSigner } from '../../src/signer/privy/signer.ts';
import { MAX_COMPUTE_UNIT_PRICE } from '../../src/signer/privy/types.ts';
import { type AttemptStatus, createMemoryExecutionStore, type ExecutionStore, OPEN_STATUSES, type TxAttempt } from '../../src/store/execution.ts';
import { createMemoryStore } from '../../src/store/memory.ts';
import { type AgentMarket, createAgentBuilders } from '../../src/venue/phoenix/agent-builders.ts';
import { type ChainTraderState, createAccountRpc, createChainTraderReader, type TraderReader } from '../../src/venue/phoenix/chain-trader.ts';
import { createPhoenixInspector } from '../../src/venue/phoenix/inspect.ts';
import { createReadClient, createRisePhoenixReader } from '../../src/venue/phoenix/reader.ts';

export const SMOKE_AGENT_ID = 'executor-smoke';
export const SMOKE_MARKET: Market = 'SOL';
/** One base lot (0.01 SOL on 2026-12-04). Fixed: there is no size option. */
export const SMOKE_LOTS = 1n;
/** G3's values: 100 bps price limit, stop trigger 25 % above the mark, 100 bps stop slippage. */
export const SMOKE_SLIPPAGE_BPS = 100;
export const SMOKE_STOP_PCT = 25n;
export const SMOKE_STOP_SLIPPAGE_BPS = 100;
/** The fee payer needs at least 0.01 SOL before a live run (three transactions cost far less). */
export const MIN_FEE_PAYER_LAMPORTS = 10_000_000n;
export const DEFAULT_CU_PRICE = 100_000n;
/** Compute units assumed when a dry-run step's simulation fails against a virtual state (shape check only). */
const NOMINAL_UNITS = 200_000;
const PHOENIX_API = 'https://perp-api.phoenix.trade';
const PUBLIC_RPC = 'https://api.mainnet-beta.solana.com';
const ALL_STATUSES: readonly AttemptStatus[] = ['prepared', 'refused', 'sending', 'confirmed', 'failed_on_chain', 'expired', 'unknown', 'abandoned'];

export const solscan = (sig: string): string => `https://solscan.io/tx/${sig}`;

/** A refusal before anything is built: bad options, missing settings, a dirty journal. Messages never hold values. */
export class SmokeRefusal extends Error {
  override readonly name = 'SmokeRefusal';
}

/** Thrown by the dry-run stubs; never reaches the operator as a failure. */
class DryRunStop extends Error {
  override readonly name = 'DryRunStop';
}

// ---------- options ----------

export type SmokeMode = 'dry' | 'live' | 'cleanup-dry' | 'cleanup-live' | 'reconcile';
export const isLiveMode = (m: SmokeMode): boolean => m === 'live' || m === 'cleanup-live';

export interface SmokeArgs {
  readonly mode: SmokeMode;
  readonly envFile: string | null;
  readonly cuPrice: bigint;
}

export function parseSmokeArgs(argv: readonly string[]): SmokeArgs {
  let live = false;
  let cleanup = false;
  let reconcile = false;
  let envFile: string | null = null;
  let cuPrice = DEFAULT_CU_PRICE;
  for (const arg of argv) {
    if (arg === '--live') live = true;
    else if (arg === '--cleanup') cleanup = true;
    else if (arg === '--reconcile') reconcile = true;
    else if (arg.startsWith('--env-file=')) {
      envFile = arg.slice('--env-file='.length).trim();
      if (envFile === '') throw new SmokeRefusal('--env-file needs a path');
    } else if (arg.startsWith('--cu-price=')) {
      const v = arg.slice('--cu-price='.length);
      if (!/^[0-9]{1,7}$/.test(v)) throw new SmokeRefusal('--cu-price must be an integer (micro-lamports per compute unit)');
      cuPrice = BigInt(v);
      if (cuPrice > MAX_COMPUTE_UNIT_PRICE) throw new SmokeRefusal(`--cu-price is above the cap of ${MAX_COMPUTE_UNIT_PRICE}`);
    } else {
      throw new SmokeRefusal(`unknown option ${arg.split('=')[0]}; options: --live --cleanup --reconcile --env-file=<path> --cu-price=<n>`);
    }
  }
  if (reconcile && (live || cleanup)) throw new SmokeRefusal('--reconcile signs and sends nothing: use it alone');
  const mode: SmokeMode = reconcile ? 'reconcile' : cleanup ? (live ? 'cleanup-live' : 'cleanup-dry') : live ? 'live' : 'dry';
  return { mode, envFile, cuPrice };
}

// ---------- settings ----------

type Env = Readonly<Record<string, string | undefined>>;

export interface SmokeSettings {
  readonly owner: string;
  readonly walletAddress: string;
  /** Required in live modes and reconcile (they write the file journal); dry runs may use a placeholder. */
  readonly walletId: string | null;
  /** GATE_FEE_PAYER_ADDRESS: required outside live modes; in live modes it must match the loaded key when set. */
  readonly feePayerAddress: string | null;
  readonly rpcUrl: string;
  readonly rpcLabel: string;
  readonly apiUrl: string;
  readonly killSwitch: boolean;
}

function addressVar(env: Env, name: string, required: boolean): string | null {
  const raw = env[name]?.trim() ?? '';
  if (raw === '') {
    if (required) throw new SmokeRefusal(`${name} is not set (pass --env-file=<path to the repository root .env>)`);
    return null;
  }
  try {
    return String(address(raw));
  } catch {
    throw new SmokeRefusal(`${name} is not a valid Solana address`);
  }
}

export function readSmokeSettings(env: Env, mode: SmokeMode): SmokeSettings {
  const live = isLiveMode(mode);
  const owner = addressVar(env, 'GATE_OWNER_ADDRESS', true) as string;
  const walletAddress = addressVar(env, 'GATE_PRIVY_WALLET_ADDRESS', true) as string;
  const walletId = env.GATE_PRIVY_WALLET_ID?.trim() || null;
  // Live modes and reconcile write the file journal, which stores the wallet: never a placeholder there.
  if ((live || mode === 'reconcile') && walletId === null) throw new SmokeRefusal('GATE_PRIVY_WALLET_ID is not set');
  const feePayerAddress = addressVar(env, 'GATE_FEE_PAYER_ADDRESS', !live);
  if (owner === walletAddress) throw new SmokeRefusal('GATE_OWNER_ADDRESS and GATE_PRIVY_WALLET_ADDRESS must differ');
  if (feePayerAddress !== null && (feePayerAddress === owner || feePayerAddress === walletAddress)) {
    throw new SmokeRefusal('the fee payer must differ from the owner and the Privy wallet');
  }
  const customRpc = env.SOLANA_RPC_URL?.trim() || env.GATE_RPC_URL?.trim() || '';
  if (live && customRpc === '') throw new SmokeRefusal('live modes need SOLANA_RPC_URL or GATE_RPC_URL (Helius), not the public RPC');
  const rpcUrl = customRpc || PUBLIC_RPC;
  if (!rpcUrl.startsWith('https://')) throw new SmokeRefusal('the RPC URL must use https');
  const apiUrl = (env.PHOENIX_API_URL?.trim() || PHOENIX_API).replace(/\/+$/, '');
  if (live && apiUrl !== PHOENIX_API) throw new SmokeRefusal(`live modes use only ${PHOENIX_API} (PHOENIX_API_URL is set to something else)`);
  // The plane's own rule for KILL_SWITCH (engaged unless unset, empty or "0"); only that variable is passed in.
  const killSwitch = loadConfig({ KILL_SWITCH: env.KILL_SWITCH }).flags.killSwitch;
  return {
    owner, walletAddress, walletId, feePayerAddress, rpcUrl, apiUrl, killSwitch,
    rpcLabel: customRpc ? 'custom RPC (not printed)' : 'public mainnet RPC',
  };
}

export interface LiveSecrets {
  readonly privy: PrivyCredentials;
  readonly config: { readonly policyId: string; readonly ownerQuorumId: string; readonly signerQuorumId: string };
  readonly feePayerSecret: string;
  /** Where the fee payer key came from, for the banner (never its value). */
  readonly feePayerSource: string;
}

const PRIVY_VARS = ['PRIVY_APP_ID', 'PRIVY_APP_SECRET', 'PRIVY_AUTHORIZATION_KEY', 'PRIVY_POLICY_ID', 'PRIVY_OWNER_QUORUM_ID', 'PRIVY_SIGNER_QUORUM_ID'] as const;

/**
 * Live modes only. The fee payer key is FEE_PAYER_SECRET, else the key file GATE_FEE_PAYER_KEYPAIR (absolute, or
 * relative to the env file's directory), else <env file directory>/.gates/fee-payer.local.json. Never a path
 * relative to the current directory: the worktree has no key files.
 */
export function readLiveSecrets(env: Env, envDir: string | null, readFile: (path: string) => string): LiveSecrets {
  const v = PRIVY_VARS.map((n) => env[n]?.trim() ?? '');
  const missing = PRIVY_VARS.filter((_, i) => v[i] === '');
  if (missing.length > 0) throw new SmokeRefusal(`live modes need ${missing.join(', ')}`);
  const [appId, appSecret, authorizationKey, policyId, ownerQuorumId, signerQuorumId] = v as [string, string, string, string, string, string];
  if (ownerQuorumId === signerQuorumId) throw new SmokeRefusal('PRIVY_OWNER_QUORUM_ID and PRIVY_SIGNER_QUORUM_ID must differ');
  let feePayerSecret = env.FEE_PAYER_SECRET?.trim() ?? '';
  let feePayerSource = 'FEE_PAYER_SECRET';
  if (feePayerSecret === '') {
    const declared = env.GATE_FEE_PAYER_KEYPAIR?.trim() ?? '';
    let path: string;
    if (declared !== '' && isAbsolute(declared)) path = declared;
    else if (envDir === null) throw new SmokeRefusal('no FEE_PAYER_SECRET: pass --env-file so the fee payer key file can be found next to it');
    else path = join(envDir, declared !== '' ? declared : join('.gates', 'fee-payer.local.json'));
    try {
      feePayerSecret = readFile(path);
    } catch {
      throw new SmokeRefusal('the fee payer key file cannot be read (set FEE_PAYER_SECRET or GATE_FEE_PAYER_KEYPAIR)');
    }
    feePayerSource = declared !== '' ? 'GATE_FEE_PAYER_KEYPAIR' : '.gates/fee-payer.local.json next to the env file';
  }
  return { privy: { appId, appSecret, authorizationKey }, config: { policyId, ownerQuorumId, signerQuorumId }, feePayerSecret, feePayerSource };
}

// ---------- the write-through file journal ----------

interface JournalFile {
  readonly version: 1;
  readonly wallets: readonly { owner: string; walletId: string; address: string }[];
  readonly attempts: readonly TxAttempt[];
}

function parseJournal(text: string): JournalFile {
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    throw new SmokeRefusal('the journal file is not valid JSON: do not delete it; check it by hand');
  }
  const f = j as Partial<JournalFile>;
  if (f?.version !== 1 || !Array.isArray(f.wallets) || !Array.isArray(f.attempts) ||
      !f.attempts.every((a) => typeof a?.attemptKey === 'string' && ALL_STATUSES.includes(a.status))) {
    throw new SmokeRefusal('the journal file has an unexpected shape: do not delete it; check it by hand');
  }
  return f as JournalFile;
}

/**
 * One process at a time may hold the journal (live modes and reconcile): an exclusive lock file next to it, created
 * with O_EXCL. A second run is refused; a lock left by a crashed run is removed by hand after checking no run is on.
 */
export function acquireJournalLock(path: string): () => void {
  mkdirSync(dirname(path), { recursive: true });
  const lock = `${path}.lock`;
  let fd: number;
  try {
    fd = openSync(lock, 'wx');
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    if (code === 'EEXIST') throw new SmokeRefusal(`another smoke run holds the journal (${lock}). If none is running, delete that file and run again.`);
    throw new SmokeRefusal(`cannot create the journal lock file (${typeof code === 'string' ? code : 'error'}): ${lock}`);
  }
  writeSync(fd, `${process.pid} ${new Date().toISOString()}\n`);
  closeSync(fd);
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    try {
      unlinkSync(lock);
    } catch {
      // already gone
    }
  };
}

/** Open attempts of the smoke agent in a journal file, read only (for the dry run). */
export function journalFileOpenAttempts(path: string): readonly TxAttempt[] {
  if (!existsSync(path)) return [];
  return parseJournal(readFileSync(path, 'utf8')).attempts.filter((a) => a.agentId === SMOKE_AGENT_ID && OPEN_STATUSES.includes(a.status));
}

/**
 * The memory journal plus a synchronous write of the whole journal after every change, before the call returns.
 * The executor journals `sending` with the signature before it sends, so the signature is on disk first. A failed
 * write throws, so the executor stops before the send.
 */
export async function openFileJournal(path: string): Promise<ExecutionStore> {
  const mem = createMemoryExecutionStore();
  const wallets: { owner: string; walletId: string; address: string }[] = [];
  if (existsSync(path)) {
    const f = parseJournal(readFileSync(path, 'utf8'));
    for (const w of f.wallets) {
      await mem.insertAgentWallet(w);
      wallets.push({ ...w });
    }
    try {
      for (const a of f.attempts) await mem.insertAttempt(a);
    } catch {
      // Two open attempts for one agent, or a repeated key: never pick one silently.
      throw new SmokeRefusal('the journal file holds conflicting attempts: do not delete it; check it by hand');
    }
  }
  const persist = async (): Promise<void> => {
    const attempts = await mem.listAttempts({ statuses: ALL_STATUSES });
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.tmp`;
    // Flushed to the disk before the rename, so a power loss cannot leave a journal without the signature.
    const fd = openSync(tmp, 'w');
    try {
      writeSync(fd, JSON.stringify({ version: 1, wallets, attempts } satisfies JournalFile, null, 2) + '\n');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  };
  return {
    ...mem,
    async insertAgentWallet(w) {
      const r = await mem.insertAgentWallet(w);
      if (!wallets.some((x) => x.owner === r.owner)) wallets.push({ owner: r.owner, walletId: r.walletId, address: r.address });
      await persist();
      return r;
    },
    async insertAttempt(a) {
      await mem.insertAttempt(a);
      await persist();
    },
    async updateAttempt(key, expected, patch) {
      const r = await mem.updateAttempt(key, expected, patch);
      await persist();
      return r;
    },
  };
}

// ---------- the runtime ----------

export interface SimDetail {
  readonly ok: boolean;
  readonly unitsConsumed: number | null;
  readonly err: string | null;
  readonly logsTail: readonly string[];
}

export interface SimRecord extends SimDetail {
  /** Run against a virtual state (dry run): the result says nothing about the live run. */
  readonly virtual: boolean;
}

/** The conditional order at one index, decoded straight from the account bytes (independent of the reader). */
export interface DecodedStop {
  readonly index: number;
  readonly orderActive: boolean;
  readonly assetId: number;
  readonly usePercent: boolean;
  readonly percent: number;
  /** The greater-than trigger (a short's stop): active flag, trade side (0 = buy), trigger and execution ticks. */
  readonly greaterActive: boolean;
  readonly tradeSide: number;
  readonly triggerTicks: bigint;
  readonly executionTicks: bigint;
  /** The less-than trigger must stay inactive for a short's stop. */
  readonly lessActive: boolean;
}

export function decodeStopAt(conditionalOrdersBase64: string, index: number): DecodedStop | null {
  const c = getConditionalOrderCollectionDecoder().decode(Buffer.from(conditionalOrdersBase64, 'base64'));
  const o = c.orders[index];
  if (!o) return null;
  return {
    index, orderActive: o.isActive, assetId: Number(o.assetId), usePercent: o.usePercent, percent: Number(o.percent),
    greaterActive: o.greaterTriggerOrder.isActive, tradeSide: Number(o.greaterTriggerOrder.tradeSide),
    triggerTicks: BigInt(o.greaterTriggerOrder.triggerPrice), executionTicks: BigInt(o.greaterTriggerOrder.executionPrice),
    lessActive: o.lessTriggerOrder.isActive,
  };
}

export interface ProbeResult {
  readonly state: ChainTraderState;
  /** Public account bytes (base64) the read used, by address. */
  readonly accounts: Readonly<Record<string, string | null>>;
  readonly minContextSlot: bigint;
  /** The order at the one occupied index, decoded from the captured bytes; null when there is not exactly one. */
  readonly decodedStop: DecodedStop | null;
}

export interface RuntimeParts {
  readonly mode: SmokeMode;
  readonly owner: string;
  readonly walletAddress: string;
  readonly walletId: string | null;
  /** The fee payer's address (live: the loaded key's). */
  readonly feePayerAddress: string;
  readonly client: PhoenixClient;
  readonly chain: ChainRpc;
  readonly simulateDetailed?: (wireBase64: string) => Promise<SimDetail>;
  readonly traders: TraderReader;
  readonly probe: (minContextSlot: bigint) => Promise<ProbeResult>;
  readonly marks: MarkSource;
  readonly feePayerLamports: () => Promise<bigint>;
  /** Live modes and reconcile: the file journal. Dry modes: a fresh memory journal (the file is never written). */
  readonly journal: ExecutionStore;
  /** Open attempts in the live journal (dry modes read the file without writing it). */
  readonly liveJournalOpen: () => Promise<readonly TxAttempt[]>;
  readonly killSwitch: boolean;
  readonly computeUnitPrice: bigint;
  /** Live modes only; null in dry modes and reconcile. */
  readonly signing: { readonly privy: PrivyApi; readonly feePayer: FeePayer; readonly config: LiveSecrets['config'] } | null;
  readonly log: (line: string) => void;
  /** Called once after the live probe: the fixture when it passed, the out directory otherwise. */
  readonly saveProbe: (p: ProbeResult, passed: boolean, expected: { readonly triggerTicks: bigint; readonly executionTicks: bigint }) => void;
  readonly wait?: WaitOptions;
  /** Releases the journal lock (live modes and reconcile). */
  readonly close?: () => void;
}

export interface SmokeRuntime {
  readonly parts: RuntimeParts;
  readonly executor: AgentExecutor;
  readonly market: AgentMarket;
  /** The ticks the executor binds for a stop at this trigger (the same SDK conversion and rounding). */
  stopTicks(triggerMicro: bigint): { readonly triggerTicks: bigint; readonly executionTicks: bigint };
  readonly simulations: SimRecord[];
  /** Dry modes only. */
  readonly dry: {
    setOverlay(o: Partial<ChainTraderState> | null): void;
    /** Whether the signer reached the Privy call since the last take, then resets it. */
    takePrivyReached(): boolean;
  } | null;
}

export async function assembleRuntime(parts: RuntimeParts): Promise<SmokeRuntime> {
  const dryMode = parts.mode === 'dry' || parts.mode === 'cleanup-dry';
  if (isLiveMode(parts.mode) !== (parts.signing !== null)) throw new Error('signing keys are loaded in live modes only');
  if (parts.signing && parts.signing.feePayer.address !== parts.feePayerAddress) throw new SmokeRefusal('the fee payer key does not match GATE_FEE_PAYER_ADDRESS');
  if (parts.feePayerAddress === parts.owner || parts.feePayerAddress === parts.walletAddress) {
    throw new SmokeRefusal('the fee payer must differ from the owner and the Privy wallet');
  }
  let privyReached = false;
  let overlay: Partial<ChainTraderState> | null = null;
  const simulations: SimRecord[] = [];

  // Without signing keys, Privy is a stub that throws and the fee payer has no key: nothing can be signed.
  const privy: PrivyApi = parts.signing?.privy ?? {
    async createSolanaWallet() {
      throw new DryRunStop('no wallet is created by the smoke');
    },
    async signSolanaTransaction() {
      privyReached = true;
      throw new DryRunStop('dry run: Privy is not called');
    },
  };
  const feePayer: FeePayer = parts.signing?.feePayer ?? {
    address: parts.feePayerAddress,
    async sign() {
      throw new DryRunStop('dry run: the fee payer has no key');
    },
  };
  const raw = parts.chain;
  const chain: ChainRpc = {
    ...raw,
    async simulate(wire): Promise<SimulationResult> {
      const d: SimDetail = parts.simulateDetailed
        ? await parts.simulateDetailed(wire)
        : { ...(await raw.simulate(wire)), err: null, logsTail: [] };
      const virtual = overlay !== null;
      simulations.push({ ...d, virtual });
      // Against a virtual state a failure is expected; the shape checks (signer, inspector) still run.
      if (!d.ok && virtual) return { ok: true, unitsConsumed: NOMINAL_UNITS };
      return { ok: d.ok, unitsConsumed: d.unitsConsumed };
    },
    // Only live modes can send.
    send: parts.signing ? (wire) => raw.send(wire) : async () => {
      throw new DryRunStop('nothing is sent outside live modes');
    },
  };
  const traders: TraderReader = dryMode
    ? { async read(owner, opts) { const s = await parts.traders.read(owner, opts); return overlay ? { ...s, ...overlay } : s; } }
    : parts.traders;
  const base = parts.journal;
  const journal: ExecutionStore = {
    ...base,
    async updateAttempt(key, expected, patch) {
      const r = await base.updateAttempt(key, expected, patch);
      // Printed after the journal holds the signature and before the executor's single send.
      if (r.status === 'sending' && r.signature) parts.log(`  signed (fee payer and Privy); journaled; sending once: ${r.signature}\n  ${solscan(r.signature)}`);
      return r;
    },
  };

  const t = new Date().toISOString();
  const store = createMemoryStore();
  await store.insertAgent({
    agentId: SMOKE_AGENT_ID, owner: parts.owner, portfolioIndex: 0, subaccountIndex: 0, agentKey: parts.walletAddress,
    state: 'running', heldReason: null, strategyId: 'neutral-carry', market: SMOKE_MARKET, preset: 'standard', params: {},
    depositedMicro: 0n, createdAt: t, startedAt: t, stoppedAt: null, updatedAt: t,
  });
  // The wallet G6 created (owner Q, policy P, signer S); ensureAgentWallet is never called (it would create another).
  const existing = await journal.getAgentWallet(parts.owner);
  const walletId = parts.walletId ?? existing?.walletId ?? 'not-used-without-signing';
  const stored = await journal.insertAgentWallet({ owner: parts.owner, walletId, address: parts.walletAddress });
  if (stored.walletId !== walletId || stored.address !== parts.walletAddress) {
    throw new SmokeRefusal('the journal holds another Privy wallet for this owner: check GATE_PRIVY_WALLET_ID and GATE_PRIVY_WALLET_ADDRESS');
  }

  const builders = createAgentBuilders(parts.client);
  const signer = createPrivyAgentSigner({
    privy, feePayer, inspector: createPhoenixInspector(parts.client), executionStore: journal, agents: store, chain,
    killSwitch: () => parts.killSwitch,
    config: parts.signing?.config ?? { policyId: 'unused', ownerQuorumId: 'unused-q', signerQuorumId: 'unused-s' },
  });
  const executor = createAgentExecutor({
    store, executionStore: journal, signer, builders, traders, chain, marks: parts.marks, swaps: unavailableSwapSource,
    feePayer: feePayer.address, computeUnitPrice: parts.computeUnitPrice, killSwitch: () => parts.killSwitch,
    // The journal is the write-through file above (live) or a throwaway memory store (dry runs).
    allowMemoryStore: true,
    ...(parts.wait ? { wait: parts.wait } : {}),
  });
  const market = await builders.market(SMOKE_MARKET);
  return {
    parts, executor, market, simulations,
    stopTicks(triggerMicro) {
      // The executor's own conversion (executor.ts, stopTicks): a buy rounds down, execution = trigger plus slippage.
      const bps = 10_000n;
      const exec = (triggerMicro * (bps + BigInt(SMOKE_STOP_SLIPPAGE_BPS)) + bps - 1n) / bps;
      return { triggerTicks: builders.priceToTicks(market, triggerMicro, 'buy'), executionTicks: builders.priceToTicks(market, exec, 'buy') };
    },
    dry: dryMode
      ? {
          setOverlay(o) { overlay = o; },
          takePrivyReached() { const r = privyReached; privyReached = false; return r; },
        }
      : null,
  };
}

// ---------- readiness ----------

export interface Check {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
}

export async function readiness(rt: SmokeRuntime, s: ChainTraderState): Promise<Check[]> {
  const p = rt.parts;
  const lamports = await p.feePayerLamports();
  const open = await p.liveJournalOpen();
  const pa = s.positionAuthority;
  return [
    { name: 'trader account exists', ok: s.exists, detail: s.traderAddress },
    { name: 'owner is the trader authority', ok: s.authority === p.owner, detail: s.authority ?? 'none' },
    {
      name: 'delegated to the Privy wallet', ok: pa === p.walletAddress,
      detail: pa === p.walletAddress ? p.walletAddress : `position authority is ${pa === p.owner ? 'the owner' : pa ?? 'none'}`,
    },
    { name: 'no position in any market', ok: s.positions.size === 0, detail: describePositions(s) },
    { name: 'no conditional order', ok: s.occupiedConditionalOrderIndices.length === 0, detail: `occupied indices [${s.occupiedConditionalOrderIndices.join(', ')}]` },
    { name: 'no spot collateral', ok: s.spotCollateral.size === 0, detail: s.spotCollateral.size === 0 ? 'none' : `${s.spotCollateral.size} asset(s)` },
    { name: 'fee payer funded', ok: lamports >= MIN_FEE_PAYER_LAMPORTS, detail: `${formatScaled(lamports, 9)} SOL (at least ${formatScaled(MIN_FEE_PAYER_LAMPORTS, 9)})` },
    { name: 'kill switch off', ok: !p.killSwitch, detail: p.killSwitch ? 'KILL_SWITCH is engaged' : 'off' },
    { name: 'journal has no open attempt', ok: open.length === 0, detail: open.length === 0 ? 'clear' : `${open.length} open: run --reconcile` },
  ];
}

function describePositions(s: ChainTraderState): string {
  if (s.positions.size === 0) return 'flat';
  return [...s.positions].map(([asset, lots]) => `asset ${asset}: ${lots} lots`).join(', ');
}

function printChecks(rt: SmokeRuntime, checks: readonly Check[]): void {
  for (const c of checks) rt.parts.log(`  [${c.ok ? 'ok' : '--'}] ${c.name}: ${c.detail}`);
}

async function stopTrigger(rt: SmokeRuntime): Promise<{ mark: bigint; trigger: bigint }> {
  const s = await rt.parts.marks.read(SMOKE_MARKET);
  const mark = parseScaled(s.markPrice, 6);
  if (mark === null || mark <= 0n) throw new SmokeRefusal('the SOL mark price is unusable');
  return { mark, trigger: (mark * (100n + SMOKE_STOP_PCT)) / 100n };
}

const usd = (micro: bigint): string => formatScaled(micro, 6);

function outcomeText(o: StepOutcome): string {
  switch (o.status) {
    case 'confirmed': return `confirmed at slot ${o.slot}: ${o.signature}`;
    case 'failed_on_chain': return `FAILED ON CHAIN: ${o.signature}`;
    case 'expired': return `expired (nothing landed): ${o.signature}`;
    case 'reconcile_pending': return `NOT SETTLED YET${o.signature ? `: ${o.signature}` : ''}`;
    case 'skipped': return 'nothing to do';
    case 'refused': return `refused: ${o.reason}`;
    case 'simulation_failed': return 'simulation failed (nothing journaled or sent)';
  }
}

// ---------- dry run ----------

export interface DryStep {
  readonly step: string;
  readonly virtual: boolean;
  /** Built, simulated, journaled, and every signer check and the inspector passed; stopped at the Privy call. */
  readonly shapePassed: boolean;
  readonly outcome: StepOutcome | { readonly status: 'error'; readonly error: string };
  readonly simulation: SimRecord | null;
}

export interface DryReport {
  readonly checks: readonly Check[];
  /** The go signal: every check passed, every step passed its shape check, and open_short simulated against the real account. */
  readonly ready: boolean;
  readonly steps: readonly DryStep[];
}

export async function runDry(rt: SmokeRuntime): Promise<DryReport> {
  const { parts: p, dry } = rt;
  if (!dry) throw new Error('runDry needs a dry runtime');
  const real = await p.traders.read(p.owner);
  const checks = await readiness(rt, real);
  p.log('Readiness for --live:');
  printChecks(rt, checks);
  const { mark, trigger } = await stopTrigger(rt);
  p.log(`SOL mark ${usd(mark)}; the live run shorts ${SMOKE_LOTS} lot with a ${SMOKE_SLIPPAGE_BPS} bps price limit and a stop at ${usd(trigger)} (+${SMOKE_STOP_PCT} %).`);

  const delegated = real.exists && real.authority === p.owner && real.positionAuthority === p.walletAddress;
  const flat = real.positions.size === 0 && real.occupiedConditionalOrderIndices.length === 0 && real.spotCollateral.size === 0;
  const asDelegated: Partial<ChainTraderState> = {
    exists: true, authority: p.owner, positionAuthority: p.walletAddress,
    positions: new Map(), spotCollateral: new Map(), occupiedConditionalOrderIndices: [], stops: new Map(),
  };
  const plan: { step: string; overlay: Partial<ChainTraderState> | null; run: () => Promise<StepOutcome> }[] = [
    {
      step: 'open_short', overlay: delegated && flat ? null : asDelegated,
      run: () => rt.executor.runStep(SMOKE_AGENT_ID, { kind: 'open_short', lots: SMOKE_LOTS, slippageBps: SMOKE_SLIPPAGE_BPS, stopTriggerMicro: trigger, stopSlippageBps: SMOKE_STOP_SLIPPAGE_BPS }),
    },
    {
      step: 'close_position', overlay: { ...asDelegated, positions: new Map([[rt.market.assetId, -SMOKE_LOTS]]) },
      run: () => rt.executor.runStep(SMOKE_AGENT_ID, { kind: 'close_position', slippageBps: SMOKE_SLIPPAGE_BPS }),
    },
    {
      step: 'cancel_stops', overlay: { ...asDelegated, conditionalOrdersExists: true, occupiedConditionalOrderIndices: [1], stops: new Map([[1, rt.market.assetId]]) },
      run: () => rt.executor.runStep(SMOKE_AGENT_ID, { kind: 'cancel_stops' }),
    },
  ];
  const steps: DryStep[] = [];
  for (const s of plan) {
    dry.setOverlay(s.overlay);
    dry.takePrivyReached();
    const simsBefore = rt.simulations.length;
    let outcome: DryStep['outcome'];
    try {
      outcome = await s.run();
    } catch (err) {
      outcome = { status: 'error', error: errorName(err) };
    } finally {
      dry.setOverlay(null);
    }
    const reached = dry.takePrivyReached();
    const shapePassed = reached && outcome.status === 'refused' && outcome.reason === 'sign_privy_unavailable';
    const simulation = rt.simulations.length > simsBefore ? rt.simulations[rt.simulations.length - 1] ?? null : null;
    steps.push({ step: s.step, virtual: s.overlay !== null, shapePassed, outcome, simulation });
  }
  p.log('Steps (real executor, signer and inspector; Privy, the fee payer key and send are stubs):');
  for (const s of steps) {
    const shape = s.shapePassed ? 'built, simulated, journaled, all signer checks and the inspector passed; stopped before Privy' : `FAILED: ${'reason' in s.outcome ? s.outcome.reason : s.outcome.status === 'error' ? s.outcome.error : s.outcome.status}`;
    const sim = s.simulation
      ? `simulation ${s.simulation.ok ? 'ok' : 'failed'}${s.virtual ? ' (virtual state: not meaningful)' : ''}${s.simulation.err ? `, error ${s.simulation.err}` : ''}`
      : 'no simulation';
    p.log(`  ${s.step}: ${shape}; ${sim}`);
    if (s.simulation && !s.simulation.ok && !s.virtual) for (const line of s.simulation.logsTail) p.log(`      ${line}`);
  }
  const openStep = steps[0];
  const ready = checks.every((c) => c.ok) && steps.every((s) => s.shapePassed) &&
    openStep !== undefined && !openStep.virtual && openStep.simulation?.ok === true;
  if (!delegated) {
    p.log(`Not ready. Next: from the main checkout, delegate to the Privy wallet and deposit (operator's go):\n  npm run gate:g2 -- --agent=${p.walletAddress} --usdc=3 --deposit-again --live\nthen run this dry run again: open_short is then simulated against the real account.`);
  } else if (ready) {
    p.log('Ready. The live run is: npm run smoke:executor -- --env-file=<root .env> --live');
  } else {
    p.log('Not ready: a check or a step above failed. Do not run --live until this dry run says Ready.');
  }
  return { checks, ready, steps };
}

// ---------- live run ----------

export interface LiveReport {
  readonly ok: boolean;
  readonly stoppedAt: 'preflight' | 'open_short' | 'probe' | 'flatten' | 'final_check' | null;
  readonly checks: readonly Check[];
  readonly open: StepOutcome | null;
  readonly probe: {
    readonly passed: boolean;
    readonly position: string;
    readonly indices: readonly number[];
    readonly mappedAsset: number | null;
    readonly expectedAsset: number;
    readonly decodedStop: DecodedStop | null;
    readonly expected: { readonly triggerTicks: bigint; readonly executionTicks: bigint };
  } | null;
  readonly flatten: FlattenResult | null;
  readonly final: { readonly positions: string; readonly indices: readonly number[] } | null;
  readonly guidance: string;
}

export async function runLive(rt: SmokeRuntime): Promise<LiveReport> {
  const p = rt.parts;
  if (p.mode !== 'live' || rt.dry) throw new Error('runLive needs a live runtime');
  const before = await p.traders.read(p.owner);
  const checks = await readiness(rt, before);
  p.log('Preflight:');
  printChecks(rt, checks);
  const empty = { open: null, probe: null, flatten: null, final: null };
  if (!checks.every((c) => c.ok)) {
    return { ok: false, stoppedAt: 'preflight', checks, ...empty, guidance: 'Nothing was built or sent. Fix the failed checks (the dry run prints the next command).' };
  }
  const { mark, trigger } = await stopTrigger(rt);
  p.log(`open_short: ${SMOKE_LOTS} lot of SOL, mark ${usd(mark)}, price limit ${SMOKE_SLIPPAGE_BPS} bps, stop at ${usd(trigger)} (+${SMOKE_STOP_PCT} %), stop slippage ${SMOKE_STOP_SLIPPAGE_BPS} bps.`);
  const open = await rt.executor.runStep(SMOKE_AGENT_ID, {
    kind: 'open_short', lots: SMOKE_LOTS, slippageBps: SMOKE_SLIPPAGE_BPS, stopTriggerMicro: trigger, stopSlippageBps: SMOKE_STOP_SLIPPAGE_BPS,
  });
  p.log(`  ${outcomeText(open)}`);
  if (open.status !== 'confirmed') {
    const guidance = open.status === 'reconcile_pending'
      ? 'The open may have landed. Run --reconcile; if it confirmed, run --cleanup --live.'
      : open.status === 'failed_on_chain'
        ? 'The transaction landed and failed: nothing opened (only fees spent). Check Solscan before anything else.'
        : 'Nothing was sent, or nothing landed. Nothing is open from this run.';
    return { ok: false, stoppedAt: 'open_short', checks, ...empty, open, guidance };
  }

  // The read-only probe: the short and exactly one stop, mapped to SOL (audit open point, executor spec section 3).
  // SOL's asset id is 0, so an empty or misread slot would also say 0: the order at the index is decoded again from
  // the captured bytes and must carry the exact trigger, execution price and side this run sent.
  const halted = 'The short (1 lot) and its stop are open. Run --cleanup (dry, then --live): it closes the position and keeps the stops unless the close leaves the account flat. ' +
    'Last resort: G7 --revoke-only --live, then G3b --cleanup or phoenix.trade with the owner wallet.';
  let pr: ProbeResult;
  try {
    pr = await p.probe(open.slot);
  } catch (err) {
    p.log(`Probe read failed: ${errorName(err)}`);
    return { ok: false, stoppedAt: 'probe', checks, open, probe: null, flatten: null, final: null, guidance: `Halted before flatten: the probe read failed. ${halted}` };
  }
  const expected = rt.stopTicks(trigger);
  const indices = pr.state.occupiedConditionalOrderIndices;
  const position = pr.state.positions.get(rt.market.assetId) ?? 0n;
  const first = indices[0];
  const mappedAsset = indices.length === 1 && first !== undefined ? pr.state.stops.get(first) ?? null : null;
  const d = pr.decodedStop;
  // A cancelled slot keeps its old contents (seen in the G3 fixture), so the order and its trigger must be active too.
  const stopMatches = d !== null && d.index === first && d.orderActive && d.greaterActive && !d.lessActive &&
    d.assetId === rt.market.assetId && d.tradeSide === Side.Bid &&
    d.triggerTicks === expected.triggerTicks && d.executionTicks === expected.executionTicks;
  const passed = pr.state.positions.size === 1 && position === -SMOKE_LOTS && indices.length === 1 && pr.state.stops.size === 1 &&
    mappedAsset === rt.market.assetId && stopMatches;
  const probe = { passed, position: describePositions(pr.state), indices: [...indices], mappedAsset, expectedAsset: rt.market.assetId, decodedStop: d, expected };
  p.log(`Probe at slot ${open.slot} or later: ${probe.position}; occupied indices [${indices.join(', ')}]; stop maps to asset ${mappedAsset ?? 'none'} (SOL is ${rt.market.assetId})`);
  p.log(`  decoded stop: ${d ? `index ${d.index}, asset ${d.assetId}, side ${d.tradeSide}, trigger ${d.triggerTicks} ticks, execution ${d.executionTicks} ticks, order active ${d.orderActive}, trigger active ${d.greaterActive}, size ${d.usePercent ? `${d.percent} %` : 'fixed'}` : 'none'}; sent trigger ${expected.triggerTicks}, execution ${expected.executionTicks}: ${passed ? 'PASSED' : 'FAILED'}`);
  try {
    p.saveProbe(pr, passed, expected);
  } catch (err) {
    p.log(`  could not write the probe bytes: ${errorName(err)}`); // the run goes on: the bytes are a record, not a gate
  }
  if (!passed) {
    return {
      ok: false, stoppedAt: 'probe', checks, open, probe, flatten: null, final: null,
      guidance: `Halted before flatten: cancel_stops and flatten only see stops mapped to SOL, so a misread stop could be left open. ${halted}`,
    };
  }

  p.log('flatten: close the position, then cancel the SOL stops');
  const flatten = await rt.executor.flatten(SMOKE_AGENT_ID, { restingOrders: false, slippageBps: SMOKE_SLIPPAGE_BPS });
  p.log(`  ${flatten.done ? 'done' : `NOT DONE at ${flatten.stoppedAt ?? 'read'}${flatten.outcome ? `: ${outcomeText(flatten.outcome)}` : ''}`}`);
  if (!flatten.done) {
    return {
      ok: false, stoppedAt: 'flatten', checks, open, probe, flatten, final: null,
      guidance: `Still open: position ${flatten.open.position}, stops ${flatten.open.stops}. Run --reconcile if anything is pending, then --cleanup --live.`,
    };
  }
  const slot = await p.journal.maxSettledSlot(SMOKE_AGENT_ID);
  const after = await p.traders.read(p.owner, slot === null ? {} : { minContextSlot: slot });
  const final = { positions: describePositions(after), indices: [...after.occupiedConditionalOrderIndices] };
  const clean = after.positions.size === 0 && after.occupiedConditionalOrderIndices.length === 0 && after.stops.size === 0;
  p.log(`Final read: ${final.positions}; occupied indices [${final.indices.join(', ')}]: ${clean ? 'clean' : 'NOT CLEAN'}`);
  if (!clean) {
    return {
      ok: false, stoppedAt: 'final_check', checks, open, probe, flatten, final,
      guidance: 'Flatten reported done but the raw account is not clean. Run --cleanup --live; last resort G7 --revoke-only --live, then G3b --cleanup.',
    };
  }
  return {
    ok: true, stoppedAt: null, checks, open, probe, flatten, final,
    guidance: 'Passed. The account is still delegated to the Privy wallet and holds the deposit: run G7 (npm run gate:g7 -- --live) from the main checkout to withdraw and revoke.',
  };
}

// ---------- cleanup ----------

export interface CleanupReport {
  readonly ok: boolean;
  /** Dry run only: each step through the stubs (shape check). */
  readonly steps: readonly { readonly step: string; readonly outcome: StepOutcome; readonly privyReached: boolean }[];
  /** Live only: the executor's flatten (close, then this market's stops, keeping the stops while a position is open). */
  readonly flatten: FlattenResult | null;
  readonly final: { readonly positions: string; readonly indices: readonly number[] } | null;
  readonly guidance: string;
}

export async function runCleanup(rt: SmokeRuntime): Promise<CleanupReport> {
  const p = rt.parts;
  if (p.mode !== 'cleanup-live' && p.mode !== 'cleanup-dry') throw new Error('runCleanup needs a cleanup runtime');
  const live = p.mode === 'cleanup-live';
  const none = { steps: [], flatten: null, final: null };
  const open = await p.liveJournalOpen();
  if (open.length > 0) {
    return { ok: false, ...none, guidance: `The journal has ${open.length} open attempt(s): run --reconcile first. ${live ? 'Nothing was sent.' : 'The live cleanup would refuse.'}` };
  }
  const s = await p.traders.read(p.owner);
  p.log(`Account: ${describePositions(s)}; occupied indices [${s.occupiedConditionalOrderIndices.join(', ')}]`);
  if (!s.exists || s.authority !== p.owner) return { ok: false, ...none, guidance: 'No trader account for this owner. Nothing was sent.' };
  if (s.positionAuthority !== p.walletAddress) {
    return {
      ok: false, ...none,
      guidance: 'The account is not delegated to the Privy wallet, so the agent cannot clean it. Use phoenix.trade with the owner wallet, or G3b --cleanup (owner-signed).',
    };
  }
  if (s.spotCollateral.size > 0) {
    return { ok: false, ...none, guidance: 'Spot collateral is held: closing the short would leave it unhedged, and the smoke has no swap. Nothing was sent. Use phoenix.trade with the owner wallet.' };
  }
  if (!live) {
    // Shape check only: each step through the stubs, against the account as it is.
    const steps: CleanupReport['steps'][number][] = [];
    for (const step of [{ kind: 'close_position', slippageBps: SMOKE_SLIPPAGE_BPS } as const, { kind: 'cancel_stops' } as const]) {
      rt.dry?.takePrivyReached();
      const outcome = await rt.executor.runStep(SMOKE_AGENT_ID, step);
      const privyReached = rt.dry?.takePrivyReached() ?? false;
      steps.push({ step: step.kind, outcome, privyReached });
      p.log(`  ${step.kind}: ${privyReached ? 'would be signed (dry run stopped before Privy)' : outcomeText(outcome)}`);
      if (!privyReached && outcome.status !== 'skipped') return { ok: false, steps, flatten: null, final: null, guidance: 'A step failed its shape check. Nothing was signed or sent.' };
    }
    return { ok: true, steps, flatten: null, final: null, guidance: 'Dry run: nothing was signed or sent. The live cleanup runs the executor\'s flatten.' };
  }
  // The product's stop path: it keeps the stops when a confirmed close left the position open (audit D1).
  const flatten = await rt.executor.flatten(SMOKE_AGENT_ID, { restingOrders: false, slippageBps: SMOKE_SLIPPAGE_BPS });
  p.log(`  flatten: ${flatten.done ? 'done' : `NOT DONE at ${flatten.stoppedAt ?? 'read'}${flatten.outcome ? `: ${outcomeText(flatten.outcome)}` : ''}`}`);
  if (!flatten.done) {
    return {
      ok: false, steps: [], flatten, final: null,
      guidance: `Still open: position ${flatten.open.position}, stops ${flatten.open.stops} (stops are kept while a position is open). Run --reconcile if anything is pending, then --cleanup --live again.`,
    };
  }
  const slot = await p.journal.maxSettledSlot(SMOKE_AGENT_ID);
  const after = await p.traders.read(p.owner, slot === null ? {} : { minContextSlot: slot });
  const final = { positions: describePositions(after), indices: [...after.occupiedConditionalOrderIndices] };
  const clean = after.positions.size === 0 && after.occupiedConditionalOrderIndices.length === 0 && after.stops.size === 0;
  p.log(`Final read: ${final.positions}; occupied indices [${final.indices.join(', ')}]`);
  return {
    ok: clean, steps: [], flatten, final,
    guidance: clean
      ? 'Clean. Run G7 (npm run gate:g7 -- --live) from the main checkout to withdraw and revoke.'
      : 'Not clean (a stop the agent cannot map, or a position in another market). Last resort: G7 --revoke-only --live, then G3b --cleanup or phoenix.trade.',
  };
}

// ---------- reconcile ----------

export async function runReconcile(rt: SmokeRuntime): Promise<{ readonly clear: boolean; readonly attempts: readonly TxAttempt[] }> {
  const p = rt.parts;
  const before = await p.journal.listAttempts({ agentId: SMOKE_AGENT_ID, statuses: OPEN_STATUSES });
  p.log(`Open attempts: ${before.length}`);
  const clear = await rt.executor.reconcile(SMOKE_AGENT_ID);
  const after: TxAttempt[] = [];
  for (const a of before) {
    const now = await p.journal.getAttempt(a.attemptKey);
    if (now) after.push(now);
    p.log(`  ${a.step} ${a.signature ?? '(never signed)'}: ${a.status} -> ${now?.status ?? 'missing'}`);
  }
  p.log(clear ? 'Clear: a live run may start.' : 'Still unsettled: run --reconcile again later. Never resend.');
  return { clear, attempts: after };
}

// ---------- real wiring (the CLI) ----------

export function errorName(err: unknown): string {
  const e = err as { name?: unknown; message?: unknown };
  const name = typeof e?.name === 'string' ? e.name : 'Error';
  const msg = typeof e?.message === 'string' ? e.message : String(err);
  return `${name}: ${msg.replace(/https?:\/\/\S+/g, '<url>').slice(0, 300)}`;
}

export interface RealPartsOptions {
  readonly mode: SmokeMode;
  readonly settings: SmokeSettings;
  readonly secrets: LiveSecrets | null;
  readonly cuPrice: bigint;
  readonly journalPath: string;
  readonly fixturePath: string;
  readonly outDir: string;
  readonly log: (line: string) => void;
}

/** The network-facing parts. Not covered offline; the logic that uses them is. */
export async function createRealParts(o: RealPartsOptions): Promise<RuntimeParts> {
  const { settings: st } = o;
  const client = createReadClient({ apiUrl: st.apiUrl, rpcUrl: st.rpcUrl });
  const rpc = createSolanaRpc(st.rpcUrl);
  const accountRpc = createAccountRpc(st.rpcUrl);
  const capture = new Map<string, string | null>();
  const reader = createChainTraderReader(client, {
    async getAccountBase64(addr, minContextSlot) {
      const bytes = await accountRpc.getAccountBase64(addr, minContextSlot);
      capture.set(addr, bytes ? Buffer.from(bytes).toString('base64') : null);
      return bytes;
    },
  });
  const phoenix = createRisePhoenixReader({ apiUrl: st.apiUrl, rpcUrl: st.rpcUrl }, client);
  const live = isLiveMode(o.mode);
  const signing = o.secrets
    ? { privy: createPrivyApi(o.secrets.privy), feePayer: await loadFeePayer(o.secrets.feePayerSecret), config: o.secrets.config }
    : null;
  if (live && !signing) throw new Error('live modes need the signing secrets');
  const feePayerAddress = signing?.feePayer.address ?? st.feePayerAddress;
  if (!feePayerAddress) throw new SmokeRefusal('GATE_FEE_PAYER_ADDRESS is not set');
  if (signing && st.feePayerAddress !== null && st.feePayerAddress !== signing.feePayer.address) {
    throw new SmokeRefusal('the fee payer key does not match GATE_FEE_PAYER_ADDRESS');
  }
  const fileJournal = live || o.mode === 'reconcile';
  // One process at a time on the journal (audit of the smoke, finding 3): held until the CLI calls close().
  const release = fileJournal ? acquireJournalLock(o.journalPath) : () => {};
  let journal: ExecutionStore;
  try {
    journal = fileJournal ? await openFileJournal(o.journalPath) : createMemoryExecutionStore();
  } catch (err) {
    release();
    throw err;
  }
  const writeJson = (path: string, value: unknown) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(value, jsonReplacer, 2) + '\n');
  };
  return {
    mode: o.mode, owner: st.owner, walletAddress: st.walletAddress, walletId: st.walletId, feePayerAddress,
    client, chain: createChainRpc(st.rpcUrl), traders: reader,
    async simulateDetailed(wire) {
      const { value } = await rpc
        .simulateTransaction(wire as Parameters<typeof rpc.simulateTransaction>[0], { encoding: 'base64', sigVerify: false, replaceRecentBlockhash: true, commitment: 'confirmed' })
        .send();
      return {
        ok: value.err === null,
        unitsConsumed: value.unitsConsumed === undefined || value.unitsConsumed === null ? null : Number(value.unitsConsumed),
        err: value.err === null ? null : JSON.stringify(value.err, jsonReplacer),
        logsTail: (value.logs ?? []).slice(-8),
      };
    },
    async probe(minContextSlot) {
      capture.clear();
      const state = await reader.read(st.owner, { minContextSlot });
      const accounts = Object.fromEntries(capture);
      const only = state.occupiedConditionalOrderIndices.length === 1 ? state.occupiedConditionalOrderIndices[0] : undefined;
      const condBytes = accounts[state.conditionalOrdersAddress];
      const decodedStop = only !== undefined && condBytes ? decodeStopAt(condBytes, only) : null;
      return { state, accounts, minContextSlot, decodedStop };
    },
    marks: {
      async read(market) {
        const s = (await phoenix.marketStats()).find((x) => x.symbol === market);
        if (!s) throw new Error('no market stats for this market');
        return s;
      },
    },
    async feePayerLamports() {
      const { value } = await rpc.getBalance(address(feePayerAddress), { commitment: 'confirmed' }).send();
      return BigInt(value);
    },
    journal,
    liveJournalOpen: fileJournal
      ? () => journal.listAttempts({ agentId: SMOKE_AGENT_ID, statuses: OPEN_STATUSES })
      : async () => journalFileOpenAttempts(o.journalPath),
    killSwitch: st.killSwitch,
    computeUnitPrice: o.cuPrice,
    signing,
    log: o.log,
    close: release,
    saveProbe(pr, passed, expected) {
      const fixture = {
        note: 'Public mainnet account bytes for test/chain-trader.test.ts (active stop), captured by scripts/executor-smoke.ts --live right after its open_short',
        capturedAt: new Date().toISOString(),
        minContextSlot: pr.minContextSlot.toString(),
        owner: st.owner,
        privyWallet: st.walletAddress,
        market: SMOKE_MARKET,
        lots: (-SMOKE_LOTS).toString(),
        // What the run sent, computed by the script (not read back): the fixture test checks the decoded order against it.
        sentTriggerTicks: expected.triggerTicks.toString(),
        sentExecutionTicks: expected.executionTicks.toString(),
        traderAddress: pr.state.traderAddress,
        conditionalOrdersAddress: pr.state.conditionalOrdersAddress,
        accounts: pr.accounts,
      };
      const path = passed ? o.fixturePath : join(o.outDir, `probe-failed-${stamp()}.json`);
      writeJson(path, fixture);
      o.log(`  probe bytes written: ${passed ? 'test/fixtures/phoenix/chain-trader-active-stop.json' : path}`);
    },
  };
}

export const jsonReplacer = (_k: string, v: unknown): unknown =>
  typeof v === 'bigint' ? v.toString() : v instanceof Map ? Object.fromEntries([...v].map(([k, x]) => [String(k), x])) : v;

export const stamp = (): string => new Date().toISOString().replace(/[:.]/g, '-');
