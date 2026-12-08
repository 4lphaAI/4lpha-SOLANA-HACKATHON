import { decodeWithdrawQueueHeader, getPhoenixProgramAddress, type PhoenixClient, type WithdrawQueueHeader } from '@ellipsis-labs/rise';
import { address, createSolanaRpc } from '@solana/kit';
import { createAccountReader, tokenAmountMicro } from './owner-ops/account.ts';
import { PHOENIX_WITHDRAW_QUEUE } from './owner-ops/verify.ts';

export function immediateWithdrawable(margin: bigint, slot: bigint, cooldown: bigint, queue: WithdrawQueueHeader) {
  if (margin < 0n || queue.withdrawalFee < 0n || queue.totalQueuedAmount < 0n) throw Error('Invalid withdrawal snapshot');
  if (slot < cooldown) return { availableMicro: '0', reason: 'Deposit cooldown is active.' };
  const t = queue.withdrawThrottle;
  if (slot < t.lastUpdateSlot) throw Error('Stale queue snapshot');
  const replenished = t.remainingBudget + (slot - t.lastUpdateSlot) * t.replenishAmountPerSlot;
  const budget = replenished < t.maxBudget ? replenished : t.maxBudget;
  if (queue.totalQueuedAmount > 0n || budget <= 0n) return { availableMicro: '0', reason: 'Immediate withdrawals are unavailable on Phoenix.' };
  return { availableMicro: String(margin < budget ? margin : budget), reason: null };
}

export function createWithdrawalReader(rpcUrl: string, client: PhoenixClient) {
  const reader = createAccountReader(rpcUrl, client), rpc = createSolanaRpc(rpcUrl);
  return async (owner: string) => {
    const chain = await reader.chain(owner, { commitment: 'confirmed' });
    const base = { owner, registered: chain.exists, delegated: chain.positionAuthority !== null && chain.positionAuthority !== owner };
    if (!chain.exists) return { ...base, availableMicro: '0', feeMicro: '0', reason: 'No Phoenix account yet.' };
    if (chain.authority !== owner) throw Error('Trader owner mismatch');
    const [state, queue] = await Promise.all([
      client.api.traders().getTraderStateSnapshot(owner, { traderPdaIndex: 0 }),
      rpc.getAccountInfo(address(PHOENIX_WITHDRAW_QUEUE), { commitment: 'confirmed', encoding: 'base64', dataSlice: { offset: 0, length: 256 },
        minContextSlot: chain.slot }).send({ abortSignal: AbortSignal.timeout(12000) }),
    ]);
    const main = state.snapshot.subaccounts.filter(s => s.subaccountIndex === 0);
    if (state.authority !== owner || state.traderPdaIndex !== 0 || main.length !== 1 || BigInt(state.slot) < chain.lastUpdateSlot ||
        BigInt(state.slot) + 150n < chain.slot || !queue.value || queue.value.owner !== getPhoenixProgramAddress()) throw Error('Withdrawal data unavailable');
    const sub = main[0]!, margin = tokenAmountMicro(sub.margin?.withdrawableQuoteCollateral);
    if (!sub.cooldownStatus || margin === null || sub.marginError) throw Error('Withdrawal margin unavailable');
    const q = decodeWithdrawQueueHeader(Buffer.from(queue.value.data[0], 'base64'));
    const caps = (sub.capabilities ?? state.snapshot.capabilities).capabilities.withdrawCollateral;
    const limit = caps.immediate || caps.viaColdActivation
      ? immediateWithdrawable(margin, queue.context.slot, BigInt(sub.cooldownStatus.lastDepositSlot) + BigInt(sub.cooldownStatus.cooldownPeriodInSlots), q)
      : { availableMicro: '0', reason: 'Phoenix withdrawals are disabled on this account.' };
    return { ...base, ...limit, feeMicro: String(q.withdrawalFee) };
  };
}
