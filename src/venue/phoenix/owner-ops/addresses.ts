// Owner addresses the owner-operation service needs, derived with the Rise SDK's address helpers only (the service
// itself does not import the SDK: only src/venue/phoenix/ knows Phoenix).
import { type Authority, getAssociatedTokenAccountAddress, getPhoenixTraderSubaccountAddress, type MintAddress, USDC_MINT_ADDRESS } from '@ellipsis-labs/rise';
import { address } from '@solana/kit';

export const USDC_MINT = String(USDC_MINT_ADDRESS);

/** The owner's USDC associated token account: the one the SDK's deposit debits. */
export async function ownerUsdcAccount(owner: string): Promise<string> {
  return String(await getAssociatedTokenAccountAddress(address(owner), USDC_MINT_ADDRESS as MintAddress));
}

export const PHOENIX_USD = 'PhUsd11YkbjSaWjFncfAAmatntsjx3MgDR9B6g1ks3A';
export async function ownerPhoenixUsdAccount(owner: string): Promise<string> {
  return String(await getAssociatedTokenAccountAddress(address(owner), PHOENIX_USD as MintAddress));
}

/** The owner's main trader account (portfolio 0, sub-account 0). */
export async function mainTraderAddress(owner: string): Promise<string> {
  return String(await getPhoenixTraderSubaccountAddress({ authority: owner as Authority, traderPdaIndex: 0, subaccountIndex: 0 }));
}
