// The Phoenix transaction inspector (docs/specs/signer-privy.md section 3, checks 6 to 11), offline. Instructions are
// built by the real Rise builders on the recorded exchange snapshot; the keys are generated per run and hold nothing.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createHash } from 'node:crypto';
import { type Authority, Direction, OrderFlags, SelfTradeBehavior, Side, StopLossOrderKind } from '@ellipsis-labs/rise';
import { AccountRole, address, type Instruction } from '@solana/kit';
import { compileV0Message, computeBudgetInstructions, resolveMessage } from '../src/chain/transactions.ts';
import { type AgentIntent, type AgentTxPurpose, SignRefusedError } from '../src/signer/privy/types.ts';
import { type AgentMarket, createAgentBuilders } from '../src/venue/phoenix/agent-builders.ts';
import { createPhoenixInspector } from '../src/venue/phoenix/inspect.ts';
import { installPhoenixReplay, newKey, phoenixClient, type TestKey } from './helpers/agent.ts';
import type { ReplayHandle } from './helpers/replay.ts';

const LIFETIME = { blockhash: 'GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi', lastValidBlockHeight: 100n };
const SYSTEM = '11111111111111111111111111111111';
const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const ATA = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
const PHOENIX = 'EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih';
const ACCOUNT = { traderPdaIndex: 0, traderSubaccountIndex: 0 };

async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    if (err instanceof SignRefusedError) return err.reason;
    throw err;
  }
  return 'accepted';
}

/** Deterministic distinct filler addresses for synthetic instructions. */
function filler(n: number): string {
  const bytes = createHash('sha256').update(`filler-${n}`).digest();
  const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let x = BigInt('0x' + bytes.toString('hex'));
  let out = '';
  while (x > 0n) {
    out = ALPHABET[Number(x % 58n)] + out;
    x /= 58n;
  }
  return out;
}

describe('Phoenix transaction inspector', () => {
  let replay: ReplayHandle;
  let owner: TestKey;
  let agent: TestKey;
  let feePayer: TestKey;
  let other: TestKey;
  let sol: AgentMarket;
  let btc: AgentMarket;
  const client = phoenixClient();
  const builders = createAgentBuilders(client);
  const inspector = createPhoenixInspector(client);

  before(async () => {
    replay = installPhoenixReplay();
    [owner, agent, feePayer, other] = await Promise.all([newKey(), newKey(), newKey(), newKey()]);
    sol = await builders.market('SOL');
    btc = await builders.market('BTC');
  });
  after(() => replay.restore());

  const parties = () => ({ owner: owner.address, agent: agent.address });
  const auth = () => ({ authority: owner.address as Authority, positionAuthority: agent.address as Authority, ...ACCOUNT });
  const ticks = (m: AgentMarket, usd: number, side: 'buy' | 'sell') => builders.priceToTicks(m, BigInt(Math.round(usd * 1_000_000)), side);

  const inspect = (purpose: AgentTxPurpose, intent: AgentIntent, ixs: readonly Instruction[], budget: readonly Instruction[] = computeBudgetInstructions(200_000, 100_000n)) => {
    const msg = compileV0Message(feePayer.address, [...budget, ...ixs], LIFETIME);
    return inspector.inspect({
      owner: owner.address, agent: agent.address, feePayer: feePayer.address, purpose, intent,
      message: resolveMessage(msg.messageBytes, {}),
    });
  };

  const intent = (over: Partial<AgentIntent> = {}): AgentIntent => ({
    intentId: 'i1', market: 'SOL', maxBaseLots: 10n, reduceOnly: false, order: null, stop: null, ...over,
  });
  const sell = (usd: number) => ({ side: 'sell' as const, worstPriceTicks: ticks(sol, usd, 'sell') });
  const buy = (usd: number) => ({ side: 'buy' as const, worstPriceTicks: ticks(sol, usd, 'buy') });
  const stopAt = (trigger = 125, exec = 131.25) => ({ tradeSide: 'buy' as const, triggerTicks: ticks(sol, trigger, 'buy'), executionTicks: ticks(sol, exec, 'buy') });

  async function openShort(o: { lots?: bigint; sellAt?: number; trigger?: number; exec?: number; owner?: string } = {}) {
    const p = { owner: o.owner ?? owner.address, agent: agent.address };
    return [
      await builders.createConditionalOrdersAccount({ ...p, feePayer: feePayer.address }),
      await builders.marketOrder({ ...p, symbol: 'SOL', side: 'sell', lots: o.lots ?? 10n, limitTicks: ticks(sol, o.sellAt ?? 99, 'sell'), reduceOnly: false }),
      await builders.positionStop({
        ...p, feePayer: feePayer.address, symbol: 'SOL', positionSide: 'short',
        triggerTicks: ticks(sol, o.trigger ?? 125, 'buy'), executionTicks: ticks(sol, o.exec ?? 131.25, 'buy'),
      }),
    ];
  }
  const openIntent = () => intent({ order: sell(99), stop: stopAt() });

  it('accepts a short with its stop and the conditional orders account (G3 shape)', async () => {
    const r = await inspect('entry_order', openIntent(), await openShort());
    assert.deepEqual([...r.programs].sort(), ['ComputeBudget111111111111111111111111111111', PHOENIX].sort());
    assert.equal(r.computeUnitLimit, 200_000);
    assert.equal(r.computeUnitPrice, 100_000n);
  });

  it('refuses an order larger than the intent', async () => {
    assert.equal(await refusal(inspect('entry_order', openIntent(), await openShort({ lots: 11n }))), 'exceeds_size');
  });

  it('refuses a sell below the worst price', async () => {
    assert.equal(await refusal(inspect('entry_order', openIntent(), await openShort({ sellAt: 95 }))), 'price_out_of_bounds');
  });

  it('refuses an order on the other side, even inside the stop price (audit A1)', async () => {
    const longs = await builders.marketOrder({ ...parties(), symbol: 'SOL', side: 'buy', lots: 10n, limitTicks: ticks(sol, 131.25, 'buy'), reduceOnly: false });
    assert.equal(await refusal(inspect('entry_order', openIntent(), [longs])), 'price_out_of_bounds');
  });

  it('binds the stop exactly: trigger, execution price, slot and direction (audit A3)', async () => {
    assert.equal(await refusal(inspect('entry_order', openIntent(), await openShort({ trigger: 100.01 }))), 'price_out_of_bounds');
    assert.equal(await refusal(inspect('entry_order', openIntent(), await openShort({ exec: 140 }))), 'price_out_of_bounds');
    assert.equal(await refusal(inspect('entry_order', intent({ order: sell(99) }), await openShort())), 'instruction_not_allowed');
    const lessSlot = await client.ixs.buildPlacePositionConditionalOrder({
      ...auth(), payer: feePayer.address as Authority, symbol: 'SOL' as never, sizePercent: 100, greaterTriggerOrder: null,
      lessTriggerOrder: { triggerDirection: Direction.LessThan, tradeSide: Side.Bid, orderKind: StopLossOrderKind.IOC, triggerPrice: stopAt().triggerTicks, executionPrice: stopAt().executionTicks },
    } as never);
    assert.equal(await refusal(inspect('stop', intent({ reduceOnly: true, stop: stopAt() }), [lessSlot])), 'instruction_not_allowed');
    const limitKind = await client.ixs.buildPlacePositionConditionalOrder({
      ...auth(), payer: feePayer.address as Authority, symbol: 'SOL' as never, sizePercent: 100, lessTriggerOrder: null,
      greaterTriggerOrder: { triggerDirection: Direction.GreaterThan, tradeSide: Side.Bid, orderKind: StopLossOrderKind.Limit, triggerPrice: stopAt().triggerTicks, executionPrice: stopAt().executionTicks },
    } as never);
    assert.equal(await refusal(inspect('stop', intent({ reduceOnly: true, stop: stopAt() }), [limitKind])), 'instruction_not_allowed');
  });

  it('refuses an account list padded or reordered around the expected orderbook (audit A2)', async () => {
    const ix = await builders.marketOrder({ ...parties(), symbol: 'SOL', side: 'sell', lots: 1n, limitTicks: ticks(sol, 99, 'sell'), reduceOnly: false });
    const accounts = [...(ix.accounts ?? [])];
    const padded: Instruction = { ...ix, accounts: [...accounts.slice(0, 6), { address: address(btc.orderbook), role: AccountRole.WRITABLE }, ...accounts.slice(6)] };
    assert.equal(await refusal(inspect('entry_order', intent({ order: sell(99) }), [padded])), 'foreign_account');
  });

  it('refuses a market IOC without a price limit', async () => {
    const ix = await client.ixs.buildPlaceMarketOrder({
      ...auth(), symbol: 'SOL' as never,
      orderPacket: {
        side: Side.Ask, priceInTicks: null, numBaseLots: 1n as never, numQuoteLots: null, minBaseLotsToFill: 1n as never, minQuoteLotsToFill: 1n as never,
        selfTradeBehavior: SelfTradeBehavior.Abort, matchLimit: null, clientOrderId: 0n, lastValidSlot: null, orderFlags: OrderFlags.None, cancelExisting: false,
      },
    });
    assert.equal(await refusal(inspect('entry_order', intent({ order: sell(1) }), [ix])), 'price_out_of_bounds');
  });

  it('accepts limit and post-only orders inside the bounds, and refuses odd flags or cancelExisting (audit A7)', async () => {
    const packet = (flags: OrderFlags, cancelExisting = false) => ({
      side: Side.Ask, priceInTicks: ticks(sol, 105, 'sell') as never, numBaseLots: 2n as never, selfTradeBehavior: SelfTradeBehavior.CancelProvide,
      matchLimit: null, clientOrderId: 0n, lastValidSlot: null, orderFlags: flags, cancelExisting,
    });
    const limit = await client.ixs.buildPlaceLimitOrder({ ...auth(), symbol: 'SOL' as never, orderPacket: packet(OrderFlags.None) });
    const postOnly = await client.ixs.buildPlacePostOnlyOrder({ ...auth(), symbol: 'SOL' as never, orderPacket: { ...packet(OrderFlags.None), slide: false } as never });
    assert.equal(await refusal(inspect('entry_order', intent({ order: sell(104) }), [limit, postOnly])), 'accepted');
    const flagged = await client.ixs.buildPlaceLimitOrder({ ...auth(), symbol: 'SOL' as never, orderPacket: packet(OrderFlags.IsStopLoss) });
    assert.equal(await refusal(inspect('entry_order', intent({ order: sell(104) }), [flagged])), 'instruction_not_allowed');
    const cancelling = await client.ixs.buildPlaceLimitOrder({ ...auth(), symbol: 'SOL' as never, orderPacket: packet(OrderFlags.None, true) });
    assert.equal(await refusal(inspect('entry_order', intent({ order: sell(104) }), [cancelling])), 'instruction_not_allowed');
  });

  it('requires ReduceOnly for exits, and a reduce-only intent for every risk-reducing purpose', async () => {
    const plain = await builders.marketOrder({ ...parties(), symbol: 'SOL', side: 'buy', lots: 5n, limitTicks: ticks(sol, 101, 'buy'), reduceOnly: false });
    const ro = await builders.marketOrder({ ...parties(), symbol: 'SOL', side: 'buy', lots: 5n, limitTicks: ticks(sol, 101, 'buy'), reduceOnly: true });
    const exit = intent({ reduceOnly: true, order: buy(101) });
    assert.equal(await refusal(inspect('exit_order', exit, [plain])), 'not_reduce_only');
    assert.equal(await refusal(inspect('exit_order', { ...exit, reduceOnly: false }, [ro])), 'not_reduce_only');
    assert.equal(await refusal(inspect('exit_order', exit, [ro])), 'accepted');
  });

  it("refuses another owner's trader account and another market's orderbook", async () => {
    assert.equal(await refusal(inspect('entry_order', openIntent(), await openShort({ owner: other.address }))), 'foreign_account');
    const btcOrder = await builders.marketOrder({ ...parties(), symbol: 'BTC', side: 'sell', lots: 1n, limitTicks: ticks(btc, 50_000, 'sell'), reduceOnly: false });
    assert.equal(await refusal(inspect('entry_order', intent({ order: { side: 'sell', worstPriceTicks: 1n } }), [btcOrder])), 'foreign_account');
  });

  it('refuses the fee payer anywhere but the payer slot', async () => {
    const ix = await builders.marketOrder({ owner: owner.address, agent: feePayer.address, symbol: 'SOL', side: 'sell', lots: 1n, limitTicks: ticks(sol, 99, 'sell'), reduceOnly: false });
    assert.equal(await refusal(inspect('entry_order', intent({ order: sell(99) }), [ix])), 'foreign_account');
  });

  it('refuses a System transfer, a kind outside the purpose, a compute price above the cap, and a second compute limit', async () => {
    const transfer: Instruction = {
      programAddress: address(SYSTEM),
      accounts: [{ address: address(agent.address), role: AccountRole.WRITABLE_SIGNER }, { address: address(other.address), role: AccountRole.WRITABLE }],
      data: new Uint8Array([2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]),
    };
    assert.equal(await refusal(inspect('exit_order', intent({ reduceOnly: true }), [transfer])), 'program_not_allowed');
    const cancel = await builders.cancelAllOrders({ ...parties(), symbol: 'SOL' });
    assert.equal(await refusal(inspect('entry_order', openIntent(), [cancel])), 'instruction_not_allowed');
    assert.equal(await refusal(inspect('cancel', intent({ reduceOnly: true }), [cancel])), 'accepted');
    assert.equal(await refusal(inspect('entry_order', openIntent(), await openShort(), computeBudgetInstructions(200_000, 500_001n))), 'compute_budget_exceeded');
    const twoLimits = [...computeBudgetInstructions(200_000, 100_000n), computeBudgetInstructions(300_000, 0n)[0] as Instruction];
    assert.equal(await refusal(inspect('entry_order', openIntent(), await openShort(), twoLimits)), 'compute_budget_exceeded');
  });

  it('accepts cancels by id, cancel all and stop cancels in the cancel purpose', async () => {
    const byId = await client.ixs.buildCancelOrdersById({ ...auth(), symbol: 'SOL' as never, orders: [{ priceInTicks: 100n, orderSequenceNumber: 7n }] });
    const ixs = [byId, await builders.cancelStop({ ...parties(), symbol: 'SOL', index: 1 }), await builders.cancelStop({ ...parties(), symbol: 'SOL', index: 2 })];
    assert.equal(await refusal(inspect('cancel', intent({ reduceOnly: true }), ixs)), 'accepted');
  });

  it('refuses a conditional orders account above the capacity the fee payer pays for', async () => {
    const ix = await client.ixs.buildCreateConditionalOrdersAccount({ ...auth(), payer: feePayer.address as Authority, capacity: 200 });
    assert.equal(await refusal(inspect('stop', intent({ reduceOnly: true, stop: stopAt() }), [ix])), 'instruction_not_allowed');
  });

  describe('swaps (synthetic, unverified against a real Phoenix swap; the signer refuses swaps while disabled)', () => {
    const header = (dir: number, amountIn: bigint, minOut: bigint) => {
      const b = Buffer.alloc(25 + 4);
      Buffer.from(createHash('sha256').update('global:swap_native').digest().subarray(0, 8)).copy(b, 0);
      b.writeUInt8(dir, 8);
      b.writeBigUInt64LE(amountIn, 9);
      b.writeBigUInt64LE(minOut, 17);
      return new Uint8Array(b);
    };
    async function swapIx(data: Uint8Array): Promise<Instruction> {
      const trader = String(await client.pda.getTraderAddress({ authority: owner.address as Authority, traderPdaIndex: 0, subaccountIndex: 0 }));
      const accounts = Array.from({ length: 13 }, (_, i) => ({ address: address(filler(i)), role: AccountRole.READONLY as AccountRole }));
      accounts[8] = { address: address(agent.address), role: AccountRole.WRITABLE_SIGNER };
      accounts[10] = { address: address(trader), role: AccountRole.WRITABLE };
      return { programAddress: address(PHOENIX), accounts, data };
    }
    const transfer = (from: string, to: string, lamports: bigint): Instruction => {
      const b = Buffer.alloc(12);
      b.writeUInt32LE(2, 0);
      b.writeBigUInt64LE(lamports, 4);
      return { programAddress: address(SYSTEM), accounts: [{ address: address(from), role: AccountRole.WRITABLE_SIGNER }, { address: address(to), role: AccountRole.WRITABLE }], data: new Uint8Array(b) };
    };
    const ata = (payer: string, wallet: string): Instruction => ({
      programAddress: address(ATA),
      accounts: [payer, filler(50), wallet, filler(51), SYSTEM, TOKEN].map((a, i) => ({ address: address(a), role: i === 0 ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY })),
      data: new Uint8Array([1]),
    });
    const close = (account: string, dest: string): Instruction => ({
      programAddress: address(TOKEN),
      accounts: [account, dest, agent.address].map((a) => ({ address: address(a), role: AccountRole.WRITABLE })),
      data: new Uint8Array([9]),
    });
    const swapIntent = (minOut: bigint) => intent({ swap: { direction: 'buy', amountInAtoms: 2_000_000n, minOutAtoms: minOut } });
    const good = () => header(1, 2_000_000n, 19_000_000n);

    it('accepts the exact header with a matched rent advance and repay, an agent ATA and a close to the fee payer', async () => {
      const ixs = [transfer(feePayer.address, agent.address, 2_039_280n), ata(feePayer.address, agent.address), await swapIx(good()), close(filler(60), feePayer.address), transfer(agent.address, feePayer.address, 2_039_280n)];
      assert.equal(await refusal(inspect('swap_in', swapIntent(19_000_000n), ixs)), 'accepted');
    });

    it('refuses another minimum out, an unprotected swap, the wrong direction, and a transfer elsewhere', async () => {
      assert.equal(await refusal(inspect('swap_in', swapIntent(18_000_000n), [await swapIx(good())])), 'swap_mismatch');
      assert.equal(await refusal(inspect('swap_in', swapIntent(0n), [await swapIx(header(1, 2_000_000n, 0n))])), 'swap_mismatch');
      assert.equal(await refusal(inspect('swap_in', swapIntent(19_000_000n), [await swapIx(header(0, 2_000_000n, 19_000_000n))])), 'swap_mismatch');
      assert.equal(await refusal(inspect('swap_in', swapIntent(19_000_000n), [transfer(agent.address, other.address, 1n), await swapIx(good())])), 'foreign_account');
    });

    it('refuses an advance above the rent cap, an advance never repaid, a third-party ATA, and a close to someone else (audit A4, A5)', async () => {
      assert.equal(await refusal(inspect('swap_in', swapIntent(19_000_000n), [transfer(feePayer.address, agent.address, 5_000_001n), await swapIx(good()), transfer(agent.address, feePayer.address, 5_000_001n)])), 'foreign_account');
      assert.equal(await refusal(inspect('swap_in', swapIntent(19_000_000n), [transfer(feePayer.address, agent.address, 1_000n), await swapIx(good())])), 'foreign_account');
      assert.equal(await refusal(inspect('swap_in', swapIntent(19_000_000n), [ata(feePayer.address, other.address), await swapIx(good())])), 'foreign_account');
      assert.equal(await refusal(inspect('swap_in', swapIntent(19_000_000n), [await swapIx(good()), close(filler(60), other.address)])), 'foreign_account');
    });
  });
});
