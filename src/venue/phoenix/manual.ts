import {
  createPhoenixClient,
  createMarginCalculator,
  buildSubaccountMarginInputsFromSnapshot,
  flight,
  getConditionalOrderCollectionDecoder,
  getPhoenixProgramAddress,
  orderPriceUsdToTicksWithMarketParams,
  Side,
  type Authority,
} from '@ellipsis-labs/rise';
import {
  address,
  createSolanaRpc,
  getTransactionDecoder,
  getBase58Decoder,
  getPublicKeyFromAddress,
  verifySignature,
} from '@solana/kit';
import { createChainRpc } from '../../chain/sender.ts';
import { messageHashHex, unsignedWireBase64 } from '../../chain/transactions.ts';
import { decodeDepositWire, checkDepositVariant } from '../../../packages/phoenix-manual/solflare-deposit.ts';
import { simulateDeposit, simulateWithdraw } from '../../../packages/phoenix-manual/deposit-simulation.ts';
import { checkOwnerOpVariant } from '../../../packages/phoenix-manual/solflare-owner-op.ts';
import { createWithdrawalReader } from './manual-withdraw.ts';
import { checkOrderVariant, decodeOwnerWire, simulateOrder } from '../../../packages/phoenix-manual/solflare-order.ts';
import { conditionalAccount, hasConditions, manualInstructions } from '../../../packages/phoenix-manual/index.ts';
import { AppError } from '../../http/envelope.ts';
import { formatScaled, numberToPlain } from '../../lib/decimal.ts';
import { createOwnerAccountReader, createFundingStateReader, readPrices, riskParams } from './owner-account.ts';
import { readDraft, quoteOrder, priceOrder, refuse, type Ticket, type ManualDraft } from './manual-quote.ts';
import { TtlCache } from '../../lib/ttl-cache.ts';
import { isPhoenixRateLimit } from './rate-limit.ts';
import { mainTraderAddress } from './owner-ops/addresses.ts';
import { finalMessage } from './owner-ops/build.ts';
import { verifyOwnerMessage } from './owner-ops/verify.ts';
import { createMainAccountBuilders } from './builders.ts';
import { readDepositCost } from './deposit-cost.ts';
import { createDeployRpc } from '../../chain/deploy/rpc.ts';

export function createManualVenue(rpcUrl: string, apiUrl: string, builder: string, now = Date.now) {
  const rpc = createSolanaRpc(rpcUrl);
  const authority = address(builder) as Authority;
  const client = createPhoenixClient({
    rpcUrl,
    apiUrl,
    ws: false,
    exchangeMetadata: { stream: false },
    flight: { builderAuthority: authority },
    // Fail fast on Phoenix 429s: the owner waits on these calls, and the default retries could hold a review for 15 s.
    rateLimitRetry: { maxRetries: 1, maxTotalWaitMs: 1500, fallbackDelayMs: 500 },
    // Honour Phoenix's Retry-After (about 4 s) before the next call; calling sooner only extends the limit.
    rateLimitCooldown: { maxDelayMs: 5000, fallbackDelayMs: 1000 },
  });
  const account = createOwnerAccountReader(rpcUrl, client, now);
  // Review reads (validate, then prepare's re-check) share seconds-old snapshots instead of fetching each again.
  // Submission gates read the account fresh, the web check rebuilds on its own RPC, and the order's price bound holds.
  const reviewCache = new TtlCache(now, 64);
  // During a Phoenix 429 a review falls back to the last good read of the same key (20 s for prices, 30 s otherwise).
  const lastGood = new Map<string, { at: number; value: unknown }>();
  async function reviewRead<T>(key: string, ttlMs: number, staleMs: number, load: () => Promise<T>): Promise<T> {
    try {
      const value = await reviewCache.get(key, ttlMs, load);
      lastGood.set(key, { at: now(), value });
      return value;
    } catch (e) {
      const previous = lastGood.get(key);
      if (previous && now() - previous.at <= staleMs && isPhoenixRateLimit(e)) return previous.value as T;
      throw e;
    }
  }
  const reviewAccount = (owner: string) => reviewRead('account:' + owner, 2500, 30_000, () => account(owner));
  const reviewMarket = (symbol: ManualDraft['symbol']) => reviewRead('market:' + symbol, 2500, 20_000, () => orderMarket(symbol));
  const reviewSnapshot = (owner: string) => reviewRead('snapshot:' + owner, 2500, 30_000,
    () => client.api.traders().getTraderStateSnapshot(owner, { traderPdaIndex: 0 }));
  const reviewPrices = () => reviewRead('risk', 5000, 30_000, () => readPrices(client, now));
  const deployRpc = createDeployRpc(rpcUrl);
  const displayCache = new TtlCache(now, 4);
  // Market config changes rarely; one sign attempt read it about five times and hit Phoenix 429s. A stale value is
  // refused downstream: the independent web check rebuilds from a fresh read.
  const marketConfig = new TtlCache(now, 16);
  const getMarket = (symbol: string) => marketConfig.get('market:' + symbol, 30_000, () => client.api.markets().getMarket(symbol));
  async function orderMarket(symbol: ManualDraft['symbol']) {
    const [m, stats, book, slot] = await Promise.all([
      getMarket(symbol),
      client.api.markets().getLatestMarketStats(symbol),
      client.api.orderbook().getOrderbook(symbol),
      rpc.getSlot({ commitment: 'confirmed' }).send({ abortSignal: AbortSignal.timeout(8000) }),
    ]);
    if (m.symbol !== symbol || m.isolatedOnly || m.marketStatus.toLowerCase() !== 'active')
      return refuse('Unsupported cross-account market.');
    if (
      stats.symbol !== symbol ||
      book.symbol !== symbol ||
      !(Math.abs(now() - Number(stats.timestamp_ms)) <= 60_000) ||
      BigInt(book.slot) + 150n < slot ||
      BigInt(book.slot) > slot + 150n
    )
      return refuse('Phoenix prices are stale. Refresh the quote.');
    const pricing = {
      decimals: m.baseLotsDecimals,
      tickSize: BigInt(m.tickSize),
      mark: numberToPlain(stats.mark_price),
      feePpm: BigInt(Math.ceil(Math.max(0, m.takerFee, m.makerFee) * 1_000_000)),
      tiers: m.leverageTiers,
      bids: book.bids,
      asks: book.asks,
    };
    return { m, stats, pricing };
  }
  function projectionInput(
    q: ReturnType<typeof priceOrder>,
    market: Awaited<ReturnType<typeof orderMarket>>['m'],
  ) {
    return {
      symbol: market.symbol,
      side: q.ticket.side === 'buy' ? ('bid' as const) : ('ask' as const),
      baseLots: String(q.lots),
      feeQuoteLots: q.feeMicro,
      priceTicks: String(
        orderPriceUsdToTicksWithMarketParams(q.fillPrice, market, q.ticket.side === 'buy' ? Side.Bid : Side.Ask),
      ),
    };
  }
  function figures(
    q: ReturnType<typeof priceOrder>,
    market: Awaited<ReturnType<typeof orderMarket>>,
    liquidation: number | null | undefined,
  ) {
    return {
      ticket: q.ticket,
      fillPrice: q.fillPrice,
      notionalMicro: String((q.lots * q.fill) / (10n ** BigInt(market.m.baseLotsDecimals) * 1_000_000n)),
      feeMicro: q.feeMicro,
      feeRateBps: Number(market.pricing.feePpm) / 100,
      marginMicro: q.marginMicro,
      markPrice: market.pricing.mark,
      liquidationPrice: liquidation == null ? null : numberToPlain(liquidation),
      trigger: null,
    };
  }
  async function estimate(input: unknown) {
    const d = readDraft(input);
    if (d.action !== 'order') return refuse('Only new orders have a public estimate.');
    const market = await displayCache.get(d.symbol, 2000, () => orderMarket(d.symbol));
    const q = priceOrder(d, { ...market.pricing, position: undefined });
    const risk = createMarginCalculator([
      riskParams(market.m, market.stats.mark_price, market.stats.oracle_price),
    ]);
    const projection = risk.simulatePositionFill({
      ...projectionInput(q, market.m),
      subaccount: { subaccountIndex: 0, collateralBalanceQuoteLots: q.marginMicro, markets: [] },
    });
    return figures(q, market, projection.liquidationPrice?.liquidationPriceUsd);
  }
  const info = async (pda: ReturnType<typeof address>) =>
    (
      await rpc
        .getAccountInfo(pda, { encoding: 'base64', commitment: 'confirmed' })
        .send({ abortSignal: AbortSignal.timeout(8000) })
    ).value;
  async function conditionals(owner: string) {
    const raw = await info(await conditionalAccount(owner));
    if (!raw) return [];
    if (raw.owner !== getPhoenixProgramAddress()) throw new Error('Invalid conditional account');
    const c = getConditionalOrderCollectionDecoder().decode(Buffer.from(raw.data[0], 'base64'));
    const markets = await client.api.markets().getMarkets();
    return c.activeOrderIndices.map((index) => {
      const order = c.orders[index]!;
      const market = markets.find((m) => m.assetId === Number(order.assetId));
      if (!market || !order.isActive) throw new Error('Invalid conditional order');
      const price = (ticks: bigint) =>
        formatScaled(ticks * BigInt(market.tickSize) * 10n ** BigInt(market.baseLotsDecimals), 6);
      return {
        id: String(index),
        symbol: market.symbol,
        above: order.greaterTriggerOrder.isActive ? price(order.greaterTriggerOrder.triggerPrice) : null,
        below: order.lessTriggerOrder.isActive ? price(order.lessTriggerOrder.triggerPrice) : null,
      };
    });
  }
  async function preview(owner: string, input: unknown, approved?: Ticket) {
    const d = readDraft(input);
    const a = await reviewAccount(owner);
    if (!a.registered) throw new AppError('trader_not_activated');
    if (a.delegated) throw new AppError('manual_locked');
    if (d.action === 'cancel' || d.action === 'cancelTrigger') {
      const m = await getMarket(d.symbol);
      if (m.symbol !== d.symbol || m.isolatedOnly) return refuse('Unsupported cross-account market.');
      const order =
        d.action === 'cancel' ? a.orders.find((o) => o.symbol === d.symbol && o.orderId === d.id) : undefined;
      const trigger =
        d.action === 'cancelTrigger'
          ? (await conditionals(owner)).find((o) => o.symbol === d.symbol && o.id === d.id)
          : undefined;
      if (d.action === 'cancel' ? !order : !trigger) return refuse('This open order no longer exists.');
      const ticket: Ticket = {
        action: d.action,
        symbol: d.symbol,
        id: d.id,
        slippageBps: d.slippageBps,
        type: 'limit',
        side: order?.side === 'sell' ? 'sell' : 'buy',
        size: order?.size ?? '0',
        price: order?.price ?? '1',
        takeProfit: null,
        stopLoss: null,
        postOnly: false,
      };
      return {
        ticket,
        fillPrice: null,
        notionalMicro: null,
        feeMicro: '0',
        marginMicro: '0',
        liquidationPrice: null,
        trigger: trigger ?? null,
      };
    }
    const [market, builderRaw] = await Promise.all([
      reviewMarket(d.symbol),
      flight.getFlightBuilderStateAddress(authority).then(info), // RPC, read fresh: the builder fee check stays live
    ]);
    if (!builderRaw || builderRaw.owner !== flight.FLIGHT_PROGRAM_ADDRESS)
      throw new Error('Flight builder unavailable');
    const registered = flight.getBuilderStateDecoder().decode(Buffer.from(builderRaw.data[0], 'base64'));
    if (!registered.isActive || registered.authorityKey !== authority || registered.feeBps !== 0n)
      return refuse('The registered builder fee has changed. Order placement is unavailable.');
    const q = quoteOrder(
      d,
      {
        ...market.pricing,
        availableMicro: BigInt(a.availableMicro),
        position: a.positions.find((p) => p.symbol === d.symbol),
      },
      approved,
    );
    const [risk, snapshot] = await Promise.all([reviewPrices(), reviewSnapshot(owner)]);
    const sub = snapshot.snapshot.subaccounts.find((s) => s.subaccountIndex === 0);
    if (!sub || snapshot.authority !== owner || snapshot.traderPdaIndex !== 0)
      throw new Error('Account snapshot unavailable');
    const projection = risk.calculator.simulatePositionFill({
      subaccount: buildSubaccountMarginInputsFromSnapshot(sub),
      ...projectionInput(q, market.m),
    });
    const liq = projection.liquidationPrice?.liquidationPriceUsd;
    if (
      d.action === 'order' &&
      (d.stopLoss || d.takeProfit) &&
      (!projection.projectedPosition ||
        BigInt(projection.projectedPosition.basePositionLots) > 0n !== (q.ticket.side === 'buy'))
    )
      return refuse('The triggers would not protect the resulting position.');
    if (
      d.stopLoss &&
      liq != null &&
      (q.ticket.side === 'buy' ? Number(d.stopLoss) <= liq : Number(d.stopLoss) >= liq)
    )
      return refuse('The stop must be before liquidation.');
    return figures(q, market, liq);
  }
  async function build(owner: string, ticket: Ticket) {
    const market = await getMarket(ticket.symbol);
    const createConditions = Boolean(ticket.takeProfit || ticket.stopLoss) && !(await hasConditions(rpc, owner));
    const slot = await rpc.getSlot({ commitment: 'confirmed' }).send({ abortSignal: AbortSignal.timeout(8000) });
    const ix = await manualInstructions(client, market, owner, ticket, { createConditions, slot });
    const fm = await finalMessage(deployRpc, owner, ix);
    return { fm, slot: String(slot), createConditions };
  }
  async function checkSigned(owner: string, wire: string, hash: string) {
    const tx = getTransactionDecoder().decode(Buffer.from(wire, 'base64'));
    const sig = tx.signatures[address(owner)];
    if (
      Object.keys(tx.signatures).length !== 1 ||
      !sig ||
      messageHashHex(new Uint8Array(tx.messageBytes)) !== hash ||
      !(await verifySignature(await getPublicKeyFromAddress(address(owner)), sig, tx.messageBytes))
    )
      return refuse('The wallet returned a different transaction.');
    return getBase58Decoder().decode(sig);
  }
  const broadcast = createChainRpc(rpcUrl).send;
  async function readSignedDeposit(owner: string, wire: string) {
    let candidate;
    try { candidate = decodeDepositWire(wire, owner, true); }
    catch { return refuse('Invalid deposit transaction encoding.'); }
    const signature = candidate.tx.signatures[address(owner)]!;
    if (!await verifySignature(await getPublicKeyFromAddress(address(owner)), signature, candidate.tx.messageBytes))
      return refuse('Invalid deposit signature.');
    const bytes = Buffer.from(candidate.tx.messageBytes);
    return { candidate, hash: messageHashHex(bytes), signature: getBase58Decoder().decode(signature), messageBase64: bytes.toString('base64') };
  }
  async function verifyDepositVariant(owner: string, amount: bigint, stored: string, expectedHash: string,
    signed: Awaited<ReturnType<typeof readSignedDeposit>>) {
    const original = decodeDepositWire(stored, owner, false);
    if (messageHashHex(Buffer.from(original.tx.messageBytes)) !== expectedHash) return refuse('Deposit review changed.');
    try { await checkDepositVariant(original, signed.candidate, owner); }
    catch { return refuse('The wallet changed the deposit outside the approved wallet checks.'); }
    try { await simulateDeposit(rpcUrl, owner, amount, unsignedWireBase64(Buffer.from(signed.candidate.tx.messageBytes))); }
    catch { return refuse('The wallet-changed deposit did not pass the final simulation.'); }
  }
  /** A signed owner-only order message: strict decode and the owner's signature over its canonical bytes. */
  async function readSignedOrder(owner: string, wire: string) {
    let candidate;
    try { candidate = decodeOwnerWire(wire, owner, true); }
    catch { return refuse('Invalid order transaction encoding.'); }
    const signature = candidate.tx.signatures[address(owner)]!;
    if (!await verifySignature(await getPublicKeyFromAddress(address(owner)), signature, candidate.tx.messageBytes))
      return refuse('Invalid order signature.');
    const bytes = Buffer.from(candidate.tx.messageBytes);
    return { candidate, hash: messageHashHex(bytes), signature: getBase58Decoder().decode(signature), messageBase64: bytes.toString('base64') };
  }
  /** docs/specs/solflare-orders.md: the stored prepare is the baseline; the candidate is simulated here too. */
  async function verifyOrderVariant(owner: string, stored: string, expectedHash: string, createConditions: boolean,
    signed: Awaited<ReturnType<typeof readSignedOrder>>) {
    const original = decodeOwnerWire(stored, owner, false);
    if (messageHashHex(Buffer.from(original.tx.messageBytes)) !== expectedHash) return refuse('Order review changed.');
    try { checkOrderVariant(original, signed.candidate, owner); }
    catch { return refuse('The wallet changed the order outside the approved wallet checks.'); }
    try { await simulateOrder(rpcUrl, owner, unsignedWireBase64(Buffer.from(signed.candidate.tx.messageBytes)), createConditions); }
    catch { return refuse('The wallet-changed order did not pass the final simulation.'); }
  }
  async function history(owner: string, tab: string, cursor?: string) {
    const page = { limit: 30, ...(cursor ? { cursor } : {}) };
    if (tab === 'funding') {
      const r = await client.api.funding().getTraderFundingHistory(owner, { ...page, pdaIndex: 0 });
      return {
        items: r.events
          .filter((e) => e.subaccountIndex === 0)
          .map((e) => ({
            symbol: e.symbol,
            text: e.positionSide + ' · ' + e.fundingPayment + ' USDC',
            signature: null,
            time: e.timestamp,
            // Display fields for the history table (text stays for older clients).
            fields: { side: e.positionSide, size: e.positionSize, payment: e.fundingPayment, ratePct: e.fundingRatePercentage },
          })),
        nextCursor: r.nextCursor,
      };
    }
    // trades_v2 and orders_v2 are keyed by the trader PDA; the authority path answers 404 (FINDINGS.md, gate G9).
    // Read raw JSON as the grid reader does: the SDK schema rejects trade types it does not know (stop fills).
    const trader = await mainTraderAddress(owner);
    const route = tab === 'fills' ? 'trades_v2' : 'orders_v2';
    const res = await client.api.fetch('GET', '/v1/traders/' + encodeURIComponent(trader) + '/' + route,
      { params: { limit: 30, trader_pda_index: 0, subaccount_index: 0, ...(cursor ? { cursor } : {}) } });
    if (!res.ok) throw new Error('Phoenix history unavailable (' + res.status + ')');
    const body = JSON.parse(await res.text()) as { data?: unknown; nextCursor?: unknown };
    const rows = (Array.isArray(body.data) ? body.data : []).filter((v): v is Record<string, unknown> =>
      !!v && typeof v === 'object' && !Array.isArray(v));
    const str = (v: unknown) => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : null);
    const obj = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
    const nextCursor = str(body.nextCursor);
    if (tab === 'fills')
      return {
        items: rows.map((e) => {
          const delta = str(e.baseLotsDelta) ?? '';
          return {
            symbol: str(e.marketSymbol) ?? '',
            text: (str(e.tradeType) ?? '') + ' · ' + (str(e.liquidity) ?? '') + ' · ' + (str(e.price) ?? '') + ' USD',
            signature: str(e.signature),
            time: str(e.timestamp),
            // baseLotsDelta is in whole tokens; price, fees and realized PnL in USD (gate G9 record).
            fields: { side: delta.startsWith('-') ? 'sell' : 'buy', size: delta.replace(/^-/, ''), price: str(e.price),
              fee: str(e.fees), realizedPnl: str(e.realizedPnl), liquidity: str(e.liquidity), type: str(e.tradeType) },
          };
        }),
        nextCursor,
      };
    return {
      items: rows.map((e) => {
        const intended = obj(e.intended), state = obj(e.currentOrderState), early = obj(e.fillBeforePlacement);
        return {
          symbol: str(e.marketSymbol) ?? '',
          text: (str(intended.side) ?? '') + ' · ' + (str(e.orderType) ?? '') + ' · ' + (str(e.status) ?? ''),
          signature: null,
          time: str(e.createdAt),
          fields: { side: str(intended.side), type: str(e.orderType), status: str(e.status),
            price: str(e.price) ?? str(state.price) ?? str(intended.priceUsd), size: str(intended.baseQty),
            filled: str(state.filledBaseQty) ?? str(early.totalBaseQtyFilled),
            reduceOnly: e.isReduceOnly === true, trigger: e.isConditionalOrder === true ? (e.isStopLoss === true ? 'stop_loss' : 'take_profit') : null },
        };
      }),
      nextCursor,
    };
  }
  async function buildDeposit(owner: string, amount: bigint) {
    const instructions = await createMainAccountBuilders(client).depositUsdc(address(owner), amount);
    const fm = await finalMessage(deployRpc, owner, instructions);
    await verifyOwnerMessage(fm.messageBytes, {
      kind: 'manual_deposit',
      owner,
      depositMicro: amount,
      unitLimit: fm.unitLimit,
      unitPriceMicroLamports: fm.unitPrice,
    });
    return fm;
  }
  async function depositCost(owner: string) {
    // The USDC amount changes instruction bytes, but not the accounts, number of signatures or compute budget.
    const body = await createMainAccountBuilders(client).depositUsdc(address(owner), 1n);
    return readDepositCost(rpc, owner, body);
  }
  async function buildWithdrawal(owner: string, amount: bigint) {
    const instructions = await createMainAccountBuilders(client).withdrawUsdc(address(owner), amount);
    const fm = await finalMessage(deployRpc, owner, instructions);
    await verifyOwnerMessage(fm.messageBytes, { kind: 'manual_withdraw', owner, withdrawMicro: amount,
      unitLimit: fm.unitLimit, unitPriceMicroLamports: fm.unitPrice });
    return fm;
  }
  async function checkWithdrawal(owner: string, amount: bigint, feeMicro: bigint, stored: string, hash: string, signed: Awaited<ReturnType<typeof readSignedDeposit>>) {
    const original = decodeDepositWire(stored, owner, false);
    if (messageHashHex(Buffer.from(original.tx.messageBytes)) !== hash) return refuse('Withdrawal review changed.');
    if (signed.hash !== hash) {
      try { await checkOwnerOpVariant(original, signed.candidate, owner); }
      catch { return refuse('The wallet changed the withdrawal outside the reviewed checks.'); }
    }
    try { await simulateWithdraw(rpcUrl, owner, amount, unsignedWireBase64(Buffer.from(signed.candidate.tx.messageBytes)), feeMicro); }
    catch { return refuse('The withdrawal failed its final simulation. Refresh your account.'); }
  }
  return {
    withdrawalState: createWithdrawalReader(rpcUrl, client),
    buildWithdrawal,
    checkWithdrawal,
    preview,
    estimate,
    build,
    buildDeposit,
    depositCost,
    fundingState: createFundingStateReader(rpcUrl),
    conditionals,
    history,
    account,
    checkSigned,
    readSignedDeposit,
    verifyDepositVariant,
    readSignedOrder,
    verifyOrderVariant,
    broadcast,
    rpc: deployRpc,
  };
}
export type ManualVenue = ReturnType<typeof createManualVenue>;
