// Read-only wallet balances through the plane's RPC (docs/API.md GET /v1/wallets/:owner/balances).
import { address, createSolanaRpc } from '@solana/kit';
import { USDC_MINT } from '../domain/markets.ts';
import { VenueError } from '../venue/phoenix/types.ts';

export interface WalletBalances {
  readonly usdcMicro: bigint;
  readonly solLamports: bigint;
}

export interface WalletReader {
  balances(owner: string): Promise<WalletBalances>;
}

function tokenAmount(data: unknown): bigint {
  // jsonParsed SPL token account: data.parsed.info.tokenAmount.amount (an integer string).
  if (typeof data !== 'object' || data === null) return 0n;
  const parsed = (data as { parsed?: { info?: { tokenAmount?: { amount?: unknown } } } }).parsed;
  const amount = parsed?.info?.tokenAmount?.amount;
  return typeof amount === 'string' && /^[0-9]+$/.test(amount) ? BigInt(amount) : 0n;
}

export function createRpcWalletReader(rpcUrl: string): WalletReader {
  const rpc = createSolanaRpc(rpcUrl);
  return {
    async balances(owner) {
      try {
        const who = address(owner);
        const [sol, tokens] = await Promise.all([
          rpc.getBalance(who, { commitment: 'confirmed' }).send(),
          rpc.getTokenAccountsByOwner(who, { mint: address(USDC_MINT) }, { encoding: 'jsonParsed', commitment: 'confirmed' }).send(),
        ]);
        let usdc = 0n;
        for (const t of tokens.value) usdc += tokenAmount(t.account.data);
        return { usdcMicro: usdc, solLamports: BigInt(sol.value) };
      } catch (err) {
        throw new VenueError('solana-rpc', 'balances', err);
      }
    },
  };
}
