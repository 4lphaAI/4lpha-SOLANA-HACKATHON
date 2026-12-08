import { address, createSolanaRpc, type Instruction } from '@solana/kit';
import { getAssociatedTokenAccountAddress, type MintAddress } from '@ellipsis-labs/rise';
import { compileV0Message } from '../../chain/transactions.ts';
import { formatScaled } from '../../lib/decimal.ts';
import { probeBudget } from './owner-ops/build.ts';
import { PHOENIX_CANONICAL_MINT, SYSTEM_PROGRAM, TOKEN_PROGRAM } from './owner-ops/verify.ts';

export function depositSolEstimate(wallet: bigint, tokenRent: bigint, fee: bigint, walletReserve: bigint) {
  const cost = tokenRent + fee;
  const target = cost + walletReserve;
  return {
    walletSol: formatScaled(wallet, 9),
    tokenAccountRentSol: formatScaled(tokenRent, 9),
    estimatedFeeSol: formatScaled(fee, 9),
    walletReserveSol: formatScaled(walletReserve, 9),
    suggestedTopUpSol: formatScaled(target > wallet ? target - wallet : 0n, 9),
    // A low residual balance is decided by simulation. Only a definite inability to fund the probe disables the button.
    insufficient: wallet < cost,
  };
}

/** Read the same one-signer message shape and compute budget that deposit preflight will simulate. */
export async function readDepositCost(
  rpc: ReturnType<typeof createSolanaRpc>,
  owner: string,
  instructions: readonly Instruction[],
) {
  const payer = address(owner);
  const ata = await getAssociatedTokenAccountAddress(payer, address(PHOENIX_CANONICAL_MINT) as MintAddress);
  const opts = { commitment: 'confirmed' } as const;
  const timed = () => ({ abortSignal: AbortSignal.timeout(8000) });
  const [accounts, block] = await Promise.all([
    rpc.getMultipleAccounts([payer, ata], { ...opts, encoding: 'base64' }).send(timed()),
    rpc.getLatestBlockhash(opts).send(timed()),
  ]);
  const [wallet, token] = accounts.value;
  const walletDataSize = wallet ? Buffer.from(wallet.data[0], 'base64').length : 0;
  if (wallet && (wallet.owner !== SYSTEM_PROGRAM || wallet.executable)) throw new Error('Unexpected payer account');
  const prefunded = token?.owner === SYSTEM_PROGRAM && token.data[0] === '';
  if (token && (token.executable || (token.owner !== TOKEN_PROGRAM && !prefunded))) {
    throw new Error('Unexpected deposit token account');
  }
  const message = compileV0Message(owner, [...probeBudget(), ...instructions], block.value);
  const encoded = Buffer.from(message.messageBytes).toString('base64') as Parameters<typeof rpc.getFeeForMessage>[0];
  const [rent, reserve, fee] = await Promise.all([
    token?.owner === TOKEN_PROGRAM ? 0n : rpc.getMinimumBalanceForRentExemption(165n, opts).send(timed()),
    rpc.getMinimumBalanceForRentExemption(BigInt(walletDataSize), opts).send(timed()),
    rpc.getFeeForMessage(encoded, { ...opts, minContextSlot: block.context.slot }).send(timed()),
  ]);
  if (fee.value === null) throw new Error('Deposit fee unavailable');
  const prepaid = token?.lamports ?? 0n;
  return depositSolEstimate(wallet?.lamports ?? 0n, rent > prepaid ? rent - prepaid : 0n, fee.value, reserve);
}
