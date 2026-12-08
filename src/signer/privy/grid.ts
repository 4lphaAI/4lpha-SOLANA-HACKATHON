// Grid orders live GRID_ORDER_TTL_SLOTS (about an hour, operator 2026-12-08).
import { GRID_ORDER_TTL_SLOTS as ORDER_TTL_SLOTS, MAX_MARK_AGE_MS, ORDERS_PER_TX, TOUCH_MARGIN_BPS, TOUCH_MARGIN_MIN_TICKS } from '../../strategies/grid/config.ts';
import type { Market } from '../../domain/markets.ts';
import type { PlaceOrder } from '../../strategies/grid/io.ts';
import { type GridPlacementView, type GridLimits, SignRefusedError } from './types.ts';

export const MAX_GRID_SNAPSHOT_AGE_MS = 15_000; // proposed in the signer spec
/** A mark timestamp may be this far ahead of the local clock (clock skew; Fable re-check problem A). */
export const MAX_MARK_FUTURE_SKEW_MS = 5_000;

export function checkGridPlacement(orders: readonly PlaceOrder[], limits: GridLimits, state: GridPlacementView,
  owner: string, delegate: string, market: Market, now: number): void {
  const invalid = (): never => { throw new SignRefusedError('grid_mismatch'); };
  const { asOfMs, markMicro, oracleMicro } = state;
  if (!Number.isFinite(asOfMs) || asOfMs > now + MAX_MARK_FUTURE_SKEW_MS || now - asOfMs > MAX_MARK_AGE_MS ||
      typeof markMicro !== 'bigint' || typeof oracleMicro !== 'bigint' || markMicro <= 0n || oracleMicro <= 0n ||
      markMicro * 100n < oracleMicro * 98n || markMicro * 100n > oracleMicro * 102n) invalid();
  if (state.owner !== owner || state.delegate !== delegate || state.market !== market || state.observedSlot <= 0n ||
      !Number.isFinite(state.readAtMs) || state.readAtMs > now || now - state.readAtMs > MAX_GRID_SNAPSHOT_AGE_MS ||
      !orders.length || orders.length > ORDERS_PER_TX || new Set(orders.map(o => o.slot)).size !== orders.length ||
      new Set(orders.map(o => o.clientOrderId)).size !== orders.length) invalid();
  if (state.positions.some(p => p.symbol !== market && p.lots !== 0n) || state.positions.filter(p => p.symbol === market).length > 1) invalid();
  const position = state.positions.find(p => p.symbol === market)?.lots ?? 0n;
  if (position && !state.stops.some(s => s.symbol === market && s.side === (position > 0n ? 'sell' : 'buy') &&
      s.triggerTicks === (position > 0n ? limits.stopLowerTicks : limits.stopUpperTicks))) invalid();
  let buy = 0n;
  let sell = 0n;
  const occupied = new Set<bigint>();
  const add = (side: string, lots: bigint) => {
    if (lots <= 0n || lots > limits.lotsPerLevel) invalid();
    if (side === 'buy') buy += lots;
    else if (side === 'sell') sell += lots;
    else invalid();
  };
  for (const o of state.orders) {
    if (o.lastValidSlot !== null && o.lastValidSlot < state.observedSlot) continue;
    if (o.symbol !== market || o.lastValidSlot === null || !limits.slots.some(s => s.priceTicks === o.priceTicks) ||
        occupied.has(o.priceTicks)) invalid();
    occupied.add(o.priceTicks);
    add(o.side, o.remainingLots);
  }
  const { bestBidTicks: bid, bestAskTicks: ask } = state;
  if (bid !== null && ask !== null && bid >= ask) invalid();
  for (const o of orders) {
    const line = limits.slots.find(s => s.k === o.slot);
    if (line?.priceTicks !== o.priceTicks || o.priceTicks <= 0n || o.priceTicks >= 1n << 63n || o.lots >= 1n << 63n || o.lastValidSlot >= 1n << 64n || occupied.has(o.priceTicks) ||
        o.lastValidSlot <= state.observedSlot || o.lastValidSlot > state.observedSlot + ORDER_TTL_SLOTS ||
        o.clientOrderId < 0n || o.clientOrderId >= 1n << 128n) invalid();
    const touch = o.side === 'buy' ? ask : bid;
    if (touch === null || touch <= 0n) return invalid();
    const distance = o.side === 'buy' ? touch - o.priceTicks : o.priceTicks - touch;
    if (distance < TOUCH_MARGIN_MIN_TICKS || distance * 10_000n < o.priceTicks * TOUCH_MARGIN_BPS) invalid();
    occupied.add(o.priceTicks);
    add(o.side, o.lots);
  }
  if (position + buy > limits.maxLongLots || -position + sell > limits.maxShortLots) throw new SignRefusedError('exposure_breach');
}
