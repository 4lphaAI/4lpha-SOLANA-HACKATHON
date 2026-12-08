import {
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createTransactionMessage,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Instruction,
  type Base64EncodedWireTransaction,
  type Blockhash,
  createSolanaRpc,
} from '@solana/kit';
import {
  createPhoenixClient,
  flight,
  getConditionalOrderCollectionDecoder,
  getPhoenixProgramAddress,
  type Authority,
} from '@ellipsis-labs/rise';
import { conditionalAccount, manualInstructions, type ReviewedTicket } from '@4lpha/phoenix-manual';
import { checkOrderVariant, decodeOwnerWire } from '@4lpha/phoenix-manual/solflare-order';

const builder = address('ESpvQ1JEN7VtgYMdsqVLkX5WSCEqcNs8iW2DNVpiNgNT') as Authority;
const budget = address('ComputeBudget111111111111111111111111111111');
const invalid = (): never => {
  throw new Error('This transaction does not match the order.');
};
export function verifyMessage(owner: string, wire: string, body: readonly Instruction[]) {
  const tx = getTransactionDecoder().decode(Buffer.from(wire, 'base64'));
  const message = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
  if (
    message.version !== 0 ||
    message.addressTableLookups?.length ||
    message.header.numSignerAccounts !== 1 ||
    message.staticAccounts[0] !== owner ||
    Object.values(tx.signatures).some(Boolean) ||
    Buffer.from(wire, 'base64').length > 1232
  )
    return invalid();
  const budgets = message.instructions.slice(0, 2).map((ix, i) => {
    const data = Buffer.from(ix.data ?? []);
    if (
      message.staticAccounts[ix.programAddressIndex] !== budget ||
      ix.accountIndices?.length ||
      (i === 0
        ? data.length !== 5 || data[0] !== 2 || data.readUInt32LE(1) < 1 || data.readUInt32LE(1) > 1_400_000
        : data.length !== 9 || data[0] !== 3 || data.readBigUInt64LE(1) !== 100_000n)
    )
      return invalid();
    return { programAddress: budget, accounts: [], data: new Uint8Array(data) };
  });
  if (budgets.length !== 2) return invalid();
  const rebuilt = compileTransaction(
    appendTransactionMessageInstructions(
      [...budgets, ...body],
      setTransactionMessageLifetimeUsingBlockhash(
        { blockhash: message.lifetimeToken as Blockhash, lastValidBlockHeight: 0n },
        setTransactionMessageFeePayer(address(owner), createTransactionMessage({ version: 0 })),
      ),
    ),
  );
  if (!Buffer.from(tx.messageBytes).equals(Buffer.from(rebuilt.messageBytes))) return invalid();
  return { messageBase64: Buffer.from(tx.messageBytes).toString('base64'), accounts: message.staticAccounts };
}
export function checkWalletDebit(before: bigint, after: bigint, fee: bigint, rent: bigint) {
  const debit = before - after;
  if (fee < 0n || rent < 0n || (debit !== rent && debit !== rent + fee)) return invalid();
}
export async function verifyOnWebRpc(
  rpcUrl: string,
  owner: string,
  ticket: ReviewedTicket,
  wire: string,
  slot: string,
  trigger?: { above: string | null; below: string | null },
  /** Unsigned Solflare-changed copy of `wire` (docs/specs/solflare-orders.md); simulated instead of the original. */
  candidate?: string,
) {
  const rpc = createSolanaRpc(rpcUrl);
  const confirmed = { commitment: 'confirmed' as const };
  const timed = () => ({ abortSignal: AbortSignal.timeout(10000) });
  const client = createPhoenixClient({
    rpcUrl,
    apiUrl: 'https://perp-api.phoenix.trade',
    ws: false,
    exchangeMetadata: { stream: false },
    flight: { builderAuthority: builder },
  });
  const cond = await conditionalAccount(owner);
  const [market, before, head, registered] = await Promise.all([
    client.api.markets().getMarket(ticket.symbol),
    rpc.getMultipleAccounts([address(owner), cond], { ...confirmed, encoding: 'base64' }).send(timed()),
    rpc.getSlot(confirmed).send(timed()),
    rpc
      .getAccountInfo(await flight.getFlightBuilderStateAddress(builder), { ...confirmed, encoding: 'base64' })
      .send(timed()),
  ]);
  if (!/^\d{1,18}$/.test(slot) || BigInt(slot) > head + 20n || head > BigInt(slot) + 150n) return invalid();
  if (ticket.action === 'order' || ticket.action === 'close') {
    if (!registered.value || registered.value.owner !== flight.FLIGHT_PROGRAM_ADDRESS) return invalid();
    const state = flight.getBuilderStateDecoder().decode(Buffer.from(registered.value.data[0], 'base64'));
    if (!state.isActive || state.feeBps !== 0n || state.authorityKey !== builder) return invalid();
  }
  const createConditions = Boolean(ticket.stopLoss || ticket.takeProfit) && !before.value[1];
  if (ticket.action === 'cancelTrigger') {
    const raw = before.value[1];
    if (!raw || raw.owner !== getPhoenixProgramAddress() || !trigger) return invalid();
    const group = getConditionalOrderCollectionDecoder().decode(Buffer.from(raw.data[0], 'base64')).orders[
      Number(ticket.id)
    ];
    if (!group?.isActive || Number(group.assetId) !== market.assetId) return invalid();
    const matches = (expected: string | null, leg: typeof group.greaterTriggerOrder) => {
      if (expected === null) return !leg.isActive;
      if (!/^\d+(\.\d{1,6})?$/.test(expected)) return false;
      const [whole, fraction = ''] = expected.split('.');
      return (
        leg.isActive &&
        BigInt(whole + fraction.padEnd(6, '0')) ===
          leg.triggerPrice * BigInt(market.tickSize) * 10n ** BigInt(market.baseLotsDecimals)
      );
    };
    if (!matches(trigger.above, group.greaterTriggerOrder) || !matches(trigger.below, group.lessTriggerOrder))
      return invalid();
  }
  const body = await manualInstructions(client, market, owner, ticket, { createConditions, slot: BigInt(slot) });
  const reviewed = verifyMessage(owner, wire, body);
  let checked = reviewed,
    simulated = wire;
  if (candidate !== undefined) {
    const changed = decodeOwnerWire(candidate, owner, false);
    checkOrderVariant(decodeOwnerWire(wire, owner, false), changed, owner);
    checked = { messageBase64: Buffer.from(changed.tx.messageBytes).toString('base64'), accounts: changed.m.staticAccounts };
    simulated = changed.wire;
  }
  const [fee, sim, accounts] = await Promise.all([
    rpc
      .getFeeForMessage(checked.messageBase64 as Parameters<typeof rpc.getFeeForMessage>[0], confirmed)
      .send(timed()),
    rpc
      .simulateTransaction(simulated as Base64EncodedWireTransaction, {
        ...confirmed,
        encoding: 'base64',
        sigVerify: false,
        minContextSlot: before.context.slot,
        accounts: { encoding: 'base64', addresses: [address(owner), cond] },
      })
      .send(timed()),
    rpc
      .getMultipleAccounts(checked.accounts, {
        ...confirmed,
        encoding: 'base64',
        minContextSlot: before.context.slot,
      })
      .send(timed()),
  ]);
  if (sim.value.err !== null || fee.value === null || !before.value[0] || !sim.value.accounts?.[0])
    return invalid();
  if (createConditions && sim.value.accounts[1]?.owner !== getPhoenixProgramAddress()) return invalid();
  const rent = createConditions ? BigInt(sim.value.accounts[1]!.lamports) : 0n;
  // Both simulation fee conventions are recorded by G3b. Only rent at the derived PDA is exempt.
  checkWalletDebit(BigInt(before.value[0].lamports), BigInt(sim.value.accounts[0].lamports), fee.value, rent);
  // No wallet token account belongs in a manual order's account list, including Token-2022.
  for (const account of accounts.value) {
    if (
      !account ||
      !['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'].includes(
        account.owner,
      )
    )
      continue;
    const data = Buffer.from(account.data[0], 'base64');
    if (
      data.length >= 165 &&
      data
        .subarray(32, 64)
        .equals(Buffer.from((await import('@solana/kit')).getAddressEncoder().encode(address(owner))))
    )
      return invalid();
  }
}
