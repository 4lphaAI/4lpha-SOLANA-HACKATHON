"use client";
// Arbitrage (Neutral Carry) on the Grid standard (docs/agents-ui/README.md): the same header strip, one Phoenix mark
// chart with the spot line and B/S fill markers, the agents panel and the Ask AI / Manual panel. The plane validates
// every setting and builds every transaction; the owner signs the start and each swap.
/* eslint-disable */
import { TokenMark } from "../market/MarketPicker";
import React from "react";
import { RelatedStrategyCards } from "../RelatedStrategyCards";
import { DCLogic, css } from "./runtime";
import { pct as reportPct, readSetup } from "../../lib/backtests";
import { replayFor } from "../../lib/marketplaceReplay";
import { WallpaperButton } from "../wallpaper/Wallpaper";
import { XNavLink } from "../XNavLink";
import { QuickGuideButton } from "../guide/QuickGuide";
import WalletButton from "../wallet/WalletButton";
import { availableUsdcLabel } from "../../lib/wallet/useAvailableUsdc";
import { DEFAULT_CHART_TIMEFRAME, freshTicker, currentFunding } from "../../lib/market/live";
import AgentModeTabs, { linkedMarket } from "../market/AgentModeTabs";
import AgentMarketMenu from "../market/AgentMarketMenu";
import { subscribeTickers, subscribeCandles, subscribeTradeMarkets, subscribeFunding, designTf, fmtUsdCompact, fmtPct, untilNextHour } from "../../lib/market/live";
import FundingChart from "../market/FundingChart";
import CarrySpotChart from "../market/CarrySpotChart";
import TickerScreen from "./Ticker";
import CarryChart from "./CarryChart";
import CarryTicket from "./CarryTicket";
import { GridAgentsPanel } from "../../lib/agent/GridAgent";
import { CarryPositions } from "../../lib/agent/CarryPositions";
import { OwnerFundingTab } from "../OwnerFundingTab";
import { microFromInput } from "../../lib/agent/draft";
import { positiveSetups, setupId } from "../../lib/strategyPicks";
import { requestAnalysis } from "../../lib/copilot/analyzeClient";

/** The plane's minimum (src/strategies/neutral-carry/config.ts, ruled 2026-12-03); the plane stays the authority. */
export const CARRY_MIN_USDC = 10;
/** The safety levels offered per market (ruling 8; HYPE proposed): id, label, buffer share. */
export function carryLevels(market) {
  return market === 'HYPE' ? [['conservative', 'Conservative', 0.35], ['standard', 'Standard', 0.25]] : [['conservative', 'Conservative', 0.30], ['standard', 'Standard', 0.20], ['efficient', 'Efficient', 0.12]];
}
/** The plane's preset id for a level on a market. */
export function carryPreset(level, market) {
  return market === 'HYPE' ? level + '-hype' : level;
}
/** "+25%" from the plane's bufferCoversRise ("0.25"). */
export function coverText(rise) {
  const n = Number(rise);
  return typeof rise === 'string' && Number.isFinite(n) ? '+' + Math.round(n * 100) + '%' : '--';
}

export default class CarryDetailScreen extends DCLogic {
  constructor(props) {
    super(props);
    this.state = { market: 'SOL', level: 'standard', amount: String(CARRY_MIN_USDC), mode: 'manual', chart: 'chart', tf: DEFAULT_CHART_TIMEFRAME, pos: 'running', rightW: 400, topH: 520, drag: null, hideOther: false, phoenixMicro: null, minMicro: null, carryMaxUsdc: null, covers: {}, agentsRunning: 0, aiSel: null, aiPick: null, aiBusy: false, aiError: '', details: false, ...props.initialSettings };
    this.TOTAL = 880;
    this.onAgentsRunning = (n) => { if (this.state.agentsRunning !== n) this.setState({ agentsRunning: n }); };
    // The deploy panel reports the USDC already in the Phoenix account and the plane's minimum for this setting.
    this.onDeployStatus = (s) => {
      const minMicro = s.minimumMicro ?? this.state.minMicro;
      if (this.state.phoenixMicro !== s.phoenixMicro || this.state.minMicro !== minMicro) this.setState({ phoenixMicro: s.phoenixMicro, minMicro });
    };
  }
  openSetup(setup, mode = 'manual') {
    // A Marketplace card opens the panel at its market and level, filled at the minimum amount.
    if (setup.strategy === 'neutral-carry' && replayFor(setup)) this.setState({
      market: setup.market, level: setup.preset.replace(/-hype$/, ''), mode, chart: 'chart', amount: String(CARRY_MIN_USDC),
      // A Marketplace link opened in Ask AI shows its own setup there first (when it had a positive backtest).
      aiSel: mode === 'ai' ? { market: setup.market, preset: setup.preset } : this.state.aiSel,
    });
  }
  syncCandles() {
    this.unC?.();
    const market = this.state.market;
    const key = market + ':1h';
    this.unC = subscribeCandles(market, '1h', bars => this.setState(prev => ({ bars: { ...prev.bars, [key]: bars } })));
  }
  componentDidUpdate(prevProps, prevState) {
    if (prevState.market !== this.state.market) this.syncCandles();
  }
  componentDidMount() {
    const market = this.props.initialSettings ? null : linkedMarket();
    if (market && market !== this.state.market) this.renderVals().setMarket({ target: { value: market } });
    const params = new URLSearchParams(window.location.search);
    const setup = readSetup(params);
    if (!this.props.initialSettings && setup) this.openSetup(setup, params.get('panel') === 'ai' ? 'ai' : 'manual');
    // The plane's Neutral Carry limits and each level's cover: maxAmountMicro is the server's agent ceiling (the
    // launcher's -MaxUsdc) when one is set. Retried until the plane answers (the launcher opens pages early).
    const loadLimits = (tries) => fetch('/api/agent/plane/strategies', { cache: 'no-store' }).then((r) => r.ok ? r.json() : Promise.reject(r.status)).then((body) => {
      const c = Array.isArray(body?.data) ? body.data.find((x) => x?.id === 'neutral-carry') : null;
      const max = Number(c?.maxAmountMicro) / 1e6;
      if (!(Number.isFinite(max) && max > 0)) throw Error('no carry limits');
      const covers = {};
      for (const p of Array.isArray(c.presets) ? c.presets : []) if (typeof p?.id === 'string' && typeof p.bufferCoversRise === 'string') covers[p.id] = coverText(p.bufferCoversRise);
      this.setState((prev) => ({ carryMaxUsdc: max, covers, amount: !this.props.initialSettings && Number(prev.amount) > max ? String(max) : prev.amount }));
    }).catch(() => {
      if (tries > 0 && !this.gone) this.limitsRetry = setTimeout(() => loadLimits(tries - 1), 3000);
    });
    loadLimits(40);
    this.syncCandles();
    this.clock = setInterval(() => this.setState({ clock: Date.now() }), 1000);
    this.subs = [subscribeTradeMarkets((markets) => this.setState({ markets })), subscribeTickers((tickers) => this.setState({ tickers }))]
      .concat(['SOL', 'BTC', 'ETH', 'HYPE'].map((k) => subscribeFunding(k, (f) => this.setState((p) => ({ fund: Object.assign({}, p.fund, { [k]: f }) })))));
    this.onMove = (e) => {
      const d = this.dragInfo;
      if (!d) return;
      if (d.kind === 'v') this.setState({ rightW: Math.max(320, Math.min(620, Math.round(d.w - (e.clientX - d.x)))) });
      else this.setState({ topH: Math.max(260, Math.min(this.TOTAL - 220, Math.round(d.h + (e.clientY - d.y)))) });
    };
    this.onUp = () => { if (this.dragInfo) { this.dragInfo = null; this.setState({ drag: null }); } };
    window.addEventListener('pointermove', this.onMove);
    window.addEventListener('pointerup', this.onUp);
  }
  componentWillUnmount() {
    this.gone = true;
    clearTimeout(this.limitsRetry);
    this.unC?.();
    clearInterval(this.clock);
    (this.subs || []).forEach((u) => u());
    window.removeEventListener('pointermove', this.onMove);
    window.removeEventListener('pointerup', this.onUp);
  }
  renderVals() {
    const st = this.state;
    const AVAIL = this.props.availableUsdc ?? null;
    const availableText = availableUsdcLabel(AVAIL);
    const phoenixUsdc = st.phoenixMicro == null ? null : Number(st.phoenixMicro) / 1e6;
    const FUNDS = AVAIL === null && phoenixUsdc === null ? null : (AVAIL ?? 0) + (phoenixUsdc ?? 0);
    const COIN = { BTC: '/assets/design/coin-btc.svg', ETH: '/assets/design/coin-eth.svg', SOL: '/assets/design/coin-sol.svg', HYPE: '/assets/design/coin-hype.svg' };
    const COLL = { SOL: 'SOL', BTC: 'cbBTC', ETH: 'wETH', HYPE: 'wHYPE' };
    const id = st.market;
    const CHART_TF = designTf(st.tf);
    const tk = freshTicker(st.tickers, id);
    const h1 = ((st.bars || {})[id + ':1h'] || []).slice(-24);
    const d = {
      price: tk?.markPrice ?? NaN, index: tk?.indexPrice ?? NaN,
      funding: tk ? fmtPct(tk.fundingHourlyPct, 4) : '--', vol: tk ? fmtUsdCompact(tk.volume24hUsd) : '--',
      hi: h1.length && tk ? Math.max(...h1.map(b => b.high)) : NaN,
      lo: h1.length && tk ? Math.min(...h1.map(b => b.low)) : NaN,
    };
    const change = tk ? fmtPct(tk.change24hPct) : '--';
    const fmtP = (v) => !Number.isFinite(v) ? '--' : v >= 1000 ? Math.round(v).toLocaleString('en-US') : v.toFixed(2);
    const tone = (s) => s === '--' ? 'var(--ink-3)' : s.charAt(0) === '-' ? 'var(--loss)' : 'var(--profit)';
    const m = { id, coin: COIN[id], coll: COLL[id], price: fmtP(d.price), change, color: tone(change) };
    const stats = [
      { label: 'Mark', value: fmtP(d.price), color: 'var(--ink-1)' },
      { label: 'Index', value: fmtP(d.index), color: 'var(--ink-1)' },
      { label: 'Funding / Countdown', value: d.funding + ' / ' + untilNextHour(st.clock || Date.now()), color: tone(d.funding) },
      { label: '24h high', value: fmtP(d.hi), color: 'var(--ink-1)' },
      { label: '24h low', value: fmtP(d.lo), color: 'var(--ink-1)' },
      { label: '24h volume (USDC)', value: d.vol, color: 'var(--ink-1)' }
    ];
    const fu = currentFunding(st.fund?.[id]);
    const aprOf = (x) => (x === null || x === undefined ? '--' : fmtPct(x, 1));
    const f7 = fu ? aprOf(fu.apr7d) : '--';
    // The spot leg's price comes from the spot chart (CoinGecko pool), at most 3 minutes old.
    const obs = st.spotLast?.[id + ':' + st.tf];
    const spot = tk && obs && Date.now() - obs.receivedAt < 180000 ? obs.value : NaN;
    const spr = d.price > 0 && spot > 0 ? (d.price - spot) / spot * 100 : NaN;
    const spread = Number.isFinite(spr) ? fmtPct(spr) : '--';
    const portfolio = {
      perp: fmtP(d.price), spot: fmtP(spot), coll: COLL[id],
      aprs: [['3d APR', fu ? aprOf(fu.apr3d) : '--'], ['7d APR', f7], ['30d APR', fu ? aprOf(fu.apr30d) : '--']].map(([label, value], i) => ({ label, value, color: tone(value),
        cell: 'display: flex; flex-direction: column; gap: 8px' + (i === 2 ? '; align-items: flex-end' : (i === 1 ? '; align-items: center' : '')) })),
      rows: [
        { label: 'Next funding', value: d.funding, color: tone(d.funding), tip: "This hour's funding rate on Phoenix, now. Positive: longs pay shorts." },
        { label: 'Spread now', value: spread, color: 'var(--ink-1)', tip: 'Perp mark vs spot. Information only: the agent enters on funding, not on the spread.' },
        { label: 'Min holding period', value: '7 days', color: 'var(--ink-1)', tip: 'The agent holds at least this long before a funding exit, to earn back its costs.' },
      ],
    };

    const totalH = this.TOTAL;
    const topH = Math.min(st.topH, totalH - 220);
    const dragging = !!st.drag;
    const isAi = st.mode === 'ai';
    const rootStyle = 'min-height: 100vh; display: flex; flex-direction: column; background: var(--void); color: var(--ink-1); font-family: var(--font-sans);' + (dragging ? ' user-select: none; cursor: ' + (st.drag === 'v' ? 'col-resize' : 'row-resize') + ';' : '');
    const termStyle = 'display: grid; grid-template-columns: minmax(0, 1fr) 6px ' + st.rightW + 'px; min-width: 0; border-bottom: 1px solid var(--line-1)';
    const chartStyle = 'display: flex; flex-direction: column; height: ' + topH + 'px; min-height: 0';
    const posStyle = 'display: flex; flex-direction: column; height: ' + (totalH - 6 - topH) + 'px; min-height: 0';
    const sideStyle = 'display: flex; flex-direction: column; align-self: stretch; contain: size; overflow-y: auto; border-left: 1px solid var(--line-1); min-width: 0';
    const bodyStyle = isAi ? 'display: flex; flex-direction: column; gap: 18px; padding: 16px 18px 22px' : 'display: flex; flex-direction: column; flex: 1 0 auto';
    const tab = (on) => 'sol-tab' + (on ? ' sol-tab--on' : '');
    const chartTabs = [['chart', 'Chart'], ['funding', 'Funding history']].map(([k, label]) => ({ label, cls: tab(st.chart === k), pick: () => this.setState({ chart: k }) }));
    const tfs = ['5m', '15m', '1H', '4H', '1D', '1W'].map((t) => ({ label: t, pick: () => this.setState({ tf: t }), style: 'height: 24px; padding: 0 7px; border: none; border-radius: 4px; cursor: pointer; font: 600 11px/1 var(--font-sans); background: transparent; color: ' + (st.tf === t ? 'var(--ink-1)' : 'var(--ink-3)') }));
    const modeTabs = [['ai', 'Ask AI'], ['manual', 'Manual']].map(([k, label]) => ({ label, cls: tab(st.mode === k), pick: () => this.setState({ mode: k }) }));

    // Real agents come from the plane (GET /v1/owners/:owner/agents) through GridAgentsPanel; it reports the count.
    const runningN = st.agentsRunning || 0;
    const posTabs = [['running', 'Running'], ['history', 'History'], ['positions', 'Positions'], ['funding', 'Funding']].map(([k, label]) => ({ label, cls: 'sol-pill' + (st.pos === k ? ' sol-pill--on' : ''), pick: () => this.setState({ pos: k }) }));

    // The safety level: each with the rise its buffer covers, as the plane computes it (ruling 8).
    const lvDefs = carryLevels(id);
    const lv = lvDefs.find((x) => x[0] === st.level) || lvDefs[1];
    const levels = lvDefs.map(([k, label, x]) => ({ id: k, label, buffer: Math.round(x * 100) + '%', cover: st.covers[carryPreset(k, id)] ?? '--' }));

    // The amount: the plane's minimum and the server's agent ceiling; wallet plus Phoenix account when both are known.
    const minUsdc = st.minMicro ? Math.max(CARRY_MIN_USDC, Number(st.minMicro) / 1e6) : CARRY_MIN_USDC;
    const maxUsdc = st.carryMaxUsdc;
    const amt = parseFloat(st.amount);
    const fundsKnown = AVAIL !== null && phoenixUsdc !== null;
    let amtHint = '';
    if (st.amount !== '' && !isFinite(amt)) amtHint = 'Enter an amount in USDC';
    else if (isFinite(amt) && amt < minUsdc) amtHint = 'Minimum ' + minUsdc + ' USDC';
    else if (maxUsdc !== null && isFinite(amt) && amt > maxUsdc + 1e-9) amtHint = 'Maximum ' + maxUsdc + ' USDC on this server';
    else if (fundsKnown && isFinite(amt) && amt > FUNDS + 1e-9) amtHint = 'Above your USDC (wallet and Phoenix account)';
    const amtOk = !amtHint && isFinite(amt) && amt >= minUsdc;
    const pctRef = maxUsdc !== null && FUNDS !== null ? Math.min(FUNDS, maxUsdc) : FUNDS;
    const pct = pctRef > 0 && isFinite(amt) ? Math.max(0, Math.min(100, Math.round(amt / pctRef * 100))) : 0;

    let deployHint = null;
    if (!(d.price > 0)) deployHint = 'Waiting for the market price.';
    else if (amtHint || !amtOk) deployHint = amtHint || 'Enter an amount in USDC';
    const amountMicro = deployHint ? null : microFromInput(st.amount);
    const deployDraft = amountMicro ? { strategyId: 'neutral-carry', market: id, preset: carryPreset(lv[0], id), params: {}, amountMicro } : null;
    if (!deployHint && !deployDraft) deployHint = 'Enter an amount in USDC';

    // Ask AI, as on Grid and Futures DCA (operator, 2026-12-07): only the safety levels whose saved 2026 replay came
    // out positive (lib/strategyPicks.ts), figures shown as backtested. Analyze reads the market and the model picks
    // one; "AI pick" marks only that pick while it is valid (30 minutes). "Use this setup" fills the Manual form,
    // where the amount, the review and Hire Now live.
    const pool = positiveSetups('neutral-carry', id);
    const pickNow = st.aiPick && st.aiPick.market === id && (st.clock || Date.now()) < st.aiPick.expiresAtLocal ? st.aiPick : null;
    const sel = (st.aiSel && st.aiSel.market === id && pool.find((r) => r.preset === st.aiSel.preset)) || pool[0] || null;
    const shownPick = !!pickNow && !!sel && pickNow.preset === sel.preset;
    const selLevel = sel ? levels.find((l) => carryPreset(l.id, id) === sel.preset) : null;
    const ai = sel ? {
      title: sel.label, lev: '1x', isPick: shownPick,
      levStyle: 'height: 18px; padding: 0 6px; font-size: 10px; background: rgb(134 220 87 / 0.14); color: #86dc57',
      apr: reportPct(sel.apr, true), runtimeLabel: 'Net over 330 days', runtime: reportPct(sel.netReturn, true),
      dist: [['Max drawdown', reportPct(sel.maxDrawdown), 'var(--ink-1)'], ['Sharpe ratio', sel.sharpeRatio === null ? 'N/A' : sel.sharpeRatio.toFixed(2), 'var(--ink-1)'],
        ...(sel.timeInMarket === null ? [] : [['Time in market', reportPct(sel.timeInMarket), 'var(--ink-1)']])]
        .map(([label, value, color]) => ({ label, value, color, cell: 'display: flex; flex-direction: column; gap: 7px' })),
      rows: [
        { label: 'USDC buffer', value: selLevel ? selLevel.buffer : '--', color: 'var(--ink-1)' },
        { label: 'Buffer covers a rise of', value: selLevel ? selLevel.cover : '--', color: 'var(--ink-1)' },
        { label: 'Phoenix 7d funding', value: f7 === '--' ? '--' : f7 + '/yr', color: tone(f7) },
        { label: 'Leverage', value: '1x', color: 'var(--ink-1)' },
      ],
    } : null;
    const more = pool.filter((r) => !sel || r.preset !== sel.preset).slice(0, 2).map((r) => ({ title: r.label, apr: reportPct(r.apr, true),
      runtimeLabel: 'Net over 330 days', runtime: reportPct(r.netReturn, true), pick: () => this.setState({ aiSel: { market: id, preset: r.preset } }) }));
    const useAi = () => { if (sel) this.openSetup({ strategy: 'neutral-carry', market: id, preset: sel.preset, leverage: 1 }); };
    // Analyze: the server reads the market and the positive setups, the model picks one, code shows its figures.
    const analyze = async () => {
      if (st.aiBusy || !pool.length) return;
      const market = id;
      this.setState({ aiBusy: true, aiError: '' });
      const res = await requestAnalysis({ kind: 'strategy', strategy: 'neutral-carry', market });
      if (this.state.market !== market) { this.setState({ aiBusy: false }); return; }
      if (!res.ok) { this.setState({ aiBusy: false, aiError: res.message }); return; }
      const row = positiveSetups('neutral-carry', market).find((r) => setupId(r) === res.data.pick.id);
      if (!row) { this.setState({ aiBusy: false, aiError: 'The analysis is unavailable right now. Try again in a minute.' }); return; }
      this.setState({ aiBusy: false, aiSel: { market, preset: row.preset }, details: false,
        aiPick: { market, preset: row.preset, read: res.data.read, expiresAtLocal: res.expiresAtLocal } });
    };

    const clampW = (w) => Math.max(320, Math.min(620, w));
    const clampH = (h) => Math.max(260, Math.min(totalH - 220, h));
    const setMarketTo = (k) => this.setState((p) => ({ market: k, minMicro: null, level: carryLevels(k).some((x) => x[0] === p.level) ? p.level : 'standard' }));
    return {
      m, stats, rootStyle, termStyle, chartStyle, posStyle, sideStyle, bodyStyle,
      chartTabs, tfs, chartTf: CHART_TF, modeTabs, isAi, isManual: !isAi, portfolio,
      setSpotLast: (value) => this.setState(p => ({ spotLast: { ...p.spotLast, [id + ':' + st.tf]: value == null ? null : { value, receivedAt: Date.now() } } })),
      isChart: st.chart === 'chart', isFunding: st.chart === 'funding',
      availableText, runningN, posTabs,
      posTab: st.pos === 'history' ? 'history' : st.pos === 'positions' ? 'positions' : st.pos === 'funding' ? 'funding' : 'running', onAgentsRunning: this.onAgentsRunning,
      hideOther: st.hideOther, toggleHideOther: () => this.setState({ hideOther: !st.hideOther }),
      // An agent's market in the table shows that market's chart and form here.
      pickAgentMarket: (k) => { if (k !== id) setMarketTo(k); this.setState({ chart: 'chart' }); },
      marketOpts: ['SOL', 'BTC', 'ETH', 'HYPE'].map((k) => ({ id: k })),
      setMarket: (e) => setMarketTo(e.target.value),
      ai, more, useAi, analyze, aiBusy: st.aiBusy, aiError: st.aiError, analyzeLabel: st.aiBusy ? 'Reading ' + id : 'Analyze ' + id,
      aiThinking: 'Reading ' + id + ': trend, volatility, funding and the backtests',
      aiEmpty: pool.length ? '' : 'No Arbitrage setup on ' + id + ' had a positive 2026 backtest.',
      aiRead: shownPick ? pickNow.read : null,
      aiUntil: shownPick ? new Date(pickNow.expiresAtLocal).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '',
      aiIntro: 'Analyze reads trend, volatility and funding on ' + id + '-PERP and picks from the setups below.',
      showDetails: st.details, toggleDetails: () => this.setState({ details: !st.details }), detailsChevron: st.details ? 'transform: rotate(180deg)' : '',
      useStyle: 'height: 44px; background: var(--brand); color: var(--ink-inverse); font-weight: 600',
      ticket: {
        available: FUNDS === null ? '--' : (Math.floor(FUNDS * 100) / 100).toFixed(2), depositHref: '/trade/' + id.toLowerCase() + '/manual',
        amount: st.amount, pct, sliderDisabled: !(pctRef > 0), amtHint,
        minText: 'Min ' + minUsdc.toFixed(2) + ' USDC', maxText: maxUsdc === null ? 'Max --' : 'Max ' + maxUsdc.toFixed(2) + ' USDC',
        levels, level: lv[0], fundingNow: d.funding === '--' ? null : d.funding,
        rows: [['Funding now', d.funding === '--' ? '--' : d.funding + '/h']],
        draft: deployDraft, deployHint,
        setAmount: (v) => this.setState({ amount: v }),
        setPct: (v) => pctRef > 0 && this.setState({ amount: String(Math.floor(pctRef * Number(v) * 10000) / 1e6) }),
        setLevel: (k) => this.setState({ level: k }),
        onStatus: this.onDeployStatus,
      },
      startV: (e) => { this.dragInfo = { kind: 'v', x: e.clientX, w: st.rightW }; this.setState({ drag: 'v' }); e.preventDefault(); },
      startH: (e) => { this.dragInfo = { kind: 'h', y: e.clientY, h: topH }; this.setState({ drag: 'h' }); e.preventDefault(); },
      keyV: (e) => { if (e.key === 'ArrowLeft') this.setState({ rightW: clampW(st.rightW + 24) }); if (e.key === 'ArrowRight') this.setState({ rightW: clampW(st.rightW - 24) }); },
      keyH: (e) => { if (e.key === 'ArrowUp') this.setState({ topH: clampH(topH - 24) }); if (e.key === 'ArrowDown') this.setState({ topH: clampH(topH + 24) }); }
    };
  }

  render() {
    const v = (this.renderVals ? this.renderVals() : null) || {};
    const nav = { display: "flex", alignItems: "center", height: "28px", padding: "0 10px", borderRadius: "6px", font: "500 13px/1 var(--font-sans)", color: "var(--text-muted)", textDecoration: "none" };
    return (
<>
<style dangerouslySetInnerHTML={{ __html: "\nbody{margin:0;background:#15191d}\na:not(.fl-btn){color:#86dc57}a:not(.fl-btn):hover{color:#9ce676}\n.fl-btn{transition:background-color 140ms,box-shadow 160ms,transform 160ms,filter 140ms,color 140ms}\na.fl-btn--primary,a.fl-btn--primary:hover,a.fl-btn--primary:visited{color:var(--action-primary-fg)}\n.fl-btn--primary:hover:not(:disabled){background:#9ce676;box-shadow:0 0 0 3px rgb(134 220 87 / 0.18),0 8px 22px -8px rgb(134 220 87 / 0.65);transform:translateY(-1px)}\n.fl-btn:active:not(:disabled){transform:none;box-shadow:none;filter:none}\n.fl-btn--secondary:hover:not(:disabled){border-color:var(--ink-3)}\n.cd-split{background:transparent;border:none;padding:0;transition:background-color 130ms}\n.cd-split:hover,.cd-split:focus-visible{background:rgb(134 220 87 / 0.35);outline:none}\n@media (max-width:960px){.cd-term{grid-template-columns:1fr !important}.cd-split{display:none}.cd-side{border-left:none !important;border-top:1px solid rgb(255 255 255 / 0.07)}}\n" }} />
<div className="sol-agent-root" style={css(v.rootStyle)}>
<header className="fl-header">
<a href="/" aria-label="4lpha home" style={{ display: "flex", alignItems: "center", textDecoration: "none" }}>
<img src="/assets/design/logo-wordmark.png" alt="4lpha" style={{ height: "24px", width: "auto", display: "block" }} />
</a>
<nav className="sol-hide-sm" style={{ display: "flex", alignItems: "center", gap: "2px" }}>
<a href="/chat" className="fl-navlink" style={nav}>{"Chat"}</a>
<a href="/" className="fl-navlink fl-navlink--active" style={{ ...nav, color: "var(--brand)" }}>{"Marketplace"}</a>
<a href="/trade/sol" className="fl-navlink" style={nav}>{"Trade"}</a>
<a href="/agent" className="fl-navlink" style={nav}>{"Account"}</a>
<XNavLink />
<a href="https://docs.4lpha.tech/sol" target="_blank" rel="noopener noreferrer" className="fl-navlink" style={{ ...nav, gap: "6px" }}>
{"Docs"}
<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
<path d="M13.6 4.6h5.8v5.8M19.4 4.6 11 13" />
<path d="M18 13.6v4.4a1.5 1.5 0 0 1-1.5 1.5H6a1.5 1.5 0 0 1-1.5-1.5V7.5A1.5 1.5 0 0 1 6 6h4.4" />
</svg>
</a>
</nav>
<div style={{ display: "flex", alignItems: "center", gap: "8px", marginLeft: "auto" }}>
<button type="button" className="fl-netbtn" aria-label="Network: Solana">
<img src="/assets/design/coin-sol.svg" alt="" width="16" height="16" />
<span>{"SOLANA"}</span>
<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M7 10l5 5 5-5" /></svg>
</button>
<WallpaperButton />
<WalletButton />
</div>
</header>
<div style={{ position: "relative", zIndex: "30", display: "flex", flexWrap: "wrap", alignItems: "center", gap: "10px 28px", padding: "10px 20px", borderBottom: "1px solid var(--line-1)", whiteSpace: "nowrap" }}>
<div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
<a href="/" className="fl-iconbtn fl-iconbtn--bordered" aria-label="Back to marketplace" style={{ textDecoration: "none" }}>
<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M14 7l-5 5 5 5" /></svg>
</a>
<TokenMark symbol={v.m.id} logo={v.m.coin} size={28} />
<div style={{ position: "relative", display: "flex", flexDirection: "column", gap: "5px" }}>
<span style={{ display: "flex", alignItems: "center", gap: "6px" }}>
<span style={{ font: "700 15px/1 var(--font-sans)" }}>{v.m.id}{"-PERP"}</span>
<span className="sol-tag" style={{ height: "17px", padding: "0 5px", fontSize: "10px", color: "#FFFFFF", backgroundColor: "#3A3F43" }}>{"Perp"}</span>
<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ color: "var(--ink-3)" }}><path d="M7 10l5 5 5-5" /></svg>
</span>
<span style={{ fontSize: "11px", color: "var(--ink-3)" }}>{"Arbitrage · short perp + " + v.m.coll + " spot"}</span>
<AgentMarketMenu current={v.m.id} onPick={(k) => v.setMarket({ target: { value: k } })} collateral={{ SOL: "SOL", BTC: "cbBTC", ETH: "wETH", HYPE: "wHYPE" }} />
</div>
</div>
<div style={{ display: "flex", flexDirection: "column", gap: "5px" }}>
<span style={{ font: "700 17px/1 var(--font-sans)", color: v.m.color }}>{v.m.price}</span>
<span style={{ fontSize: "11px", color: v.m.color }}>{v.m.change}</span>
</div>
{(v.stats || []).map((s) => (
<div key={s.label} style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
<span className="sol-dotted" style={{ alignSelf: "flex-start", fontSize: "11px", color: "var(--ink-3)" }}>{s.label}</span>
<span style={{ font: "600 13px/1 var(--font-sans)", color: s.color }}>{s.value}</span>
</div>
))}
</div>
<div className="cd-term" style={css(v.termStyle)}>
<div style={{ display: "flex", flexDirection: "column", minWidth: "0" }}>
<section aria-label="Chart" style={css(v.chartStyle)}>
<div style={{ display: "flex", alignItems: "center", gap: "22px", padding: "0 16px", borderBottom: "1px solid var(--line-1)" }}>
{(v.chartTabs || []).map((t) => <button key={t.label} type="button" className={t.cls} onClick={t.pick}>{t.label}</button>)}
<span className="gc-source"><img src="/assets/design/phoenix.png" alt="" width="12" height="12" />{v.isChart ? "MARK PRICE · PHOENIX" : "FUNDING · PHOENIX"}</span>
</div>
{v.isChart && <>
<div className="sol-chart-key">{v.tfs.map(t => <button type="button" key={t.label} onClick={t.pick} style={css(t.style)}>{t.label}</button>)}</div>
<div className="cd-charts" style={{ flex: "1", minHeight: "0", display: "grid", gridTemplateColumns: "1fr 1fr" }}>
<div style={{ display: "flex", flexDirection: "column", minHeight: 0, minWidth: 0 }}>
<CarryChart key={v.m.id + v.chartTf} symbol={v.m.id} timeframe={v.chartTf} fill />
</div>
<CarrySpotChart key={"spot" + v.m.id + v.chartTf} symbol={v.m.id} timeframe={v.chartTf} title={v.m.coll + " spot"} timeframes={[]} border onLast={v.setSpotLast} />
</div>
</>}
{v.isFunding ? <FundingChart key={v.m.id} symbol={v.m.id} /> : null}
</section>
<button type="button" className="cd-split" role="separator" aria-orientation="horizontal" aria-label="Resize chart and agents panels" onPointerDown={v.startH} onKeyDown={v.keyH} style={{ height: "6px", width: "100%", cursor: "row-resize", borderTop: "1px solid var(--line-1)" }} />
<section aria-label="Your agents" style={css(v.posStyle)}>
<AgentModeTabs active="carry" market={v.m.id} running={v.runningN} />
<div style={{ display: "flex", alignItems: "center", gap: "4px", padding: "8px 14px" }}>
{(v.posTabs || []).map((t) => <button key={t.label} type="button" className={t.cls} onClick={t.pick} style={{ height: "28px", fontSize: "13px" }}>{t.label}</button>)}
<span style={{ flex: "1" }} />
<label style={{ display: "flex", alignItems: "center", gap: "6px", fontSize: "12px", color: "var(--ink-3)" }}>
<input type="checkbox" checked={v.hideOther} onChange={v.toggleHideOther} style={{ accentColor: "#86dc57" }} />
{"Hide other markets"}
</label>
</div>
{v.posTab === "positions" ? <div style={{ flex: "1", minHeight: "0", overflow: "auto" }}><CarryPositions market={v.hideOther ? v.m.id : null} /></div> : v.posTab === "funding" ? <OwnerFundingTab strategyId="neutral-carry" market={v.hideOther ? v.m.id : null} /> : <GridAgentsPanel strategyId="neutral-carry" tab={v.posTab} onRunning={v.onAgentsRunning} market={v.hideOther ? v.m.id : null} onPickMarket={v.pickAgentMarket} empty={(
<div style={{ flex: "1", minHeight: "0", overflow: "auto", display: "flex", flexDirection: "column", alignItems: "center", padding: "12px 16px 20px" }}>
<span style={{ fontSize: "12px", color: "var(--ink-3)" }}>{"No agents found"}</span>
<RelatedStrategyCards strategy="neutral-carry" market={v.m.id} onSelect={setup => this.openSetup(setup)} />
</div>
)} />}
</section>
</div>
<button type="button" className="cd-split" role="separator" aria-orientation="vertical" aria-label="Resize settings panel" onPointerDown={v.startV} onKeyDown={v.keyV} style={{ width: "6px", height: "100%", cursor: "col-resize", borderLeft: "1px solid var(--line-1)" }} />
<aside className="cd-side" aria-label="Arbitrage settings" style={css(v.sideStyle)}>
<section aria-label="Portfolio" style={{ display: "flex", flexDirection: "column", gap: "12px", padding: "14px 18px 6px" }}>
<span style={{ font: "600 14px/1 var(--font-sans)" }}>{"Portfolio"}</span>
<div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
<div style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "13px" }}>
<span style={{ width: "12px", fontSize: "10px", fontWeight: "600", color: "var(--loss)" }}>{"S"}</span>
<span style={{ fontWeight: "600" }}>{v.m.id}{"-PERP"}</span>
<span className="sol-tag" style={{ height: "17px", padding: "0 5px", fontSize: "10px", color: "#FFFFFF", backgroundColor: "#3A3F43" }}>{"Perp"}</span>
<span className="sol-tag" style={{ height: "17px", padding: "0 5px", fontSize: "10px", color: "#FFFFFF", backgroundColor: "#3A3F43" }}>{"1x"}</span>
<span style={{ flex: "1" }} />
<span style={{ color: "var(--profit)" }}>{v.portfolio.perp}</span>
</div>
<div style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "13px" }}>
<span style={{ width: "12px", fontSize: "10px", fontWeight: "600", color: "var(--profit)" }}>{"B"}</span>
<span style={{ fontWeight: "600" }}>{v.portfolio.coll}</span>
<span style={{ fontSize: "11px", color: "var(--ink-3)" }}>{"spot"}</span>
<span style={{ flex: "1" }} />
<span style={{ color: "var(--profit)" }}>{v.portfolio.spot}</span>
</div>
</div>
<div style={{ display: "flex", flexDirection: "column", gap: "14px", padding: "14px 16px", borderRadius: "10px", background: "var(--raised-2)" }}>
<div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: "8px" }}>
{v.portfolio.aprs.map((a) => (
<span key={a.label} style={css(a.cell)}>
<span className="sol-dotted" style={{ fontSize: "11px", color: "var(--ink-3)" }} title="Phoenix funding, annualised. History, not a return.">{a.label}</span>
<span style={{ font: "700 17px/1 var(--font-sans)", color: a.color }}>{a.value}</span>
</span>
))}
</div>
<div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
{v.portfolio.rows.map((r) => (
<div key={r.label} style={{ display: "flex", justifyContent: "space-between", fontSize: "12px" }}>
<span className="sol-dotted" style={{ color: "var(--ink-3)" }} title={r.tip}>{r.label}</span>
<span style={{ fontWeight: "600", color: r.color }}>{r.value}</span>
</div>
))}
</div>
</div>
</section>
<div style={{ display: "flex", alignItems: "center", gap: "22px", padding: "0 18px", marginTop: "10px", borderBottom: "1px solid var(--line-1)" }}>
{(v.modeTabs || []).map((t) => <button key={t.label} type="button" className={t.cls} onClick={t.pick} style={{ display: "flex", alignItems: "center", gap: "6px" }}>{t.label}</button>)}<QuickGuideButton strategy="arbitrage" />
</div>
<div style={css(v.bodyStyle)}>
{v.isAi ? (<>
<div style={{ display: "flex", gap: "10px", alignItems: "flex-start" }}>
<span style={{ flex: "0 0 auto", display: "flex", alignItems: "center", justifyContent: "center", width: "26px", height: "26px", borderRadius: "8px", background: "var(--raised-3)" }}>
<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 3.5l1.9 5 5 1.9-5 1.9-1.9 5-1.9-5-5-1.9 5-1.9z" /><path d="M18.5 15.5l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8z" /></svg>
</span>
{v.aiBusy ? (
<span role="status" style={{ display: "flex", alignItems: "center", gap: "8px", minHeight: "26px", fontSize: "13px", lineHeight: "1.5", color: "var(--ink-2)" }}>
<span className="cp__working__dots" aria-hidden="true"><span /><span /><span /></span>
{v.aiThinking}
</span>
) : (
<span style={{ fontSize: "13px", lineHeight: "1.5", color: "var(--ink-2)" }}>{v.aiIntro}</span>
)}
</div>
<button type="button" className="fl-btn fl-btn--secondary fl-btn--lg fl-btn--block" onClick={v.analyze} disabled={v.aiBusy || !!v.aiEmpty}>{v.analyzeLabel}</button>
{v.aiError ? <p role="status" style={{ margin: 0, fontSize: "13px", color: "var(--ink-2)" }}>{v.aiError}</p> : null}
{v.aiEmpty ? <p role="status" style={{ margin: 0, fontSize: "13px", color: "var(--ink-2)" }}>{v.aiEmpty}</p> : null}
{v.ai ? (
<div style={{ display: "flex", flexDirection: "column", gap: "14px", padding: "16px", border: "1px solid var(--line-2)", borderRadius: "12px", background: "var(--raised)", opacity: v.aiBusy ? 0.45 : 1, transition: "opacity 160ms" }}>
<div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
<span style={{ font: "700 15px/1.2 var(--font-sans)" }}>{v.ai.title}</span>
<span className="sol-tag" style={css(v.ai.levStyle)}>{v.ai.lev}</span>
<span style={{ flex: "1" }} />
{v.ai.isPick ? <span className="sol-tag" style={{ height: "18px", padding: "0 6px", fontSize: "10px", background: "rgb(134 220 87 / 0.14)", color: "#86dc57" }}>{"AI pick"}</span> : null}
</div>
<div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
<span style={{ font: "600 13px/1 var(--font-sans)" }}>{"Backtest"}</span>
<div style={{ display: "flex", alignItems: "flex-end", justifyContent: "space-between", gap: "8px" }}>
<span style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
<span className="sol-dotted" style={{ alignSelf: "flex-start", fontSize: "11px", color: "var(--ink-3)" }}>{"Backtest APR"}</span>
<span style={{ font: "700 26px/1 var(--font-sans)", color: v.ai.apr.startsWith('-') ? "var(--loss)" : "var(--profit)" }}>{v.ai.apr}</span>
</span>
<span style={{ display: "flex", flexDirection: "column", gap: "8px", alignItems: "flex-end" }}>
<span style={{ fontSize: "11px", color: "var(--ink-3)" }}>{v.ai.runtimeLabel}</span>
<span style={{ font: "600 15px/1 var(--font-sans)" }}>{v.ai.runtime}</span>
</span>
</div>
</div>
<button type="button" onClick={v.toggleDetails} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "0", border: "none", background: "none", cursor: "pointer", color: "var(--ink-1)", font: "600 13px/1 var(--font-sans)" }}>
{"Details"}
<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={css(v.detailsChevron)}><path d="M7 10l5 5 5-5" /></svg>
</button>
{v.showDetails ? (
<div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
{v.aiRead ? (
<div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
<p style={{ margin: 0, fontSize: "13px", lineHeight: "1.5", color: "var(--ink-1)" }}>{v.aiRead}</p>
<span style={{ fontSize: "11px", color: "var(--ink-3)" }}>{"AI read, valid until " + v.aiUntil + "."}</span>
</div>
) : null}
<div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: "8px", padding: "12px", borderRadius: "8px", background: "var(--raised-2)" }}>
{v.ai.dist.map((s) => (
<span key={s.label} style={css(s.cell)}>
<span style={{ fontSize: "11px", color: "var(--ink-3)" }}>{s.label}</span>
<span style={{ font: "600 14px/1 var(--font-sans)", color: s.color }}>{s.value}</span>
</span>
))}
</div>
<div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
{v.ai.rows.map((r) => (
<div key={r.label} style={{ display: "flex", justifyContent: "space-between", gap: "8px", fontSize: "12px" }}>
<span style={{ color: "var(--ink-3)" }}>{r.label}</span>
<span style={{ fontWeight: "600", color: r.color }}>{r.value}</span>
</div>
))}
</div>
</div>
) : null}
{/* As on Grid and Futures DCA: the setup goes to the Manual form, where the amount, the review and Hire Now live. */}
<button type="button" className="fl-btn fl-btn--block" onClick={v.useAi} style={css(v.useStyle)}>{"Use this setup"}</button>
</div>
) : null}
{v.more.length ? (
<div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
<span style={{ fontSize: "13px", color: "var(--ink-2)" }}>{"Want another setup? Pick one below."}</span>
<div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "10px" }}>
{v.more.map((x) => (
<button key={x.title} type="button" onClick={x.pick} style={{ display: "flex", flexDirection: "column", gap: "10px", padding: "14px", border: "1px solid var(--line-2)", borderRadius: "12px", background: "var(--raised)", color: "var(--ink-1)", textAlign: "left", cursor: "pointer" }}>
<span style={{ font: "700 13px/1.25 var(--font-sans)" }}>{x.title}</span>
<span style={{ fontSize: "12px", color: "var(--ink-3)" }}>{"Backtest APR "}<span style={{ color: x.apr.startsWith('-') ? "var(--loss)" : "var(--profit)", fontWeight: "600" }}>{x.apr}</span></span>
<span style={{ fontSize: "12px", color: "var(--ink-3)" }}>{x.runtimeLabel}{" "}<span style={{ color: "var(--ink-1)", fontWeight: "600" }}>{x.runtime}</span></span>
</button>
))}
</div>
</div>
) : null}
</>) : null}
{v.isManual ? <CarryTicket t={v.ticket} /> : null}
</div>
</aside>
</div>
<div className="sol-ticker">
<TickerScreen />
</div>
</div>
</>
    );
  }
}
