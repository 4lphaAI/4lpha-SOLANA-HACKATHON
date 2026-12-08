// The Futures DCA message inspection (src/venue/phoenix/inspect-dca.ts), offline on the recorded Phoenix snapshot with
// the real Rise builders: every message is compiled exactly as the executor compiles it, then inspected.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { type Authority, type ImmediateOrCancelOrderPacket, OrderFlags, SelfTradeBehavior, Side } from '@ellipsis-labs/rise';
import type { Instruction } from '@solana/kit';
import { compileV0Message, computeBudgetInstructions, PLACEHOLDER_LIFETIME, resolveMessage } from '../src/chain/transactions.ts';
import { DcaRefusedError } from '../src/signer/privy/dca.ts';
import { SignRefusedError } from '../src/signer/privy/types.ts';
import type { DcaAction } from '../src/strategies/futures-dca/io.ts';
import { createAgentBuilders } from '../src/venue/phoenix/agent-builders.ts';
import { checkBracketPacket, checkExitPacket, createDcaInspect } from '../src/venue/phoenix/inspect-dca.ts';
import { installPhoenixReplay, newKey, phoenixClient, type TestKey } from './helpers/agent.ts';
import type { ReplayHandle } from './helpers/replay.ts';

async function reason(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    if (err instanceof DcaRefusedError) return 'dca:' + err.dcaReason;
    if (err instanceof SignRefusedError) return err.reason;
    throw err;
  }
  return 'accepted';
}

describe('Futures DCA inspection', () => {
  let replay: ReplayHandle;
  let owner: TestKey;
  let agent: TestKey;
  let fee: TestKey;
  const client = phoenixClient();
  const builders = createAgentBuilders(client);
  const inspect = createDcaInspect(client);
  before(async () => {
    replay = installPhoenixReplay();
    [owner, agent, fee] = await Promise.all([newKey(), newKey(), newKey()]);
  });
  after(() => replay.restore());

  const parties = () => ({ owner: owner.address, agent: agent.address, symbol: 'SOL' as const });
  const message = (ixs: Instruction[], budget = true) =>
    resolveMessage(compileV0Message(fee.address, [...(budget ? computeBudgetInstructions(150_000, 100_000n) : []), ...ixs], PLACEHOLDER_LIFETIME).messageBytes, {});
  const run = (action: DcaAction, ixs: Instruction[], extra: { exitLimitTicks?: bigint | null; createConditionalAccount?: boolean; budget?: boolean; side?: 'long' | 'short' } = {}) =>
    inspect({ owner: owner.address, agent: agent.address, feePayer: fee.address, purpose: 'dca_exit', side: extra.side ?? 'long', market: 'SOL', action,
      message: message(ixs, extra.budget ?? true), createConditionalAccount: extra.createConditionalAccount ?? false, exitLimitTicks: extra.exitLimitTicks ?? null });
  const exitAction: DcaAction = { kind: 'dca_exit', actionId: 'x', reason: 'dca_close', positionSequence: 7, lots: 5n, worstPriceTicks: null };

  it('exit_inspector_requires_full_min_fill_and_only_permitted_budget_prefix (R66)', async () => {
    const good = await builders.marketOrder({ ...parties(), side: 'sell', lots: 5n, limitTicks: 6_000n, reduceOnly: true });
    assert.equal(await reason(run(exitAction, [good], { exitLimitTicks: 6_000n })), 'accepted');
    // a minimum fill of one lot, the rest identical: refused (byte comparison, then the explicit packet check)
    const packet: ImmediateOrCancelOrderPacket = {
      side: Side.Ask, priceInTicks: 6_000n as ImmediateOrCancelOrderPacket['priceInTicks'], numBaseLots: 5n as ImmediateOrCancelOrderPacket['numBaseLots'],
      numQuoteLots: null, minBaseLotsToFill: 1n as ImmediateOrCancelOrderPacket['minBaseLotsToFill'], minQuoteLotsToFill: 1n as ImmediateOrCancelOrderPacket['minQuoteLotsToFill'],
      selfTradeBehavior: SelfTradeBehavior.Abort, matchLimit: null, clientOrderId: 0n, lastValidSlot: null, orderFlags: OrderFlags.ReduceOnly, cancelExisting: false,
    };
    const weak = await client.ixs.buildPlaceMarketOrder({ authority: owner.address as Authority, positionAuthority: agent.address as Authority,
      symbol: 'SOL' as Parameters<typeof client.ixs.buildPlaceMarketOrder>[0]['symbol'], orderPacket: packet, traderPdaIndex: 0, traderSubaccountIndex: 0 });
    assert.equal(await reason(run(exitAction, [weak], { exitLimitTicks: 6_000n })), 'dca:message_mismatch');
    assert.throws(() => checkExitPacket(weak.data as Uint8Array, 'sell', 5n, 6_000n), (e: unknown) => e instanceof SignRefusedError && e.reason === 'exceeds_size');
    // two IOCs, a cancel in front, or a non-reduce-only order: refused
    assert.equal(await reason(run(exitAction, [good, good], { exitLimitTicks: 6_000n })), 'dca:message_mismatch');
    assert.equal(await reason(run(exitAction, [await builders.cancelAllOrders(parties()), good], { exitLimitTicks: 6_000n })), 'dca:message_mismatch');
    const open = await builders.marketOrder({ ...parties(), side: 'sell', lots: 5n, limitTicks: 6_000n, reduceOnly: false });
    assert.equal(await reason(run(exitAction, [open], { exitLimitTicks: 6_000n })), 'dca:message_mismatch');
    assert.throws(() => checkExitPacket(open.data as Uint8Array, 'sell', 5n, 6_000n), (e: unknown) => e instanceof SignRefusedError && e.reason === 'not_reduce_only');
    // a ComputeBudget instruction after the order is not the permitted prefix
    const late = resolveMessage(compileV0Message(fee.address, [good, ...computeBudgetInstructions(150_000, 100_000n)], PLACEHOLDER_LIFETIME).messageBytes, {});
    assert.equal(await reason(inspect({ owner: owner.address, agent: agent.address, feePayer: fee.address, purpose: 'dca_exit', side: 'long', market: 'SOL',
      action: exitAction, message: late, createConditionalAccount: false, exitLimitTicks: 6_000n })), 'instruction_not_allowed');
    // a different price limit than the signer approved
    assert.equal(await reason(run(exitAction, [good], { exitLimitTicks: 6_001n })), 'dca:message_mismatch');
  });

  it('open: optional account creation, the market IOC, then the two-leg bracket with spec 3.4 sides and directions', async () => {
    const bracket = { takeProfit: { triggerTicks: 7_000n, executionTicks: 6_983n }, stopLoss: { triggerTicks: 6_400n, executionTicks: 6_080n } };
    const action: DcaAction = { kind: 'dca_open', actionId: 'o', roundNo: 1, side: 'buy', baseLots: 3n, limitTicks: 6_800n, anchorTicks: 6_700n, capitalMicro: 1n, bracket };
    const ixs = [
      await builders.createConditionalOrdersAccount({ owner: owner.address, agent: agent.address, feePayer: fee.address }),
      await builders.marketOrder({ ...parties(), side: 'buy', lots: 3n, limitTicks: 6_800n, reduceOnly: false }),
      await builders.positionBracket({ ...parties(), feePayer: fee.address, positionSide: 'long', ...bracket }),
    ];
    assert.equal(await reason(run(action, ixs, { createConditionalAccount: true })), 'accepted');
    assert.equal(await reason(run(action, ixs.slice(1), { createConditionalAccount: true })), 'dca:message_mismatch', 'the account creation is missing');
    assert.equal(await reason(run(action, ixs, { createConditionalAccount: false })), 'dca:message_mismatch', 'an unexpected account creation');
    // a one-leg stop where the bracket belongs
    const oneLeg = await builders.positionStop({ ...parties(), feePayer: fee.address, positionSide: 'long', triggerTicks: 6_400n, executionTicks: 6_080n });
    assert.equal(await reason(run(action, [ixs[1]!, oneLeg])), 'dca:message_mismatch');
    assert.throws(() => checkBracketPacket(oneLeg.data as Uint8Array, 'long', bracket), (e: unknown) => e instanceof SignRefusedError);
    // the short's bracket read as a long's
    const shortBracket = await builders.positionBracket({ ...parties(), feePayer: fee.address, positionSide: 'short',
      takeProfit: { triggerTicks: 6_400n, executionTicks: 6_416n }, stopLoss: { triggerTicks: 7_000n, executionTicks: 7_350n } });
    assert.throws(() => checkBracketPacket(shortBracket.data as Uint8Array, 'long', bracket), (e: unknown) => e instanceof SignRefusedError);
    checkBracketPacket(shortBracket.data as Uint8Array, 'short', { takeProfit: { triggerTicks: 6_400n, executionTicks: 6_416n }, stopLoss: { triggerTicks: 7_000n, executionTicks: 7_350n } });
  });

  it('places, cancels, rebrackets and one-leg stops match their references exactly', async () => {
    const order = { slot: 1, side: 'buy' as const, priceTicks: 6_300n, lots: 4n, clientOrderId: 123n, lastValidSlot: 9_000n };
    const place: DcaAction = { kind: 'dca_place', actionId: 'p', roundNo: 1, orders: [order] };
    assert.equal(await reason(run(place, [await builders.postOnly({ ...parties(), order })])), 'accepted');
    assert.equal(await reason(run(place, [await builders.postOnly({ ...parties(), order: { ...order, lots: 5n } })])), 'dca:message_mismatch');
    const cancel: DcaAction = { kind: 'cancel_legs', actionId: 'c', indices: [{ index: 2, sequenceNumber: 9n }] };
    assert.equal(await reason(run(cancel, [await builders.cancelStop({ ...parties(), index: 2 })])), 'accepted');
    assert.equal(await reason(run(cancel, [await builders.cancelStop({ ...parties(), index: 3 })])), 'dca:message_mismatch');
    const bracket = { takeProfit: { triggerTicks: 7_000n, executionTicks: 6_983n }, stopLoss: { triggerTicks: 6_400n, executionTicks: 6_080n } };
    const rb: DcaAction = { kind: 'rebracket', actionId: 'r', cancelIndex: 2, bracket };
    assert.equal(await reason(run(rb, [await builders.cancelStop({ ...parties(), index: 2 }), await builders.positionBracket({ ...parties(), feePayer: fee.address, positionSide: 'long', ...bracket })])), 'accepted');
    const stop: DcaAction = { kind: 'dca_stop', actionId: 's', positionSequence: 7, triggerTicks: 6_400n, executionTicks: 6_080n };
    assert.equal(await reason(run(stop, [await builders.positionStop({ ...parties(), feePayer: fee.address, positionSide: 'long', triggerTicks: 6_400n, executionTicks: 6_080n })])), 'accepted');
    const all: DcaAction = { kind: 'cancel_adds', actionId: 'a', mode: 'all', orders: [] };
    assert.equal(await reason(run(all, [await builders.cancelAllOrders(parties())])), 'accepted');
  });

  it('a foreign program is refused before anything else', async () => {
    const transfer: Instruction = { programAddress: '11111111111111111111111111111111' as Instruction['programAddress'], accounts: [], data: new Uint8Array([2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]) };
    assert.equal(await reason(run(exitAction, [transfer], { exitLimitTicks: 6_000n })), 'program_not_allowed');
  });
});
