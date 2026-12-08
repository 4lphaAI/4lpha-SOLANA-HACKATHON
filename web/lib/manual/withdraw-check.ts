import { checkOwnerOpVariant, decodeOwnerOpWire } from '@4lpha/phoenix-manual/solflare-owner-op';
import { simulateWithdraw } from '@4lpha/phoenix-manual/deposit';
import { verifyOwnerMessage } from '../agent/verify';

export async function verifyWithdrawalOnWebRpc(rpc: string, owner: string, amount: bigint, maxFee: bigint, wire: string, reviewedWire?: string) {
  const baseline = decodeOwnerOpWire(reviewedWire ?? wire, owner, false);
  await verifyOwnerMessage(Uint8Array.from(baseline.tx.messageBytes), { kind: 'manual_withdraw', owner, withdrawMicro: amount });
  if (reviewedWire) await checkOwnerOpVariant(baseline, decodeOwnerOpWire(wire, owner, false), owner);
  await simulateWithdraw(rpc, owner, amount, wire, maxFee);
}
