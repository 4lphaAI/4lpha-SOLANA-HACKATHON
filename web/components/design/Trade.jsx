"use client";
// Generated from the Claude Design export "Trade.dc.html" (2026-12-05) by dc2jsx.
// Hand-edited after generation: chart, header stats, order book and mark price read live
// Phoenix data (and CoinGecko spot) through /api/market. Account, orders and copilot are still placeholders.
/* eslint-disable */
import React from "react";
import SigmaInline from "../copilot/SigmaInline";
import { DCLogic, css } from "./runtime";
import { WallpaperButton } from "../wallpaper/Wallpaper";
import { XNavLink } from "../XNavLink";
import WalletButton from "../wallet/WalletButton";
import TickerScreen from "./Ticker";
import { historyTabs } from "../manual/History";
import { ManualProvider, ManualTicket, PhoenixAccountCard, ManualActivity, ManualStatus } from "../manual/ManualTrading";
import WalletPerpChart from "./GridChart";
import MarketPicker, { hrefFor } from "../market/MarketPicker";
import { DEFAULT_CHART_TIMEFRAME, subscribeTicker, subscribeTradeMarkets, subscribeOrderBook, fmtPrice, fmtUsdCompact, fmtPct, untilNextHour } from "../../lib/market/live";
import { requestAnalysis, timeLeft } from "../../lib/copilot/analyzeClient";

/**
 * The card for one Analyze result: the model's side and read, code-built levels (entry, stop, target), and the
 * local time it expires. Wait has no levels.
 */
/**
 * Chat messages that ask for a read (long or short, analyze, where to enter): the Analyze card answers them
 * (operator, 2026-12-07). "Set up a position" is not one of them: it goes to Sigma's order flow, which asks
 * for amount, market, leverage and stop loss and drafts the order.
 */
const ANALYZE_INTENT = /\b(long or short|short or long|buy or sell|analy[sz]e|where (to|should i) enter|entry point|should i (buy|sell|long|short|go long|go short))\b/i;

/** The chat's answer to an entry question: the setup in one line, the model's read, and the agent that fits (code). */
const AGENT_MARKETS = ['SOL', 'BTC', 'ETH', 'HYPE'];
/** Each agent's page, opened on this market. */
const AGENT_HREF = {
  'futures-dca': (m) => '/strategies/futures-dca?market=' + m,
  grid: (m) => '/deploy/grid?market=' + m,
  'neutral-carry': (m) => '/strategies/neutral-carry?market=' + m,
  regime: (m) => '/strategies/regime-switch?market=' + m,
};

/**
 * The chat's answer to an entry question: the setup in one line, the model's read, and the agent that fits (code),
 * with a small button to that agent's page. Agents run on SOL, BTC, ETH and HYPE only; elsewhere, a plain order.
 */
function chatReply(idea) {
  const lv = idea.levels;
  const head = '**' + idea.side.toUpperCase() + ' ' + idea.symbol + ', medium term.** ' + (lv ? 'Entry ' + lv.entry + ', take profit ' + lv.target + ', stop ' + lv.stop + ' (R:R ' + lv.rr + '); the card above has it for 30 minutes.' : '');
  const a = idea.agent;
  if (!a || !AGENT_MARKETS.includes(idea.symbol)) {
    const note = '4lpha agents run on SOL, BTC, ETH and HYPE; on ' + idea.symbol + ' the way in is this setup as a plain order.';
    return { text: [head, idea.read, note].filter(Boolean).join('\n\n') };
  }
  const agent = '**Agent that fits now: ' + a.name + '.** ' + a.why + (a.alsoCarry ? ' Funding also meets the carry rule, so Arbitrage is an option.' : '');
  const actions = [{ id: 'agent_' + a.id, label: 'Open ' + a.name, primary: true, href: AGENT_HREF[a.id](idea.symbol) }];
  if (a.alsoCarry) actions.push({ id: 'agent_neutral-carry', label: 'Open Arbitrage', href: AGENT_HREF['neutral-carry'](idea.symbol) });
  return { text: [head, idea.read, agent].join('\n\n'), actions };
}

function setupFrom(idea, expiresAtLocal) {
  const lv = idea.levels;
  return { symbol: idea.symbol, side: idea.side, entry: lv ? lv.entry : null, sl: lv ? lv.stop : null, tp: lv ? lv.target : null,
    rr: lv ? lv.rr : null, read: idea.read, manual: !!idea.manual && !!lv, expiresAtLocal };
}

function TradeDivider({ vertical = false }) {
  const origin = React.useRef(null);
  const coordinate = vertical ? 'clientX' : 'clientY';
  const dimension = vertical ? 'width' : 'height';
  const rootOf = (event) => event.currentTarget.closest('.sol-trade-root');
  const size = (root) => root.querySelector(vertical ? '.ticket-panel' : '.sol-trade-activity').getBoundingClientRect()[dimension];
  const resize = (root, value) => root.style.setProperty(vertical ? '--trade-ticket' : '--trade-activity', Math.round(value) + 'px');
  return <button type="button" role="separator"
    className={'trade-divider ' + (vertical ? 'trade-divider-v' : 'trade-divider-h')}
    aria-orientation={vertical ? 'vertical' : 'horizontal'}
    aria-label={vertical ? 'Resize Manual and AI Copilot panel' : 'Resize chart and positions panels'}
    onPointerDown={(event) => {
      if (event.button !== 0) return;
      origin.current = size(rootOf(event)) + event[coordinate];
      event.currentTarget.setPointerCapture(event.pointerId);
    }}
    onPointerMove={(event) => {
      if (origin.current !== null && event.currentTarget.hasPointerCapture(event.pointerId))
        resize(rootOf(event), origin.current - event[coordinate]);
    }}
    onLostPointerCapture={() => { origin.current = null; }}
    onKeyDown={(event) => {
      const keys = vertical ? ['ArrowLeft', 'ArrowRight'] : ['ArrowUp', 'ArrowDown'];
      if (!keys.includes(event.key)) return;
      event.preventDefault();
      const root = rootOf(event);
      resize(root, size(root) + (event.key === keys[0] ? 24 : -24));
    }} />;
}

export default class TradeScreen extends DCLogic {
  constructor(props) {
    super(props);
    this.ticketRef = React.createRef();
    this.mk = props.market || 'SOL';
    this.state = { tf: DEFAULT_CHART_TIMEFRAME, tab: props.initialTab || 'copilot', analysis: 'idle', btab: 'positions' };
  }
  /** Every second: the clock, and an Analyze card that reached its expiry leaves the panel and the chart. */
  /** Applies an order from the chat to the ticket once the ticket shows its market (it remounts on a market change). */
  componentDidUpdate() {
    const p = this.pendingOrder;
    if (p && p.symbol === this.mk && this.ticketRef.current) {
      this.pendingOrder = null;
      this.ticketRef.current.applyOrder(p.order, { autoSign: p.autoSign, review: true });
    }
  }
  /** A valid chat order: open its market, fill the Manual ticket and open its review over the chat (the chat tab stays).
   * The owner reviews and signs in the wallet; a signing error shows the Manual tab, where it is written. */
  reviewOrder = (o, opts) => {
    const order = { side: o.side, type: o.orderType, margin: o.marginUsdc, leverage: Number(o.leverage), limitPrice: o.orderType === 'limit' ? o.entryPrice : null,
      stopLoss: o.stopPrice, takeProfit: o.takeProfitPrice };
    // Full access asks the ticket to sign on its own (Solflare still asks the owner); Manual only fills it.
    this.pendingOrder = { symbol: o.symbol, order, autoSign: !!opts?.autoSign };
    if (o.symbol !== this.mk) this.pickMarket(o.symbol);
    this.setState({ suggestedSide: o.side });
  };
  tick() {
    const now = Date.now();
    const s = this.state;
    if (s.analysis === 'done' && s.setup && now >= s.setup.expiresAtLocal) this.setState({ now, analysis: 'idle', setup: null, suggestedSide: null });
    else this.setState({ now });
  }
  componentDidMount() {
    if (!window.history.state?.tradeSymbol) {
      window.history.replaceState({ ...window.history.state, tradeSymbol: this.mk }, '');
    }
    this.subscribeMarket();
    this.restoreMarket();
    window.addEventListener('popstate', this.restoreMarket);
    this.unMarkets = subscribeTradeMarkets((markets) => this.setState({ markets }));
    this.clock = setInterval(() => this.tick(), 1000);
  }
  componentWillUnmount() {
    clearTimeout(this.t);
    clearInterval(this.clock);
    this.analyzeAbort?.abort();
    window.removeEventListener('popstate', this.restoreMarket);
    this.unTickers();
    this.unBook();
    this.unMarkets();
  }
  subscribeMarket() {
    this.unTickers = subscribeTicker(this.mk, (ticker) => this.setState({ ticker }));
    this.unBook = subscribeOrderBook(this.mk, (book) => this.setState({ book }));
  }
  changeMarket(symbol) {
    if (symbol === this.mk) return;
    this.unTickers?.();
    this.unBook?.();
    clearTimeout(this.t);
    this.analyzeAbort?.abort();
    this.mk = symbol;
    this.setState({ ticker: null, book: null, suggestedSide: null, analysis: 'idle', setup: null, analysisError: null });
    document.title = '4lpha | AI Trading Agent | Trade ' + symbol;
    this.subscribeMarket();
  }
  restoreMarket = () => {
    const symbol = window.history.state?.tradeSymbol || this.props.market || 'SOL';
    const path = window.location.pathname.replace(/\/manual\/?$|\/$/g, '');
    if (path === hrefFor(symbol)) {
      this.changeMarket(symbol);
      this.setState({ tab: window.history.state?.tradeTab || (/\/manual\/?$/.test(window.location.pathname) ? 'manual' : 'copilot') });
    }
  };
  pickMarket = (symbol) => {
    if (symbol === this.mk) return;
    const suffix = this.props.initialTab === 'manual' && this.state.tab === 'manual' ? '/manual' : '';
    window.history.pushState({ tradeSymbol: symbol, tradeTab: this.state.tab }, '', hrefFor(symbol) + suffix);
    this.changeMarket(symbol);
  };
  candles() {
    if (this._c) return this._c;
    let s = 7;
    const rnd = () => { s = (s * 16807) % 2147483647; return s / 2147483647; };
    const N = 96;
    let p = 79.3;
    const raw = [];
    for (let i = 0; i < N; i++) {
      const drift = i > 30 && i < 45 ? -0.012 : (i > 70 ? 0.0015 : -0.0012);
      const o = p;
      const c = o * (1 + drift + (rnd() - 0.5) * 0.016);
      const h = Math.max(o, c) * (1 + rnd() * 0.006);
      const l = Math.min(o, c) * (1 - rnd() * 0.006);
      raw.push({ o, h, l, c, v: 0.3 + rnd() + (i > 30 && i < 45 ? 1.2 : 0) });
      p = c;
    }
    const k = 71.06 / raw[N - 1].c;
    this._c = raw.map((r) => ({ o: r.o * k, h: r.h * k, l: r.l * k, c: r.c * k, v: r.v }));
    return this._c;
  }
  renderVals() {
    const st = this.state;
    const MK = this.mk;
    const markets = st.markets || [];
    const meta = markets.find((x) => x.symbol === MK);
    const MAXLEV = meta && meta.maxLeverage > 0 ? meta.maxLeverage : ({ SOL: 25, BTC: 40, ETH: 25, HYPE: 10 }[MK] || 10);
    const LOT = meta ? Math.max(0, meta.lotDecimals) : (MK === 'BTC' ? 4 : 2);
    const agentRunning = !!this.props.agentRunning;
    const cs = this.candles();
    let hi = -Infinity, lo = Infinity, vmax = 0;
    cs.forEach((c) => { hi = Math.max(hi, c.h); lo = Math.min(lo, c.l); vmax = Math.max(vmax, c.v); });
    const pad = (hi - lo) * 0.06; hi += pad; lo -= pad;
    const r = hi - lo;
    const pct = (v) => ((hi - v) / r * 100).toFixed(2) + '%';
    const candles = cs.map((c) => {
      const up = c.c >= c.o;
      const col = up ? 'var(--profit)' : 'var(--loss)';
      return {
        wick: 'position: absolute; left: 50%; width: 1px; margin-left: -0.5px; background: ' + col + '; top: ' + pct(c.h) + '; height: ' + ((c.h - c.l) / r * 100).toFixed(2) + '%',
        body: 'position: absolute; left: 12%; right: 12%; border-radius: 1px; background: ' + col + '; top: ' + pct(Math.max(c.o, c.c)) + '; height: max(1px, ' + (Math.abs(c.o - c.c) / r * 100).toFixed(2) + '%)',
        vol: 'flex: 1; min-width: 0; border-radius: 1px 1px 0 0; background: ' + (up ? 'rgb(47 212 140 / 0.35)' : 'rgb(229 72 77 / 0.35)') + '; height: ' + Math.round(c.v / vmax * 100) + '%'
      };
    });
    const grid = [];
    for (let i = 0; i <= 5; i++) {
      const v = hi - r * i / 5;
      const top = 8 + 360 * i / 5;
      grid.push({ line: 'position: absolute; left: 10px; right: 66px; height: 1px; background: rgb(255 255 255 / 0.05); top: ' + top + 'px', label: 'position: absolute; right: 10px; font: 400 10px/1 var(--font-mono); color: var(--ink-3); top: ' + (top - 5) + 'px', text: v.toFixed(2) });
    }
    const last = cs[cs.length - 1];
    const lastTop = 8 + (hi - last.c) / r * 360;
    const up = last.c >= last.o;
    const tfs = ['1m', '5m', '15m', '1h', '4h', '1D'].map((t) => ({ label: t, pick: () => this.setState({ tf: t }), style: 'height: 26px; padding: 0 8px; border: none; border-radius: 4px; cursor: pointer; font: 500 12px/1 var(--font-mono); background: ' + (st.tf === t ? 'var(--raised-3)' : 'transparent') + '; color: ' + (st.tf === t ? 'var(--ink-1)' : 'var(--ink-3)') }));
    let s2 = 3;
    const rnd2 = () => { s2 = (s2 * 16807) % 2147483647; return s2 / 2147483647; };
    const mk = (n, start, step) => { const rows = []; let tot = 0; for (let i = 0; i < n; i++) { const sz = 2 + rnd2() * 40; tot += sz; rows.push({ price: (start + step * i).toFixed(2), size: sz.toFixed(1), tot }); } return rows; };
    const cum = (rows) => { let tot = 0; return rows.map((r) => { tot += r.size; return { price: fmtPrice(r.price), size: r.size.toFixed(SZ), tot }; }); };
    const SZ = Math.min(4, LOT);
    const bk = st.book;
    const askRaw = bk && bk.asks.length ? cum(bk.asks.slice(0, 20)).reverse() : mk(11, 71.07, 0.01).reverse().map((r) => ({ ...r, price: '-', size: '-' }));
    const bidRaw = bk && bk.bids.length ? cum(bk.bids.slice(0, 20)) : mk(11, 71.05, -0.01).map((r) => ({ ...r, price: '-', size: '-' }));
    const bestAsk = bk && bk.asks[0] ? bk.asks[0].price : NaN, bestBid = bk && bk.bids[0] ? bk.bids[0].price : NaN;
    const spread = bestAsk - bestBid, midP = (bestAsk + bestBid) / 2;
    const maxTot = Math.max(askRaw[0].tot, bidRaw[bidRaw.length - 1].tot);
    const book = (rows, col) => rows.map((x) => ({ price: x.price, size: x.size, total: x.tot.toFixed(SZ), bar: 'position: absolute; top: 1px; bottom: 1px; right: 0; background: ' + col + '; width: ' + Math.round(x.tot / maxTot * 100) + '%' }));
    const tk = st.ticker;
    const btabs = [['positions', 'Positions'], ['orders', 'Open Orders'], ...historyTabs].map(([id, label]) => ({ label, cls: 'sol-tab' + (st.btab === id ? ' sol-tab--on' : ''), pick: () => this.setState({ btab: id }) }));
    return {
      agentRunning, agentResting: !agentRunning,
      stats: [
        { label: 'Mark price', value: tk ? fmtPrice(tk.markPrice) : '-', color: 'var(--ink-1)' },
        { label: 'Index price', value: tk ? fmtPrice(tk.indexPrice) : '-', color: 'var(--ink-1)' },
        { label: '24h change', value: tk ? fmtPct(tk.change24hPct) : '-', color: tk && tk.change24hPct < 0 ? 'var(--loss)' : 'var(--profit)' },
        { label: '24h volume', value: tk ? fmtUsdCompact(tk.volume24hUsd) : '-', color: 'var(--ink-1)' },
        { label: 'Open interest', value: tk ? fmtUsdCompact(tk.openInterestUsd) : '-', color: 'var(--ink-1)' },
        { label: 'Market cap', value: meta && meta.marketCapUsd ? fmtUsdCompact(meta.marketCapUsd) : '-', color: 'var(--ink-1)' },
        { label: '1h funding / next in', value: (tk ? fmtPct(tk.fundingHourlyPct, 4) : '-') + ' / ' + untilNextHour(st.now || Date.now()), color: tk && tk.fundingHourlyPct < 0 ? 'var(--loss)' : 'var(--profit)' }
      ],
      tfs, tfLabel: st.tf, candles, grid,
      chartTf: st.tf === '1D' ? '1d' : st.tf,
      bookMid: Number.isFinite(midP) ? fmtPrice(tk ? tk.markPrice : midP) : '-',
      bookSpread: Number.isFinite(spread) ? 'SPREAD ' + spread.toFixed(2) + ' · ' + (spread / midP * 100).toFixed(3) + '%' : 'SPREAD -',
      ohlc: { o: last.o.toFixed(2), h: last.h.toFixed(2), l: last.l.toFixed(2), c: last.c.toFixed(2) },
      lastColor: up ? 'var(--profit)' : 'var(--loss)',
      lastLine: 'position: absolute; left: 10px; right: 66px; height: 0; border-top: 1px dashed ' + (up ? 'var(--profit)' : 'var(--loss)') + '; top: ' + lastTop.toFixed(1) + 'px',
      lastTag: 'position: absolute; right: 4px; padding: 3px 5px; border-radius: 3px; font: 500 10px/1 var(--font-mono); color: var(--ink-inverse); background: ' + (up ? 'var(--profit)' : 'var(--loss)') + '; top: ' + (lastTop - 8).toFixed(1) + 'px',
      asks: book(askRaw, 'rgb(229 72 77 / 0.10)'), bids: book(bidRaw, 'rgb(47 212 140 / 0.10)'),
      onCopilot: st.tab === 'copilot', onManual: st.tab === 'manual',
      tabCopilotCls: 'sol-tab' + (st.tab === 'copilot' ? ' sol-tab--on' : ''), tabManualCls: 'sol-tab' + (st.tab === 'manual' ? ' sol-tab--on' : ''),
      toCopilot: () => this.setState({ tab: 'copilot' }), toManual: () => this.setState({ tab: 'manual' }),
      setup: st.setup, aIdle: st.analysis === 'idle', aBusy: st.analysis === 'busy', aDone: st.analysis === 'done' && !!st.setup,
      // The chart draws the zones only for a long or short idea.
      chartSetup: st.analysis === 'done' && st.setup && st.setup.side !== 'wait' ? st.setup : undefined,
      setupLeft: st.setup ? timeLeft(st.setup.expiresAtLocal, st.now || Date.now()) : '',
      analyzeLabel: st.analysis === 'busy' ? 'Reading ' + MK : 'Analyze ' + MK,
      ticketMark: tk?.symbol === MK && tk.markPrice > 0 && Date.now() - tk.timestampMs <= 30000 ? tk.markPrice : null,
      ticketMarket: meta, mk: MK, mkPerp: MK + '-PERP', markets, maxLevLabel: 'Phoenix · up to ' + MAXLEV + 'x', sizeHead: 'SIZE ' + MK,
      mkOpts: ['SOL', 'BTC', 'ETH', 'HYPE'].map((k) => ({ id: k })),
      // Analyze: the server reads the market, the model picks long, short or wait, code builds the levels.
      analyze: async () => {
        if (st.analysis === 'busy') return;
        this.analyzeAbort?.abort();
        const abort = new AbortController();
        this.analyzeAbort = abort;
        const symbol = MK;
        this.setState({ analysis: 'busy', setup: null, suggestedSide: null, analysisError: null });
        const res = await requestAnalysis({ kind: 'trade', symbol }, abort.signal);
        if (abort.signal.aborted || this.mk !== symbol) return;
        if (!res.ok) { this.setState({ analysis: 'error', analysisError: res.message }); return; }
        this.setState({ analysis: 'done', setup: setupFrom(res.data, res.expiresAtLocal) });
      },
      dismiss: () => this.setState({ analysis: 'idle', setup: null, suggestedSide: null }),
      useSetup: () => {
        if (!st.setup || !st.setup.manual) return;
        this.ticketRef.current?.applySetup(st.setup);
        this.setState({ tab: 'manual', suggestedSide: st.setup.side });
      },
      btabs
    };
  }

  render() {
    const v = (this.renderVals ? this.renderVals() : null) || {};
    return (
<ManualProvider>
<style dangerouslySetInnerHTML={{ __html: "\nbody{margin:0;background:#15191d}\na:not(.fl-btn){color:#86dc57}a:not(.fl-btn):hover{color:#9ce676}\n.fl-btn{transition:background-color 140ms,box-shadow 160ms,transform 160ms,filter 140ms,color 140ms}\na.fl-btn--primary,a.fl-btn--primary:hover,a.fl-btn--primary:visited{color:var(--action-primary-fg)}\n.fl-btn--primary:hover:not(:disabled){background:#9ce676;box-shadow:0 0 0 3px rgb(134 220 87 / 0.18),0 8px 22px -8px rgb(134 220 87 / 0.65);transform:translateY(-1px)}\n.fl-btn--lg.fl-btn--block:not(.fl-btn--primary):not(.fl-btn--secondary):hover:not(:disabled){filter:brightness(1.1);box-shadow:0 8px 22px -10px rgb(0 0 0 / 0.7);transform:translateY(-1px)}\n.fl-btn:active:not(:disabled){transform:none;box-shadow:none;filter:none}\n.fl-btn--secondary:hover:not(:disabled){border-color:var(--ink-3)}\n" }} />
{" "}
{" "}
<div className="sol-trade-root" style={{ display: "flex", flexDirection: "column", background: "var(--void)", color: "var(--ink-1)", fontFamily: "var(--font-sans)" }}>
{" "}
<header className="fl-header">
{" "}
<a href="/" aria-label="4lpha home" style={{ display: "flex", alignItems: "center", textDecoration: "none" }}>
<img src="/assets/design/logo-wordmark.png" alt="4lpha" style={{ height: "24px", width: "auto", display: "block" }} />
</a>
{" "}
<nav className="sol-hide-sm" style={{ display: "flex", alignItems: "center", gap: "2px" }}>
{" "}
<a href="/chat" className="fl-navlink" style={{ display: "flex", alignItems: "center", height: "28px", padding: "0 10px", borderRadius: "6px", font: "500 13px/1 var(--font-sans)", color: "var(--text-muted)", textDecoration: "none" }}>
{"Chat"}
</a>
{" "}
<a href="/" className="fl-navlink" style={{ display: "flex", alignItems: "center", height: "28px", padding: "0 10px", borderRadius: "6px", font: "500 13px/1 var(--font-sans)", color: "var(--text-muted)", textDecoration: "none" }}>
{"Marketplace"}
</a>
{" "}
<a href="/trade/sol" className="fl-navlink fl-navlink--active" style={{ display: "flex", alignItems: "center", height: "28px", padding: "0 10px", borderRadius: "6px", font: "500 13px/1 var(--font-sans)", color: "var(--brand)", textDecoration: "none" }}>
{"Trade"}
</a>
{" "}
<a href="/agent" className="fl-navlink" style={{ display: "flex", alignItems: "center", height: "28px", padding: "0 10px", borderRadius: "6px", font: "500 13px/1 var(--font-sans)", color: "var(--text-muted)", textDecoration: "none" }}>
{"Account"}
</a>
{" "}
<XNavLink />
<a href="https://docs.4lpha.tech/sol" target="_blank" rel="noopener noreferrer" className="fl-navlink" style={{ display: "flex", alignItems: "center", gap: "6px", height: "28px", padding: "0 10px", borderRadius: "6px", font: "500 13px/1 var(--font-sans)", color: "var(--text-muted)", textDecoration: "none" }}>
{"Docs"}
<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
<path d="M13.6 4.6h5.8v5.8M19.4 4.6 11 13" />
<path d="M18 13.6v4.4a1.5 1.5 0 0 1-1.5 1.5H6a1.5 1.5 0 0 1-1.5-1.5V7.5A1.5 1.5 0 0 1 6 6h4.4" />
</svg>
</a>
{" "}
</nav>
{" "}
<div style={{ display: "flex", alignItems: "center", gap: "8px", marginLeft: "auto" }}>
{" "}
<button type="button" className="fl-netbtn" aria-label="Network: Solana">
<img src="/assets/design/coin-sol.svg" alt="" width="16" height="16" />
<span>
{"SOLANA"}
</span>
<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
<path d="M7 10l5 5 5-5" />
</svg>
</button>
{" "}
<WallpaperButton />
<WalletButton />
{" "}
</div>
{" "}
</header>
{" "}
<div style={{ position: "relative", zIndex: "30", display: "flex", flexWrap: "wrap", alignItems: "center", gap: "12px 28px", padding: "10px 20px", borderBottom: "1px solid var(--line-1)", whiteSpace: "nowrap" }}>
{" "}
<MarketPicker current={v.mk} markets={v.markets} onPick={this.pickMarket} />
{" "}
{(v.stats || []).map((s, __i0) => (<React.Fragment key={__i0}>
{" "}
<div style={{ display: "flex", flexDirection: "column", gap: "5px" }}>
{" "}
<span style={{ fontSize: "11px", color: "var(--ink-3)" }}>
{s.label}
</span>
{" "}
<span style={{ font: "500 13px/1 var(--font-mono)", color: s.color }}>
{s.value}
</span>
{" "}
</div>
{" "}
</React.Fragment>))}
{" "}
<span style={{ flex: "1" }} />
{" "}
<ManualStatus />
</div>
{" "}
<div className="sol-term sol-trade-term">
{" "}
<section className="sol-trade-chart" aria-label="Price chart" style={{ display: "flex", flexDirection: "column", minWidth: "0" }}>
{" "}
<div style={{ display: "flex", alignItems: "center", gap: "4px", padding: "8px 14px", borderBottom: "1px solid var(--line-1)" }}>
{" "}
{(v.tfs || []).map((t, __i0) => (<React.Fragment key={__i0}>
{" "}
<button type="button" onClick={t.pick} style={css(t.style)}>
{t.label}
</button>
{" "}
</React.Fragment>))}
{" "}
<span style={{ flex: "1" }} />
{" "}
<span className="trade-source" style={{ font: "400 11px/1 var(--font-mono)", color: "var(--ink-3)" }}>
<img src="/assets/design/phoenix.png" width="12" height="12" alt="" />
{"MARK PRICE · PHOENIX"}
</span>
{" "}
</div>
{" "}
<WalletPerpChart key={v.mk} symbol={v.mk} timeframe={v.chartTf} setup={v.chartSetup} fill />
</section>
{" "}
<section className="sol-term__book" aria-label="Order book" style={{ display: "flex", flexDirection: "column", minWidth: "0" }}>
{" "}
<div style={{ display: "flex", gap: "16px", padding: "0 14px", borderBottom: "1px solid var(--line-1)" }}>
<span className="sol-tab sol-tab--on">
{"Order book"}
</span>
<span className="sol-tab">
{"Trades"}
</span>
</div>
{" "}
<div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", padding: "8px 14px", font: "400 10px/1 var(--font-mono)", color: "var(--ink-3)" }}>
<span>
{"PRICE"}
</span>
<span style={{ textAlign: "right" }}>
{v.sizeHead}
</span>
<span style={{ textAlign: "right" }}>
{"TOTAL"}
</span>
</div>
{" "}
<div className="sol-book-side sol-book-side--asks">
{(v.asks || []).map((r, __i0) => (<React.Fragment key={__i0}>
{" "}
<div style={{ position: "relative", display: "grid", gridTemplateColumns: "1fr 1fr 1fr", padding: "4px 14px", font: "400 12px/1.2 var(--font-mono)" }}>
{" "}
<span style={css(r.bar)} />
{" "}
<span style={{ position: "relative", color: "var(--loss)" }}>
{r.price}
</span>
<span style={{ position: "relative", textAlign: "right" }}>
{r.size}
</span>
<span style={{ position: "relative", textAlign: "right", color: "var(--ink-2)" }}>
{r.total}
</span>
{" "}
</div>
{" "}
</React.Fragment>))}
</div>
{" "}
<div style={{ display: "flex", justifyContent: "space-between", padding: "8px 14px", margin: "4px 0", borderTop: "1px solid var(--line-1)", borderBottom: "1px solid var(--line-1)", font: "400 11px/1 var(--font-mono)", color: "var(--ink-3)" }}>
<span style={{ color: "var(--ink-1)", fontSize: "13px" }}>
{v.bookMid}
</span>
<span>
{v.bookSpread}
</span>
</div>
{" "}
<div className="sol-book-side sol-book-side--bids">
{(v.bids || []).map((r, __i0) => (<React.Fragment key={__i0}>
{" "}
<div style={{ position: "relative", display: "grid", gridTemplateColumns: "1fr 1fr 1fr", padding: "4px 14px", font: "400 12px/1.2 var(--font-mono)" }}>
{" "}
<span style={css(r.bar)} />
{" "}
<span style={{ position: "relative", color: "var(--profit)" }}>
{r.price}
</span>
<span style={{ position: "relative", textAlign: "right" }}>
{r.size}
</span>
<span style={{ position: "relative", textAlign: "right", color: "var(--ink-2)" }}>
{r.total}
</span>
{" "}
</div>
{" "}
</React.Fragment>))}
</div>
{" "}
</section>
{" "}
<TradeDivider vertical />
<aside className="sol-term__side ticket-panel" aria-label="Copilot and order entry">
<div className="ticket-panel-tabs" role="group" aria-label="Trading panel">
<button type="button" className={v.tabCopilotCls} onClick={v.toCopilot}>
{"AI Copilot"}
</button>
{" "}
<button type="button" className={v.tabManualCls} onClick={v.toManual}>
{"Manual"}
</button>
{" "}
</div>
{" "}
<div className="ticket-panel-content" hidden={!v.onCopilot}>
{(<>
{" "}
<div className="ticket-copilot-content">
{" "}
{this.state.analysis === "error" && <p role="status" style={{ margin: 0, fontSize: "13px", color: "var(--ink-2)" }}>{this.state.analysisError}</p>}
{v.aBusy ? (<>
{" "}
<div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: "10px", padding: "36px 12px", textAlign: "center" }}>
{" "}
<span className="fl-status fl-status--warning">
<span className="fl-status__dot" />
{"Reading " + v.mk}
</span>
{" "}
<span style={{ fontSize: "13px", color: "var(--ink-2)" }}>
{"Checking candles, funding and depth."}
</span>
{" "}
</div>
{" "}
</>) : null}
{" "}
{v.aDone ? (<>
{" "}
<div style={{ display: "flex", flexDirection: "column", border: "1px solid var(--line-2)", borderRadius: "10px", background: "var(--surface-sunken)" }}>
{" "}
<div style={{ display: "flex", alignItems: "center", gap: "8px", padding: "12px 14px", borderBottom: "1px solid var(--line-1)" }}>
{" "}
<span className="sol-tag" style={{ color: v.setup.side === "long" ? "var(--profit)" : v.setup.side === "short" ? "var(--loss)" : "var(--ink-2)", background: "var(--raised-2)" }}>
{v.setup.side.toUpperCase()}
</span>
{" "}
<span style={{ font: "600 13px/1 var(--font-mono)" }}>
{v.setup.symbol}
</span>
{" "}
</div>
{" "}
{v.setup.side !== "wait" ? (<>
<div style={{ display: "grid", gridTemplateColumns: "repeat(3, minmax(0, 1fr))", gap: "8px", padding: "12px 14px" }}>
{" "}
<div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
<span style={{ fontSize: "11px", color: "var(--ink-3)" }}>
{"Entry"}
</span>
<span style={{ font: "600 15px/1 var(--font-mono)" }}>
{v.setup.entry}
</span>
</div>
{" "}
<div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
<span style={{ fontSize: "11px", color: "var(--ink-3)" }}>
{"Take profit"}
</span>
<span style={{ font: "600 15px/1 var(--font-mono)", color: "var(--profit)" }}>
{v.setup.tp}
</span>
</div>
{" "}
<div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
<span style={{ fontSize: "11px", color: "var(--ink-3)" }}>
{"Stop loss"}
</span>
<span style={{ font: "600 15px/1 var(--font-mono)", color: "var(--loss)" }}>
{v.setup.sl}
</span>
</div>
{" "}
</div>
{" "}
</>) : null}
<div style={{ display: "flex", flexWrap: "wrap", gap: "12px", padding: v.setup.side === "wait" ? "12px 14px" : "0 14px 12px", font: "400 11px/1.3 var(--font-mono)", color: "var(--ink-3)" }}>
{v.setup.rr ? <span>{"R:R " + v.setup.rr}</span> : null}
<span>
{"MEDIUM TERM"}
</span>
<span>
{"EXPIRES IN " + v.setupLeft.toUpperCase()}
</span>
</div>
{" "}
<details className="ticket-analysis-detail" open={v.setup.side === "wait"}>
  <summary>
    <span className="fl-eyebrow">Detail</span>
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true"><path d="m4.5 2.5 3.5 3.5-3.5 3.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
  </summary>
  <p>{v.setup.read}</p>
</details>
{" "}
<div style={{ display: "flex", alignItems: "center", gap: "8px", padding: "12px 14px", borderTop: "1px solid var(--line-1)" }}>
{" "}
{v.setup.manual ? (
<button type="button" className="fl-btn fl-btn--primary fl-btn--sm" onClick={v.useSetup}>
{"Use in Manual"}
</button>
) : null}
{" "}
<button type="button" className="fl-btn fl-btn--ghost fl-btn--sm" onClick={v.dismiss}>
{"Dismiss"}
</button>
{" "}
</div>
{" "}
</div>
{" "}
</>) : null}
{" "}
<SigmaInline key={v.mk} className="sigma-inline--trade" page={{ screen: "trade", market: v.mk }} placeholder={"Ask about " + v.mk + "..."} suggestions={["Set up a " + v.mk + " position for me", "Should I long or short " + v.mk + "?"]} onReviewOrder={this.reviewOrder} intercept={(text) => (ANALYZE_INTENT.test(text) ? (v.analyze(), requestAnalysis({ kind: 'trade', symbol: v.mk }).then((res) => (res.ok ? chatReply(res.data) : res.message))) : null)} />
{" "}
<button type="button" className="fl-btn fl-btn--secondary fl-btn--block" onClick={v.analyze} disabled={v.aBusy}>
{v.analyzeLabel}
</button>
{" "}
</div>
{" "}
</>)}
{" "}
</div>
<div className="ticket-panel-content" data-copilot-side={this.state.suggestedSide} hidden={!v.onManual}>
<ManualTicket ref={this.ticketRef} key={v.mk} active={v.onManual} symbol={v.mk} mark={v.ticketMark} maxLeverage={v.ticketMarket?.maxLeverage ?? null} takerFeeBps={v.ticketMarket?.takerFeeBps} maxOrderFeeBps={v.ticketMarket?.maxOrderFeeBps ?? null} tickSize={v.ticketMarket?.tickSize ?? null} lotDecimals={v.ticketMarket?.lotDecimals ?? null} onError={() => this.setState({ tab: 'manual' })} />
</div>
<PhoenixAccountCard />
</aside>
{" "}
</div>
{" "}
<TradeDivider />
<section className="sol-trade-activity" aria-label="Account activity" style={{ borderTop: "1px solid var(--line-1)" }}>
{" "}
<div style={{ display: "flex", alignItems: "center", gap: "22px", padding: "0 20px", borderBottom: "1px solid var(--line-1)", overflowX: "auto" }}>
{" "}
{(v.btabs || []).map((b, __i0) => (<React.Fragment key={__i0}>
{" "}
<button type="button" className={b.cls} onClick={b.pick}>
{b.label}
</button>
{" "}
</React.Fragment>))}
{" "}

</div>
{" "}
<ManualActivity tab={this.state.btab} onReview={v.toManual} />
</section>
{" "}
<div className="sol-ticker">
<TickerScreen onPickMarket={this.pickMarket} />
</div>
{" "}
</div>
{" "}
</ManualProvider>
    );
  }
}
