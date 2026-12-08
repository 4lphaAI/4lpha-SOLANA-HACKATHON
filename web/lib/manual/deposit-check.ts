import { address } from '@solana/kit';
import { createPhoenixClient, type Authority } from '@ellipsis-labs/rise';
import { checkDepositVariant, decodeDepositWire, simulateDeposit } from '@4lpha/phoenix-manual/deposit';
import { verifyMessage } from './check';
export { verifyDepositEffects } from '@4lpha/phoenix-manual/deposit';

export async function verifyDepositOnWebRpc(rpcUrl: string, owner: string, amountMicro: string, wire: string, reviewedWire?: string) {
  if (!/^[1-9]\d{0,19}$/.test(amountMicro) || BigInt(amountMicro) >= 1n << 64n) throw new Error('Invalid deposit amount.');
  const amount = BigInt(amountMicro);
  const client = createPhoenixClient({ rpcUrl, apiUrl: 'https://perp-api.phoenix.trade', ws: false, exchangeMetadata: { stream: false } });
  const body = await client.ixs.buildDepositIxs({ authority: address(owner) as Authority, amount, traderPdaIndex: 0, traderSubaccountIndex: 0 });
  verifyMessage(owner, reviewedWire ?? wire, body.instructions);
  if (reviewedWire) await checkDepositVariant(decodeDepositWire(reviewedWire, owner, false), decodeDepositWire(wire, owner, false), owner);
  await simulateDeposit(rpcUrl, owner, amount, wire);
}
