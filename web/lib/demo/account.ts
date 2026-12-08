// The account page's public parts (/api/account) for a demo address, in the shapes of web/lib/account/phoenix.ts.
// These reads are public in live mode too (any address, no session), so they are served by address; they never write.
import { liquidationPrice, valuation, type Account, type Quotes, type Symbol } from "./exchange";
import { dec, micro, microPos, price as fmtPrice } from "./format";
import { historyRows, groups } from "./manual";
import type { DemoState } from "./store";

const DAY = 86_400_000;

export function netDeposits(a: Account): number {
  return a.flows.reduce((s, f) => s + (f.kind === "deposit" ? f.amountUsdc : -f.amountUsdc), 0);
}

export function accountPnl(a: Account, q: Quotes): { pnl: number; funding: number } {
  if (!a.flows.length) return { pnl: 0, funding: 0 };
  return { pnl: valuation(a, q).equity - netDeposits(a), funding: a.fundingUsdc };
}

/** Records the 00:00 UTC close for each day crossed (called from the tick loop and on reads). */
export function recordDaily(s: DemoState, q: Quotes, now: number) {
  const a = s.account;
  if (!a.flows.length) return;
  const today = Math.floor(now / DAY) * DAY;
  const last = s.pnlLog.at(-1);
  if (!last) {
    const first = Math.floor(a.flows[0]!.at / DAY) * DAY;
    s.pnlLog.push({ time: first, pnl: 0, funding: 0 });
    if (first === today) return;
  }
  const lastTime = s.pnlLog.at(-1)!.time;
  if (today > lastTime) {
    const { pnl, funding } = accountPnl(a, q);
    for (let t = lastTime + DAY; t <= today; t += DAY) s.pnlLog.push({ time: t, pnl, funding });
    if (s.pnlLog.length > 400) s.pnlLog.splice(0, s.pnlLog.length - 400);
  }
}

export function snapshotPart(s: DemoState, q: Quotes) {
  const a = s.account;
  const v = valuation(a, q);
  const g = groups(a);
  return {
    registered: a.registered,
    equity: v.equity,
    withdrawalMarginMicro: microPos(Math.min(a.collateral, v.available)),
    cash: a.collateral,
    risk: v.maintenance > 0 && v.riskEquity < v.maintenance * 1.5 ? "AtRisk" : "Healthy",
    positions: a.positions.map((p) => {
      const mark = q[p.symbol]?.mark ?? p.entry;
      const liq = liquidationPrice(a, p.symbol, q);
      const grp = g.find((x) => x.symbol === p.symbol);
      const long = p.size > 0;
      const tp = grp ? (long ? grp.above : grp.below) : null;
      const sl = grp ? (long ? grp.below : grp.above) : null;
      return {
        symbol: p.symbol, side: long ? "long" : "short", size: dec(Math.abs(p.size), 8), entryPrice: fmtPrice(p.entry), markPrice: fmtPrice(mark),
        unrealizedPnlMicro: micro(p.size * (mark - p.entry)), liquidationPrice: liq === null ? null : fmtPrice(liq),
        leverage: v.equity > 0 ? String((Math.abs(p.size) * mark) / v.equity) : null, tp: tp === null ? null : fmtPrice(tp), sl: sl === null ? null : fmtPrice(sl),
      };
    }),
    collateral: (Object.entries(a.spot) as [Symbol, number][]).map(([symbol, size]) => ({ symbol, size, mark: q[symbol]?.mark ?? 0 })),
    orders: a.orders.map((o) => ({ symbol: o.symbol, side: o.side, price: fmtPrice(o.price), size: dec(o.size - o.filled, 8), filled: "0", reduceOnly: o.reduceOnly })),
  };
}

export function flowsPart(s: DemoState) {
  const a = s.account;
  let deposited = 0;
  let withdrawn = 0;
  for (const f of a.flows) {
    if (f.kind === "deposit") deposited += f.amountUsdc;
    else withdrawn += f.amountUsdc;
  }
  return { deposited, withdrawn, oldest: a.flows[0]?.at ?? null };
}

export function historyPart(s: DemoState, q: Quotes, now: number, all: boolean) {
  if (!s.account.flows.length) return [];
  // A read never writes: the daily closes are completed on a copy (the tick loop records them for active sessions).
  const copy = { ...s, pnlLog: [...s.pnlLog] } as DemoState;
  recordDaily(copy, q, now);
  const from = all ? 0 : Math.floor(now / DAY) * DAY - 31 * DAY;
  const points = copy.pnlLog.filter((p) => p.time >= from);
  const latest = accountPnl(s.account, q);
  return [...points, { time: now, pnl: latest.pnl, funding: latest.funding }];
}

export function publicPage(s: DemoState, kind: "trades" | "orders" | "funding", cursor: string | null) {
  const rows = historyRows(s.account, kind === "trades" ? "fills" : kind, true);
  const start = cursor && /^o\d{1,6}$/.test(cursor) ? Number(cursor.slice(1)) : 0;
  return { items: rows.slice(start, start + 30), nextCursor: start + 30 < rows.length ? "o" + (start + 30) : null };
}
