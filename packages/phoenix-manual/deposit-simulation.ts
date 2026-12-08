import { address, createSolanaRpc, getAddressEncoder, isSolanaError,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_MIN_CONTEXT_SLOT_NOT_REACHED, type Base64EncodedWireTransaction } from '@solana/kit';
import { decodeTrader, deriveTraderAddresses, getAssociatedTokenAccountAddress, getPhoenixProgramAddress,
  USDC_MINT_ADDRESS, type Authority, type MintAddress } from '@ellipsis-labs/rise';
import { decodeDepositWire } from './solflare-deposit.ts';
import { checkWithdrawalExposure, withdrawalArenas, withdrawalExposure } from './withdraw-exposure.ts';

const phoenixMint = address('PhUsd11YkbjSaWjFncfAAmatntsjx3MgDR9B6g1ks3A') as MintAddress;
const tokenProgram = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const invalid = (): never => { throw new Error('Deposit does not match the reviewed amount.'); };
type Observed = { owner: string; lamports: bigint; data: readonly string[] } | null;
function tokenAmount(raw: Observed | undefined, owner: string, mint: string) {
  if (!raw || raw.owner !== tokenProgram || !raw.data[0]) return invalid();
  const bytes = Buffer.from(raw.data[0], 'base64'),
    encode = getAddressEncoder();
  if (
    bytes.length !== 165 ||
    !bytes.subarray(0, 32).equals(Buffer.from(encode.encode(address(mint)))) ||
    !bytes.subarray(32, 64).equals(Buffer.from(encode.encode(address(owner))))
  )
    return invalid();
  return bytes.readBigUInt64LE(64);
}
export function verifyDepositEffects(
  owner: string,
  trader: string,
  amount: bigint,
  fee: bigint,
  before: Observed[],
  after: Observed[],
) {
  if (amount <= 0n || before.length !== 4 || after.length !== 4 || !before[0] || !after[0] || !after[3])
    return invalid();
  if (before[0].owner !== '11111111111111111111111111111111' || after[0].owner !== before[0].owner)
    return invalid();
  const collateral = (raw: Observed | undefined) => {
    if (!raw || raw.owner !== getPhoenixProgramAddress() || !raw.data[0]) return invalid();
    const t = decodeTrader(Buffer.from(raw.data[0], 'base64'));
    if (
      t.key !== trader ||
      t.authority !== owner ||
      t.positionAuthority !== owner ||
      t.traderPdaIndex !== 0 ||
      t.traderSubaccountIndex !== 0
    )
      return invalid();
    return BigInt(t.state.quoteLotCollateral);
  };
  if (
    tokenAmount(before[1], owner, USDC_MINT_ADDRESS) - tokenAmount(after[1], owner, USDC_MINT_ADDRESS) !==
      amount ||
    collateral(after[2]) - collateral(before[2]) !== amount ||
    tokenAmount(after[3], owner, phoenixMint) !== (before[3] ? tokenAmount(before[3], owner, phoenixMint) : 0n)
  )
    return invalid();
  const debit = before[0].lamports - after[0].lamports, rent = before[3] ? 0n : after[3].lamports;
  if (fee < 0n || rent < 0n || (debit !== rent && debit !== rent + fee)) invalid();
}
/** The verified withdraw-only instruction list debits this trader. Require an immediate payout
 * to its owner's USDC ATA, including when that ATA is created by the transaction. Checking the
 * intermediate balance prevents funding the payout with phUSD already in the owner's wallet.
 */
export function verifyWithdrawEffects(owner: string, trader: string, amount: bigint, fee: bigint, before: Observed[], after: Observed[]) {
  const fail = (): never => { throw Error('Withdrawal does not match the reviewed amount.'); };
  if (amount <= 0n || fee < 0n || before.length !== 4 || after.length !== 4 || !before[0] || !after[0] || !after[1] || !after[3]) return fail();
  if (before[0].owner !== '11111111111111111111111111111111' || after[0].owner !== before[0].owner) return fail();
  for (const account of [before[2], after[2]]) {
    if (!account || account.owner !== getPhoenixProgramAddress() || !account.data[0]) return fail();
    const t = decodeTrader(Buffer.from(account.data[0], 'base64'));
    if (String(t.key) !== trader || String(t.authority) !== owner || String(t.positionAuthority) !== owner ||
        t.traderPdaIndex !== 0 || t.traderSubaccountIndex !== 0) return fail();
  }
  const received = tokenAmount(after[1], owner, USDC_MINT_ADDRESS) - (before[1] ? tokenAmount(before[1], owner, USDC_MINT_ADDRESS) : 0n);
  const intermediate = tokenAmount(after[3], owner, phoenixMint) - (before[3] ? tokenAmount(before[3], owner, phoenixMint) : 0n);
  const rent = (before[1] ? 0n : after[1].lamports) + (before[3] ? 0n : after[3].lamports);
  const debit = before[0].lamports - after[0].lamports;
  if (received !== amount || intermediate !== 0n || (debit !== rent && debit !== rent + fee)) fail();
}
async function simulateFunding(rpcUrl: string, owner: string, amount: bigint, wire: string, check: typeof verifyDepositEffects, maxWithdrawalFee?: bigint) {
  const decoded = decodeDepositWire(wire, owner, false);
  const messageBase64 = Buffer.from(decoded.tx.messageBytes).toString('base64');
  const authority = address(owner) as Authority, rpc = createSolanaRpc(rpcUrl);
  const [trader, usdc, phoenixAta] = await Promise.all([
    deriveTraderAddresses(authority, 0, 0).traderAccount(),
    getAssociatedTokenAccountAddress(authority, USDC_MINT_ADDRESS as MintAddress),
    getAssociatedTokenAccountAddress(authority, phoenixMint),
  ]);
  const addresses = [authority, usdc, trader, phoenixAta, ...(maxWithdrawalFee === undefined ? [] : withdrawalArenas)],
    commitment = 'confirmed' as const;
  const timed = () => ({ abortSignal: AbortSignal.timeout(10000) });
  const before = await rpc.getMultipleAccounts(addresses, { commitment, encoding: 'base64' }).send(timed());
  const simulate = () => rpc.simulateTransaction(wire as Base64EncodedWireTransaction, {
        commitment,
        encoding: 'base64',
        sigVerify: false,
        minContextSlot: before.context.slot,
        accounts: { addresses, encoding: 'base64' },
      })
      .send(timed());
  async function simulateAtSnapshot() {
    for (const delay of [200, 500]) {
      try { return await simulate(); }
      catch (e) {
        if (!isSolanaError(e, SOLANA_ERROR__JSON_RPC__SERVER_ERROR_MIN_CONTEXT_SLOT_NOT_REACHED)) throw e;
        await new Promise(resolve => setTimeout(resolve, delay));
      }
    }
    return simulate();
  }
  const [fee, sim] = await Promise.all([
    rpc.getFeeForMessage(messageBase64 as Parameters<typeof rpc.getFeeForMessage>[0], { commitment }).send(timed()),
    simulateAtSnapshot(),
  ]);
  if (fee.value === null || sim.value.err !== null || !sim.value.accounts) return invalid();
  check(owner, trader, amount, fee.value, before.value.slice(0, 4), sim.value.accounts.slice(0, 4));
  if (maxWithdrawalFee !== undefined) checkWithdrawalExposure(withdrawalExposure(before.value), withdrawalExposure(sim.value.accounts), amount, maxWithdrawalFee);
}
export const simulateDeposit = (rpc: string, owner: string, amount: bigint, wire: string) =>
  simulateFunding(rpc, owner, amount, wire, verifyDepositEffects);
export const simulateWithdraw = (rpc: string, owner: string, amount: bigint, wire: string, maxFee: bigint) =>
  simulateFunding(rpc, owner, amount, wire, verifyWithdrawEffects, maxFee);
