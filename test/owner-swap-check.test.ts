// The owner-signed swap checks (docs/specs/owner-swaps.md v0.5 section 3.4) on the real G5 --owner-signs captures
// of 2026-12-06 (test/fixtures/phoenix/swap/): the four buys pass every check; the four sells (captured before the
// account held spot, so their simulation fails) pass every check up to the simulated effects; each one-field change
// is refused.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { address, AccountRole, getCompiledTransactionMessageDecoder, type Instruction } from '@solana/kit';
import { compileV0Message, decodeMessage, resolveMessage, unsignedWireBase64 } from '../src/chain/transactions.ts';
import type { Market } from '../src/domain/markets.ts';
import { checkOwnerSwap, SwapCheckError, type SwapCheckInput, type SwapEffects } from '../src/venue/phoenix/owner-ops/swap-check.ts';
import { ownerSwapRequest } from '../src/venue/phoenix/owner-ops/swap-request.ts';
import { SWAP_ASSETS } from '../src/venue/phoenix/owner-ops/swap-price.ts';

const DIR = new URL('./fixtures/phoenix/swap/', import.meta.url);
const BUYS: Record<Market, string> = {
  SOL: 'sol-usdc-to-spot-owner-signs.json', BTC: 'diagnostic/btc-usdc-to-spot-owner-signs.json',
  ETH: 'diagnostic/eth-usdc-to-spot-owner-signs.json', HYPE: 'diagnostic/hype-usdc-to-spot-owner-signs.json',
};
const SELLS: Record<Market, string> = {
  SOL: 'sol-spot-to-usdc-owner-signs-layout.json', BTC: 'btc-spot-to-usdc-owner-signs-layout.json',
  ETH: 'eth-spot-to-usdc-owner-signs-layout.json', HYPE: 'hype-spot-to-usdc-owner-signs-layout.json',
};

interface Fixture {
  owner: string; traderAddress: string; market: Market; leg: string;
  request: { amountAtoms: string; computeUnitPriceMicroLamports: number | null };
  payload: Record<string, unknown>;
  lookupTables: { addresses: Record<string, string[]> };
  chainMarkAtCapture: { ticks: string; markSlot: string; contextSlot: string; tickSize: string; baseLotDecimals: number };
  markUsdAtCapture: number;
  simulation: { ok: boolean; replacedBlockhash: boolean; accounts: SwapEffects['accounts'] };
}
const load = (name: string): Fixture => JSON.parse(readFileSync(new URL(name, DIR), 'utf8')) as Fixture;

function input(f: Fixture, over: Partial<SwapCheckInput> = {}): SwapCheckInput {
  const direction = f.leg === 'usdc-to-spot' ? 'buy' : 'sell';
  const request = ownerSwapRequest({ owner: f.owner, traderAccount: f.traderAddress, market: f.market, direction, amountInAtoms: BigInt(f.request.amountAtoms),
    unitPriceMicroLamports: BigInt(f.request.computeUnitPriceMicroLamports ?? 0) });
  const m = f.chainMarkAtCapture;
  return {
    owner: f.owner, traderAccount: f.traderAddress, market: f.market, direction, request, payload: f.payload, lookupTables: f.lookupTables.addresses,
    chainMark: { ticks: BigInt(m.ticks), markSlot: BigInt(m.markSlot), readSlot: BigInt(m.contextSlot), tickSize: BigInt(m.tickSize), baseLotDecimals: m.baseLotDecimals },
    apiMarkUsd: String(f.markUsdAtCapture), requestedUnitPrice: 100_000n,
    effects: { ok: f.simulation.ok, replacedBlockhash: f.simulation.replacedBlockhash, accounts: f.simulation.accounts },
    ...over,
  };
}

const refused = async (p: Promise<unknown>, reason?: SwapCheckError['reason']) => {
  await assert.rejects(p, (e: unknown) => {
    assert.ok(e instanceof SwapCheckError, String(e));
    if (reason) assert.equal(e.reason, reason, e.message);
    return true;
  });
};

/** The fixture's message with its instructions changed and every account inline (no lookup tables). */
function rewritten(f: Fixture, edit: (ixs: Instruction[]) => Instruction[]): Record<string, unknown> {
  const wire = new Uint8Array(Buffer.from(String(f.payload.transaction), 'base64'));
  const bytes = wire.subarray(65);
  const header = decodeMessage(bytes);
  const ixs: Instruction[] = resolveMessage(bytes, f.lookupTables.addresses).instructions.map((ix) => ({
    programAddress: address(ix.programAddress),
    accounts: ix.accounts.map((a) => ({ address: address(a.address), role: a.signer ? (a.writable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER) : a.writable ? AccountRole.WRITABLE : AccountRole.READONLY })),
    data: ix.data,
  }));
  const next = compileV0Message(header.feePayer, edit(ixs), { blockhash: header.blockhash, lastValidBlockHeight: 0n });
  return { ...f.payload, transaction: unsignedWireBase64(next.messageBytes), addressLookupTableAddresses: [] };
}

describe('owner swap checks: the real captures', () => {
  for (const market of ['SOL', 'BTC', 'ETH', 'HYPE'] as const) {
    it(`${market} buy passes every check, with the receipt account the simulation proved`, async () => {
      const f = load(BUYS[market]);
      const c = await checkOwnerSwap(input(f));
      assert.equal(c.amountInAtoms, BigInt(f.request.amountAtoms));
      assert.equal(c.minOutAtoms, BigInt(String(f.payload.minAmountOutAtoms)));
      assert.equal(c.lastValidBlockHeight, BigInt(String(f.payload.lastValidBlockHeight)));
      assert.ok(c.fairOutAtoms > c.minOutAtoms && c.upperBoundAtoms > c.fairOutAtoms);
      assert.equal(c.receiptKind, market === 'SOL' ? 'lamports' : 'token');
      if (market === 'SOL') assert.equal(c.receiptAccount, f.traderAddress);
      assert.ok(c.unitLimit <= 1_400_000);
      assert.ok(c.programs.includes('EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih'));
    });
    it(`${market} sell passes every check up to the effects (captured without spot)`, async () => {
      await refused(checkOwnerSwap(input(load(SELLS[market]))), 'effects');
    });
  }
});

describe('owner swap checks: one change is refused', () => {
  const sol = () => load(BUYS.SOL);
  const eth = () => load(BUYS.ETH);

  it('the request, the payload amounts and the direction must match', async () => {
    const f = sol();
    await refused(checkOwnerSwap(input(f, { payload: { ...f.payload, swapNativeAmountInAtoms: 999_999 } })), 'header');
    await refused(checkOwnerSwap(input(f, { payload: { ...f.payload, minAmountOutAtoms: 1 } }))); // the SDK's quote check or the header check
    await refused(checkOwnerSwap(input(f, { direction: 'sell' })));
    await refused(checkOwnerSwap(input(f, { payload: { ...f.payload, transaction: 'AA==' } })));
  });

  it('another owner, another market or an unresolved lookup table is refused', async () => {
    const f = sol();
    await refused(checkOwnerSwap(input(f, { owner: eth().traderAddress })), 'fee_payer');
    await refused(checkOwnerSwap(input(f, { market: 'ETH' })));
    const tables = { ...f.lookupTables.addresses };
    delete tables[Object.keys(tables)[0]!];
    await refused(checkOwnerSwap(input(f, { lookupTables: tables })), 'lookup_tables');
  });

  it('the floor, the marks and the compute price are enforced', async () => {
    const f = sol();
    const base = input(f);
    // A chain mark 5 % lower makes fair out higher than min out allows; the API mark then disagrees too.
    await refused(checkOwnerSwap({ ...base, chainMark: { ...base.chainMark, ticks: base.chainMark.ticks * 95n / 100n }, apiMarkUsd: String(f.markUsdAtCapture * 0.95) }), 'floor');
    await refused(checkOwnerSwap({ ...base, apiMarkUsd: String(f.markUsdAtCapture * 1.02) }), 'mark');
    await refused(checkOwnerSwap({ ...base, chainMark: { ...base.chainMark, readSlot: base.chainMark.markSlot + 151n } }), 'mark');
    await refused(checkOwnerSwap({ ...base, requestedUnitPrice: 99_999n }), 'budget');
  });

  it('an extra instruction from the owner is refused', async () => {
    const f = eth();
    const stranger = sol().traderAddress;
    const transfer: Instruction = { programAddress: address('11111111111111111111111111111111'),
      accounts: [{ address: address(f.owner), role: AccountRole.WRITABLE_SIGNER }, { address: address(stranger), role: AccountRole.WRITABLE }],
      data: new Uint8Array([2, 0, 0, 0, 64, 66, 15, 0, 0, 0, 0, 0]) };
    await refused(checkOwnerSwap(input(f, { payload: rewritten(f, (ixs) => [...ixs, transfer]), lookupTables: {} })));
    // The same message, rewritten without lookup tables but otherwise unchanged, still passes.
    await checkOwnerSwap(input(f, { payload: rewritten(f, (ixs) => ixs), lookupTables: {} }));
  });

  it('a staging account left open, a changed trader account or a missing close is refused', async () => {
    const f = eth();
    await refused(checkOwnerSwap(input(f, { payload: rewritten(f, (ixs) => ixs.filter((ix, k) => !(String(ix.programAddress).startsWith('Tokenkeg') && k === ixs.length - 1))), lookupTables: {} })));
    const other = 'HDCYsq3HdhhRUuxiVBTQD1Bvp3EwdFHAeiyXgjSMtbJ6'; // any account other than the owner's trader
    await refused(checkOwnerSwap(input(f, { payload: rewritten(f, (ixs) => ixs.map((ix) => String(ix.programAddress).startsWith('Etrn')
      ? { ...ix, accounts: (ix.accounts ?? []).map((a) => (a.address === f.traderAddress ? { ...a, address: address(other) } : a)) } : ix)), lookupTables: {} })));
  });

  it('the simulated effects bound what the owner authorizes', async () => {
    const f = sol();
    const base = input(f);
    const edit = (addr: string, fn: (x: SwapEffects['accounts'][number]) => SwapEffects['accounts'][number]) =>
      ({ ...base.effects, accounts: base.effects.accounts.map((x) => (x.address === addr ? fn(x) : x)) });
    const spend = (x: SwapEffects['accounts'][number]) => ({ ...x, after: { ...(x.after as object), lamports: String(BigInt((x.after as { lamports: string }).lamports) - 10_000_000n) } as never });
    await refused(checkOwnerSwap({ ...base, effects: edit(f.owner, spend) }), 'effects');
    await refused(checkOwnerSwap({ ...base, effects: { ...base.effects, replacedBlockhash: true } }), 'effects');
    await refused(checkOwnerSwap({ ...base, effects: { ...base.effects, ok: false } }), 'effects');
    await refused(checkOwnerSwap({ ...base, effects: { ...base.effects, accounts: base.effects.accounts.filter((x) => x.address !== f.traderAddress) } }), 'effects');
    await refused(checkOwnerSwap({ ...base, effects: edit(f.traderAddress, (x) => ({ ...x, after: { ...(x.after as object), lamports: '1' } as never })) }), 'effects');
    // An owner token account that loses balance.
    const ownerToken = { address: 'So11111111111111111111111111111111111111112', before: { lamports: '2039280', owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', dataLength: 165,
      token: { mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', owner: f.owner, amount: '500', delegate: null, state: 1, isNative: null, delegatedAmount: '0', closeAuthority: null } } } as const;
    await refused(checkOwnerSwap({ ...base, effects: { ...base.effects, accounts: [...base.effects.accounts, { ...ownerToken, after: { ...ownerToken.before, token: { ...ownerToken.before.token, amount: '499' } } }] } }), 'effects');
    await refused(checkOwnerSwap({ ...base, effects: { ...base.effects, accounts: [...base.effects.accounts, { ...ownerToken, after: { ...ownerToken.before, token: { ...ownerToken.before.token, delegate: f.traderAddress } } }] } }), 'effects');
  });

  it('a staging account that already exists, or is one of the owner\'s own token accounts, is refused', async () => {
    const f = sol();
    const base = input(f);
    const phx = (await import('../src/chain/transactions.ts')).resolveMessage(new Uint8Array(Buffer.from(String(f.payload.transaction), 'base64')).subarray(65), f.lookupTables.addresses)
      .instructions.find((x) => x.programAddress === 'EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih')!;
    const temp = phx.accounts[9]!.address;
    // The simulation shows the staging account holding the owner's money before the swap.
    const funded = { address: temp, before: { lamports: '2039280', owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', dataLength: 165,
      token: { mint: 'PhUsd11YkbjSaWjFncfAAmatntsjx3MgDR9B6g1ks3A', owner: f.owner, amount: '5000000', delegate: null, state: 1, isNative: null, delegatedAmount: '0', closeAuthority: null } }, after: null } as const;
    await refused(checkOwnerSwap({ ...base, effects: { ...base.effects, accounts: base.effects.accounts.map((x) => (x.address === temp ? funded : x)) } }), 'effects');
    // The message itself names the owner's PhUSD token account as the staging account.
    const { getAssociatedTokenAccountAddress } = await import('@ellipsis-labs/rise');
    const ownerPhusd = String(await getAssociatedTokenAccountAddress(address(f.owner), 'PhUsd11YkbjSaWjFncfAAmatntsjx3MgDR9B6g1ks3A' as never));
    await refused(checkOwnerSwap(input(f, { payload: rewritten(f, (ixs) => ixs.map((ix) => ({ ...ix, accounts: (ix.accounts ?? []).map((acc) => (acc.address === temp ? { ...acc, address: address(ownerPhusd) } : acc)) }))), lookupTables: {} })));
  });

  it('a simulation that leaves out a writable account is refused', async () => {
    const f = eth();
    const base = input(f);
    const phx = (await import('../src/chain/transactions.ts')).resolveMessage(new Uint8Array(Buffer.from(String(f.payload.transaction), 'base64')).subarray(65), f.lookupTables.addresses)
      .instructions.find((x) => x.programAddress === 'EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih')!;
    const routeWritable = phx.accounts.slice(16).find((acc) => acc.writable && acc.address !== f.owner)!.address;
    await refused(checkOwnerSwap({ ...base, effects: { ...base.effects, accounts: base.effects.accounts.filter((x) => x.address !== routeWritable) } }), 'effects');
  });

  it('a min out above the receipt bound is refused at prepare (Fable audit H2)', async () => {
    const f = sol();
    const base = input(f);
    // The chain and API marks 5 % higher: fair out falls below min out / 1.03, so the landed swap could never settle.
    await refused(checkOwnerSwap({ ...base, chainMark: { ...base.chainMark, ticks: base.chainMark.ticks * 105n / 100n }, apiMarkUsd: String(f.markUsdAtCapture * 1.05) }), 'floor');
  });

  it('an account of another program that names the owner may not be written (Fable audit H1)', async () => {
    const f = sol();
    const base = input(f);
    const stake = { address: 'Stake11111111111111111111111111111111111111', before: { lamports: '5000000000', owner: 'Stake11111111111111111111111111111111111111', dataLength: 200, namesOwner: true },
      after: { lamports: '1', owner: 'Stake11111111111111111111111111111111111111', dataLength: 200, namesOwner: true } } as const;
    await refused(checkOwnerSwap({ ...base, effects: { ...base.effects, accounts: [...base.effects.accounts, stake] } }), 'effects');
    // A Token-2022 account of the owner that loses balance is refused like a legacy one.
    const t22 = { address: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb', before: { lamports: '2039280', owner: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb', dataLength: 170,
      token: { mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', owner: f.owner, amount: '500', delegate: null, state: 1, isNative: null, delegatedAmount: '0', closeAuthority: null } } } as const;
    await refused(checkOwnerSwap({ ...base, effects: { ...base.effects, accounts: [...base.effects.accounts, { ...t22, after: { ...t22.before, token: { ...t22.before.token, amount: '1' } } }] } }), 'effects');
    // A mint the owner governs (Token program, not a token account) and a nonce account (System) name the owner too.
    for (const owner of ['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', '11111111111111111111111111111111']) {
      const acc = { address: 'MintOrNonce1111111111111111111111111111111', before: { lamports: '1461600', owner, dataLength: 82, namesOwner: true },
        after: { lamports: '1461600', owner, dataLength: 82, namesOwner: true } } as const;
      await refused(checkOwnerSwap({ ...base, effects: { ...base.effects, accounts: [...base.effects.accounts, acc] } }), 'effects');
    }
  });

  it('the fixtures pin the layouts the SDK names', () => {
    for (const market of ['SOL', 'BTC', 'ETH', 'HYPE'] as const) {
      const f = load(BUYS[market]);
      const c = getCompiledTransactionMessageDecoder().decode(new Uint8Array(Buffer.from(String(f.payload.transaction), 'base64')).subarray(65));
      assert.ok(c.staticAccounts.length > 0);
      assert.equal(SWAP_ASSETS[market].layout, market === 'SOL' ? 'native' : 'spot_with_usdc');
    }
  });
});
