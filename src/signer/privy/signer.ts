// The agent signer (docs/specs/signer-privy.md v0.3). Checks, in order: attempt key, journal, wallet, purpose and
// state, message shape, the Phoenix inspector, the fee budget; then Privy signs through the signer quorum S, its
// answer is verified against the local bytes, the fee payer co-signs the local bytes, and the wire transaction is
// assembled locally. It never sends (only src/chain/sender.ts sends).
import { address, getBase58Decoder, getPublicKeyFromAddress, getTransactionDecoder, type SignatureBytes, verifySignature } from '@solana/kit';
import { decodeMessage, type LookupTableContents, messageHashHex, resolveMessage, unsignedWireBase64, assembleWire } from '../../chain/transactions.ts';
import { MAX_MARK_AGE_MS } from '../../strategies/grid/config.ts';
import { MAX_GRID_SNAPSHOT_AGE_MS } from './grid.ts';
import { orderCommitment } from '../../store/grid-execution.ts';
import type { ExecutionStore } from '../../store/execution.ts';
import type { AgentRecord } from '../../store/types.ts';
import { type DcaCheckResult, DcaRefusedError, type DcaSignerChecks } from './dca.ts';
import type { FeePayer } from './fee-payer.ts';
import { type PrivyApi, PrivyCallError } from './privy-client.ts';
import {
  type AgentSigner,
  type AgentSignRequest,
  type AgentWallet,
  type GridPlanSource,
  type InspectionInput,
  feeBoundLamports,
  isDcaPurpose,
  isRiskAdding,
  isSwapPurpose,
  type SignedAgentTx,
  SignRefusedError,
  type TransactionInspector,
} from './types.ts';

/** Proposed (signer spec check 12): per agent and plane-wide, over 24 hours, risk-adding purposes only. */
export const DEFAULT_FEE_BUDGET_PER_AGENT_LAMPORTS = 50_000_000n; // 0.05 SOL
export const DEFAULT_FEE_BUDGET_TOTAL_LAMPORTS = 500_000_000n; // 0.5 SOL
const DAY_MS = 86_400_000;

export interface SignerChain {
  /** Whether the blockhash is still valid at `confirmed` on the plane's RPC. */
  isBlockhashValid(blockhash: string): Promise<boolean>;
  /** Contents of these lookup tables, read through the plane's RPC. */
  lookupTables(addresses: readonly string[]): Promise<LookupTableContents>;
}

export interface PrivySignerConfig {
  readonly policyId: string;
  readonly ownerQuorumId: string;
  readonly signerQuorumId: string;
  readonly feeBudgetPerAgentLamports?: bigint;
  readonly feeBudgetTotalLamports?: bigint;
  /**
   * Swap purposes stay refused unless this is true. Default off: the swap checks are unverified against a real
   * Phoenix swap (audit 2026-12-04, A4 to A6) and the plane has no swap source yet.
   */
  readonly swapsEnabled?: boolean;
}

export interface PrivySignerDeps {
  readonly privy: PrivyApi;
  readonly feePayer: FeePayer;
  readonly inspector: TransactionInspector;
  readonly gridPlan?: GridPlanSource;
  /** Futures DCA checks (src/signer/privy/dca.ts). Without them every DCA purpose is refused. */
  readonly dca?: Pick<DcaSignerChecks, 'check'>;
  readonly executionStore: ExecutionStore;
  readonly agents: { getAgent(agentId: string): Promise<AgentRecord | null> };
  readonly chain: SignerChain;
  /** Read at every request: the kill switch blocks risk-adding purposes only (ruled 2026-12-03). */
  readonly killSwitch: () => boolean;
  readonly config: PrivySignerConfig;
  readonly now?: () => number;
}

const refuse = (reason: ConstructorParameters<typeof SignRefusedError>[0]): never => {
  throw new SignRefusedError(reason);
};

function sameStrings(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

export function createPrivyAgentSigner(deps: PrivySignerDeps): AgentSigner {
  const { privy, feePayer, inspector, executionStore, agents, chain, config } = deps;
  const now = deps.now ?? Date.now;
  const perAgentBudget = config.feeBudgetPerAgentLamports ?? DEFAULT_FEE_BUDGET_PER_AGENT_LAMPORTS;
  const totalBudget = config.feeBudgetTotalLamports ?? DEFAULT_FEE_BUDGET_TOTAL_LAMPORTS;

  async function privyCall<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof PrivyCallError) refuse(err.policyViolation ? 'policy_rejected' : 'privy_unavailable');
      return refuse('privy_unavailable');
    }
  }

  return {
    async ensureAgentWallet(owner) {
      const who = String(address(owner));
      const existing = await executionStore.getAgentWallet(who);
      if (existing) return existing;
      const w = await privyCall(() =>
        privy.createSolanaWallet({
          ownerId: config.ownerQuorumId,
          policyId: config.policyId,
          signerId: config.signerQuorumId,
          idempotencyKey: `4lpha-agent-wallet:${who}`,
        }),
      );
      const signer = w.additionalSigners[0];
      const wellFormed =
        w.chainType === 'solana' &&
        w.ownerId === config.ownerQuorumId &&
        sameStrings(w.policyIds, [config.policyId]) &&
        w.additionalSigners.length === 1 &&
        signer !== undefined &&
        signer.signerId === config.signerQuorumId &&
        sameStrings(signer.overridePolicyIds, [config.policyId]);
      if (!wellFormed) refuse('wallet_misconfigured');
      let walletAddress: string;
      try {
        walletAddress = String(address(w.address));
      } catch {
        return refuse('wallet_misconfigured');
      }
      if (walletAddress === who || walletAddress === feePayer.address) refuse('wallet_misconfigured');
      const wallet: AgentWallet = { owner: who, walletId: w.id, address: walletAddress };
      return executionStore.insertAgentWallet(wallet);
    },

    async signAgentTransaction(req: AgentSignRequest): Promise<SignedAgentTx> {
      const { agentId, wallet, purpose, intent, message, attemptKey } = req;
      // 1. One key can only ever mean one message.
      if (messageHashHex(message) !== attemptKey) refuse('attempt_key_mismatch');
      // 2. Journal first.
      const attempt = await executionStore.getAttempt(attemptKey);
      if (!attempt || attempt.status !== 'prepared' || attempt.agentId !== agentId || attempt.purpose !== purpose || attempt.intentId !== intent.intentId) {
        refuse('attempt_not_recorded');
      }
      // 3. Wallet.
      const stored = await executionStore.getAgentWallet(wallet.owner);
      const agent = await agents.getAgent(agentId);
      if (!stored || stored.walletId !== wallet.walletId || stored.address !== wallet.address || !agent ||
          agent.agentKey !== wallet.address || agent.owner !== wallet.owner) {
        refuse('wallet_mismatch');
      }
      const record = agent as AgentRecord;
      if (intent.market !== record.market) refuse('market_mismatch');
      if (isSwapPurpose(purpose) && config.swapsEnabled !== true) refuse('swap_disabled');
      // 4. Purpose and state.
      if (isRiskAdding(purpose)) {
        if (record.state !== 'running') refuse('agent_not_active');
        if (deps.killSwitch()) refuse('kill_switch');
      } else if (record.state === 'stopped' || record.state === 'preparing') {
        refuse('agent_not_active');
      }
      // Futures DCA strategy-purpose allowlist, both ways (R21): a futures-dca agent signs only DCA purposes, and no
      // other agent ever signs one.
      if ((record.strategyId === 'futures-dca') !== isDcaPurpose(purpose)) throw new DcaRefusedError('strategy_purpose');
      const gridAgent = record.strategyId === 'grid';
      if ((purpose === 'grid_place' || purpose === 'grid_stop') && !gridAgent) refuse('grid_mismatch');
      if (gridAgent && !['grid_place', 'grid_stop', 'cancel', 'stop'].includes(purpose)) refuse('grid_mismatch');
      if (gridAgent && purpose === 'cancel' && !intent.cancelIds && !intent.gridCancel) refuse('grid_mismatch');
      if (gridAgent && purpose === 'stop' && intent.gridCreateStopAccount === undefined) refuse('grid_mismatch');
      let grid: InspectionInput['grid'];
      if (purpose === 'grid_place' || (gridAgent && purpose === 'stop')) {
        const limits = await deps.gridPlan?.(agentId);
        if (!limits) return refuse('grid_mismatch');
        if (purpose === 'grid_place') {
          if (!req.gridState || req.gridState.observedSlot < (await executionStore.maxSettledSlot(agentId) ?? 0n)) return refuse('grid_mismatch');
          if (!attempt?.gridCheckpoint || !intent.gridOrders) return refuse('grid_mismatch');
          const checkpoint = JSON.parse(attempt.gridCheckpoint) as {
            orderCommitments: readonly string[];
            knownOrders: readonly { orderSeq: string; side: string; priceTicks: string; maxLots: string }[];
          };
          if (!sameStrings(checkpoint.orderCommitments, intent.gridOrders.map(orderCommitment))) refuse('grid_mismatch');
          for (const o of req.gridState.orders) {
            if (o.lastValidSlot !== null && o.lastValidSlot < req.gridState.observedSlot) continue;
            if (!checkpoint.knownOrders.some(k => k.orderSeq === String(o.orderSeq) && k.side === o.side &&
                k.priceTicks === String(o.priceTicks) && o.remainingLots <= BigInt(k.maxLots))) refuse('grid_mismatch');
          }
          grid = { limits, state: req.gridState };
        } else if (!intent.stop || intent.stop.triggerTicks !== (intent.stop.tradeSide === 'sell' ? limits.stopLowerTicks : limits.stopUpperTicks)) {
          refuse('grid_mismatch');
        }
      }
      // 5. Message shape.
      let header: ReturnType<typeof decodeMessage>;
      try {
        header = decodeMessage(message);
      } catch {
        return refuse('message_invalid');
      }
      if (!sameStrings(header.signers, [feePayer.address, wallet.address])) refuse('signer_set');
      let tables: LookupTableContents = {};
      if (header.lookupTables.length > 0 && !isSwapPurpose(purpose)) refuse('lookup_table_not_allowed');
      if (header.lookupTables.length > 0) {
        try {
          tables = await chain.lookupTables(header.lookupTables);
        } catch {
          return refuse('lookup_table_unresolved');
        }
      }
      let resolved: ReturnType<typeof resolveMessage>;
      try {
        resolved = resolveMessage(message, tables);
      } catch {
        return refuse('lookup_table_unresolved');
      }
      if (header.blockhash !== attempt?.blockhash) refuse('stale_blockhash');
      let valid = false;
      try {
        valid = await chain.isBlockhashValid(header.blockhash);
      } catch {
        valid = false;
      }
      if (!valid) refuse('stale_blockhash');
      // 6 to 11. Phoenix checks, with every expected address derived by the inspector. Futures DCA purposes go to the
      // DCA checks instead (its own reads, its own state, its own message inspection).
      let dcaResult: DcaCheckResult | null = null;
      if (isDcaPurpose(purpose)) {
        if (!deps.dca) throw new DcaRefusedError('strategy_purpose');
        dcaResult = await deps.dca.check({
          agent: record, owner: wallet.owner, agentKey: wallet.address, feePayer: feePayer.address, purpose, intent, message: resolved, attemptKey,
        });
      }
      const inspection = dcaResult ? dcaResult.inspection : await inspector.inspect({
        owner: wallet.owner, agent: wallet.address, feePayer: feePayer.address, purpose, intent, message: resolved, ...(grid ? { grid } : {}),
      });
      // 12. Fee budget. The journaled bound (what the budget sums) may not understate this message's bound.
      const bound = feeBoundLamports(header.signers.length, inspection.computeUnitLimit, inspection.computeUnitPrice);
      if (BigInt(attempt?.feeBoundLamports ?? '0') < bound) refuse('fee_bound_mismatch');
      if (isRiskAdding(purpose)) {
        const since = new Date(now() - DAY_MS).toISOString();
        const [mine, all] = await Promise.all([
          executionStore.feeSpentLamports(agentId, since),
          executionStore.feeSpentLamports(null, since),
        ]);
        if (mine + bound > perAgentBudget || all + bound > totalBudget) refuse('fee_budget');
      }
      if (purpose === 'grid_place') {
        const current = await agents.getAgent(agentId);
        if (current?.state !== 'running') refuse('agent_not_active');
        if (deps.killSwitch()) refuse('kill_switch');
        if (!grid || now() - grid.state.readAtMs > MAX_GRID_SNAPSHOT_AGE_MS || now() - grid.state.asOfMs > MAX_MARK_AGE_MS) refuse('grid_mismatch');
      }
      if (dcaResult) {
        if (isRiskAdding(purpose)) {
          const current = await agents.getAgent(agentId);
          if (current?.state !== 'running') refuse('agent_not_active');
          if (deps.killSwitch()) refuse('kill_switch');
        }
        // The signer's own state for this step (pending bound, reservations, expected legs) is committed before any
        // signed bytes exist (B10).
        await dcaResult.commit();
      }
      // Privy signs through S; its answer is verified, not trusted.
      const signedBase64 = await privyCall(() =>
        privy.signSolanaTransaction(wallet.walletId, { transactionBase64: unsignedWireBase64(message), idempotencyKey: attemptKey }),
      );
      const agentSignature = await verifiedAgentSignature(signedBase64, message, wallet.address);
      // The fee payer signs the LOCAL bytes; the wire is assembled locally.
      const feePayerSignature = await feePayer.sign(message);
      const wire = assembleWire(message, new Map([[feePayer.address, feePayerSignature], [wallet.address, agentSignature]]));
      return { wire, signature: getBase58Decoder().decode(feePayerSignature), programs: inspection.programs };
    },
  };
}

async function verifiedAgentSignature(signedBase64: string, local: Uint8Array, agentAddress: string): Promise<SignatureBytes> {
  let signed: ReturnType<ReturnType<typeof getTransactionDecoder>['decode']>;
  try {
    signed = getTransactionDecoder().decode(Buffer.from(signedBase64, 'base64'));
  } catch {
    return refuse('response_mismatch');
  }
  if (!Buffer.from(signed.messageBytes).equals(Buffer.from(local))) refuse('response_mismatch');
  const sig = signed.signatures[address(agentAddress)];
  if (!sig) return refuse('response_mismatch');
  const ok = await verifySignature(await getPublicKeyFromAddress(address(agentAddress)), sig, local);
  if (!ok) refuse('response_mismatch');
  return sig;
}
