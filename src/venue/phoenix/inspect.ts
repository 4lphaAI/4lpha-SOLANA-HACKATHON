// The Phoenix transaction inspector (docs/specs/signer-privy.md v0.3, section 3, checks 6 to 11). The signer calls
// it before Privy is asked; it throws SignRefusedError.
//
// It never takes an expected address from the request: for every order, cancel and stop instruction it builds its
// own REFERENCE instruction with the Rise SDK from the owner, the agent, the fee payer and the intent's market
// (exchange metadata), and requires the message's account list to equal it address by address, length included.
// Account data that does not change the account list (order packets, stop triggers, indexes) is decoded and bound
// to the intent. Rise SDK 0.12.1 is pinned exactly; a layout change in a new release fails these checks.
import { createHash } from 'node:crypto';
import {
  type Authority,
  buildCancelConditionalOrderIx,
  Direction,
  getPhoenixConditionalOrdersAddress,
  getPhoenixProgramAddress,
  getPlaceLimitOrderDecoder,
  getPlaceMarketOrderDecoder,
  getPlacePositionConditionalOrderDecoder,
  getPlacePostOnlyOrderDecoder,
  OrderFlags,
  type PhoenixClient,
  Side,
  StopLossOrderKind,
} from '@ellipsis-labs/rise';
import type { Instruction } from '@solana/kit';
import { inspectGrid } from './inspect-grid.ts';
import { MAIN_ACCOUNT } from './builders.ts';
import {
  type AgentIntent,
  type AgentTxPurpose,
  type InspectionInput,
  type InspectionResult,
  isSwapPurpose,
  MAX_COMPUTE_UNIT_LIMIT,
  MAX_COMPUTE_UNIT_PRICE,
  type ResolvedInstruction,
  SignRefusedError,
  type TradeSide,
  type TransactionInspector,
} from '../../signer/privy/types.ts';

const PHOENIX = String(getPhoenixProgramAddress());
const COMPUTE_BUDGET = 'ComputeBudget111111111111111111111111111111';
const SYSTEM = '11111111111111111111111111111111';
const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const ATA = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
const PARROT = 'PrtuqNtGg3ssmMP3mwj4cqzCm1yM69qdjexfgUQTqkL';

/** Largest conditional orders account the fee payer may pay rent for (the SDK default). */
export const MAX_CONDITIONAL_CAPACITY = 32;
/** Largest lamport transfer between the fee payer and the agent inside a swap (a rent advance; proposed). */
export const MAX_RENT_ADVANCE_LAMPORTS = 5_000_000n;
const REFERENCE_TTL_MS = 60_000;

const ORDER_PROGRAMS = new Set([PHOENIX, COMPUTE_BUDGET]);
const SWAP_PROGRAMS = new Set([PHOENIX, COMPUTE_BUDGET, SYSTEM, TOKEN, ATA, PARROT]);

const disc = (name: string): Uint8Array => new Uint8Array(createHash('sha256').update(`global:${name}`).digest().subarray(0, 8));
const D = {
  market: disc('place_market_order'),
  limit: disc('place_limit_order'),
  cancelById: disc('cancel_orders_by_id'),
  cancelAll: disc('cancel_all'),
  createConditional: disc('create_conditional_orders_account'),
  positionStop: disc('place_position_conditional_order'),
  cancelConditional: disc('cancel_conditional_order'),
  swapNative: disc('swap_native'),
  swapSpotUsdc: disc('swap_spot_with_usdc'),
};

type Kind =
  | 'market'
  | 'limit'
  | 'post_only'
  | 'cancel_by_id'
  | 'cancel_all'
  | 'create_conditional'
  | 'position_stop'
  | 'cancel_conditional'
  | 'swap_native'
  | 'swap_spot_usdc';

const startsWith = (data: Uint8Array, prefix: Uint8Array): boolean =>
  data.length >= prefix.length && prefix.every((b, i) => data[i] === b);

function kindOf(data: Uint8Array): Kind | null {
  if (startsWith(data, D.market)) return data[8] === 2 ? 'market' : null;
  if (startsWith(data, D.limit)) return data[8] === 1 ? 'limit' : data[8] === 0 ? 'post_only' : null;
  if (startsWith(data, D.cancelById)) return 'cancel_by_id';
  if (startsWith(data, D.cancelAll)) return data.length === 8 ? 'cancel_all' : null;
  if (startsWith(data, D.createConditional)) return data.length === 9 ? 'create_conditional' : null;
  if (startsWith(data, D.positionStop)) return 'position_stop';
  if (startsWith(data, D.cancelConditional)) return 'cancel_conditional';
  if (startsWith(data, D.swapNative)) return 'swap_native';
  if (startsWith(data, D.swapSpotUsdc)) return 'swap_spot_usdc';
  return null;
}

const ALLOWED: Readonly<Record<AgentTxPurpose, readonly Kind[]>> = {
  grid_place: ['post_only'],
  grid_stop: ['cancel_all', 'market'],
  entry_order: ['market', 'limit', 'post_only', 'create_conditional', 'position_stop'],
  increase_order: ['market', 'limit', 'post_only', 'create_conditional', 'position_stop'],
  reduce_order: ['market', 'limit', 'post_only'],
  exit_order: ['market', 'limit', 'post_only'],
  stop: ['create_conditional', 'position_stop'],
  cancel: ['cancel_by_id', 'cancel_all', 'cancel_conditional'],
  swap_in: ['swap_native', 'swap_spot_usdc'],
  swap_out: ['swap_native', 'swap_spot_usdc'],
  // Futures DCA purposes are never inspected by this legacy path: the DCA inspector (inspect-dca.ts) checks them.
  dca_open: [],
  dca_place: [],
  dca_bracket: [],
  dca_stop: [],
  dca_exit: [],
  dca_cancel: [],
};

const REDUCE_ONLY_PURPOSES: readonly AgentTxPurpose[] = ['grid_stop', 'reduce_order', 'exit_order', 'stop', 'cancel'];

const refuse = (reason: ConstructorParameters<typeof SignRefusedError>[0]): never => {
  throw new SignRefusedError(reason);
};

/** Reference account lists for one (owner, agent, fee payer, market), built by the SDK. */
interface References {
  readonly trader: string;
  readonly assetId: number;
  /** Market orders, limit and post-only orders, cancel by id and cancel all share this list. */
  readonly orderAccounts: readonly string[];
  readonly createConditionalAccounts: readonly string[];
  readonly positionStopAccounts: readonly string[];
  readonly cancelConditionalAccounts: readonly string[];
}

const addrs = (ix: Instruction): string[] => (ix.accounts ?? []).map((a) => String(a.address));
const sideOf = (side: Side): TradeSide => (side === Side.Bid ? 'buy' : 'sell');
const big = (v: unknown): bigint => (typeof v === 'bigint' ? v : BigInt(v as number | string));

export function createPhoenixInspector(client: PhoenixClient, now: () => number = Date.now): TransactionInspector {
  const cache = new Map<string, { at: number; refs: Promise<References> }>();

  async function build(owner: string, agent: string, feePayer: string, intent: AgentIntent): Promise<References> {
    await client.exchange.ready();
    const ctx = client.exchange.instructionContext(intent.market);
    if (!ctx) throw new Error('market unknown to the exchange metadata');
    const authority = owner as Authority;
    const positionAuthority = agent as Authority;
    const payer = feePayer as Authority;
    const symbol = intent.market as Parameters<PhoenixClient['ixs']['buildCancelAll']>[0]['symbol'];
    const account = { traderPdaIndex: MAIN_ACCOUNT.portfolioIndex, traderSubaccountIndex: MAIN_ACCOUNT.subaccountIndex };
    const trader = await client.pda.getTraderAddress({ authority, traderPdaIndex: account.traderPdaIndex, subaccountIndex: account.traderSubaccountIndex });
    const conditional = await getPhoenixConditionalOrdersAddress({ traderAccount: trader });
    const trigger = { triggerDirection: Direction.GreaterThan, tradeSide: Side.Bid, orderKind: StopLossOrderKind.IOC, triggerPrice: 2n, executionPrice: 2n };
    const [orders, create, stop] = await Promise.all([
      client.ixs.buildCancelAll({ authority, positionAuthority, symbol, ...account }),
      client.ixs.buildCreateConditionalOrdersAccount({ authority, positionAuthority, payer, capacity: MAX_CONDITIONAL_CAPACITY, ...account }),
      client.ixs.buildPlacePositionConditionalOrder({
        authority, positionAuthority, payer, symbol, greaterTriggerOrder: trigger, lessTriggerOrder: null, sizePercent: 100, ...account,
      } as Parameters<PhoenixClient['ixs']['buildPlacePositionConditionalOrder']>[0]),
    ]);
    const cancelConditional = buildCancelConditionalOrderIx({
      traderAccount: trader,
      traderWallet: positionAuthority,
      orderbook: ctx.market.marketPubkey as Parameters<typeof buildCancelConditionalOrderIx>[0]['orderbook'],
      traderConditionalOrders: conditional,
      conditionalOrderIndex: 1,
      disableFirst: true,
      disableSecond: true,
    });
    return {
      trader: String(trader),
      assetId: Number(ctx.market.assetId),
      orderAccounts: addrs(orders),
      createConditionalAccounts: addrs(create),
      positionStopAccounts: addrs(stop),
      cancelConditionalAccounts: addrs(cancelConditional),
    };
  }

  function references(owner: string, agent: string, feePayer: string, intent: AgentIntent): Promise<References> {
    const key = `${owner}|${agent}|${feePayer}|${intent.market}`;
    const hit = cache.get(key);
    if (hit && now() - hit.at < REFERENCE_TTL_MS) return hit.refs;
    const refs = build(owner, agent, feePayer, intent);
    cache.set(key, { at: now(), refs });
    refs.catch(() => cache.delete(key));
    return refs;
  }

  return {
    async inspect(input: InspectionInput): Promise<InspectionResult> {
      const { owner, agent, feePayer, purpose, intent, message } = input;
      if (intent.maxBaseLots < 0n) refuse('exceeds_size');
      if (REDUCE_ONLY_PURPOSES.includes(purpose) && !intent.reduceOnly) refuse('not_reduce_only');
      if (isSwapPurpose(purpose)) {
        const want: TradeSide = purpose === 'swap_in' ? 'buy' : 'sell';
        if (!intent.swap || intent.swap.direction !== want || intent.order !== null || intent.stop !== null) refuse('swap_mismatch');
      } else if (intent.swap) {
        refuse('swap_mismatch');
      }
      const programs = [...new Set(message.instructions.map((ix) => ix.programAddress))];
      const allowedPrograms = isSwapPurpose(purpose) ? SWAP_PROGRAMS : ORDER_PROGRAMS;
      if (!programs.every((p) => allowedPrograms.has(p))) refuse('program_not_allowed');

      const budget = checkComputeBudget(message.instructions);
      if (purpose === 'grid_place' || purpose === 'grid_stop' || intent.cancelIds || intent.gridCancel || intent.gridCreateStopAccount !== undefined) {
        await inspectGrid(input, client, now());
        return { programs, computeUnitLimit: budget.limit, computeUnitPrice: budget.price };
      }
      if (intent.gridOrders) refuse('grid_mismatch');
      const refs = await references(owner, agent, feePayer, intent);
      const ctx: Ctx = { owner, agent, feePayer, purpose, intent, refs, stops: 0, swaps: { advanced: 0n, repaid: 0n } };
      let orderLots = 0n;
      let phoenixCount = 0;
      for (const ix of message.instructions) {
        if (ix.programAddress === COMPUTE_BUDGET) continue;
        if (ix.programAddress !== PHOENIX) {
          checkSwapWrapper(ix, ctx);
          continue;
        }
        phoenixCount++;
        orderLots += checkPhoenix(ix, ctx);
      }
      if (orderLots > intent.maxBaseLots) refuse('exceeds_size');
      if (phoenixCount === 0) refuse('instruction_not_allowed');
      if (isSwapPurpose(purpose) && phoenixCount !== 1) refuse('instruction_not_allowed');
      if (ctx.swaps.advanced !== ctx.swaps.repaid) refuse('foreign_account');
      return { programs, computeUnitLimit: budget.limit, computeUnitPrice: budget.price };
    },
  };
}

interface Ctx {
  readonly owner: string;
  readonly agent: string;
  readonly feePayer: string;
  readonly purpose: AgentTxPurpose;
  readonly intent: AgentIntent;
  readonly refs: References;
  stops: number;
  readonly swaps: { advanced: bigint; repaid: bigint };
}

function checkComputeBudget(ixs: readonly ResolvedInstruction[]): { limit: number | null; price: bigint | null } {
  let limit: number | null = null;
  let price: bigint | null = null;
  for (const ix of ixs) {
    if (ix.programAddress !== COMPUTE_BUDGET) continue;
    if (ix.accounts.length !== 0) refuse('instruction_not_allowed');
    const b = Buffer.from(ix.data);
    if (b[0] === 2 && b.length === 5) {
      if (limit !== null) refuse('compute_budget_exceeded');
      limit = b.readUInt32LE(1);
    } else if (b[0] === 3 && b.length === 9) {
      if (price !== null) refuse('compute_budget_exceeded');
      price = b.readBigUInt64LE(1);
    } else if (!(b[0] === 4 && b.length === 5)) {
      // 4 = SetLoadedAccountsDataSizeLimit (costs nothing); every other kind is refused.
      refuse('instruction_not_allowed');
    }
  }
  if (price !== null && limit === null) refuse('compute_budget_exceeded'); // the fee bound needs the limit
  if (limit !== null && limit > MAX_COMPUTE_UNIT_LIMIT) refuse('compute_budget_exceeded');
  if (price !== null && price > MAX_COMPUTE_UNIT_PRICE) refuse('compute_budget_exceeded');
  return { limit, price };
}

/** The message's account list must equal the reference, address by address, length included. */
function sameAccounts(ix: ResolvedInstruction, expected: readonly string[]): void {
  if (ix.accounts.length !== expected.length || ix.accounts.some((a, i) => a.address !== expected[i])) refuse('foreign_account');
}

function signerAt(ix: ResolvedInstruction, i: number): void {
  if (!ix.accounts[i]?.signer) refuse('foreign_account');
}

/** Checks one Phoenix instruction; returns the base lots it orders (0 for anything that is not an order). */
function checkPhoenix(ix: ResolvedInstruction, ctx: Ctx): bigint {
  const kind = kindOf(ix.data);
  if (kind === null || !ALLOWED[ctx.purpose].includes(kind)) return refuse('instruction_not_allowed');
  const { refs, intent } = ctx;
  switch (kind) {
    case 'market':
    case 'limit':
    case 'post_only':
      sameAccounts(ix, refs.orderAccounts);
      signerAt(ix, 3);
      return checkOrderPacket(kind, ix.data, intent);
    case 'cancel_by_id':
    case 'cancel_all':
      sameAccounts(ix, refs.orderAccounts);
      signerAt(ix, 3);
      return 0n;
    case 'create_conditional': {
      sameAccounts(ix, refs.createConditionalAccounts);
      signerAt(ix, 3);
      const capacity = ix.data[8] ?? 0;
      if (capacity < 1 || capacity > MAX_CONDITIONAL_CAPACITY) refuse('instruction_not_allowed');
      return 0n;
    }
    case 'position_stop':
      sameAccounts(ix, refs.positionStopAccounts);
      signerAt(ix, 3);
      signerAt(ix, ix.accounts.length - 3);
      if (++ctx.stops > 1) refuse('instruction_not_allowed');
      checkStop(ix.data, intent, refs.assetId);
      return 0n;
    case 'cancel_conditional':
      // The index is in the data; only the agent's own conditional orders account can be touched.
      sameAccounts(ix, refs.cancelConditionalAccounts);
      signerAt(ix, 4);
      return 0n;
    case 'swap_native':
    case 'swap_spot_usdc': {
      // UNVERIFIED against a real Phoenix swap (no G5 record holds the raw transaction); the signer refuses swap
      // purposes while swaps are disabled. Layouts from the SDK's swap plan validator: signer 8, trader 10 or 11.
      const traderIndex = kind === 'swap_native' ? 10 : 11;
      const n = ix.accounts.length;
      if (n <= traderIndex) refuse('foreign_account');
      if (!ix.accounts[8]?.signer || !ix.accounts[traderIndex]?.writable) refuse('foreign_account');
      ix.accounts.forEach((a, i) => {
        if (i === 8 ? a.address !== ctx.agent : i === traderIndex ? a.address !== refs.trader : a.address === ctx.agent || a.address === ctx.feePayer) {
          refuse('foreign_account');
        }
      });
      checkSwapHeader(ix.data, ctx);
      return 0n;
    }
  }
}

function checkOrderPacket(kind: 'market' | 'limit' | 'post_only', data: Uint8Array, intent: AgentIntent): bigint {
  let side: Side;
  let lots: bigint;
  let ticks: bigint | null;
  let flags: number;
  let cancelExisting: boolean;
  try {
    if (kind === 'market') {
      const p = getPlaceMarketOrderDecoder().decode(data);
      if (p.numQuoteLots !== null) refuse('exceeds_size'); // size by base lots only
      side = p.side;
      lots = big(p.numBaseLots);
      ticks = p.priceInTicks === null ? null : big(p.priceInTicks);
      flags = Number(p.orderFlags);
      cancelExisting = p.cancelExisting;
    } else if (kind === 'limit') {
      const p = getPlaceLimitOrderDecoder().decode(data);
      side = p.side;
      lots = big(p.numBaseLots);
      ticks = big(p.priceInTicks);
      flags = Number(p.orderFlags);
      cancelExisting = p.cancelExisting;
    } else {
      const p = getPlacePostOnlyOrderDecoder().decode(data);
      side = p.side;
      lots = big(p.numBaseLots);
      ticks = big(p.priceInTicks);
      flags = Number(p.orderFlags);
      cancelExisting = p.cancelExisting;
    }
  } catch (err) {
    if (err instanceof SignRefusedError) throw err;
    return refuse('message_invalid');
  }
  if (lots <= 0n) refuse('exceeds_size');
  if (flags !== OrderFlags.None && flags !== OrderFlags.ReduceOnly) refuse('instruction_not_allowed');
  if (cancelExisting) refuse('instruction_not_allowed');
  if (intent.reduceOnly && flags !== OrderFlags.ReduceOnly) refuse('not_reduce_only');
  const want = intent.order;
  if (want === null || sideOf(side) !== want.side) return refuse('price_out_of_bounds');
  if (ticks === null) return refuse('price_out_of_bounds'); // an IOC without a price limit
  if (want.side === 'sell' ? ticks < want.worstPriceTicks : ticks > want.worstPriceTicks) refuse('price_out_of_bounds');
  return lots;
}

/** The one stop the intent allows, bound exactly: slot, direction, side, kind, trigger and execution price, size. */
function checkStop(data: Uint8Array, intent: AgentIntent, assetId: number): void {
  let p: ReturnType<ReturnType<typeof getPlacePositionConditionalOrderDecoder>['decode']>;
  try {
    p = getPlacePositionConditionalOrderDecoder().decode(data);
  } catch {
    return refuse('message_invalid');
  }
  const want = intent.stop;
  if (want === null) return refuse('instruction_not_allowed');
  if (Number(p.assetId) !== assetId) refuse('foreign_account');
  const percentOnly = p.sizeBaseLots === null && p.sizePercent !== null && p.sizePercent > 0 && p.sizePercent <= 100;
  const lotsOnly = p.sizePercent === null && p.sizeBaseLots !== null && big(p.sizeBaseLots) > 0n && big(p.sizeBaseLots) <= intent.maxBaseLots;
  if (!percentOnly && !lotsOnly) refuse('exceeds_size');
  const buyBack = want.tradeSide === 'buy';
  const t = buyBack ? p.greaterTriggerOrder : p.lessTriggerOrder;
  const other = buyBack ? p.lessTriggerOrder : p.greaterTriggerOrder;
  if (t === null || other !== null) return refuse('instruction_not_allowed');
  const trigger = big(t.triggerPrice);
  const execution = big(t.executionPrice);
  const shapeOk =
    t.triggerDirection === (buyBack ? Direction.GreaterThan : Direction.LessThan) &&
    sideOf(t.tradeSide) === want.tradeSide &&
    t.orderKind === StopLossOrderKind.IOC &&
    (buyBack ? trigger <= execution : execution <= trigger);
  if (!shapeOk) refuse('instruction_not_allowed');
  if (trigger !== want.triggerTicks || execution !== want.executionTicks) refuse('price_out_of_bounds');
}

/** Header shared by swap_native and swap_spot_with_usdc: discriminator, direction u8, amountIn u64, minOut u64. */
function checkSwapHeader(data: Uint8Array, ctx: Ctx): void {
  const want = ctx.intent.swap;
  if (!want || data.length < 25) return refuse('swap_mismatch');
  const b = Buffer.from(data);
  const direction = b[8] === 1 ? 'buy' : b[8] === 0 ? 'sell' : null;
  const amountIn = b.readBigUInt64LE(9);
  const minOut = b.readBigUInt64LE(17);
  if (direction !== want.direction || amountIn !== want.amountInAtoms || minOut === 0n || minOut !== want.minOutAtoms) {
    refuse('swap_mismatch');
  }
}

/** System, Token, Associated Token and Parrot instructions of a swap transaction (UNVERIFIED, see above). */
function checkSwapWrapper(ix: ResolvedInstruction, ctx: Ctx): void {
  const { agent, feePayer } = ctx;
  const b = Buffer.from(ix.data);
  switch (ix.programAddress) {
    case SYSTEM: {
      if (!(b.length === 12 && b.readUInt32LE(0) === 2 && ix.accounts.length === 2)) refuse('instruction_not_allowed');
      const from = ix.accounts[0]?.address;
      const to = ix.accounts[1]?.address;
      const lamports = b.readBigUInt64LE(4);
      if (lamports > MAX_RENT_ADVANCE_LAMPORTS) refuse('foreign_account');
      if (from === feePayer && to === agent) ctx.swaps.advanced += lamports;
      else if (from === agent && to === feePayer) ctx.swaps.repaid += lamports;
      else refuse('foreign_account');
      return;
    }
    case TOKEN: {
      if (!(b.length === 1 && b[0] === 9 && ix.accounts.length === 3)) refuse('instruction_not_allowed');
      const dest = ix.accounts[1]?.address;
      if (dest !== feePayer && dest !== agent) refuse('foreign_account');
      if (ix.accounts[0]?.address === feePayer || ix.accounts[0]?.address === agent) refuse('foreign_account');
      return;
    }
    case ATA: {
      if (!(b.length === 1 && b[0] === 1 && ix.accounts.length === 6)) refuse('instruction_not_allowed');
      const payer = ix.accounts[0]?.address;
      if (payer !== feePayer && payer !== agent) refuse('foreign_account');
      if (ix.accounts[2]?.address !== agent) refuse('foreign_account'); // token accounts for the agent only
      return;
    }
    case PARROT: {
      // The staging program cannot be decoded here; the fee payer must not appear in it at all.
      if (ix.accounts.some((a) => a.address === feePayer)) refuse('foreign_account');
      return;
    }
    default:
      refuse('program_not_allowed');
  }
}
