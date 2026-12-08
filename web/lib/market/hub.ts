// Server-side hub for Phoenix live data: ONE WebSocket to Phoenix shared by every browser,
// with reference-counted topics, reconnect with backoff, and a REST fallback (cached) while
// the socket is down. Read-only: it only subscribes to public market channels.
import type { Bar, BookLevel, OrderBook, Ticker, Timeframe } from "./types";
import { MARKETS, isMarket, isSymbolLike, isTimeframe } from "./types";
import { phoenixOrderBook, phoenixTickers, phoenixTickersFor } from "./phoenix";

const WS_URL = "wss://perp-api.phoenix.trade/v1/ws";
const BOOK_DEPTH = 20;
const FALLBACK_POLL_MS = 5000;
const IDLE_CLOSE_MS = 60000;

/** stats (the four agent markets) | ticker:SOL | book:SOL | candle:SOL:1h */
export type Topic = string;
export type TopicValue =
  | { kind: "stats"; tickers: Ticker[] }
  | { kind: "ticker"; ticker: Ticker }
  | { kind: "book"; book: OrderBook }
  | { kind: "candle"; symbol: string; timeframe: Timeframe; bar: Bar };
type Listener = (topic: Topic, value: TopicValue) => void;

const STREAM_TFS = new Set<Timeframe>(["1m", "5m", "15m", "1h", "4h", "1d"]);

/** Parses and validates a topic name from a browser; returns null when it is not allowed.
 *  `known` is the set of Phoenix symbols the Trade screen may open, besides the agent markets. */
export function parseTopic(raw: string, known: ReadonlySet<string> = new Set()): Topic | null {
  if (raw === "stats") return raw;
  const [kind, sym, tf, extra] = raw.split(":");
  if (extra !== undefined || !sym || !isSymbolLike(sym) || !(isMarket(sym) || known.has(sym))) return null;
  if ((kind === "book" || kind === "ticker") && tf === undefined) return raw;
  if (kind === "candle" && tf && isTimeframe(tf) && STREAM_TFS.has(tf)) return raw;
  return null;
}

function wsSubscription(topic: Topic): Record<string, unknown> {
  // One stats subscription for every market covers both "stats" and every "ticker:X".
  if (topic === "stats" || topic.startsWith("ticker:")) return { channel: "marketStatsV2" };
  const [kind, sym, tf] = topic.split(":");
  if (kind === "book") return { channel: "l2Book", coin: sym };
  return { channel: "candles", symbol: sym, timeframe: tf };
}

function num(v: unknown): number {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : NaN;
}

function rec(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
}

function levels(v: unknown): BookLevel[] {
  if (!Array.isArray(v)) return [];
  const out: BookLevel[] = [];
  for (const row of v) {
    if (!Array.isArray(row)) continue;
    const price = num(row[0]), size = num(row[1]);
    if (Number.isFinite(price) && Number.isFinite(size)) out.push({ price, size });
    if (out.length >= BOOK_DEPTH) break;
  }
  return out;
}

/** Maps one marketStatsV2 entry to the app's Ticker shape (same units as the REST reader). */
export function tickerFromStats(raw: unknown): Ticker | null {
  const r = rec(raw);
  const symbol = String(r.symbol ?? "");
  if (!isSymbolLike(symbol)) return null;
  const mark = num(r.markPrice), prev = num(r.prevDayMarkPrice);
  if (!Number.isFinite(mark)) return null;
  return {
    symbol,
    markPrice: mark,
    indexPrice: num(r.oraclePrice),
    prevDayMarkPrice: prev,
    change24hPct: Number.isFinite(prev) && prev > 0 ? ((mark - prev) / prev) * 100 : 0,
    volume24hUsd: num(r.dayVolumeUsd),
    openInterestUsd: num(r.openInterest) * mark,
    fundingHourlyPct: num(r.currentFundingRate),
    timestampMs: num(r.timestamp) * 1000,
  };
}

/** Maps a streamed candle (time in seconds) to a mark-price Bar. */
export function barFromCandle(raw: unknown): Bar | null {
  const c = rec(raw);
  const t = num(c.time);
  const bar: Bar = {
    time: t > 1e12 ? Math.floor(t / 1000) : t,
    open: num(c.markOpen ?? c.open),
    high: num(c.markHigh ?? c.high),
    low: num(c.markLow ?? c.low),
    close: num(c.markClose ?? c.close),
    volume: Number.isFinite(num(c.volume)) ? num(c.volume) : 0,
  };
  return [bar.time, bar.open, bar.high, bar.low, bar.close].every(Number.isFinite) ? bar : null;
}

class PhoenixHub {
  private ws: WebSocket | null = null;
  private open = false;
  private retry = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private pollTimer: ReturnType<typeof setInterval> | undefined;
  private readonly refs = new Map<Topic, number>();
  private readonly listeners = new Set<Listener>();
  private readonly last = new Map<Topic, TopicValue>();
  private readonly tickers = new Map<string, Ticker>();
  private statsSubscribed = false;

  subscribe(topics: readonly Topic[], listener: Listener): () => void {
    this.listeners.add(listener);
    for (const t of topics) {
      const n = this.refs.get(t) ?? 0;
      this.refs.set(t, n + 1);
      if (n === 0 && this.open) this.wsSubscribe(t);
      const v = this.last.get(t);
      if (v) listener(t, v);
    }
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.ensure();
    return () => {
      this.listeners.delete(listener);
      for (const t of topics) {
        const n = (this.refs.get(t) ?? 1) - 1;
        if (n <= 0) {
          this.refs.delete(t);
          if (this.open) this.wsUnsubscribe(t);
        } else this.refs.set(t, n);
      }
      if (!this.refs.size) this.idleTimer = setTimeout(() => this.shutdown(), IDLE_CLOSE_MS);
    };
  }

  /** "ws" while the Phoenix socket is open, "rest" while the hub falls back to polling. */
  get mode(): "ws" | "rest" {
    return this.open ? "ws" : "rest";
  }

  private emit(topic: Topic, value: TopicValue) {
    this.last.set(topic, value);
    if (!this.refs.has(topic)) return;
    for (const l of this.listeners) l(topic, value);
  }

  private isStats(t: Topic) {
    return t === "stats" || t.startsWith("ticker:");
  }

  private wsSubscribe(t: Topic) {
    if (this.isStats(t)) {
      if (this.statsSubscribed) return;
      this.statsSubscribed = true;
    }
    this.send({ type: "subscribe", subscription: wsSubscription(t) });
  }

  private wsUnsubscribe(t: Topic) {
    if (this.isStats(t)) {
      if ([...this.refs.keys()].some((k) => this.isStats(k))) return;
      this.statsSubscribed = false;
    }
    this.send({ type: "unsubscribe", subscription: wsSubscription(t) });
  }

  private send(msg: unknown) {
    try {
      this.ws?.send(JSON.stringify(msg));
    } catch {
      // The close handler reconnects.
    }
  }

  private ensure() {
    if (this.ws || this.reconnectTimer || typeof WebSocket === "undefined") {
      this.startFallback();
      return;
    }
    const ws = new WebSocket(WS_URL);
    this.ws = ws;
    ws.onopen = () => {
      this.open = true;
      this.retry = 0;
      this.stopFallback();
      this.statsSubscribed = false;
      for (const t of this.refs.keys()) this.wsSubscribe(t);
    };
    ws.onmessage = (e) => this.onMessage(typeof e.data === "string" ? e.data : "");
    ws.onerror = () => {
      // onclose follows.
    };
    ws.onclose = () => {
      this.ws = null;
      this.open = false;
      if (!this.refs.size) return;
      this.startFallback();
      const delay = Math.min(30000, 1000 * 2 ** this.retry) + Math.floor(Math.random() * 500);
      this.retry += 1;
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = undefined;
        this.ensure();
      }, delay);
    };
    this.startFallback();
  }

  private onMessage(text: string) {
    let m: Record<string, unknown>;
    try {
      m = rec(JSON.parse(text));
    } catch {
      return;
    }
    if (m.channel === "marketStatsV2" && Array.isArray(m.stats)) {
      for (const s of m.stats) {
        const t = tickerFromStats(s);
        if (!t) continue;
        this.tickers.set(t.symbol, t);
        if (this.refs.has("ticker:" + t.symbol)) this.emit("ticker:" + t.symbol, { kind: "ticker", ticker: t });
      }
      if (this.refs.has("stats")) this.emit("stats", { kind: "stats", tickers: MARKETS.map((k) => this.tickers.get(k)).filter((t): t is Ticker => !!t) });
    } else if (m.channel === "l2Book" && typeof m.coin === "string" && isSymbolLike(m.coin)) {
      const bids = levels(m.bids), asks = levels(m.asks);
      const mid = bids[0] && asks[0] ? (bids[0].price + asks[0].price) / 2 : null;
      this.emit("book:" + m.coin, { kind: "book", book: { symbol: m.coin, bids, asks, mid } });
    } else if (m.channel === "candle" && typeof m.symbol === "string" && isSymbolLike(m.symbol) && typeof m.timeframe === "string" && isTimeframe(m.timeframe)) {
      const bar = barFromCandle(m.candle);
      if (bar) this.emit("candle:" + m.symbol + ":" + m.timeframe, { kind: "candle", symbol: m.symbol, timeframe: m.timeframe, bar });
    }
  }

  // While the socket is down, keep stats and books flowing from the cached REST readers.
  private startFallback() {
    if (this.pollTimer || this.open) return;
    const poll = async () => {
      if (this.open) return this.stopFallback();
      for (const t of this.refs.keys()) {
        try {
          if (t === "stats") this.emit(t, { kind: "stats", tickers: await phoenixTickers() });
          else if (t.startsWith("ticker:")) {
            const [ticker] = await phoenixTickersFor([t.slice(7)]);
            if (ticker) this.emit(t, { kind: "ticker", ticker });
          } else if (t.startsWith("book:")) {
            const book = await phoenixOrderBook(t.slice(5), BOOK_DEPTH);
            this.emit(t, { kind: "book", book });
          }
        } catch {
          // Try again next round.
        }
      }
    };
    void poll();
    this.pollTimer = setInterval(() => void poll(), FALLBACK_POLL_MS);
  }

  private stopFallback() {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = undefined;
  }

  private shutdown() {
    if (this.refs.size) return;
    this.stopFallback();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    const ws = this.ws;
    this.ws = null;
    this.open = false;
    ws?.close();
  }
}

// One hub per server process (kept across dev hot reloads; bump the key when the class changes).
const g = globalThis as unknown as { __phoenixHubV2?: PhoenixHub };
export function phoenixHub(): PhoenixHub {
  g.__phoenixHubV2 ??= new PhoenixHub();
  return g.__phoenixHubV2;
}
