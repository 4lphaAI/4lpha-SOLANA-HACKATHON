// The Grid agent panels' logic: draft parsing, pre-checks, row actions, messages, and the client's request paths.
import { describe, expect, it, vi } from 'vitest';
import { AGENT_LOCK_TEXT, agentActions, deployBlock, errorText, resultText, stepText } from '../lib/agent/GridAgent';
import { dcaAdapter } from '../lib/agent/DcaAgent';
import { AgentApiError, createAgentClient, WalletChangedTransaction } from '../lib/agent/client';
import { gridDraft, microFromInput, pctText, priceText, usdcText } from '../lib/agent/draft';
import { OwnerCheckError } from '../lib/agent/message';
import type { AgentView, OwnerAccount, WalletBalances } from '../lib/agent/types';

const AG = 'ag_7d1e2c3b-4a5f-4e6d-8c7b-9a0f1e2d3c4b';
const OP = 'op_0b6d6f43-8c6f-4c3e-9d0b-6a1c2f3e4d5a';
const account = (over: Partial<OwnerAccount> = {}): OwnerAccount => ({ owner: 'o', registered: true, manualLocked: false, lockedByAgentId: null, equityMicro: '0', availableMicro: '0', positions: [], orders: [], triggers: [], ...over });
const balances = (sol: string): WalletBalances => ({ owner: 'o', usdcMicro: '0', solLamports: sol, minSolLamportsToStart: '5000000' });
const agent = (state: string): AgentView => ({ agentId: AG, owner: 'o', agentKey: 'k', state, heldReason: null, strategyId: 'grid', market: 'SOL', preset: 'custom', params: { leverage: 1 }, startedAt: null, depositedMicro: '20000000', equityMicro: null, positions: [], asOf: 'now' });

describe('Grid draft from the form', () => {
  it('parses every number from the typed text, six decimals at most', () => {
    expect(microFromInput('12.5')).toBe('12500000');
    expect(microFromInput(' 100 ')).toBe('100000000');
    expect([microFromInput('1e3'), microFromInput('0'), microFromInput('1.1234567'), microFromInput('-5'), microFromInput('')]).toEqual([null, null, null, null, null]);
    expect([priceText('060.50'), priceText('60,5'), priceText('60.')]).toEqual(['60.50', null, null]);
  });
  it('sends a quick pick as a preset in AI mode and the absolute range otherwise', () => {
    const base = { market: 'SOL', lower: '85', upper: '115', grids: '30', amount: '25' };
    expect(gridDraft({ ...base, mode: 'ai', preset: 'standard' })).toEqual({ strategyId: 'grid', market: 'SOL', preset: 'standard', amountMicro: '25000000' });
    expect(gridDraft({ ...base, mode: 'ai', preset: 'range-3000-32' })).toEqual({ strategyId: 'grid', market: 'SOL', range: { lowerPrice: '85', upperPrice: '115', gridCount: 30 }, amountMicro: '25000000' });
    expect(gridDraft({ ...base, mode: 'manual', preset: 'standard', grids: '3.5', stopLower: '80', stopUpper: '120' })).toBeNull();
    expect(gridDraft({ ...base, mode: 'manual', preset: 'standard' })).toBeNull();
    expect(gridDraft({ ...base, mode: 'manual', preset: 'standard', stopLower: '80', stopUpper: '' })).toBeNull();
    expect(gridDraft({ ...base, mode: 'manual', preset: 'standard', stopLower: '80', stopUpper: '120.5' })).toEqual({ strategyId: 'grid', market: 'SOL',
      range: { lowerPrice: '85', upperPrice: '115', gridCount: 30 }, stops: { lowerPrice: '80', upperPrice: '120.5' }, amountMicro: '25000000' });
    expect(gridDraft({ ...base, mode: 'manual', preset: 'standard', amount: 'abc' })).toBeNull();
  });
  it('formats display values without float drift', () => {
    expect([usdcText('1234567'), usdcText('-5000'), usdcText(null), pctText('-0.0123', true), pctText('0.5', true)]).toEqual(['1.23', '-0.01', '--', '-1.23%', '+50.00%']);
  });
});

describe('pre-checks and row actions', () => {
  it('blocks a start for an open operation, no Phoenix account, a held permission, a non-empty account or too little SOL', () => {
    const open = { operationId: OP, kind: 'deploy' as const, agentId: AG, txId: 'start-1', signature: 's', savedAt: 0 };
    expect(deployBlock(account(), balances('9000000'), open)).toContain('still being checked');
    expect(deployBlock(account({ registered: false }), null, null)).toContain('Setup Phoenix Account');
    expect(deployBlock(account({ manualLocked: true, lockedByAgentId: 'ag_1' }), null, null)).toBe(AGENT_LOCK_TEXT);
    expect(AGENT_LOCK_TEXT).toContain('already holds the trading permission');
    // Futures DCA keeps that one reason off the form (the Hire button's tooltip carries it)
    expect(dcaAdapter().quietAgentLock).toBe(true);
    // A stopped agent that still holds the permission points to Withdraw or Revoke, not to Stop (README section 12).
    expect(deployBlock(account({ manualLocked: true }), null, null)).toContain('Withdraw or Revoke it in History');
    expect(deployBlock(account({ orders: [{}] }), null, null)).toContain('empty main account');
    expect(deployBlock(account(), balances('4999999'), null)).toContain('0.005 SOL');
    expect(deployBlock(account(), balances('5000000'), null)).toBeNull();
    expect(deployBlock(null, null, null)).toBeNull();
  });
  it('offers Pause, Resume and Stop by state, and Withdraw and Revoke only on the current agent', () => {
    expect(agentActions(agent('running'), true)).toEqual(['pause', 'stop', 'revoke']);
    expect(agentActions(agent('held'), true)).toEqual(['pause', 'stop', 'revoke']);
    expect(agentActions(agent('paused'), true)).toEqual(['resume', 'stop', 'revoke']);
    expect(agentActions(agent('stopping'), true)).toEqual(['revoke']);
    expect(agentActions(agent('stopped'), true)).toEqual(['withdraw', 'revoke']);
    expect(agentActions(agent('stopped'), false)).toEqual([]);
    expect(agentActions(agent('preparing'), true)).toEqual([]);
  });
  it('says what happened in plain words', () => {
    expect(errorText(new OwnerCheckError('the fee payer must be your wallet'))).toBe('Independent verification failed (the fee payer must be your wallet). Nothing was sent.');
    expect(errorText(new WalletChangedTransaction(['Lighthouse'], 'deploy'))).toContain('(Lighthouse)');
    expect(errorText(new AgentApiError('The plan no longer passes its checks.', 400, 'validation_failed', [{ field: 'draft', rule: 'changed', message: 'Review it again.' }]))).toBe('The plan no longer passes its checks. Review it again.');
    expect(errorText(new Error('User rejected the request'))).toBe('You closed the wallet request. Nothing was signed.');
    expect(stepText({ step: 'wallet' })).toContain('Nothing is sent until you sign');
    expect(resultText('deploy', null)).toContain('do not sign again');
    expect(resultText('withdraw', { operationId: OP, kind: 'withdraw', status: 'confirmed', transactions: [], updatedAt: '' })).toContain('back with your wallet');
    expect(resultText('deploy', { operationId: OP, kind: 'deploy', status: 'expired', transactions: [], updatedAt: '' })).toContain('expired without landing');
  });
});

describe('agent client requests', () => {
  function client(reply: unknown, status = 200) {
    const seen: { path: string; method: string; body: unknown }[] = [];
    const f = vi.fn(async (path: string, init?: RequestInit) => {
      seen.push({ path, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined });
      return new Response(JSON.stringify(reply), { status });
    });
    return { c: createAgentClient(f), seen };
  }
  it('uses the proxy paths of the contract', async () => {
    const { c, seen } = client({ data: {} });
    await c.control(AG, 'pause');
    await c.confirm('deploy', AG, OP, 'start-1', 'sig');
    await c.confirm('withdraw', AG, OP, 'withdraw-1', 'sig');
    await c.prepareRevoke(AG);
    await c.operation(OP);
    await c.validateGrid({ strategyId: 'grid', market: 'SOL', preset: 'standard', amountMicro: '20000000' });
    expect(seen.map((s) => s.method + ' ' + s.path)).toEqual([
      'POST /api/agent/plane/agents/' + AG + '/pause', 'POST /api/agent/plane/deploy/confirm', 'POST /api/agent/plane/agents/' + AG + '/withdraw/confirm',
      'POST /api/agent/plane/agents/' + AG + '/revoke/prepare', 'GET /api/agent/plane/operations/' + OP, 'POST /api/agent/plane/drafts/validate',
    ]);
    expect(seen[1]!.body).toEqual({ operationId: OP, signatures: [{ id: 'start-1', signature: 'sig' }] });
    expect(() => c.control('ag_bad', 'stop')).toThrow('Unknown agent');
    expect(() => c.operation('manual_1')).toThrow('Unknown operation');
  });
  it('keeps the plane error code and field errors', async () => {
    const { c } = client({ error: { code: 'main_account_not_empty', message: 'Close everything first.' }, meta: { errors: [{ field: 'x', rule: 'y', message: 'z' }] } }, 409);
    const e = await c.prepareDeploy({ strategyId: 'grid', market: 'SOL', preset: null, range: { lowerPrice: '1', upperPrice: '2', gridCount: 2 }, stops: { lowerPrice: '0.5', upperPrice: '3' }, params: { leverage: 1 }, amountMicro: '10000000' }).catch((x) => x);
    expect(e).toBeInstanceOf(AgentApiError);
    expect([e.status, e.code, e.message, e.fieldErrors.length]).toEqual([409, 'main_account_not_empty', 'Close everything first.', 1]);
  });
});
