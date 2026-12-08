import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '../src/config/env.ts';
import { backtestFor } from '../src/strategies/backtest.ts';
import { strategyCatalog } from '../src/strategies/catalog.ts';
import { describeRegimeRules } from '../src/strategies/regime/describe.ts';
import { REGIME_RULES } from '../src/strategies/regime/config.ts';

test('Regime Switch catalog is gated and retains its historical risk disclosure without a return figure', () => {
  for (const [env, enabled] of [
    [{}, false], [{ STRATEGY_REGIME_ENABLED: '1' }, true],
    [{ STRATEGY_REGIME_ENABLED: '1', KILL_SWITCH: '1' }, false],
  ] as const) {
    const regime = strategyCatalog(loadConfig(env).flags).find(item => item.id === 'regime')!;
    assert.equal(regime.enabled, enabled);
    // Smart Switch (docs/specs/regime-switch-worker.md): the classifier's rules first, then the leg and swap lines.
    assert.deepEqual(regime.rules.slice(0, describeRegimeRules().length), describeRegimeRules());
    assert.equal(regime.name, 'Smart Switch');
    assert.ok(regime.permissions.some(p => p.kind === 'deny' && /Swap your collateral/.test(p.text)));
    assert.ok(!regime.permissions.some(p => p.kind === 'allow' && /swap/i.test(p.text)));
    assert.match(regime.rules.join(' '), /holds USDC and earns nothing/);
    assert.match(regime.rules.join(' '), /funding entry rules/);
    assert.ok(regime.rules.some(s => s.includes(`at least ${REGIME_RULES.funding.minHoldHours / 24} days before moving to Grid`)));
    assert.ok(regime.risks.includes('In the 2023 to 2026 backtest it stayed below Neutral Carry alone.'));
    for (const sentence of [...regime.rules, ...regime.risks]) assert.doesNotMatch(sentence, /\d\s*(%|percent)/i);
  }
  const response = backtestFor('regime');
  assert.deepEqual(response.data, { strategyId: 'regime', source: 'backtest', presets: [] });
  assert.ok(response.meta?.missing);
});
