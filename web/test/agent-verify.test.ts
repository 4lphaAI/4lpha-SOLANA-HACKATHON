// The web server's independent check of owner transactions, offline, against the plane's recorded G2 and G7 templates.
import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { getAddressDecoder } from '@solana/kit';
import {
  compileOwnerMessage, DISCRIMINATORS, expectedOwnerInstructions, OwnerCheckError, PHOENIX_PROGRAM, verifyOwnerMessage, type ExpectedIx,
} from '../lib/agent/verify';
import { BLOCKHASH, fixtureIxs, g2, g7, ownerMessage } from './agent-helpers';

const randomAddress = () => getAddressDecoder().decode(Uint8Array.from({ length: 32 }, () => Math.floor(Math.random() * 256)));
const grid = (ixs: ExpectedIx[]) => ixs.map((ix) => ix.label === 'enablePositionAuthoritySwap'
  ? { ...ix, data: Uint8Array.from([...ix.data.subarray(0, 13), 0]) } : ix);
const deployIntent = (depositMicro = 10_000_000n) => ({ kind: 'deploy' as const, owner: g2.owner, agentKey: g2.agent, depositMicro, swapsEnabled: false });

async function refused(bytes: Uint8Array, intent: Parameters<typeof verifyOwnerMessage>[1]) {
  await expect(verifyOwnerMessage(bytes, intent)).rejects.toBeInstanceOf(OwnerCheckError);
}

describe('owner transaction check (server)', () => {
  it('pins manual withdrawals to the chosen owner, amount and payout-only instruction list', async () => {
    const full = fixtureIxs(g7), payout = full.filter(i => i.label !== 'delegateTrader');
    const intent = { kind: 'manual_withdraw' as const, owner: g7.owner, withdrawMicro: BigInt(g7.withdrawMicro) };
    const bytes = compileOwnerMessage(g7.owner, payout, BLOCKHASH);
    await expect(verifyOwnerMessage(bytes, intent)).resolves.toBeTruthy();
    await refused(bytes, { ...intent, withdrawMicro: intent.withdrawMicro + 1n });
    await refused(bytes, { ...intent, owner: randomAddress() });
    await refused(compileOwnerMessage(g7.owner, full, BLOCKHASH), intent);
    const changed = payout.map(ix => ix.label === 'emberWithdraw' ? { ...ix, accounts: ix.accounts.map((a, i) => i === 4 ? { ...a, address: randomAddress() } : a) } : ix);
    await refused(compileOwnerMessage(g7.owner, changed, BLOCKHASH), intent);
  });
  it('pins the discriminators to sha256("global:<name>")', () => {
    const d = (n: string) => createHash('sha256').update('global:' + n).digest().subarray(0, 8).toString('hex');
    expect(Buffer.from(DISCRIMINATORS.depositFunds).toString('hex')).toBe(d('deposit_funds'));
    expect(Buffer.from(DISCRIMINATORS.withdrawFunds).toString('hex')).toBe(d('withdraw_funds'));
    expect(Buffer.from(DISCRIMINATORS.delegateTrader).toString('hex')).toBe(d('delegate_trader'));
    expect(Buffer.from(DISCRIMINATORS.updateTraderPreferenceBits).toString('hex')).toBe(d('update_trader_preference_bits'));
    expect(Buffer.from(DISCRIMINATORS.emberDeposit).toString('hex')).toBe(d('deposit'));
    expect(Buffer.from(DISCRIMINATORS.emberWithdraw).toString('hex')).toBe(d('withdraw'));
  });

  // The recorded templates carry message-level roles; the derivation is compared on programs, addresses and bytes.
  it('derives exactly the accounts and bytes of the live G2 start (swaps on) and G7 withdrawal', async () => {
    const shape = (programId: string, accounts: readonly { address: string }[], data: string) => [programId, accounts.map((a) => a.address), data];
    const start = await expectedOwnerInstructions({ ...deployIntent(), swapsEnabled: true }, g2.unitLimit, BigInt(g2.unitPriceMicroLamports));
    expect(start.map((ix) => shape(ix.programId, ix.accounts, Buffer.from(ix.data).toString('base64'))))
      .toEqual(g2.instructions.map((ix) => shape(ix.programId, ix.accounts, ix.dataBase64)));
    const out = await expectedOwnerInstructions({ kind: 'withdraw', owner: g7.owner, withdrawMicro: BigInt(g7.withdrawMicro) }, g7.unitLimit, BigInt(g7.unitPriceMicroLamports));
    expect(out.map((ix) => shape(ix.programId, ix.accounts, Buffer.from(ix.data).toString('base64'))))
      .toEqual(g7.instructions.map((ix) => shape(ix.programId, ix.accounts, ix.dataBase64)));
  });

  it('accepts a Grid start (swaps off), a start without deposit, a withdrawal and a revoke', async () => {
    const start = compileOwnerMessage(g2.owner, grid(fixtureIxs(g2)), BLOCKHASH);
    await expect(verifyOwnerMessage(start, deployIntent())).resolves.toEqual({ unitLimit: g2.unitLimit, unitPrice: 100_000n });
    await expect(verifyOwnerMessage(await ownerMessage(deployIntent(0n)), deployIntent(0n))).resolves.toBeTruthy();
    await expect(verifyOwnerMessage(compileOwnerMessage(g7.owner, fixtureIxs(g7), BLOCKHASH), { kind: 'withdraw', owner: g7.owner, withdrawMicro: BigInt(g7.withdrawMicro) })).resolves.toBeTruthy();
    const revoke = await expectedOwnerInstructions({ kind: 'revoke', owner: g7.owner }, 50_000, 100_000n);
    await expect(verifyOwnerMessage(compileOwnerMessage(g7.owner, [...revoke], BLOCKHASH), { kind: 'revoke', owner: g7.owner })).resolves.toBeTruthy();
  });

  it('refuses every change to a Grid start', async () => {
    const base = grid(fixtureIxs(g2));
    const compile = (ixs: ExpectedIx[], payer = g2.owner) => compileOwnerMessage(payer, ixs, BLOCKHASH);
    // Swaps left on, another agent key, another deposit, a missing deposit, an absent permission change.
    await refused(compile(fixtureIxs(g2)), deployIntent());
    await refused(compile(base), { ...deployIntent(), agentKey: randomAddress() });
    await refused(compile(base), deployIntent(9_000_000n));
    await refused(compile(base), deployIntent(0n));
    await refused(compile(base.slice(0, -1)), deployIntent());
    // An extra program, an extra signer, another fee payer, a compute limit above the owner cap.
    const transfer: ExpectedIx = { label: 'transfer', programId: '11111111111111111111111111111111', accounts: [{ address: g2.owner, signer: true, writable: true }, { address: randomAddress(), signer: false, writable: true }], data: Uint8Array.from([2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]) };
    await refused(compile([...base, transfer]), deployIntent());
    const cosigner = randomAddress();
    await refused(compile(base.map((ix, i) => i === base.length - 1 ? { ...ix, accounts: [...ix.accounts.slice(0, -1), { address: cosigner, signer: true, writable: false }] } : ix)), deployIntent());
    await refused(compile(base, randomAddress()), deployIntent());
    const limit = Uint8Array.from([2, 0x40, 0x42, 0x0f, 0]);
    await refused(compile(base.map((ix, i) => i === 0 ? { ...ix, data: limit } : ix)), deployIntent());
    // Garbage bytes.
    await refused(Uint8Array.from([1, 2, 3]), deployIntent());
  });

  it('refuses a withdrawal that keeps the agent as position authority', async () => {
    const ixs = fixtureIxs(g7);
    const agent = randomAddress();
    const last = ixs[ixs.length - 1]!;
    const changed = [...ixs.slice(0, -1), { ...last, accounts: [...last.accounts.slice(0, -1), { address: agent, signer: false, writable: false }] }];
    expect(last.programId).toBe(PHOENIX_PROGRAM);
    await refused(compileOwnerMessage(g7.owner, changed, BLOCKHASH), { kind: 'withdraw', owner: g7.owner, withdrawMicro: BigInt(g7.withdrawMicro) });
  });
});
