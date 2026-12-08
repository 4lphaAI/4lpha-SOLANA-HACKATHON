// The browser's check of a prepared owner transaction and the byte comparison after the wallet signs.
import { describe, expect, it } from 'vitest';
import { getAddressDecoder } from '@solana/kit';
import { checkPrepared } from '../lib/agent/template';
import { OwnerCheckError } from '../lib/agent/message';
import { signedResult, WalletChangedTransaction } from '../lib/agent/client';
import { compileOwnerMessage, expectedOwnerInstructions, type ExpectedIx } from '../lib/agent/verify';
import { BLOCKHASH, ownerMessage, prepared, signedWire, templateOf, testOwner } from './agent-helpers';

const randomAddress = () => getAddressDecoder().decode(Uint8Array.from({ length: 32 }, () => Math.floor(Math.random() * 256)));
const agentKey = randomAddress();

async function start(owner: string, depositMicro = 10_000_000n, swapsEnabled = false) {
  return ownerMessage({ kind: 'deploy', owner, agentKey, depositMicro, swapsEnabled });
}
const deployReview = (owner: string, amountMicro = '10000000') => ({ kind: 'deploy' as const, owner, amountMicro, swapsEnabled: false });
const refuses = (f: () => unknown) => expect(f).toThrow(OwnerCheckError);

describe('prepared transaction check (browser)', () => {
  it('accepts a correct Grid start-1 and reports its deposit and permission target', async () => {
    const owner = randomAddress();
    const bytes = await start(owner);
    const c = checkPrepared(prepared('deploy', owner, agentKey, bytes, { depositMicro: '10000000', positionAuthority: agentKey, swapsEnabled: false }), deployReview(owner));
    expect([c.txId, c.depositMicro, c.newPositionAuthority, c.unitLimit]).toEqual(['start-1', 10_000_000n, agentKey, 83_840]);
    const none = await start(owner, 0n);
    expect(checkPrepared(prepared('deploy', owner, agentKey, none, { depositMicro: '0', positionAuthority: agentKey, swapsEnabled: false }), deployReview(owner)).depositMicro).toBe(0n);
  });

  it('refuses an unknown program, another fee payer, an extra signer and another permission target', async () => {
    const owner = randomAddress();
    const exp = { depositMicro: '10000000', positionAuthority: agentKey, swapsEnabled: false };
    const base = [...(await expectedOwnerInstructions({ kind: 'deploy', owner, agentKey, depositMicro: 10_000_000n, swapsEnabled: false }, 83_840, 100_000n))];
    const memo: ExpectedIx = { label: 'memo', programId: 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr', accounts: [], data: Uint8Array.from([1]) };
    const withMemo = compileOwnerMessage(owner, [...base.slice(0, -1), memo, base[base.length - 1]!], BLOCKHASH);
    refuses(() => checkPrepared(prepared('deploy', owner, agentKey, withMemo, exp), deployReview(owner)));
    const payer = randomAddress();
    const otherPayer = compileOwnerMessage(payer, base, BLOCKHASH);
    refuses(() => checkPrepared(prepared('deploy', payer, agentKey, otherPayer, exp), deployReview(owner)));
    const last = base[base.length - 1]!;
    const extraSigner = compileOwnerMessage(owner, [...base.slice(0, -1), { ...last, accounts: [...last.accounts.slice(0, -1), { address: agentKey, signer: true, writable: false }] }], BLOCKHASH);
    refuses(() => checkPrepared(prepared('deploy', owner, agentKey, extraSigner, exp), deployReview(owner)));
    const otherAgent = randomAddress();
    const bytes = await start(owner);
    refuses(() => checkPrepared(prepared('deploy', owner, otherAgent, bytes, { ...exp, positionAuthority: otherAgent }), deployReview(owner)));
  });

  it('refuses a deposit above the amount, swaps on for Grid, and a description that differs from the bytes', async () => {
    const owner = randomAddress();
    const exp = { depositMicro: '10000000', positionAuthority: agentKey, swapsEnabled: false };
    const bytes = await start(owner);
    refuses(() => checkPrepared(prepared('deploy', owner, agentKey, bytes, exp), deployReview(owner, '9999999')));
    refuses(() => checkPrepared(prepared('deploy', owner, agentKey, bytes, { ...exp, depositMicro: '5000000' }), deployReview(owner)));
    const swaps = await start(owner, 10_000_000n, true);
    refuses(() => checkPrepared(prepared('deploy', owner, agentKey, swaps, { ...exp, swapsEnabled: true }), deployReview(owner)));
    const p = prepared('deploy', owner, agentKey, bytes, exp);
    const tampered = templateOf(bytes).map((ix, i) => (i === 3 ? { ...ix, dataBase64: Buffer.from([9, 9]).toString('base64') } : ix));
    refuses(() => checkPrepared({ ...p, expected: { ...p.expected, instructions: { 'start-1': tampered } } }, deployReview(owner)));
    const other = await start(owner, 0n);
    refuses(() => checkPrepared({ ...p, expected: { ...p.expected, messageBase64: Buffer.from(other).toString('base64') } }, deployReview(owner)));
    refuses(() => checkPrepared({ ...p, kind: 'withdraw' }, deployReview(owner)));
  });

  it('accepts a withdrawal and a revoke back to the owner, for the agent shown', async () => {
    const owner = randomAddress();
    const w = await ownerMessage({ kind: 'withdraw', owner, withdrawMicro: 12_340_000n });
    expect(checkPrepared(prepared('withdraw', owner, agentKey, w, { withdrawMicro: '12340000', positionAuthority: owner }), { kind: 'withdraw', owner, agentKey }).withdrawMicro).toBe(12_340_000n);
    refuses(() => checkPrepared(prepared('withdraw', owner, agentKey, w, { withdrawMicro: '1', positionAuthority: owner }), { kind: 'withdraw', owner, agentKey }));
    const r = await ownerMessage({ kind: 'revoke', owner });
    expect(checkPrepared(prepared('revoke', owner, agentKey, r, { positionAuthority: owner }), { kind: 'revoke', owner, agentKey }).newPositionAuthority).toBe(owner);
    refuses(() => checkPrepared(prepared('revoke', owner, agentKey, r, { positionAuthority: owner }), { kind: 'revoke', owner, agentKey: randomAddress() }));
  });
});

describe('signed bytes comparison', () => {
  it('returns the signature for the reviewed message, and a changed one with its evidence for the server check', async () => {
    const { owner, sign } = await testOwner();
    const bytes = await start(owner);
    const p = prepared('deploy', owner, agentKey, bytes, { depositMicro: '10000000', positionAuthority: agentKey, swapsEnabled: false });
    const checked = checkPrepared(p, deployReview(owner));
    const sig = await sign(bytes);
    const ok = signedResult(p, checked, owner, Buffer.from(signedWire(bytes, { [owner]: sig }), 'base64'));
    expect(ok.signature.length).toBeGreaterThan(80);
    const changed = await start(owner, 0n);
    const changedSig = await sign(changed);
    const back = signedResult(p, checked, owner, Buffer.from(signedWire(changed, { [owner]: changedSig }), 'base64'));
    expect(back.changed?.reasons.length).toBeGreaterThanOrEqual(0);
    expect(back.changed?.sample.operationId).toBe(p.operationId);
    expect(Buffer.from(back.changed!.sample.preparedMessageBase64, 'base64')).toEqual(Buffer.from(checked.messageBytes));
    expect(Buffer.from(back.changed!.sample.walletMessageBase64!, 'base64')).toEqual(Buffer.from(changed));
    expect(ok.changed).toBeUndefined();
    const refused = new WalletChangedTransaction(back.changed!.reasons, 'deploy', back.changed!.sample);
    expect(refused.message).toContain('Nothing was sent');
    expect(refused.message).toContain('deposit USDC on the Manual tab first');
    expect(refused.sample?.format).toBe('4lpha-solflare-owner-op-messages-v1');
    expect(() => signedResult(p, checked, owner, Buffer.from(signedWire(bytes, { [owner]: null }), 'base64'))).toThrow('signature is missing');
  });
});
