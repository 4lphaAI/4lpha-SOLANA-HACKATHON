import { type Authority, OrderFlags, type PhoenixClient, type PostOnlyOrderPacket, Side } from '@ellipsis-labs/rise';
import type { Instruction } from '@solana/kit';
import { compileV0Message, COMPUTE_BUDGET_PROGRAM, PLACEHOLDER_LIFETIME, resolveMessage } from '../../chain/transactions.ts';
import { STOP_SLIPPAGE_BPS } from '../../strategies/grid/config.ts';
import { checkGridPlacement } from '../../signer/privy/grid.ts';
import { type InspectionInput, SignRefusedError, type SignRefusal } from '../../signer/privy/types.ts';
import { createAgentBuilders } from './agent-builders.ts';

const refuse = (reason: SignRefusal): never => { throw new SignRefusedError(reason); };

/** Build the reference from the intent with the inspector's client. Compilation merges account roles across the batch. */
export async function inspectGrid(input: InspectionInput, client: PhoenixClient, now: number): Promise<void> {
  const { owner, agent, feePayer, purpose, intent, message } = input;
  const actual = message.instructions.filter(ix => ix.programAddress !== COMPUTE_BUDGET_PROGRAM);
  const expected: Instruction[] = [];
  const parties = { owner, agent, symbol: intent.market };
  const builders = createAgentBuilders(client);
  if (purpose !== 'stop' && intent.gridCreateStopAccount !== undefined) refuse('grid_mismatch');
  if (purpose !== 'cancel' && (intent.gridCancel || intent.cancelIds)) refuse('grid_mismatch');
  if (purpose !== 'grid_place' && intent.gridOrders) refuse('grid_mismatch');
  if (purpose === 'grid_place') {
    if (!input.grid || !intent.gridOrders || intent.reduceOnly || intent.stop || intent.order || intent.cancelIds) return refuse('grid_mismatch');
    checkGridPlacement(intent.gridOrders, input.grid.limits, input.grid.state, owner, agent, intent.market, now);
    if (intent.gridOrders.reduce((n, o) => n + o.lots, 0n) !== intent.maxBaseLots) refuse('exceeds_size');
    for (const o of intent.gridOrders) {
      const orderPacket: PostOnlyOrderPacket = {
        side: o.side === 'buy' ? Side.Bid : Side.Ask, priceInTicks: o.priceTicks as PostOnlyOrderPacket['priceInTicks'],
        numBaseLots: o.lots as PostOnlyOrderPacket['numBaseLots'], lastValidSlot: o.lastValidSlot,
        clientOrderId: o.clientOrderId, slide: false, cancelExisting: false, orderFlags: OrderFlags.None,
      };
      expected.push(await client.ixs.buildPlacePostOnlyOrder({ authority: owner as Authority, positionAuthority: agent as Authority,
        symbol: intent.market as Parameters<typeof client.ixs.buildPlacePostOnlyOrder>[0]['symbol'],
        traderPdaIndex: 0, traderSubaccountIndex: 0, orderPacket }));
    }
  } else if (purpose === 'grid_stop') {
    if (intent.gridOrders || intent.cancelIds || intent.stop || (!!intent.order !== (intent.maxBaseLots > 0n))) refuse('grid_mismatch');
    expected.push(await builders.cancelAllOrders(parties));
    if (intent.order) expected.push(await builders.marketOrder({ ...parties, side: intent.order.side, lots: intent.maxBaseLots,
      limitTicks: intent.order.worstPriceTicks, reduceOnly: true }));
  } else if (purpose === 'stop' && intent.gridCreateStopAccount !== undefined) {
    const stop = intent.stop;
    if (stop) {
      const buy = stop.tradeSide === 'buy';
      const { triggerTicks: trigger, executionTicks: execution } = stop;
      if (execution <= 0n || trigger <= 0n || (buy ? execution < trigger || execution > (trigger * (10_000n + STOP_SLIPPAGE_BPS) + 9999n) / 10_000n :
          execution > trigger || execution < trigger * (10_000n - STOP_SLIPPAGE_BPS) / 10_000n)) return refuse('price_out_of_bounds');
    }
    if (!stop || intent.order || intent.gridOrders || intent.cancelIds || intent.gridCancel) return refuse('grid_mismatch');
    if (intent.gridCreateStopAccount) expected.push(await builders.createConditionalOrdersAccount({ ...parties, feePayer }));
    expected.push(await builders.positionStop({ ...parties, feePayer, triggerTicks: stop.triggerTicks, executionTicks: stop.executionTicks,
      positionSide: stop.tradeSide === 'sell' ? 'long' : 'short' }));
  } else if (purpose === 'cancel' && intent.gridCancel) {
    if (intent.order || intent.stop || intent.cancelIds || intent.gridOrders) return refuse('grid_mismatch');
    if (intent.gridCancel === 'all') expected.push(await builders.cancelAllOrders(parties));
    else {
      if (!intent.gridCancel.length || intent.gridCancel.length > 4) refuse('grid_mismatch');
      for (const index of intent.gridCancel) expected.push(await builders.cancelStop({ ...parties, index }));
    }
  } else {
    if (purpose !== 'cancel' || !intent.cancelIds || intent.gridOrders || intent.order || intent.stop || intent.maxBaseLots !== 0n) return refuse('grid_mismatch');
    expected.push(await builders.cancelById({ ...parties, orders: intent.cancelIds }));
  }
  const compiled = compileV0Message(feePayer, expected, PLACEHOLDER_LIFETIME);
  const reference = resolveMessage(compiled.messageBytes, {}).instructions;
  if (actual.length !== expected.length) refuse('instruction_not_allowed');
  for (const [i, ref] of reference.entries()) {
    const ix = actual[i];
    if (!ix || ix.programAddress !== ref.programAddress || !Buffer.from(ix.data).equals(ref.data)) return refuse('instruction_not_allowed');
    if (ix.accounts.length !== ref.accounts.length || ref.accounts.some((a, j) => {
      const b = ix.accounts[j];
      return !b || a.address !== b.address || a.signer !== b.signer || a.writable !== b.writable;
    })) refuse('foreign_account');
  }
}
