// Client-side polling of the read-only market routes, shared by every subscriber
// so the ticker, header and order book make one request per interval between them.
import type { ApiEnvelope, Bar, CandlesResponse, FundingResponse, Market, OrderBook, Ticker, Timeframe, TradeMarket } from "./types";

type Listener<T> = (value: T) => void;

export const DEFAULT_CHART_TIMEFRAME = "5m" satisfies Timeframe;

function poller<T>(url: string, intervalMs: number, pick: (body: unknown) => T | null, unavailable?: T) {
  const listeners = new Set<Listener<T>>();
  let last: T | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tick = async () => {
    try {
      const res = await fetch(url, { cache: "no-store" });
      const value = (res.ok ? pick(await res.json()) : null) ?? unavailable ?? null;
      if (value !== null) {
        last = value;
        for (const l of listeners) l(value);
      }
    } catch {
      if (unavailable !== undefined) { last = unavailable; for (const listener of listeners) listener(unavailable); }
    }
    if (listeners.size) timer = setTimeout(tick, intervalMs);
  };
  return (listener: Listener<T>) => {
    listeners.add(listener);
    if (last !== null) listener(last);
    if (listeners.size === 1) void tick();
    return () => {
      listeners.delete(listener);
      if (!listeners.size && timer) {
        clearTimeout(timer);
        timer = undefined;
      }
    };
  };
}

// Live topics arrive over one shared Server-Sent Events connection per page
// (/api/market/stream), fed by the server's single Phoenix WebSocket.
type StreamValue =
  | { kind: "stats"; tickers: readonly Ticker[]; mode?: string }
  | { kind: "ticker"; ticker: Ticker; mode?: string }
  | { kind: "book"; book: OrderBook; mode?: string }
  | { kind: "candle"; bar: Bar; mode?: string };

const topicListeners = new Map<string, Set<Listener<StreamValue>>>();
const lastValue = new Map<string, StreamValue>();
let source: EventSource | null = null;
let sourceTopics = "";
let reconcileTimer: ReturnType<typeof setTimeout> | undefined;

function reconcile() {
  if (reconcileTimer) return;
  reconcileTimer = setTimeout(() => {
    reconcileTimer = undefined;
    const topics = [...topicListeners.keys()].sort();
    const key = topics.join(",");
    if (key === sourceTopics) return;
    source?.close();
    source = null;
    sourceTopics = key;
    if (!topics.length || typeof EventSource === "undefined") return;
    const es = new EventSource("/api/market/stream?topics=" + encodeURIComponent(key));
    for (const t of topics) {
      es.addEventListener(t, (e) => {
        let v: StreamValue;
        try {
          v = JSON.parse((e as MessageEvent<string>).data) as StreamValue;
        } catch {
          return;
        }
        lastValue.set(t, v);
        for (const l of topicListeners.get(t) ?? []) l(v);
      });
    }
    source = es;
  }, 30);
}

function subscribeTopic(topic: string, listener: Listener<StreamValue>) {
  let set = topicListeners.get(topic);
  if (!set) {
    set = new Set();
    topicListeners.set(topic, set);
    reconcile();
  }
  set.add(listener);
  const v = lastValue.get(topic);
  if (v) listener(v);
  return () => {
    const cur = topicListeners.get(topic);
    if (!cur) return;
    cur.delete(listener);
    if (!cur.size) {
      topicListeners.delete(topic);
      reconcile();
    }
  };
}

/** Live Phoenix market stats for the four markets (WebSocket through the server). */
export function subscribeTickers(listener: Listener<readonly Ticker[]>) {
  return subscribeTopic("stats", (v) => {
    if (v.kind === "stats") listener(v.tickers);
  });
}

/** Live Phoenix stats for any market the Trade screen offers. */
export function subscribeTicker(symbol: string, listener: Listener<Ticker>) {
  return subscribeTopic("ticker:" + symbol, (v) => {
    if (v.kind === "ticker") listener(v.ticker);
  });
}

/** The Trade picker list (top crypto markets by volume), refreshed every 10 seconds. */
export const subscribeTradeMarkets = poller<readonly TradeMarket[]>("/api/market/markets", 10000, (body) => {
  const data = (body as ApiEnvelope<{ markets: readonly TradeMarket[] }>).data;
  return data && Array.isArray(data.markets) ? data.markets : null;
}, []);

/** Live Phoenix L2 book for one market (top 20 levels per side). */
export function subscribeOrderBook(symbol: string, listener: Listener<OrderBook>) {
  return subscribeTopic("book:" + symbol, (v) => {
    if (v.kind === "book") listener(v.book);
  });
}

/** Live updates of the open mark-price candle; not available for the weekly timeframe. */
export function subscribeLiveCandle(symbol: string, timeframe: Timeframe, listener: Listener<Bar>) {
  if (timeframe === "1w") return () => {};
  return subscribeTopic("candle:" + symbol + ":" + timeframe, (v) => {
    if (v.kind === "candle") listener(v.bar);
  });
}

const fundings = new Map<Market, ReturnType<typeof poller<FundingResponse>>>();

/** Phoenix funding history and its 3, 7 and 30 day averages, refreshed every minute. */
export function subscribeFunding(symbol: Market, listener: Listener<FundingResponse>) {
  let sub = fundings.get(symbol);
  if (!sub) {
    sub = poller<FundingResponse>("/api/market/funding/" + symbol, 60000, (body) => (body as ApiEnvelope<FundingResponse>).data ?? null, { symbol, source: "phoenix", points: [], apr3d: null, apr7d: null, apr30d: null });
    fundings.set(symbol, sub);
  }
  return sub(listener);
}

const candleSubs = new Map<string, ReturnType<typeof poller<readonly Bar[]>>>();

/** Phoenix mark candles for one market and timeframe, refreshed every 30 seconds. */
export function subscribeCandles(symbol: Market, timeframe: Timeframe, listener: Listener<readonly Bar[]>) {
  const key = symbol + ":" + timeframe;
  let sub = candleSubs.get(key);
  if (!sub) {
    sub = poller<readonly Bar[]>("/api/market/candles/" + symbol + "?tf=" + timeframe, 60000, (body) => (body as ApiEnvelope<CandlesResponse>).data?.bars ?? null, []);
    candleSubs.set(key, sub);
  }
  // History comes from REST; the open candle is kept current from the live stream.
  let bars: readonly Bar[] = [];
  const unPoll = sub((b) => {
    bars = b;
    listener(bars);
  });
  const unLive = subscribeLiveCandle(symbol, timeframe, (bar) => {
    if (!bars.length) return;
    bars = mergeBar(bars, bar);
    listener(bars);
  });
  return () => {
    unPoll();
    unLive();
  };
}

/** Replaces the bar with the same time or appends a newer one; older bars are ignored. */
export function mergeBar(bars: readonly Bar[], bar: Bar): readonly Bar[] {
  const last = bars[bars.length - 1];
  if (!last || bar.time > last.time) return [...bars, bar];
  if (bar.time === last.time) return [...bars.slice(0, -1), bar];
  return bars;
}

/** The design screens' timeframe labels mapped to API timeframes. */
export function designTf(label: string): Timeframe {
  const map: Record<string, Timeframe> = { "5m": "5m", "15m": "15m", "1H": "1h", "4H": "4h", "1D": "1d", "1W": "1w" };
  return map[label] ?? "1d";
}

/** The last n bars in the {o,h,l,c} shape the design screens draw, or null when there are too few. */
export function designBars(bars: readonly Bar[] | undefined, n: number): { o: number; h: number; l: number; c: number }[] | null {
  if (!bars || bars.length < n) return null;
  return bars.slice(-n).map((b) => ({ o: b.open, h: b.high, l: b.low, c: b.close }));
}

/** Wilder's ADX(14) for each bar; NaN until enough bars exist. */
export function adx(bars: readonly Bar[], period = 14): number[] {
  const n = bars.length;
  const out: number[] = new Array<number>(n).fill(NaN);
  if (n < period * 2 + 1) return out;
  let trS = 0, pS = 0, mS = 0, adxV = NaN;
  const dx: number[] = [];
  for (let i = 1; i < n; i++) {
    const cur = bars[i] as Bar, prev = bars[i - 1] as Bar;
    const up = cur.high - prev.high, down = prev.low - cur.low;
    const plus = up > down && up > 0 ? up : 0;
    const minus = down > up && down > 0 ? down : 0;
    const tr = Math.max(cur.high - cur.low, Math.abs(cur.high - prev.close), Math.abs(cur.low - prev.close));
    if (i <= period) {
      trS += tr; pS += plus; mS += minus;
      if (i < period) continue;
    } else {
      trS = trS - trS / period + tr; pS = pS - pS / period + plus; mS = mS - mS / period + minus;
    }
    const pdi = trS > 0 ? (100 * pS) / trS : 0, mdi = trS > 0 ? (100 * mS) / trS : 0;
    const d = pdi + mdi > 0 ? (100 * Math.abs(pdi - mdi)) / (pdi + mdi) : 0;
    dx.push(d);
    if (dx.length === period) adxV = dx.reduce((a, b) => a + b, 0) / period;
    else if (dx.length > period) adxV = (adxV * (period - 1) + d) / period;
    if (dx.length >= period) out[i] = adxV;
  }
  return out;
}

// Display helpers used by the generated screens.
export function fmtPrice(v: number): string {
  if (!Number.isFinite(v)) return "-";
  if (v >= 1000) return v.toLocaleString("en-US", { maximumFractionDigits: 0 });
  if (v >= 1) return v.toFixed(2);
  return v.toPrecision(4);
}

export function fmtUsdCompact(v: number): string {
  if (!Number.isFinite(v)) return "-";
  if (v >= 1e9) return "$" + (v / 1e9).toFixed(2) + "B";
  if (v >= 1e6) return "$" + (v / 1e6).toFixed(2) + "M";
  if (v >= 1e3) return "$" + (v / 1e3).toFixed(1) + "K";
  return "$" + v.toFixed(0);
}

export function fmtPct(v: number, digits = 2): string {
  if (!Number.isFinite(v)) return "-";
  return (v >= 0 ? "+" : "") + v.toFixed(digits) + "%";
}

/** Time left until the next hourly funding settlement, as hh:mm:ss. */
export function untilNextHour(nowMs: number): string {
  const left = 3600000 - (nowMs % 3600000);
  const s = Math.floor(left / 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return pad(Math.floor(s / 3600)) + ":" + pad(Math.floor((s % 3600) / 60)) + ":" + pad(s % 60);
}

export function freshTicker(tickers: readonly Ticker[] | undefined, symbol: string) {
  const ticker = tickers?.find(item => item.symbol === symbol);
  return ticker && ticker.markPrice > 0 && Date.now() - ticker.timestampMs <= 30000 ? ticker : null;
}

export function currentFunding(funding?: FundingResponse) {
  const latest = funding?.points.at(-1);
  return latest && Date.now() / 1000 - latest.time < 2 * 3600 ? funding : null;
}
