// Reads the owner's main trader account from the chain at `confirmed` (docs/specs/executor.md section 3). Fails
// closed: an RPC error throws; only an answer of "no account" means the trader does not exist.
import { type Authority, Direction, Side, StopLossOrderKind, decodeTrader, getPhoenixProgramAddress, getConditionalOrderCollectionDecoder, getPhoenixConditionalOrdersAddress, type PhoenixClient } from '@ellipsis-labs/rise';
import { setTimeout as delay } from 'node:timers/promises';
import { address, createSolanaRpc } from '@solana/kit';
import { MAIN_ACCOUNT } from './builders.ts';

export interface ChainTraderState {
  readonly slot?: bigint;
  readonly quoteMicro?: bigint;
  readonly lastUpdateSlot?: bigint;
  readonly stopDetails?: ReadonlyMap<number, { valid: boolean; triggerTicks: bigint; executionTicks: bigint }>;
  readonly exists: boolean;
  readonly traderAddress: string;
  readonly conditionalOrdersAddress: string;
  readonly conditionalOrdersExists: boolean;
  readonly authority: string | null;
  readonly positionAuthority: string | null;
  /** Signed base lots by asset id (negative = short); only non-zero positions. */
  readonly positions: ReadonlyMap<number, bigint>;
  /** Spot collateral balances in atoms by collateral asset index; only non-zero balances. */
  readonly spotCollateral: ReadonlyMap<number, bigint>;
  readonly occupiedConditionalOrderIndices: readonly number[];
  /**
   * Active conditional orders by index, with the perp asset id each one is for (decoded from the conditional orders
   * account). An occupied index missing here, or an undecodable account, makes the read throw (fail closed).
   */
  readonly stops: ReadonlyMap<number, number>;
}

export interface TraderReader {
  read(owner: string, opts?: { readonly minContextSlot?: bigint }): Promise<ChainTraderState>;
}

interface AccountRpc {
  getPair?(accounts: readonly [string, string], floor?: bigint): Promise<{ slot: bigint; data: Uint8Array | null; cond: Uint8Array | null }>;
  getAccountBase64(addr: string, minContextSlot?: bigint): Promise<Uint8Array | null>;
}

async function readAtSlot<T>(read: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const signal = AbortSignal.timeout(15_000);
  for (let attempt = 1; ; attempt++) {
    try { return await read(signal); }
    catch (err) {
      const e = err as { message?: unknown; context?: { __code?: unknown } };
      const behind = /-32016|minimum context slot/i.test(String(e?.message ?? '') + ' ' + String(e?.context?.__code ?? ''));
      if (!behind || attempt >= 8 || signal.aborted) throw err;
      await delay(1500, undefined, { signal });
    }
  }
}

export function createAccountRpc(rpcUrl: string, coherentPair = false): AccountRpc {
  if (!rpcUrl.startsWith('https://')) throw new RangeError('the chain RPC must use https');
  const rpc = createSolanaRpc(rpcUrl);
  return {
    ...(coherentPair ? { async getPair(accounts: readonly [string, string], minContextSlot?: bigint) {
      const result = await readAtSlot(async signal => {
        const pair = await rpc.getMultipleAccounts(accounts.map(a => address(a)), {
          encoding: 'base64', commitment: 'confirmed', ...(minContextSlot === undefined ? {} : { minContextSlot }),
        }).send({ abortSignal: signal });
        if (minContextSlot !== undefined && pair.context.slot < minContextSlot) throw new Error('minimum context slot not reached');
        return pair;
      });
      const decode = (account: typeof result.value[number]) => {
        if (account === null) return null;
        if (account.owner !== getPhoenixProgramAddress() || account.executable) throw new Error('unexpected trader program');
        return Buffer.from(account.data[0], 'base64');
      };
      return { slot: result.context.slot, data: decode(result.value[0]!), cond: decode(result.value[1]!) };
    } } : {}),
    async getAccountBase64(addr, minContextSlot) {
      const { value } = await readAtSlot(signal => rpc.getAccountInfo(address(addr), {
        encoding: 'base64', commitment: 'confirmed', ...(minContextSlot !== undefined ? { minContextSlot } : {}),
      }).send({ abortSignal: signal }));
      return value ? new Uint8Array(Buffer.from(value.data[0], 'base64')) : null;
    },
  };
}

export function createChainTraderReader(client: PhoenixClient, rpc: AccountRpc): TraderReader {
  return {
    async read(owner, opts = {}) {
      const traderAddress = String(await client.pda.getTraderAddress({
        authority: owner as Authority,
        traderPdaIndex: MAIN_ACCOUNT.portfolioIndex,
        subaccountIndex: MAIN_ACCOUNT.subaccountIndex,
      }));
      const conditionalOrdersAddress = String(await getPhoenixConditionalOrdersAddress({ traderAccount: traderAddress as Parameters<typeof getPhoenixConditionalOrdersAddress>[0]['traderAccount'] }));
      const pair = await rpc.getPair?.([traderAddress, conditionalOrdersAddress], opts.minContextSlot);
      const [data, cond] = pair ? [pair.data, pair.cond] : await Promise.all([
        rpc.getAccountBase64(traderAddress, opts.minContextSlot),
        rpc.getAccountBase64(conditionalOrdersAddress, opts.minContextSlot),
      ]);
      const empty = {
        exists: false, traderAddress, conditionalOrdersAddress, conditionalOrdersExists: cond !== null, authority: null,
        positionAuthority: null, positions: new Map<number, bigint>(), spotCollateral: new Map<number, bigint>(), occupiedConditionalOrderIndices: [],
        stops: new Map<number, number>(),
      };
      if (!data) return empty;
      const t = decodeTrader(Buffer.from(data));
      if (pair && (String(t.key) !== traderAddress || t.traderPdaIndex !== 0 || t.traderSubaccountIndex !== 0)) throw new Error('unexpected trader');
      const positions = new Map<number, bigint>();
      for (const e of t.positions?.entries ?? []) {
        const lots = e?.value?.baseLotPosition === undefined ? 0n : BigInt(e.value.baseLotPosition);
        if (lots !== 0n) positions.set(Number(e.key), lots);
      }
      const spotCollateral = new Map<number, bigint>();
      for (const s of t.spotCollaterals ?? []) {
        const bal = BigInt(s.balance);
        if (bal !== 0n) spotCollateral.set(Number(s.assetIndex), bal);
      }
      const occupied = [...(t.occupiedConditionalOrderIndices ?? [])].map(Number);
      const stops = new Map<number, number>();
      const stopDetails = new Map<number, { valid: boolean; triggerTicks: bigint; executionTicks: bigint }>();
      if (cond) {
        const c = getConditionalOrderCollectionDecoder().decode(cond);
        for (const i of c.activeOrderIndices) {
          const o = c.orders[i];
          if (o) {
            stops.set(i, Number(o.assetId));
            const trigger = o.greaterTriggerOrder;
            stopDetails.set(i, { valid: o.isActive && o.usePercent && Number(o.percent) === 100 &&
              trigger.isActive && !o.lessTriggerOrder.isActive && trigger.tradeSide === Side.Bid && trigger.executionDirection === Direction.GreaterThan &&
              trigger.orderKind === StopLossOrderKind.IOC && trigger.executionPrice >= trigger.triggerPrice,
              triggerTicks: BigInt(trigger.triggerPrice), executionTicks: BigInt(trigger.executionPrice) });
          }
        }
      }
      if (occupied.some((i) => !stops.has(i))) throw new Error('conditional orders account does not match the trader');
      return {
        ...empty,
        exists: true,
        ...(pair ? { slot: pair.slot } : {}),
        quoteMicro: t.state.quoteLotCollateral, lastUpdateSlot: t.sequenceNumber.lastUpdateSlot, stopDetails,
        stops,
        authority: String(t.authority),
        positionAuthority: String(t.positionAuthority),
        positions,
        spotCollateral,
        occupiedConditionalOrderIndices: occupied,
      };
    },
  };
}
