// The two decode paths the deploy builder rests on, checked against recorded public mainnet data (deploy spec v0.7
// sections 2.1 and 4): the trader account read, and the landed G2 start transaction with its USDC balance change.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { landedFromRpc, type RawTransaction } from '../src/chain/deploy/rpc.ts';
import { messageHashHex } from '../src/chain/transactions.ts';
import { decodeChainAccount, TRADER_CAPABILITY_CAN_DEPOSIT } from '../src/venue/phoenix/owner-ops/account.ts';
import { USDC_MINT, ownerUsdcAccount } from '../src/venue/phoenix/owner-ops/addresses.ts';
import { verifyOwnerMessage } from '../src/venue/phoenix/owner-ops/verify.ts';
import trader from './fixtures/phoenix/chain-trader.json' with { type: 'json' };
import g2 from './fixtures/phoenix/g2-transaction.json' with { type: 'json' };

describe('recorded mainnet data', () => {
  it('accepts a missing pre-token row only for a provably new receiving ATA', async () => {
    const input = g2.result as unknown as RawTransaction, ata = await ownerUsdcAccount(g2.owner);
    const post = input.meta!.postTokenBalances!.find(b => b.owner === g2.owner && b.mint === USDC_MINT)!;
    const delta = (lamports: number) => {
      const preBalances = Array(Number(post.accountIndex) + 1).fill(0) as number[];
      preBalances[Number(post.accountIndex)] = lamports;
      return landedFromRpc({ ...input, meta: { ...input.meta!, preBalances, preTokenBalances: [] } }).ownerTokenDelta(g2.owner, USDC_MINT, ata, true);
    };
    assert.equal(delta(0), BigInt(post.uiTokenAmount.amount));
    assert.equal(delta(1), null);
  });
  it('requires both pre and post balances for the exact deposit source ATA',async()=>{
    const input=g2.result as unknown as RawTransaction, source=await ownerUsdcAccount(g2.owner);
    assert.equal(landedFromRpc(input).ownerTokenDelta(g2.owner,USDC_MINT,source),-BigInt(g2.depositMicro));
    for(const postTokenBalances of [null,[],input.meta!.postTokenBalances!.filter(row=>row.owner!==g2.owner)]){
      const partial={...input,meta:{...input.meta!,postTokenBalances}};
      assert.equal(landedFromRpc(partial).ownerTokenDelta(g2.owner,USDC_MINT,source),null);
    }
  });
  it('decodes the activated burner trader: deposit capability set, authority the owner', () => {
    const data = (trader.accounts as Record<string, string>)[trader.traderAddress]!;
    const a = decodeChainAccount(1n, trader.traderAddress, new Uint8Array(Buffer.from(data, 'base64')));
    assert.equal(a.exists, true);
    assert.equal(a.authority, trader.owner);
    assert.ok((a.capabilityFlags & TRADER_CAPABILITY_CAN_DEPOSIT) !== 0);
    assert.equal(typeof a.quoteMicro, 'bigint');
    assert.throws(() => decodeChainAccount(1n, trader.conditionalOrdersAddress, new Uint8Array(Buffer.from(data, 'base64'))), /unexpected trader/);
  });

  it('reads the landed G2 start: stable message hash, owner USDC change of minus the deposit, accepted by the semantic check', async () => {
    const tx = landedFromRpc(g2.result as unknown as RawTransaction);
    assert.equal(tx.failed, false);
    assert.equal(tx.slot, 477013899n);
    assert.equal(messageHashHex(tx.messageBytes), messageHashHex(landedFromRpc(g2.result as unknown as RawTransaction).messageBytes));
    assert.equal(tx.ownerTokenDelta(g2.owner, USDC_MINT), -BigInt(g2.depositMicro));
    await verifyOwnerMessage(tx.messageBytes, { kind: 'deploy', owner: g2.owner, agentKey: g2.agent, depositMicro: BigInt(g2.depositMicro),
      swapsEnabled: true, unitLimit: g2.unitLimit, unitPriceMicroLamports: BigInt(g2.unitPrice) });
  });

  it('refuses a compute price above the pinned maximum even when the builder asked for it (audit finding 6)', async () => {
    const tx = landedFromRpc(g2.result as unknown as RawTransaction);
    await assert.rejects(verifyOwnerMessage(tx.messageBytes, { kind: 'deploy', owner: g2.owner, agentKey: g2.agent, depositMicro: BigInt(g2.depositMicro),
      swapsEnabled: true, unitLimit: g2.unitLimit, unitPriceMicroLamports: 300_000n }), /unit price/);
  });

  it('never reads a transaction without metadata as failed', () => {
    assert.throws(() => landedFromRpc({ ...(g2.result as unknown as RawTransaction), meta: null }), /metadata unavailable/);
  });
});
