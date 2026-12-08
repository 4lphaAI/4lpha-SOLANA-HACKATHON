// Owner transaction builders (docs/specs/deploy-builder.md v0.7 sections 3 and 5): the start, the withdrawal (always
// with the revoke) and the revoke, each as one v0 message without lookup tables, fee payer and only signer = the owner.
// The message is simulated at a high limit, then compiled again at its final compute limit with a fresh blockhash; the
// semantic check (verify.ts) runs on that final message. Nothing here signs or sends.
import { type Authority, buildUpdateTraderPreferenceBits, type PhoenixClient, TraderPreferenceToggleTarget } from '@ellipsis-labs/rise';
import { address, type Instruction } from '@solana/kit';
import { createMainAccountBuilders, MAIN_ACCOUNT } from '../builders.ts';
import {
  COMPUTE_BUDGET_PROGRAM, compileV0Message, computeBudgetInstructions, messageHashHex, PLACEHOLDER_LIFETIME,
  resolveMessage, TX_SIZE_LIMIT, unsignedWireBase64,
} from '../../../chain/transactions.ts';
import type { ExpectedInstruction } from '../../../chain/deploy/types.ts';
import type { DeployRpc, SimulationOutcome } from '../../../chain/deploy/rpc.ts';

/** Deploy spec section 3 (proposed): the owner's priority fee price. */
export const COMPUTE_UNIT_PRICE_MICRO_LAMPORTS = 100_000n;
const PROBE_UNIT_LIMIT = 400_000;
export function probeBudget() {
  return computeBudgetInstructions(PROBE_UNIT_LIMIT, COMPUTE_UNIT_PRICE_MICRO_LAMPORTS);
}
const MAX_UNIT_LIMIT = 1_400_000;

export function finalUnitLimit(units: number): number {
  return Math.min(MAX_UNIT_LIMIT, Math.ceil(units * 1.5) + 50_000);
}

export class BuildRefusal extends Error {
  override readonly name = 'BuildRefusal';
  readonly reason: 'trader_not_activated' | 'wallet_usdc' | 'wallet_sol' | 'simulation_failed' | 'too_large';
  constructor(reason: BuildRefusal['reason']) {
    super(reason);
    this.reason = reason;
  }
}

/** Maps a failed simulation to a plain refusal; the logs never leave the plane. */
export function simulationRefusal(sim: SimulationOutcome): BuildRefusal {
  const text = sim.logs.join('\n');
  if (sim.feePayerShortfall) return new BuildRefusal('wallet_sol');
  if (/TraderCapabilityDenied|0x4001/.test(text)) return new BuildRefusal('trader_not_activated');
  if (/insufficient lamports|Attempt to debit an account but found no record of a prior credit/i.test(text)) return new BuildRefusal('wallet_sol');
  if (/insufficient funds/i.test(text)) return new BuildRefusal('wallet_usdc');
  return new BuildRefusal('simulation_failed');
}

const asAuthority = (a: string): Authority => address(a) as Authority;

export async function startInstructions(client: PhoenixClient, owner: string, agentKey: string, depositMicro: bigint, swapsEnabled: boolean): Promise<Instruction[]> {
  const b = createMainAccountBuilders(client);
  const out: Instruction[] = [];
  if (depositMicro > 0n) out.push(...await b.depositUsdc(address(owner), depositMicro));
  out.push(await buildUpdateTraderPreferenceBits({
    traderWallet: asAuthority(owner),
    traderPdaIndex: MAIN_ACCOUNT.portfolioIndex,
    traderSubaccountIndex: MAIN_ACCOUNT.subaccountIndex,
    toggles: [{ target: TraderPreferenceToggleTarget.PositionAuthoritySwap, set: swapsEnabled }],
  }));
  out.push(await b.setPositionAuthority(address(owner), address(agentKey)));
  return out;
}

export async function withdrawInstructions(client: PhoenixClient, owner: string, withdrawMicro: bigint): Promise<Instruction[]> {
  const b = createMainAccountBuilders(client);
  return [...await b.withdrawUsdc(address(owner), withdrawMicro), await b.setPositionAuthority(address(owner), address(owner))];
}

export async function revokeInstructions(client: PhoenixClient, owner: string): Promise<Instruction[]> {
  return [await createMainAccountBuilders(client).setPositionAuthority(address(owner), address(owner))];
}

export interface FinalMessage {
  readonly messageBytes: Uint8Array;
  readonly messageHash: string;
  readonly lastValidBlockHeight: bigint;
  readonly unitLimit: number;
  readonly unitPrice: bigint;
}

/** Simulate at the probe limit, then compile at the final limit with a fresh blockhash. */
export async function finalMessage(rpc: DeployRpc, owner: string, body: readonly Instruction[]): Promise<FinalMessage> {
  const probe = compileV0Message(owner, [...probeBudget(), ...body], PLACEHOLDER_LIFETIME);
  if (probe.size > TX_SIZE_LIMIT) throw new BuildRefusal('too_large');
  const sim = await rpc.simulate(unsignedWireBase64(probe.messageBytes));
  if (!sim.ok || sim.unitsConsumed === null) throw simulationRefusal(sim);
  const unitLimit = finalUnitLimit(sim.unitsConsumed);
  const lifetime = await rpc.latestBlockhash();
  const final = compileV0Message(owner, [...computeBudgetInstructions(unitLimit, COMPUTE_UNIT_PRICE_MICRO_LAMPORTS), ...body], lifetime);
  if (final.size > TX_SIZE_LIMIT) throw new BuildRefusal('too_large');
  return { messageBytes: final.messageBytes, messageHash: messageHashHex(final.messageBytes), lastValidBlockHeight: lifetime.lastValidBlockHeight,
    unitLimit, unitPrice: COMPUTE_UNIT_PRICE_MICRO_LAMPORTS };
}

const KIND_BY_DISCRIMINATOR: Readonly<Record<string, string>> = {
  ca2734d33514fa58: 'depositFunds',
  f1241d6fd01f68d9: 'withdrawFunds',
  '03a4c06a775b7ae0': 'delegateTrader',
  f223c68952e1f2b6: 'emberDeposit',
  b712469c946da122: 'emberWithdraw',
};

function kindOf(programId: string, data: Uint8Array): string {
  if (programId === COMPUTE_BUDGET_PROGRAM) return data[0] === 2 ? 'setComputeUnitLimit' : data[0] === 3 ? 'setComputeUnitPrice' : 'computeBudget';
  if (programId === 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL') return 'createIdempotentAta';
  if (programId === 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA') return data[0] === 4 ? 'tokenApprove' : 'token';
  return KIND_BY_DISCRIMINATOR[Buffer.from(data.subarray(0, 8)).toString('hex')] ?? (data.length <= 16 ? 'updateTraderPreferenceBits' : 'instruction');
}

/** The template the web app checks: the decompiled final message, each instruction with display labels. */
export function templateOf(messageBytes: Uint8Array, labels: { readonly owner: string; readonly agentKey: string; readonly amountMicro?: bigint }): ExpectedInstruction[] {
  const m = resolveMessage(messageBytes, {});
  return m.instructions.map((ix) => {
    const kind = kindOf(ix.programAddress, ix.data);
    const named: Record<string, string> = kind === 'setComputeUnitLimit' || kind === 'setComputeUnitPrice' ? {} : { owner: labels.owner };
    if (kind === 'delegateTrader') named.newPositionAuthority = ix.accounts.some((a) => a.address === labels.agentKey) ? labels.agentKey : labels.owner;
    const amountKinds = ['depositFunds', 'withdrawFunds', 'emberDeposit', 'emberWithdraw', 'tokenApprove'];
    return {
      programId: ix.programAddress,
      accounts: ix.accounts.map((a) => ({ address: a.address, signer: a.signer, writable: a.writable })),
      dataBase64: Buffer.from(ix.data).toString('base64'),
      kind,
      named,
      ...(labels.amountMicro !== undefined && amountKinds.includes(kind) ? { amountMicro: labels.amountMicro.toString() } : {}),
    };
  });
}

export function programsOf(messageBytes: Uint8Array): string[] {
  return [...new Set(resolveMessage(messageBytes, {}).instructions.map((i) => i.programAddress))];
}

export const formatUsdc = (micro: bigint): string => {
  const whole = micro / 1_000_000n;
  const frac = (micro % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole.toString();
};

/** The SDK-backed builders the owner-operation service uses (its `instructions` dependency). */
export function createOwnerInstructionBuilders(client: PhoenixClient) {
  return {
    start: (owner: string, agentKey: string, depositMicro: bigint, swapsEnabled: boolean) => startInstructions(client, owner, agentKey, depositMicro, swapsEnabled),
    withdraw: (owner: string, withdrawMicro: bigint) => withdrawInstructions(client, owner, withdrawMicro),
    revoke: (owner: string) => revokeInstructions(client, owner),
  };
}
