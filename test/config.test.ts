import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ConfigError, describeConfig, loadConfig } from '../src/config/env.ts';

describe('config', () => {
  it('defaults are fail closed', () => {
    const c = loadConfig({});
    assert.deepEqual(c.flags, { neutralCarry: false, grid: false, regime: false, futuresDca: false, killSwitch: false });
    assert.equal(c.port, 8787);
    assert.equal(c.phoenixApiUrl, 'https://perp-api.phoenix.trade');
    assert.equal(c.solanaRpcUrl, null);
    assert.equal(c.databaseUrl, null);
  });

  it('strategy flags are on only for exactly "1"', () => {
    for (const v of ['true', 'yes', '01', ' 1', '2', 'on']) {
      assert.equal(loadConfig({ STRATEGY_NEUTRAL_CARRY_ENABLED: v }).flags.neutralCarry, false, v);
    }
    assert.equal(loadConfig({ STRATEGY_NEUTRAL_CARRY_ENABLED: '1' }).flags.neutralCarry, true);
  });

  it('the kill switch is engaged by anything but unset, empty or "0"', () => {
    assert.equal(loadConfig({ KILL_SWITCH: '0' }).flags.killSwitch, false);
    assert.equal(loadConfig({ KILL_SWITCH: '' }).flags.killSwitch, false);
    for (const v of ['1', 'true', 'off', 'no']) assert.equal(loadConfig({ KILL_SWITCH: v }).flags.killSwitch, true, v);
  });

  it('rejects non-https URLs and bad ports', () => {
    assert.throws(() => loadConfig({ SOLANA_RPC_URL: 'http://rpc.example' }), ConfigError);
    assert.throws(() => loadConfig({ PHOENIX_API_URL: 'not a url' }), ConfigError);
    assert.throws(() => loadConfig({ PORT: '70000' }), ConfigError);
  });

  it('describeConfig never includes URL values', () => {
    const c = loadConfig({ SOLANA_RPC_URL: 'https://rpc.example/?api-key=SECRET', DATABASE_URL: 'postgres://u:SECRET@h/db' });
    const text = JSON.stringify(describeConfig(c));
    assert.doesNotMatch(text, /SECRET|https?:|postgres:/);
    assert.match(text, /"solanaRpc":"set"/);
  });

  it('signer settings are all or none; a partial set refuses to start; the description shows presence only', () => {
    const full = {
      PRIVY_APP_ID: 'app', PRIVY_APP_SECRET: 'secret-value-1', PRIVY_AUTHORIZATION_KEY: 'auth-value-2', PRIVY_POLICY_ID: 'policy',
      PRIVY_OWNER_QUORUM_ID: 'quorum-q', PRIVY_SIGNER_QUORUM_ID: 'quorum-s', FEE_PAYER_SECRET: 'fee-value-3',
    };
    assert.equal(loadConfig({}).signer, null);
    assert.equal(loadConfig(full).signer?.privyPolicyId, 'policy');
    assert.throws(() => loadConfig({ ...full, FEE_PAYER_SECRET: '' }), (e: unknown) => e instanceof ConfigError && /FEE_PAYER_SECRET/.test(e.message) && !/fee-value/.test(e.message));
    assert.throws(() => loadConfig({ ...full, PRIVY_SIGNER_QUORUM_ID: 'quorum-q' }), ConfigError);
    const text = JSON.stringify(describeConfig(loadConfig(full)));
    assert.match(text, /"signer":"set"/);
    assert.doesNotMatch(text, /secret-value|auth-value|fee-value/);
  });
});
