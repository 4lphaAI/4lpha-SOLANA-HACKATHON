// The Futures DCA transaction inspector (docs/specs/futures-dca.md v0.4.1 section 6, R66). FULL-CHAIN ITEM.
//
// As Grid's inspector, it never trusts the message: it builds its own REFERENCE instructions with the Rise SDK from
// the owner, the agent, the fee payer and the engine's action (already checked by src/signer/privy/dca.ts against
// the signer's own reads), compiles them the same way, and requires every non-ComputeBudget instruction of the
// message to equal the reference byte for byte, account by account (address, signer and writable flags). On top of
// that it decodes the exit and the bracket and checks them explicitly, so a builder change cannot widen them:
// - dca_exit: only the permitted ComputeBudget prefix, then exactly ONE Phoenix market IOC, ReduceOnly, with
//   numBaseLots = minBaseLotsToFill = the full position (R66);
// - brackets: one position conditional, sizePercent 100, sizeBaseLots null, both legs IOC with the sides and
//   directions of spec 3.4.
// The legacy inspector's rules (inspect.ts) are untouched; DCA purposes never reach them.
import {
  Direction, getPhoenixProgramAddress, getPlaceMarketOrderDecoder, getPlacePositionConditionalOrderDecoder, OrderFlags,
  type PhoenixClient, Side, StopLossOrderKind,
} from '@ellipsis-labs/rise';
import type { Instruction } from '@solana/kit';
import { compileV0Message, COMPUTE_BUDGET_PROGRAM, PLACEHOLDER_LIFETIME, resolveMessage } from '../../chain/transactions.ts';
import type { Market } from '../../domain/markets.ts';
import type { DcaInspect } from '../../signer/privy/dca.ts';
import { DcaRefusedError } from '../../signer/privy/dca.ts';
import {
  type InspectionResult, MAX_COMPUTE_UNIT_LIMIT, MAX_COMPUTE_UNIT_PRICE, type ResolvedInstruction, SignRefusedError, type SignRefusal,
} from '../../signer/privy/types.ts';
import type { AgentBuilders } from './agent-builders.ts';
import { createAgentBuilders } from './agent-builders.ts';

const PHOENIX = String(getPhoenixProgramAddress());
const MAX_LEG_CANCELS = 4;

const refuse = (reason: SignRefusal): never => {
  throw new SignRefusedError(reason);
};
const mismatch = (): never => {
  throw new DcaRefusedError('message_mismatch');
};

/** Grid's ComputeBudget rules, unchanged: limit, price, loaded-data size only; the price needs the limit. */
export function checkDcaComputeBudget(ixs: readonly ResolvedInstruction[]): { limit: number | null; price: bigint | null } {
  let limit: number | null = null;
  let price: bigint | null = null;
  for (const ix of ixs) {
    if (ix.programAddress !== COMPUTE_BUDGET_PROGRAM) continue;
    if (ix.accounts.length !== 0) refuse('instruction_not_allowed');
    const b = Buffer.from(ix.data);
    if (b[0] === 2 && b.length === 5) {
      if (limit !== null) refuse('compute_budget_exceeded');
      limit = b.readUInt32LE(1);
    } else if (b[0] === 3 && b.length === 9) {
      if (price !== null) refuse('compute_budget_exceeded');
      price = b.readBigUInt64LE(1);
    } else if (!(b[0] === 4 && b.length === 5)) {
      refuse('instruction_not_allowed');
    }
  }
  if (price !== null && limit === null) refuse('compute_budget_exceeded');
  if (limit !== null && limit > MAX_COMPUTE_UNIT_LIMIT) refuse('compute_budget_exceeded');
  if (price !== null && price > MAX_COMPUTE_UNIT_PRICE) refuse('compute_budget_exceeded');
  return { limit, price };
}

const big = (v: unknown): bigint => (typeof v === 'bigint' ? v : BigInt(v as number | string));

/** R66: exactly one reduce-only market IOC whose base lots and minimum fill both equal the full position. */
export function checkExitPacket(data: Uint8Array, side: 'buy' | 'sell', lots: bigint, limitTicks: bigint): void {
  let p: ReturnType<ReturnType<typeof getPlaceMarketOrderDecoder>['decode']>;
  try {
    p = getPlaceMarketOrderDecoder().decode(data);
  } catch {
    return refuse('message_invalid');
  }
  const minFill = big(p.minBaseLotsToFill);
  if (big(p.numBaseLots) !== lots || minFill !== lots || p.numQuoteLots !== null) refuse('exceeds_size');
  if (Number(p.orderFlags) !== OrderFlags.ReduceOnly) refuse('not_reduce_only');
  if (p.cancelExisting || p.lastValidSlot !== null) refuse('instruction_not_allowed');
  if ((p.side === Side.Bid ? 'buy' : 'sell') !== side || p.priceInTicks === null || big(p.priceInTicks) !== limitTicks) refuse('price_out_of_bounds');
}

/** Spec 3.4: one position conditional for 100 % of the position, both legs IOC, sides and directions by position side. */
export function checkBracketPacket(data: Uint8Array, side: 'long' | 'short', legs: {
  readonly takeProfit: { readonly triggerTicks: bigint; readonly executionTicks: bigint } | null;
  readonly stopLoss: { readonly triggerTicks: bigint; readonly executionTicks: bigint };
}): void {
  let p: ReturnType<ReturnType<typeof getPlacePositionConditionalOrderDecoder>['decode']>;
  try {
    p = getPlacePositionConditionalOrderDecoder().decode(data);
  } catch {
    return refuse('message_invalid');
  }
  if (p.sizeBaseLots !== null || p.sizePercent !== 100) refuse('exceeds_size');
  const exit = side === 'long' ? Side.Ask : Side.Bid;
  const tpLeg = side === 'long' ? p.greaterTriggerOrder : p.lessTriggerOrder;
  const slLeg = side === 'long' ? p.lessTriggerOrder : p.greaterTriggerOrder;
  const leg = (t: typeof tpLeg, dir: Direction, want: { triggerTicks: bigint; executionTicks: bigint }) => {
    if (t === null || t.orderKind !== StopLossOrderKind.IOC || t.tradeSide !== exit || t.triggerDirection !== dir) return refuse('instruction_not_allowed');
    if (big(t.triggerPrice) !== want.triggerTicks || big(t.executionPrice) !== want.executionTicks) refuse('price_out_of_bounds');
  };
  leg(slLeg, side === 'long' ? Direction.LessThan : Direction.GreaterThan, legs.stopLoss);
  if (legs.takeProfit) leg(tpLeg, side === 'long' ? Direction.GreaterThan : Direction.LessThan, legs.takeProfit);
  else if (tpLeg !== null) refuse('instruction_not_allowed');
}

/** The DCA inspection, bound to the inspector's Phoenix client (and optionally injected builders for tests). */
export function createDcaInspect(client: PhoenixClient, buildersIn?: AgentBuilders): DcaInspect {
  const builders = buildersIn ?? createAgentBuilders(client);
  return async (input): Promise<InspectionResult> => {
    const { owner, agent, feePayer, action, message, side } = input;
    const programs = [...new Set(message.instructions.map((ix) => ix.programAddress))];
    if (!programs.every((p) => p === PHOENIX || p === COMPUTE_BUDGET_PROGRAM)) refuse('program_not_allowed');
    const budget = checkDcaComputeBudget(message.instructions);
    const actual = message.instructions.filter((ix) => ix.programAddress !== COMPUTE_BUDGET_PROGRAM);
    // ComputeBudget instructions may only come first (the executor's prefix)
    const firstPhoenix = message.instructions.findIndex((ix) => ix.programAddress !== COMPUTE_BUDGET_PROGRAM);
    if (firstPhoenix >= 0 && message.instructions.slice(firstPhoenix).some((ix) => ix.programAddress === COMPUTE_BUDGET_PROGRAM)) refuse('instruction_not_allowed');
    const symbol = input.market as Market;
    const parties = { owner, agent, symbol };
    const expected: Instruction[] = [];
    const exitSide = side === 'long' ? 'sell' : 'buy';
    switch (action.kind) {
      case 'dca_open':
        if (input.createConditionalAccount) expected.push(await builders.createConditionalOrdersAccount({ owner, agent, feePayer }));
        expected.push(await builders.marketOrder({ ...parties, side: action.side, lots: action.baseLots, limitTicks: action.limitTicks, reduceOnly: false }));
        expected.push(await builders.positionBracket({ ...parties, feePayer, positionSide: side, takeProfit: action.bracket.takeProfit, stopLoss: action.bracket.stopLoss }));
        break;
      case 'dca_place':
        for (const o of action.orders) expected.push(await builders.postOnly({ ...parties, order: { slot: o.slot, side: o.side, priceTicks: o.priceTicks, lots: o.lots, clientOrderId: o.clientOrderId, lastValidSlot: o.lastValidSlot } }));
        break;
      case 'rebracket':
        if (action.cancelIndex !== null) expected.push(await builders.cancelStop({ ...parties, index: action.cancelIndex }));
        expected.push(await builders.positionBracket({ ...parties, feePayer, positionSide: side, takeProfit: action.bracket.takeProfit, stopLoss: action.bracket.stopLoss }));
        break;
      case 'dca_stop':
        expected.push(await builders.positionStop({ ...parties, feePayer, positionSide: side, triggerTicks: action.triggerTicks, executionTicks: action.executionTicks }));
        break;
      case 'dca_exit':
        if (input.exitLimitTicks === null) return mismatch();
        expected.push(await builders.marketOrder({ ...parties, side: exitSide, lots: action.lots, limitTicks: input.exitLimitTicks, reduceOnly: true }));
        break;
      case 'cancel_adds':
        if (action.mode === 'all') expected.push(await builders.cancelAllOrders(parties));
        else expected.push(await builders.cancelById({ ...parties, orders: action.orders }));
        break;
      case 'cancel_legs':
        if (!action.indices.length || action.indices.length > MAX_LEG_CANCELS) return mismatch();
        for (const x of action.indices) expected.push(await builders.cancelStop({ ...parties, index: x.index }));
        break;
    }
    const reference = resolveMessage(compileV0Message(feePayer, expected, PLACEHOLDER_LIFETIME).messageBytes, {}).instructions;
    if (actual.length !== reference.length) return mismatch();
    for (const [i, ref] of reference.entries()) {
      const ix = actual[i];
      if (!ix || ix.programAddress !== ref.programAddress || !Buffer.from(ix.data).equals(Buffer.from(ref.data))) return mismatch();
      if (ix.accounts.length !== ref.accounts.length || ref.accounts.some((a, j) => {
        const b = ix.accounts[j];
        return !b || a.address !== b.address || a.signer !== b.signer || a.writable !== b.writable;
      })) refuse('foreign_account');
    }
    // explicit decoding on top of the byte comparison
    if (action.kind === 'dca_exit') {
      if (actual.length !== 1) refuse('instruction_not_allowed');
      checkExitPacket(actual[0]!.data, exitSide, action.lots, input.exitLimitTicks!);
    } else if (action.kind === 'dca_open' || action.kind === 'rebracket') {
      checkBracketPacket(actual[actual.length - 1]!.data, side, action.bracket);
    } else if (action.kind === 'dca_stop') {
      checkBracketPacket(actual[0]!.data, side, { takeProfit: null, stopLoss: { triggerTicks: action.triggerTicks, executionTicks: action.executionTicks } });
    }
    return { programs, computeUnitLimit: budget.limit, computeUnitPrice: budget.price };
  };
}
