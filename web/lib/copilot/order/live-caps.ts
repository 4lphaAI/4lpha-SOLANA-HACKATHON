// Ruling 12 caps for live chat orders, as amended on 2026-12-07 (docs/specs/full-access-all-markets.md).
// Browser-safe (no env, no fetch): the card and the popup show them.
/**
 * Caps from ruling 12. Markets: every active Phoenix market; leverage: up to that market's own maximum
 * (both checked against the live market list, not listed here). The plane enforces them; the web app
 * checks them first so the card can say why.
 */
export const LIVE_CAPS = {
  maxMarginUsdc: 100,
  ordersPerDay: 20,
  dailyLossPct: 10,
  /** Applied when the user gave no stop loss; shown on the card. */
  defaultStopPct: "10",
} as const;

export function liveCapsSentence(): string {
  return `Caps: every active Phoenix market, up to ${LIVE_CAPS.maxMarginUsdc} USDC margin per order at up to that market's own maximum leverage, ${LIVE_CAPS.ordersPerDay} orders a day, a stop loss on every order (${LIVE_CAPS.defaultStopPct} % if you give none), and live mode turns off after a ${LIVE_CAPS.dailyLossPct} % loss in a day.`;
}
