import { REGIME_RULES } from './config.ts';

export function describeRegimeRules(): string[] {
  const { period, rangeBelow, trendAbove, confirmBars } = REGIME_RULES;
  return [
    `Uses ADX(${period}) on closed four-hour candles. A reading below ${rangeBelow} signals range and a reading above ${trendAbove} signals trend.`,
    `Requires ${confirmBars} consecutive confirming candles before changing regime.`,
    'Uses Grid in a confirmed range. In a confirmed trend, a new Neutral Carry position must meet its funding entry rules.',
    'In a trend without qualifying funding, the agent holds USDC and earns nothing while it waits to enter Neutral Carry.',
    `Holds Neutral Carry for at least ${REGIME_RULES.funding.minHoldHours / 24} days before moving to Grid.`,
    'Confirms the account is flat before starting the next engine.',
  ];
}
