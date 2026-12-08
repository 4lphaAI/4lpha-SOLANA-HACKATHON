// The plane RPC reads an owner-signed swap's checks need (docs/specs/owner-swaps.md v0.5 section 3.4): lookup
// tables, the chain mark, and a simulation of the exact message (Phoenix's blockhash kept, signatures not checked)
// with every watched account read before and after. Reads and simulation only: nothing here signs or sends.
import { decodePerpAssetMap, decodeTrader } from '@ellipsis-labs/rise';
import { address, createSolanaRpc, fetchAddressesForLookupTables, getAddressDecoder, getAddressEncoder, type Address } from '@solana/kit';
import type { Market } from '../../../domain/markets.ts';
import type { LookupTableContents } from '../../../chain/transactions.ts';
import type { ChainMark } from './swap-price.ts';
import type { AccountView, SwapEffects } from './swap-check.ts';
import { PHOENIX_PERP_ASSET_MAP, TOKEN_PROGRAM } from './verify.ts';
import { TOKEN_2022_PROGRAM } from './swap-check.ts';

const TIMEOUT_MS = 12_000;
/** getMultipleAccounts and simulateTransaction accept at most this many accounts. */
const MAX_WATCHED = 100;

export interface SwapRpc {
  lookupTables(addresses: readonly string[]): Promise<LookupTableContents>;
  chainMark(market: Market): Promise<ChainMark>;
  simulateEffects(wireBase64: string, watched: readonly string[], trader: string, owner: string): Promise<SwapEffects>;
}

interface RawAccount { readonly lamports: bigint | number; readonly owner: string; readonly data: readonly [string, string] | readonly string[] }

/**
 * One account as the checks read it: token accounts (legacy and Token-2022, whose first 165 bytes share the layout)
 * and the trader decoded in full; for any other account, whether its data names the owner.
 */
export function accountView(addr: string, acc: RawAccount | null, trader: string, owner: string | null = null): AccountView | null {
  if (!acc) return null;
  const data = Buffer.from(String(acc.data[0]), 'base64');
  const out: { -readonly [K in keyof AccountView]: AccountView[K] } = { lamports: String(acc.lamports), owner: String(acc.owner), dataLength: data.length };
  // Token-2022: a token ACCOUNT is 165 bytes, or longer with account type 2 at byte 165 (a mint is type 1).
  const tokenProgram = String(acc.owner) === TOKEN_PROGRAM ? data.length === 165
    : String(acc.owner) === TOKEN_2022_PROGRAM ? data.length === 165 || (data.length > 165 && data[165] === 2) : false;
  if (!tokenProgram && owner !== null && data.length >= 32) out.namesOwner = data.includes(Buffer.from(getAddressEncoder().encode(address(owner))));
  if (tokenProgram) {
    const dec = getAddressDecoder();
    const opt = (at: number) => (data.readUInt32LE(at) === 1 ? String(dec.decode(data.subarray(at + 4, at + 36))) : null);
    out.token = {
      mint: String(dec.decode(data.subarray(0, 32))), owner: String(dec.decode(data.subarray(32, 64))), amount: data.readBigUInt64LE(64).toString(),
      delegate: opt(72), state: data[108] ?? 0, isNative: data.readUInt32LE(109) === 1 ? data.readBigUInt64LE(113).toString() : null,
      delegatedAmount: data.readBigUInt64LE(121).toString(), closeAuthority: opt(129),
    };
  }
  if (addr === trader) {
    try {
      const t = decodeTrader(data);
      out.trader = { quoteLotCollateral: String(t.state.quoteLotCollateral), spot: t.spotCollaterals.map((s) => ({ assetIndex: s.assetIndex, balance: String(s.balance) })),
        positionAuthority: String(t.positionAuthority) };
    } catch {
      out.trader = 'undecodable';
    }
  }
  return out;
}

export function createSwapRpc(rpcUrl: string): SwapRpc {
  if (!rpcUrl.startsWith('https://')) throw new RangeError('the plane RPC must use https');
  const rpc = createSolanaRpc(rpcUrl);
  const signal = () => AbortSignal.timeout(TIMEOUT_MS);
  return {
    async lookupTables(addresses) {
      if (addresses.length === 0) return {};
      const r = await fetchAddressesForLookupTables(addresses.map((a) => address(a)), rpc, { commitment: 'confirmed', abortSignal: signal() });
      const out: Record<string, readonly string[]> = {};
      for (const a of addresses) {
        const list = r[address(a)];
        if (!list) throw new Error('lookup table not found');
        out[a] = list.map(String);
      }
      return out;
    },
    async chainMark(market) {
      const { context, value } = await rpc.getAccountInfo(PHOENIX_PERP_ASSET_MAP as Address, { encoding: 'base64', commitment: 'confirmed' }).send({ abortSignal: signal() });
      if (!value) throw new Error('perp asset map missing');
      const found = decodePerpAssetMap(Buffer.from(String(value.data[0]), 'base64')).metadata.entries.filter((e) => String(e.key) === market);
      // Exactly one market of that symbol (Fable audit L3).
      if (found.length !== 1) throw new Error('market missing or duplicated in the perp asset map');
      const m = found[0]!;
      const mark = m.value.oraclePrice.markPrice.price;
      return { ticks: BigInt(mark.ticks), markSlot: BigInt(mark.slot), readSlot: BigInt(context.slot), tickSize: BigInt(m.value.staticMarketParams.tickSize),
        baseLotDecimals: Number(m.value.staticMarketParams.baseLotDecimals) };
    },
    async simulateEffects(wireBase64, watched, trader, owner) {
      const list = [...new Set(watched)];
      // More accounts than one read covers: report them missing; the checks refuse an incomplete simulation.
      if (list.length > MAX_WATCHED) return { ok: false, replacedBlockhash: false, accounts: list.map((a) => ({ address: a, before: 'missing', after: 'missing' })) };
      const keys = list.map((a) => address(a));
      const pre = await rpc.getMultipleAccounts(keys, { encoding: 'base64', commitment: 'confirmed' }).send({ abortSignal: signal() });
      const sim = await rpc.simulateTransaction(wireBase64 as Parameters<typeof rpc.simulateTransaction>[0], {
        encoding: 'base64', sigVerify: false, replaceRecentBlockhash: false, commitment: 'confirmed', minContextSlot: pre.context.slot,
        accounts: { addresses: keys, encoding: 'base64' },
      }).send({ abortSignal: signal() });
      const v = sim.value;
      const postOk = v.err === null && Array.isArray(v.accounts) && v.accounts.length === list.length;
      const preOk = Array.isArray(pre.value) && pre.value.length === list.length;
      return {
        ok: v.err === null,
        replacedBlockhash: false,
        accounts: list.map((a, i) => ({
          address: a,
          before: preOk ? accountView(a, (pre.value[i] ?? null) as RawAccount | null, trader, owner) : 'missing',
          after: postOk ? accountView(a, (v.accounts![i] ?? null) as RawAccount | null, trader, owner) : 'missing',
        })),
      };
    },
  };
}
