"use client";
// Generated from the Claude Design export "GridConfigure.dc.html" (2026-12-05) by dc2jsx.
// Hand-edited after generation: the chart and the header stats read live Phoenix data through
// /api/market. Backtest rows are keyed by market, exact geometry and leverage.
/* eslint-disable */
import { TokenMark } from "../market/MarketPicker";
import { requestAnalysis } from "../../lib/copilot/analyzeClient";
import { positiveSetups } from "../../lib/strategyPicks";
import React from "react";
import { UsdcAllocation } from "../UsdcAllocation";
import { RelatedStrategyCards } from "../RelatedStrategyCards";
import { DCLogic, css } from "./runtime";
import { backtestFor, gridPresets, pct as reportPct, readSetup } from "../../lib/backtests";
import { replayCatalog, replayFor } from "../../lib/marketplaceReplay";
import { WallpaperButton } from "../wallpaper/Wallpaper";
import { XNavLink } from "../XNavLink";
import { QuickGuideButton } from "../guide/QuickGuide";
import WalletButton from "../wallet/WalletButton";
import { availableUsdcLabel } from "../../lib/wallet/useAvailableUsdc";
import { DEFAULT_CHART_TIMEFRAME, freshTicker } from "../../lib/market/live";
import AgentModeTabs, { linkedMarket } from "../market/AgentModeTabs";
import AgentMarketMenu from "../market/AgentMarketMenu";
import { subscribeTickers, subscribeCandles, subscribeTradeMarkets, designTf, fmtUsdCompact, fmtPct, untilNextHour } from "../../lib/market/live";
import GridChart from "./GridChart";
import { GridOpenOrders, OpenOrdersCount } from "./GridOrders";
import { OwnerFundingTab } from "../OwnerFundingTab";
import TickerScreen from "./Ticker";
import { GridAgentsPanel } from "../../lib/agent/GridAgent";
import { gridDraft } from "../../lib/agent/draft";
import GridTicket from "./GridTicket";

const PRESETS = Object.fromEntries(gridPresets.map(p => [p.id, {
  title: p.label + ' range', label: p.label, sub: '±' + (p.halfWidthBps / 100) + '% · ' + (2*p.levelsPerSide) + ' grids',
  r: p.halfWidthBps / 10000, n: 2*p.levelsPerSide, days: 30, runtime: '30 days'
}]));
for (const row of replayCatalog) {
  if (row.strategy !== 'grid' || PRESETS[row.preset]) continue;
  const {halfWidthBps, gridCount} = row.params;
  if (!halfWidthBps || !gridCount) continue;
  const label = '±' + (halfWidthBps / 100) + '% · ' + gridCount + ' grids';
  PRESETS[row.preset] = { title: label, label, sub: 'Custom arithmetic range',
    r: halfWidthBps / 10000, n: gridCount, days: 30, runtime: '30 days' };
}
const quickPresets = gridPresets.map(p => p.id);
// The plane's Grid rules (docs/specs/grid.md sections 2 to 4; src/strategies/grid/config.ts): arithmetic lines only,
// 1x only (ruled 2026-12-04), 2 to 40 grids, a step of at least 0.25 % of the top line, the range between half and twice
// the mark with the mark inside it, 10 to 2,000 USDC. The plane's validator stays the authority; these only guide input.
export const GRID_RULES = { minGrids: 2, maxGrids: 40, minStepShare: 0.0025, minLowerOfMark: 0.5, maxUpperOfMark: 2, minUsdc: 10, maxUsdc: 2000 };
// Phoenix base lot decimals (live registry, 2026-12-06), used until /api/market/markets answers: one lot is 0.01 SOL,
// 0.01 HYPE, 0.001 ETH, 0.0001 BTC.
export const LOT_DECIMALS = { SOL: 2, HYPE: 2, ETH: 3, BTC: 4 };
// Auto-fill leaves this headroom for the price moving before the plane sizes the orders.
const FIT_HEADROOM = 1.02;
/** The plane's minimum for a grid (src/strategies/grid/plan.ts step 5): one lot per order, whole USDC, never below 10. */
export function gridMinUsdc(n, mark, lotDecimals) {
  if (!(n > 0 && mark > 0)) return GRID_RULES.minUsdc;
  return Math.max(GRID_RULES.minUsdc, Math.ceil(n * mark / 10 ** lotDecimals - 1e-9));
}
/** The most grids (2 to 40, at most `wanted`) that the 10 USDC minimum can carry at this price. */
export function gridsForMin(wanted, mark, lotDecimals) {
  const most = mark > 0 ? Math.floor(GRID_RULES.minUsdc * 10 ** lotDecimals / (mark * FIT_HEADROOM)) : wanted;
  return Math.max(GRID_RULES.minGrids, Math.min(wanted, GRID_RULES.maxGrids, most));
}
/** Lots per order as the plane sizes them (rounded down); 0 when the amount is too small. */
export function lotsPerOrder(amount, n, mark, lotDecimals) {
  return n > 0 && mark > 0 && amount > 0 ? Math.floor(amount * 10 ** lotDecimals / (n * mark) + 1e-9) : 0;
}

function evidence(market, preset, leverage) {
  const setup = { strategy: 'grid', market, preset, leverage };
  const replay = replayFor(setup);
  if (replay?.windows) {
    const w = replay.windows;
    return { replay, dist: { windows:w.count, positiveShare:w.winRate, mean:w.mean, median:w.median,
      p10:w.p10, worst:w.worst, best:w.best, returns:w.returns, stoppedShare:w.stoppedShare, stressWorst:w.stressWorst } };
  }
  const old = backtestFor(setup);
  return { replay:null, dist:old?.kind === 'grid' ? old.row : null };
}

export default class GridConfigureScreen extends DCLogic {
  constructor(props) {
    super(props);
    // Opens on Manual: its auto-fill fits the grid count to the 10 USDC minimum and sets the stops.
    this.state = { market: 'SOL', mode: 'manual', preset: 'standard', lower: '', upper: '', pendingRange: true, grids: '30', lev: 1, amount: '10', chart: 'chart', tf: DEFAULT_CHART_TIMEFRAME, kind: 'grid', pos: 'running', guide: false, adv: false, aiPick: null, aiBusy: false, aiError: '', stopLo: '', stopHi: '', stopAuto: true, hideOther: false, phoenixMicro: null, minMicro: null, details: false, rightW: 400, topH: 520, drag: null, agentsRunning: 0, ...props.initialSettings };
    this.TOTAL = 880;
    this.onAgentsRunning = (n) => { if (this.state.agentsRunning !== n) this.setState({ agentsRunning: n }); };
    // The deploy panel reports the USDC already in the Phoenix account and the plane's minimum for this setting.
    this.onDeployStatus = (s) => {
      const minMicro = s.minimumMicro ?? this.state.minMicro;
      if (this.state.phoenixMicro !== s.phoenixMicro || this.state.minMicro !== minMicro) this.setState({ phoenixMicro: s.phoenixMicro, minMicro });
    };
  }
  syncCandles() {
    this.unC?.();
    const market = this.state.market;
    const key = market + ':1h';
    this.unC = subscribeCandles(market, '1h', bars =>
      this.setState(prev => ({ bars: { ...prev.bars, [key]: bars } })));
  }
  componentDidUpdate(prevProps, prevState) {
    if (this.state.pendingRange && freshTicker(this.state.tickers, this.state.market)) {
      this.setState(this.renderVals().presetInputs(this.state.preset, this.state.market, !this.state.exactFill));
    }
    if (prevState.market !== this.state.market) {
      this.syncCandles();
    }
    // Ask AI shows only positive ranges that fit the maximum (aiPoolIds, set by the last render): open on the best one,
    // except a range a Marketplace link opened in Ask AI (aiLinked), which stays as linked.
    if (this.state.mode === 'ai') {
      const ids = this.aiPoolIds || [];
      const k = ids[0];
      if (k && PRESETS[k] && !ids.includes(this.state.preset) && this.state.preset !== this.state.aiLinked) {
        this.setState({ preset: k, ...this.renderVals().presetInputs(k, this.state.market) });
      }
    }
  }
  openSetup(setup, mode = 'manual') {
    if (setup?.strategy === 'grid' && PRESETS[setup.preset] && evidence(setup.market,setup.preset,setup.leverage).dist) {
      // A Marketplace link opens its tested range, with the grid count cut to what the 10 USDC minimum carries (the
      // review shows the plane's own backtest of exactly that setting).
      const inputs = this.renderVals().presetInputs(setup.preset, setup.market, true);
      // Grid runs at 1x only: a link to an archived 2x row opens the same range at 1x.
      this.setState({ ...inputs, market: setup.market, preset: setup.preset, lev: 1, stopAuto: true,
        mode, chart: 'chart', aiLinked: mode === 'ai' ? setup.preset : null });
    }
  }
  componentDidMount() {
    const market = this.props.initialSettings ? null : linkedMarket();
    if (market && market !== this.state.market) this.renderVals().setMarket({ target: { value: market } });
    const params = new URLSearchParams(window.location.search);
    const setup = readSetup(params);
    if (!this.props.initialSettings && setup) this.openSetup(setup, params.get('panel') === 'ai' ? 'ai' : 'manual');
    this.unTk = subscribeTickers((tickers) => this.setState({ tickers }));
    this.unM = subscribeTradeMarkets((markets) => this.setState({ markets }));
    // The plane's Grid limits: maxAmountMicro is the server's agent ceiling (the launcher's -MaxUsdc) when one is set.
    // Retried until the plane answers: the launcher opens this page while the plane is still starting.
    const loadLimits = (tries) => fetch('/api/agent/plane/strategies', { cache: 'no-store' }).then((r) => r.ok ? r.json() : Promise.reject(r.status)).then((body) => {
      const g = Array.isArray(body?.data) ? body.data.find((x) => x?.id === 'grid') : null;
      const max = Number(g?.maxAmountMicro) / 1e6;
      if (!(Number.isFinite(max) && max > 0)) throw Error('no grid limits');
      this.setState((prev) => ({ gridMaxUsdc: max, amount: !this.props.initialSettings && Number(prev.amount) > max ? String(max) : prev.amount }));
    }).catch(() => {
      if (tries > 0 && !this.gone) this.limitsRetry = setTimeout(() => loadLimits(tries - 1), 3000);
    });
    loadLimits(40);
    this.syncCandles();
    this.clock = setInterval(() => this.setState({ clock: Date.now() }), 1000);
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
    if (this.unTk) this.unTk();
    if (this.unM) this.unM();
    if (this.unF) this.unF();
    clearInterval(this.clock);
    window.removeEventListener('pointermove', this.onMove);
    window.removeEventListener('pointerup', this.onUp);
  }
  renderVals() {
    const st = this.state;
    const AVAIL = this.props.availableUsdc ?? null;
    const availableText = availableUsdcLabel(AVAIL);
    const phoenixUsdc = st.phoenixMicro == null ? null : Number(st.phoenixMicro) / 1e6;
    const FUNDS = AVAIL === null && phoenixUsdc === null ? null : (AVAIL ?? 0) + (phoenixUsdc ?? 0);
    // The largest amount this server deploys: the strategy maximum, or the plane's lower agent ceiling.
    const maxUsdc = Math.min(GRID_RULES.maxUsdc, st.gridMaxUsdc > 0 ? st.gridMaxUsdc : GRID_RULES.maxUsdc);
    const maxLabel = maxUsdc.toLocaleString('en-US') + ' USDC' + (maxUsdc < GRID_RULES.maxUsdc ? ' on this server' : '');
    const COIN = { BTC: '/assets/design/coin-btc.svg', ETH: '/assets/design/coin-eth.svg', SOL: '/assets/design/coin-sol.svg', HYPE: '/assets/design/coin-hype.svg' };
    const visiblePresets = quickPresets.includes(st.preset) ? quickPresets : [...quickPresets,st.preset];
    const REC = { SOL: 'standard', BTC: 'standard', ETH: 'wide', HYPE: 'tight' };
    const MAKER = 0.00005;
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
    const liveChange = tk ? fmtPct(tk.change24hPct) : '--';
    const fmtP = (v) => !Number.isFinite(v) ? '--' : v >= 1000 ? Math.round(v).toLocaleString('en-US') : v.toFixed(2);
    const tone = (s) => s.charAt(0) === '-' ? 'var(--loss)' : 'var(--profit)';
    const pctS = (v, dp) => (v > 0 ? '+' : '') + v.toFixed(dp === undefined ? 1 : dp) + '%';
    // The price and its 24h change follow the sign of the change (they were always red).
    const m = { id, coin: COIN[id], price: fmtP(d.price), change: liveChange, color: liveChange === '--' ? 'var(--ink-3)' : liveChange.charAt(0) === '-' ? 'var(--loss)' : 'var(--profit)' };
    const stats = [
      { label: 'Mark', value: fmtP(d.price), color: 'var(--ink-1)' },
      { label: 'Index', value: fmtP(d.index), color: 'var(--ink-1)' },
      { label: 'Funding / Countdown', value: d.funding + ' / ' + untilNextHour(st.clock || Date.now()), color: tone(d.funding) },
      { label: '24h high', value: fmtP(d.hi), color: 'var(--ink-1)' },
      { label: '24h low', value: fmtP(d.lo), color: 'var(--ink-1)' },
      { label: '24h volume (USDC)', value: d.vol, color: 'var(--ink-1)' }
    ];

    // Grid math (code, not the model): levels, step, profit per grid and the stop 2 steps outside.
    const gridOf = (lo, hi, n, geo) => {
      if (!(lo > 0 && hi > lo && Number.isInteger(n) && n >= GRID_RULES.minGrids && n <= GRID_RULES.maxGrids)) return null;
      const ratio = Math.pow(hi / lo, 1 / n);
      const step = (hi - lo) / n;
      const levels = Array.from({ length: n + 1 }, (_, i) => geo ? lo * Math.pow(ratio, i) : lo + step * i);
      const pMin = geo ? ratio - 1 : step / hi, pMax = geo ? ratio - 1 : step / lo;
      return { lo, hi, n, geo, levels, slLo: geo ? lo / ratio / ratio : lo - 2 * step, slHi: geo ? hi * ratio * ratio : hi + 2 * step, pMin: pMin - 2 * MAKER, pMax: pMax - 2 * MAKER, pAvg: (pMin + pMax) / 2 - 2 * MAKER };
    };
    const presetGrid = (k, mk) => { const p = PRESETS[k], px = freshTicker(st.tickers, mk || id)?.markPrice ?? NaN; return gridOf(px * (1 - p.r), px * (1 + p.r), p.n, false); };
    const isAi = st.mode === 'ai';
    const lotDecOf = (mk) => { const meta = (st.markets || []).find((x) => x.symbol === mk); return meta && Number.isInteger(meta.lotDecimals) && meta.lotDecimals >= 0 ? meta.lotDecimals : (LOT_DECIMALS[mk] ?? 2); };
    // The preset's range around the mark. With fit (the default), the grid count is cut to what 10 USDC can carry, so an
    // auto-filled setting always starts from the 10 USDC minimum; a Marketplace link keeps its tested count (fit false).
    const fillManual = (k, mk, fit = true) => {
      const m2 = mk || id, g = presetGrid(k, mk), r2 = (v) => m2 === 'BTC' ? String(Math.round(v)) : v.toFixed(2);
      if (!g) return { lower: '', upper: '', pendingRange: true, grids: String(PRESETS[k].n), exactFill: !fit };
      const n = fit ? gridsForMin(g.n, freshTicker(st.tickers, m2)?.markPrice ?? NaN, lotDecOf(m2)) : g.n;
      return { pendingRange: false, presetLower: r2(g.lo), presetUpper: r2(g.hi), lower: r2(g.lo), upper: r2(g.hi), grids: String(n), exactFill: !fit };
    };
    const pk = PRESETS[st.preset];
    // The model's pick from Analyze, while it is valid (30 minutes) and for this market. "AI pick" marks only that.
    const pickNow = st.aiPick && st.aiPick.market === id && (st.clock || Date.now()) < st.aiPick.expiresAtLocal ? st.aiPick : null;
    const shownPick = !!pickNow && pickNow.preset === st.preset;
    const aiG = presetGrid(st.preset);
    const lo = parseFloat(st.lower), hi = parseFloat(st.upper), n = parseInt(st.grids, 10);
    const manG = gridOf(lo, hi, n, false);
    const G = isAi ? aiG : manG;
    const lev = 1;
    const lotDec = lotDecOf(id);
    const minUsdc = gridMinUsdc(G ? G.n : NaN, d.price, lotDec);
    const profitTxt = (g) => !g ? '--' : (g.pMin * 100).toFixed(2) + '% - ' + (g.pMax * 100).toFixed(2) + '%';

    const gridsHint = 'Grids: ' + GRID_RULES.minGrids + ' to ' + GRID_RULES.maxGrids;
    let rangeHint = '';
    if (st.lower === '' || st.upper === '' || !isFinite(lo) || !isFinite(hi)) rangeHint = 'Enter both prices';
    else if (lo <= 0 || hi <= lo) rangeHint = 'Lower must be below upper';
    else if (!(Number.isInteger(n) && n >= GRID_RULES.minGrids && n <= GRID_RULES.maxGrids)) rangeHint = gridsHint;
    else if ((hi - lo) / n / hi < GRID_RULES.minStepShare) rangeHint = 'Too many grids for this range: each step must be at least 0.25% of the price';
    else if (Number.isFinite(d.price) && (lo < d.price * GRID_RULES.minLowerOfMark || hi > d.price * GRID_RULES.maxUpperOfMark)) rangeHint = 'Keep the range between half and twice the price (' + fmtP(d.price * GRID_RULES.minLowerOfMark) + ' to ' + fmtP(d.price * GRID_RULES.maxUpperOfMark) + ')';
    else if (Number.isFinite(d.price) && (d.price <= lo + (hi - lo) / n / 2 || d.price >= hi - (hi - lo) / n / 2)) rangeHint = 'The price ' + fmtP(d.price) + ' must be inside the range, with at least one grid line on each side';
    const rangeWarn = false;
    // Manual tab: the stop is always on. It starts 2 steps outside each edge (the plane's default, STOP_STEPS = 2 in
    // src/strategies/grid/config.ts, and the backtests' rule) and follows the range until the user types a stop.
    const stopDec = id === 'BTC' ? 0 : 2;
    const floorTo = (x) => Math.floor(x * 10 ** stopDec + 1e-9) / 10 ** stopDec;
    const ceilTo = (x) => Math.ceil(x * 10 ** stopDec - 1e-9) / 10 ** stopDec;
    let autoStops = null;
    if (manG) {
      let aLo = floorTo(manG.slLo);
      const aHi = ceilTo(manG.slHi);
      if (!(aLo > 0)) aLo = floorTo(manG.lo / 2);
      if (aLo > 0 && aLo < manG.lo && aHi > manG.hi) autoStops = { lo: aLo.toFixed(stopDec), hi: aHi.toFixed(stopDec) };
    }
    const stopLoT = st.stopAuto ? (autoStops ? autoStops.lo : '') : st.stopLo;
    const stopHiT = st.stopAuto ? (autoStops ? autoStops.hi : '') : st.stopHi;
    const sLo = parseFloat(stopLoT), sHi = parseFloat(stopHiT);
    const stopNum = (t) => /^\d{1,12}(\.\d{1,6})?$/.test(t.trim());
    let stopHint = '';
    if (stopLoT !== '' && (!stopNum(stopLoT) || !(sLo > 0))) stopHint = 'Enter the lower stop as a price';
    else if (stopHiT !== '' && !stopNum(stopHiT)) stopHint = 'Enter the upper stop as a price';
    else if (manG && stopLoT !== '' && sLo >= manG.lo) stopHint = 'The lower stop must be below ' + fmtP(manG.lo);
    else if (manG && stopHiT !== '' && sHi <= manG.hi) stopHint = 'The upper stop must be above ' + fmtP(manG.hi);
    const stopsMissing = stopLoT.trim() === '' || stopHiT.trim() === '';

    // Chart with grid overlay
    const totalH = this.TOTAL;
    const topH = Math.min(st.topH, totalH - 220);
    const dragging = !!st.drag;
    const rootStyle = 'min-height: 100vh; display: flex; flex-direction: column; background: var(--void); color: var(--ink-1); font-family: var(--font-sans);' + (dragging ? ' user-select: none; cursor: ' + (st.drag === 'v' ? 'col-resize' : 'row-resize') + ';' : '');
    const termStyle = 'display: grid; grid-template-columns: minmax(0, 1fr) 6px ' + st.rightW + 'px; min-width: 0; border-bottom: 1px solid var(--line-1)';
    const chartStyle = 'display: flex; flex-direction: column; height: ' + topH + 'px; min-height: 0';
    const posStyle = 'display: flex; flex-direction: column; height: ' + (totalH - 6 - topH) + 'px; min-height: 0';
    // Fills the row the chart column sets and scrolls inside it (a fixed height left an empty strip below).
    const sideStyle = 'display: flex; flex-direction: column; align-self: stretch; contain: size; overflow-y: auto; border-left: 1px solid var(--line-1); min-width: 0';
    const bodyStyle = isAi ? 'display: flex; flex-direction: column; gap: 18px; padding: 16px 18px 22px' : 'display: flex; flex-direction: column; flex: 1 0 auto';
    const tab = (on) => 'sol-tab' + (on ? ' sol-tab--on' : '');
    const chartTabs = [['chart', 'Chart'], ['backtest', 'Backtest outcomes']].map(([k, label]) => ({ label, cls: tab(st.chart === k), pick: () => this.setState({ chart: k }) }));
    const tfs = ['5m', '15m', '1H', '4H', '1D', '1W'].map((t) => ({ label: t, pick: () => this.setState({ tf: t }), style: 'height: 24px; padding: 0 7px; border: none; border-radius: 4px; cursor: pointer; font: 600 11px/1 var(--font-sans); background: transparent; color: ' + (st.tf === t ? 'var(--ink-1)' : 'var(--ink-3)') }));

    const levels = G ? [
      ...G.levels.filter((_, i) => i % Math.ceil(G.levels.length / 40) === 0).map(price => ({ price, color: price < d.price ? '#358763' : '#a3545b' })),
      { price: G.lo, title: 'Low', color: '#86dc57' }, { price: G.hi, title: 'High', color: '#86dc57' },
      ...(isAi ? [G.slLo, G.slHi] : [sLo > 0 ? sLo : NaN, sHi > 0 ? sHi : NaN]).filter(Number.isFinite).map(price => ({ price, title: 'SL', color: '#e5484d' })),
    ] : [];

    const lookup = (market, preset, leverage) => evidence(market, preset, leverage).dist;
    const exactRange = isAi || (Number(st.grids) === pk.n && (st.pendingRange ||
      (st.lower !== '' && st.upper !== '' && Number(st.lower) === Number(st.presetLower) && Number(st.upper) === Number(st.presetUpper))));
    const {dist,replay} = exactRange ? evidence(id, st.preset, lev) : {dist:null,replay:null};
    const distributionMetrics = dist ? [['Win rate', reportPct(dist.positiveShare)], ['Median 30d', reportPct(dist.median,true)],
      ['Worst 10%', reportPct(dist.p10,true)], ['Worst', reportPct(dist.worst,true)]] : [];
    const metrics = replay ? [
      ['Net backtest APR', reportPct(replay.apr,true)], ['Net PnL · 330d', reportPct(replay.netReturn,true)],
      ['Mean 30d', reportPct(dist.mean,true)], ['Stress worst', dist.stressWorst == null ? '--' : reportPct(dist.stressWorst,true)],
      ...distributionMetrics,
    ] : distributionMetrics;
    const counts = Array(18).fill(0);
    const low = dist ? Math.floor(dist.worst * 100) : 0, high = dist ? Math.ceil(dist.best * 100) : 1;
    const width = (high - low || 1)/counts.length;
    for (const value of dist?.returns ?? []) counts[Math.min(17,Math.max(0,Math.floor((value*100-low)/width)))]++;
    const tallest = Math.max(1,...counts);
    const bt = {
      caption: replay ? '2026 replay · 11 consecutive campaigns · ' + dist.windows + ' overlapping 30d windows · ' + lev +
        'x · stop 2 steps out · DD at campaign closes ' + reportPct(replay.campaignCloseDrawdown) + ' · Binance / Hyperliquid' :
        dist ? 'Archived run · ' + dist.windows + ' × 30d · ' + lev + 'x · stop 2 steps out · Binance / Hyperliquid' +
        (dist.offered ? '' : ' · research only') : 'No backtest available for this setup.',
      stats: metrics.map(([label,value]) => ({label,value,color: value.startsWith('-') ? 'var(--loss)' : 'var(--ink-1)'})),
      ticks: dist ? [0,1,2,3].map(i => (low + i*(high-low)/3).toFixed(1) + '%') : [],
      bins: dist ? counts.map((count,i) => ({
        tip: (low+i*width).toFixed(2) + '% to ' + (low+(i+1)*width).toFixed(2) + '%: ' + count + ' windows',
        style: 'flex: 1; min-width: 0; height: ' + (100*count/tallest) + '%; background: ' +
          (low+i*width < 0 ? 'var(--loss)' : 'var(--profit)')
      })) : []
    };
    const median = (market, preset, leverage) => { const r = lookup(market,preset,leverage); return r ? reportPct(r.median,true) : 'No backtest yet'; };
    const pickPreset = k => this.setState({ preset:k, ...fillManual(k) });
    const presetPills = visiblePresets.map((k) => ({ label: PRESETS[k].label, cls: 'sol-pill' + (st.preset === k ? ' sol-pill--on' : ''), pick: () => pickPreset(k) }));

    // Settings
    const modeTabs = [['ai', 'Ask AI'], ['manual', 'Manual']].map(([k, label]) => ({ label, cls: tab(st.mode === k), pick: () => this.setState({ mode: k }) }));
    const chip = (on) => 'display: flex; flex-direction: column; align-items: center; gap: 4px; padding: 9px 4px; border-radius: 8px; cursor: pointer; font: 600 12px/1 var(--font-sans); border: 1px solid ' + (on ? 'var(--ink-1)' : 'var(--line-2)') + '; background: ' + (on ? 'var(--ink-1)' : 'transparent') + '; color: ' + (on ? 'var(--ink-inverse)' : 'var(--ink-2)');
    const presetBtns = visiblePresets.map((k) => ({ label: PRESETS[k].label, sub: PRESETS[k].sub, on: st.preset === k ? 'true' : 'false', style: chip(st.preset === k), pick: () => pickPreset(k) }));
    const ai = {
      apr: median(id,st.preset,1), runtime: pk.runtime, runtimeLabel: 'Window', title: pk.title, lev: '1x', isPick: shownPick,
      levStyle: 'height: 18px; padding: 0 6px; font-size: 10px; background: rgb(134 220 87 / 0.14); color: #86dc57',
      dist: bt.stats.map(stat => ({ ...stat, cell: 'display: flex; flex-direction: column; gap: 7px' })),
      rows: [
        { label: 'Price range', value: fmtP(aiG?.lo) + ' - ' + fmtP(aiG?.hi), color: 'var(--ink-1)' },
        { label: 'Grids', value: pk.n + ' · arithmetic', color: 'var(--ink-1)' },
        { label: 'Profit per grid', value: profitTxt(aiG), color: 'var(--profit)' },
        { label: 'Stop-loss', value: fmtP(aiG?.slLo) + ' / ' + fmtP(aiG?.slHi), color: 'var(--loss)' },
        { label: 'Leverage', value: '1x', color: 'var(--ink-1)' }
      ]
    };
    // Ask AI: only ranges with a positive 2026 backtest (median 30-day result above zero; lib/strategyPicks.ts) whose
    // minimum amount (grids x mark x lot size) fits this server's maximum, so the pick can be deployed as shown.
    // The cap is the server's maximum, or the USDC the owner holds when that is lower (and enough for a grid at all).
    const capUsdc = FUNDS !== null && FUNDS >= GRID_RULES.minUsdc ? Math.min(maxUsdc, FUNDS) : maxUsdc;
    const presetMin = (k) => gridMinUsdc(PRESETS[k].n, d.price, lotDec);
    const fitsMax = (k) => presetMin(k) <= capUsdc;
    const gridPos = positiveSetups('grid', id, 100).filter((r) => PRESETS[r.preset]);
    // When no range fits the owner's USDC, Analyze still recommends among those inside the server's limits
    // (operator, 2026-12-08); the Manual form then shows the minimum to deposit.
    const fitsHolding = gridPos.filter((r) => fitsMax(r.preset));
    const aiPool = (fitsHolding.length ? fitsHolding : gridPos.filter((r) => presetMin(r.preset) <= maxUsdc)).slice(0, 8);
    this.aiPoolIds = aiPool.map((r) => r.preset);
    const more = aiPool.filter((r) => r.preset !== st.preset).slice(0, 2).map((r) => ({ title: PRESETS[r.preset].title, apr: median(id,r.preset,1), runtime: PRESETS[r.preset].runtime, runtimeLabel: 'Window', pick: () => pickPreset(r.preset) }));
    const maxPick = FUNDS === null ? null : Math.min(maxUsdc, Math.floor(FUNDS * 100) / 100);
    const quick = [['10', 10], ['20', 20], ['50', 50], ['Max', maxPick]].map(([label, v]) => ({ label, disabled: v === null || v > maxUsdc || (FUNDS !== null && v > FUNDS), pick: () => this.setState({ amount: String(v) }), style: 'height: 32px; border: none; border-radius: 8px; cursor: pointer; font: 600 12px/1 var(--font-sans); background: ' + (parseFloat(st.amount) === v ? 'var(--ink-1)' : 'var(--raised-3)') + '; color: ' + (parseFloat(st.amount) === v ? 'var(--ink-inverse)' : 'var(--ink-1)') }));
    // Analyze: the server reads the market and the backtests, the model picks one range, code builds its lines.
    const analyze = async () => {
      if (st.aiBusy || !aiPool.length) return;
      const market = id, allowed = aiPool.map((r) => r.preset);
      this.setState({ aiBusy: true, aiError: '' });
      const res = await requestAnalysis({ kind: 'strategy', strategy: 'grid', market, allowed });
      if (this.state.market !== market) { this.setState({ aiBusy: false }); return; }
      if (!res.ok) { this.setState({ aiBusy: false, aiError: res.message }); return; }
      const k = res.data.pick.preset;
      if (!PRESETS[k] || !allowed.includes(k)) { this.setState({ aiBusy: false, aiError: 'The analysis is unavailable right now. Try again in a minute.' }); return; }
      this.setState({ aiBusy: false, preset: k, ...fillManual(k), details: false,
        aiPick: { market, preset: k, read: res.data.read, expiresAtLocal: res.expiresAtLocal } });
    };
    // Arithmetic lines and 1x only: the plane's plan has no geometric spacing and its validator refuses any other leverage.
    const levBtns = [1].map((x) => ({ label: x + 'x', on: 'true', pick: () => {}, style: chip(true).replace('flex-direction: column; ', '') }));
    const manual = { profit: profitTxt(manG), slLo: manG ? fmtP(manG.slLo) : '--', slHi: manG ? fmtP(manG.slHi) : '--' };

    const amt = parseFloat(st.amount);
    // The wallet balance does not cap the amount: USDC already in the Phoenix account counts, and the plane checks the
    // wallet for the shortfall when it prepares the start.
    // Both balances known: the amount may not exceed wallet plus Phoenix account. The plane's own minimum for this
    // setting (one lot per order) is shown and enforced by its validator, so a stale figure never blocks the check.
    const fundsKnown = AVAIL !== null && phoenixUsdc !== null;
    const amtOk = isFinite(amt) && amt >= minUsdc && amt <= maxUsdc && !(fundsKnown && amt > FUNDS + 1e-9);
    let amtHint = '';
    if (st.amount !== '' && !isFinite(amt)) amtHint = 'Enter an amount in USDC';
    else if (isFinite(amt) && amt < minUsdc) amtHint = 'Minimum ' + minUsdc + ' USDC' + (G && minUsdc > GRID_RULES.minUsdc ? ' for ' + G.n + ' grids' : '');
    else if (isFinite(amt) && amt > maxUsdc) amtHint = 'Maximum ' + maxLabel;
    else if (fundsKnown && isFinite(amt) && amt > FUNDS + 1e-9) amtHint = 'Above your USDC (wallet and Phoenix account)';
    const amtNote = '';
    const pct = FUNDS > 0 && isFinite(amt) ? Math.max(0, Math.min(100, Math.round(amt / FUNDS * 100))) : 0;
    const lots = amtOk && G && tk ? lotsPerOrder(amt, G.n, d.price, lotDec) : 0;
    const qtyOrder = lots ? (lots / 10 ** lotDec).toFixed(lotDec) + ' ' + id : '--';
    const allOrders = lots ? (lots * G.n * d.price / 10 ** lotDec).toFixed(2) + ' USDC' : '--';
    const sums = [
      { label: 'Available', value: availableText, cls: '' },
      { label: 'Qty per order', value: qtyOrder, cls: 'sol-dotted' },
      { label: 'Order size', value: amtOk ? (amt * lev).toFixed(2) + ' USDC' : '--', cls: 'sol-dotted' },
    ];

    // Real agents come from the plane (GET /v1/owners/:owner/agents) through GridAgentsPanel; it reports the count.
    const runningN = st.agentsRunning || 0;
    const hasRunning = runningN > 0;
    const posTabs = [['running', 'Running'], ['history', 'History'], ['orders', <>{'Open orders'}<OpenOrdersCount market={st.hideOther ? id : null} /></>], ['funding', 'Funding']].map(([k, label]) => ({ label, cls: 'sol-pill' + (st.pos === k ? ' sol-pill--on' : ''), pick: () => this.setState({ pos: k }) }));

    // The draft the plane validates (code parses every number from the user's input; leverage is always 1).
    let deployHint = null;
    if (!tk || !G) deployHint = 'Waiting for the market price.';
    else if (!isAi && rangeHint) deployHint = rangeHint;
    else if (!isAi && (stopHint || stopsMissing)) deployHint = stopHint || 'Enter both stop prices.';
    else if (amtHint || !amtOk) deployHint = amtHint || 'Enter an amount in USDC';
    const r2 = (v) => id === 'BTC' ? String(Math.round(v)) : v.toFixed(2);
    const deployDraft = deployHint ? null : gridDraft({ mode: st.mode, market: id, preset: st.preset,
      lower: isAi ? r2(G.lo) : st.lower, upper: isAi ? r2(G.hi) : st.upper, grids: isAi ? String(G.n) : st.grids, amount: st.amount,
      stopLower: stopLoT, stopUpper: stopHiT });
    if (!deployHint && !deployDraft) deployHint = 'Check the prices, grids and amount.';

    const clampW = (w) => Math.max(320, Math.min(620, w));
    const clampH = (h) => Math.max(260, Math.min(totalH - 220, h));
    const setMarketTo = (k) => { const pre = st.mode === 'ai' ? REC[k] : st.preset; this.setState(Object.assign({ market: k, preset: pre, lev: 1, stopLo: '', stopHi: '', stopAuto: true, minMicro: null }, fillManual(pre, k))); };
    const inCls = (bad) => 'fl-input fl-input--with-suffix' + (bad ? ' fl-input--invalid' : '');
    return {
      presetInputs: fillManual, m, stats, rootStyle, termStyle, chartStyle, posStyle, sideStyle,
      chartTabs, tfs, levels, chartTf: CHART_TF, bt, presetPills,
      isChart: st.chart === 'chart', isBacktest: st.chart === 'backtest',
      availableText, sliderDisabled: !(AVAIL > 0), runningN, posTabs,
      hasRunning, posTab: st.pos === 'history' ? 'history' : st.pos === 'orders' ? 'orders' : st.pos === 'funding' ? 'funding' : 'running', onAgentsRunning: this.onAgentsRunning,
      hideOther: st.hideOther, toggleHideOther: () => this.setState({ hideOther: !st.hideOther }),
      // An agent's market in the table shows that market's chart and form here.
      pickAgentMarket: (k) => { if (k !== id) setMarketTo(k); this.setState({ chart: 'chart' }); },
      marketOpts: ['SOL', 'BTC', 'ETH', 'HYPE'].map((k) => ({ id: k })),
      setMarket: (e) => setMarketTo(e.target.value),
      modeTabs, isAi, isManual: !isAi,
      analyze, aiBusy: st.aiBusy, aiError: st.aiError, analyzeLabel: st.aiBusy ? 'Reading ' + id : 'Analyze ' + id,
      aiThinking: 'Reading ' + id + ': trend, volatility, funding and the backtests',
      aiEmpty: aiPool.length ? '' : 'No Grid range on ' + id + ' with a positive 2026 backtest fits ' + (capUsdc < maxUsdc ? 'your ' + (Math.floor(capUsdc * 100) / 100).toFixed(2) + ' USDC' : 'the ' + maxLabel + ' maximum') + '.',
      aiRead: shownPick ? pickNow.read : null,
      aiUntil: shownPick ? new Date(pickNow.expiresAtLocal).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '',
      presetBtns, ai, more, quick,
      aiIntro: 'Analyze reads trend, volatility and funding on ' + id + '-PERP and picks from the ranges below.',
      showDetails: st.details, toggleDetails: () => this.setState({ details: !st.details }), detailsChevron: st.details ? 'transform: rotate(180deg)' : '',
      aiCreateStyle: 'height: 44px; background: var(--brand); color: var(--ink-inverse); font-weight: 600',
      editManual: () => this.setState(Object.assign({ mode: 'manual', lev: 1, stopAuto: true }, fillManual(st.preset))),
      // Ask AI's "Use this setup": the range exactly as backtested (no grid-count fitting), and an amount that meets its
      // minimum within the cap. The Manual form shows the review and Hire Now.
      useAi: () => {
        const k = st.preset, min = presetMin(k), now = Number(st.amount);
        const amount = Number.isFinite(now) && now >= min && now <= capUsdc ? st.amount : String(Math.min(capUsdc, min));
        this.setState(Object.assign({ mode: 'manual', lev: 1, stopAuto: true, amount }, fillManual(k, id, false)));
      },
      autoFill: () => this.setState({ ...fillManual(st.preset), stopAuto: true, ...(isFinite(amt) && amt >= GRID_RULES.minUsdc ? (amt > maxUsdc ? { amount: String(maxUsdc) } : {}) : { amount: String(GRID_RULES.minUsdc) }) }),
      lower: st.lower, upper: st.upper, grids: st.grids,
      loCls: inCls(!!rangeHint && rangeHint !== gridsHint), hiCls: inCls(!!rangeHint && rangeHint !== gridsHint), gridsCls: inCls(rangeHint === gridsHint),
      gridsLimit: GRID_RULES.minGrids + ' - ' + GRID_RULES.maxGrids, amountPlaceholder: GRID_RULES.minUsdc + ' - ' + GRID_RULES.maxUsdc.toLocaleString('en-US'),
      setLower: (e) => this.setState({ pendingRange: false, lower: e.target.value }),
      setUpper: (e) => this.setState({ pendingRange: false, upper: e.target.value }),
      setGrids: (e) => this.setState({ grids: e.target.value, pendingRange: false }),
      rangeBad: !!rangeHint, rangeHint, rangeWarn, rangeWarnText: 'Price ' + fmtP(d.price) + ' is outside the range. Orders sit on one side until price enters.',
      levBtns, manual,
      investLabel: isAi ? 'Investment' : '4. Investment',
      amount: st.amount, pct, sums,
      amtCls: inCls(!!amtHint), amtBad: !!amtHint, amtHint, amtNote,
      setAmount: (e) => this.setState({ amount: e.target.value }),
      setPct: (e) => FUNDS > 0 && this.setState({ amount: String(Math.floor(FUNDS * Number(e.target.value) * 10000) / 1e6) }),
      showAdv: st.adv, toggleAdv: () => this.setState({ adv: !st.adv }), advChevron: st.adv ? 'transform: rotate(180deg)' : '',
      deployDraft, deployHint, createOff: !!deployHint, bodyStyle,
      ticket: {
        available: FUNDS === null ? '--' : (Math.floor(FUNDS * 100) / 100).toFixed(2), depositHref: '/trade/' + id.toLowerCase() + '/manual',
        lower: st.lower, upper: st.upper, grids: st.grids, gridsLimit: GRID_RULES.minGrids + ' - ' + GRID_RULES.maxGrids, rangeHint, mark: fmtP(d.price),
        amount: st.amount, pct, sliderDisabled: !(FUNDS > 0), amtHint,
        minText: 'Min ' + minUsdc.toFixed(2) + ' USDC', maxText: 'Max ' + (FUNDS === null ? maxUsdc.toFixed(2) : Math.min(maxUsdc, Math.floor(FUNDS * 100) / 100).toFixed(2)) + ' USDC',
        stopLo: stopLoT, stopHi: stopHiT, stopHint,
        rows: [['Profit per grid', profitTxt(manG)], ['Qty per order', qtyOrder], ['All orders', allOrders]],
        draft: deployDraft, deployHint,
        setLower: (t) => this.setState({ pendingRange: false, lower: t }), setUpper: (t) => this.setState({ pendingRange: false, upper: t }),
        setGrids: (t) => this.setState({ grids: t, pendingRange: false }), autoFill: () => this.setState({ ...fillManual(st.preset), stopAuto: true, ...(isFinite(amt) && amt >= GRID_RULES.minUsdc ? (amt > maxUsdc ? { amount: String(maxUsdc) } : {}) : { amount: String(GRID_RULES.minUsdc) }) }),
        setAmount: (t) => this.setState({ amount: t }),
        setPct: (p) => { if (FUNDS > 0) this.setState({ amount: p ? (Math.floor(Math.min(FUNDS, maxUsdc) * p) / 100).toFixed(2) : '' }); },
        // Typing a stop freezes both at what the form shows, so the other one stops following the range.
        setStopLo: (t) => this.setState({ stopAuto: false, stopLo: t, stopHi: stopHiT }), setStopHi: (t) => this.setState({ stopAuto: false, stopHi: t, stopLo: stopLoT }),
        onStatus: this.onDeployStatus,
      },
      showGuide: st.guide, toggleGuide: () => this.setState({ guide: !st.guide }),
      startV: (e) => { this.dragInfo = { kind: 'v', x: e.clientX, w: st.rightW }; this.setState({ drag: 'v' }); e.preventDefault(); },
      startH: (e) => { this.dragInfo = { kind: 'h', y: e.clientY, h: topH }; this.setState({ drag: 'h' }); e.preventDefault(); },
      keyV: (e) => { if (e.key === 'ArrowLeft') this.setState({ rightW: clampW(st.rightW + 24) }); if (e.key === 'ArrowRight') this.setState({ rightW: clampW(st.rightW - 24) }); },
      keyH: (e) => { if (e.key === 'ArrowUp') this.setState({ topH: clampH(topH - 24) }); if (e.key === 'ArrowDown') this.setState({ topH: clampH(topH + 24) }); }
    };
  }

  render() {
    const v = (this.renderVals ? this.renderVals() : null) || {};
    return (
<>
<style dangerouslySetInnerHTML={{ __html: "\nbody{margin:0;background:#15191d}\na:not(.fl-btn){color:#86dc57}a:not(.fl-btn):hover{color:#9ce676}\n.fl-btn{transition:background-color 140ms,box-shadow 160ms,transform 160ms,filter 140ms,color 140ms}\na.fl-btn--primary,a.fl-btn--primary:hover,a.fl-btn--primary:visited{color:var(--action-primary-fg)}\n.fl-btn--primary:hover:not(:disabled){background:#9ce676;box-shadow:0 0 0 3px rgb(134 220 87 / 0.18),0 8px 22px -8px rgb(134 220 87 / 0.65);transform:translateY(-1px)}\n.fl-btn--lg.fl-btn--block:not(.fl-btn--primary):not(.fl-btn--secondary):hover:not(:disabled){filter:brightness(1.1);box-shadow:0 8px 22px -10px rgb(0 0 0 / 0.7);transform:translateY(-1px)}\n.fl-btn:active:not(:disabled){transform:none;box-shadow:none;filter:none}\n.fl-btn--secondary:hover:not(:disabled){border-color:var(--ink-3)}\n.cd-split{background:transparent;border:none;padding:0;transition:background-color 130ms}\n.cd-split:hover,.cd-split:focus-visible{background:rgb(134 220 87 / 0.35);outline:none}\n.gc-link{border:none;background:none;padding:0;cursor:pointer;font:500 12px/1 var(--font-sans);color:#86dc57}\n.gc-link:hover{color:#9ce676}\n@media (max-width:960px){.cd-term{grid-template-columns:1fr !important}.cd-split{display:none}.cd-side{border-left:none !important;border-top:1px solid rgb(255 255 255 / 0.07)}}\n" }} />
{" "}
{" "}
<div className="sol-agent-root" style={css(v.rootStyle)}>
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
<a href="/" className="fl-navlink fl-navlink--active" style={{ display: "flex", alignItems: "center", height: "28px", padding: "0 10px", borderRadius: "6px", font: "500 13px/1 var(--font-sans)", color: "var(--brand)", textDecoration: "none" }}>
{"Marketplace"}
</a>
{" "}
<a href="/trade/sol" className="fl-navlink" style={{ display: "flex", alignItems: "center", height: "28px", padding: "0 10px", borderRadius: "6px", font: "500 13px/1 var(--font-sans)", color: "var(--text-muted)", textDecoration: "none" }}>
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
<div style={{ position: "relative", zIndex: "30", display: "flex", flexWrap: "wrap", alignItems: "center", gap: "10px 28px", padding: "10px 20px", borderBottom: "1px solid var(--line-1)", whiteSpace: "nowrap" }}>
{" "}
<div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
{" "}
<a href="/" className="fl-iconbtn fl-iconbtn--bordered" aria-label="Back to marketplace" style={{ textDecoration: "none" }}>
<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
<path d="M14 7l-5 5 5 5" />
</svg>
</a>
{" "}
<TokenMark symbol={v.m.id} logo={v.m.coin} size={28} />
{" "}
<div style={{ position: "relative", display: "flex", flexDirection: "column", gap: "5px" }}>
{" "}
<span style={{ display: "flex", alignItems: "center", gap: "6px" }}>
<span style={{ font: "700 15px/1 var(--font-sans)" }}>
{v.m.id}{"-PERP"}
</span>
<span className="sol-tag" style={{ height: "17px", padding: "0 5px", fontSize: "10px", color: "#FFFFFF", backgroundColor: "#3A3F43" }}>
{"Perp"}
</span>
<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ color: "var(--ink-3)" }}>
<path d="M7 10l5 5 5-5" />
</svg>
</span>
{" "}
<span style={{ fontSize: "11px", color: "var(--ink-3)" }}>
{"Futures Grid · Phoenix"}
</span>
{" "}
<AgentMarketMenu current={v.m.id} onPick={(k) => v.setMarket({ target: { value: k } })} />
{" "}
</div>
{" "}
</div>
{" "}
<div style={{ display: "flex", flexDirection: "column", gap: "5px" }}>
{" "}
<span style={{ font: "700 17px/1 var(--font-sans)", color: v.m.color }}>
{v.m.price}
</span>
{" "}
<span style={{ fontSize: "11px", color: v.m.color }}>
{v.m.change}
</span>
{" "}
</div>
{" "}
{(v.stats || []).map((s, __i0) => (<React.Fragment key={__i0}>
{" "}
<div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
{" "}
<span className="sol-dotted" style={{ alignSelf: "flex-start", fontSize: "11px", color: "var(--ink-3)" }}>
{s.label}
</span>
{" "}
<span style={{ font: "600 13px/1 var(--font-sans)", color: s.color }}>
{s.value}
</span>
{" "}
</div>
{" "}
</React.Fragment>))}
{" "}
</div>
{" "}
<div className="cd-term" style={css(v.termStyle)}>
{" "}
<div style={{ display: "flex", flexDirection: "column", minWidth: "0" }}>
{" "}
<section aria-label="Chart" style={css(v.chartStyle)}>
{" "}
<div style={{ display: "flex", alignItems: "center", gap: "22px", padding: "0 16px", borderBottom: "1px solid var(--line-1)" }}>
{" "}
{(v.chartTabs || []).map((t, __i0) => (<React.Fragment key={__i0}>
{" "}
<button type="button" className={t.cls} onClick={t.pick}>
{t.label}
</button>
{" "}
</React.Fragment>))}
{" "}
{v.isChart ? <span className="gc-source"><img src="/assets/design/phoenix.png" alt="" width="12" height="12" />{"MARK PRICE · PHOENIX"}</span> : null}
</div>
{" "}
{v.isChart && <>
<div className="sol-chart-key">{v.tfs.map(t => <button type="button" key={t.label} onClick={t.pick} style={css(t.style)}>{t.label}</button>)}</div>
<GridChart key={v.m.id + v.chartTf} symbol={v.m.id} timeframe={v.chartTf} levels={v.levels} fill />
</>}
{v.isBacktest ? (<>
{" "}
<div style={{ display: "flex", flexDirection: "column", flex: "1", minHeight: "0" }}>
{" "}
<div style={{ display: "flex", alignItems: "center", gap: "4px", padding: "8px 12px" }}>
{" "}
{(v.presetPills || []).map((p, __i0) => (<React.Fragment key={__i0}>
{" "}
<button type="button" className={p.cls} onClick={p.pick} style={{ height: "26px", fontSize: "12px" }}>
{p.label}
</button>
{" "}
</React.Fragment>))}
{" "}
<span style={{ flex: "1" }} />
{" "}
<span style={{ fontSize: "11px", color: "var(--ink-3)" }}>
{v.bt.caption}
</span>
{" "}
</div>
{" "}
<div style={{ display: "grid", gridTemplateColumns: "repeat(4, minmax(0, 1fr))", gap: "8px", padding: "6px 16px 10px" }}>
{" "}
{(v.bt.stats || []).map((s, __i0) => (<React.Fragment key={__i0}>
{" "}
<span style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
<span style={{ fontSize: "11px", color: "var(--ink-3)" }}>
{s.label}
</span>
<span style={{ font: "700 16px/1 var(--font-sans)", color: s.color }}>
{s.value}
</span>
</span>
{" "}
</React.Fragment>))}
{" "}
</div>
{" "}
<div style={{ position: "relative", flex: "1", minHeight: "0" }}>
{" "}
<div style={{ position: "absolute", left: "16px", right: "16px", top: "8px", bottom: "26px", display: "flex", alignItems: "flex-end", gap: "3px", borderBottom: "1px solid var(--line-2)" }}>
{" "}
{(v.bt.bins || []).map((b, __i0) => (<React.Fragment key={__i0}>
{" "}
<div title={b.tip} style={css(b.style)} />
{" "}
</React.Fragment>))}
{" "}
</div>
{" "}
<div style={{ position: "absolute", left: "16px", right: "16px", bottom: "6px", display: "flex", justifyContent: "space-between", fontSize: "10px", color: "var(--ink-3)" }}>
<span>
{v.bt.ticks[0]}
</span>
<span>
{v.bt.ticks[1]}
</span>
<span>
{v.bt.ticks[2]}
</span>
<span>
{v.bt.ticks[3]}
</span>
</div>
{" "}
</div>
{" "}
</div>
{" "}
</>) : null}
{" "}
</section>
{" "}
<button type="button" className="cd-split" role="separator" aria-orientation="horizontal" aria-label="Resize chart and agents panels" onPointerDown={v.startH} onKeyDown={v.keyH} style={{ height: "6px", width: "100%", cursor: "row-resize", borderTop: "1px solid var(--line-1)" }} />
{" "}
<section aria-label="Your agents" style={css(v.posStyle)}>
{" "}
<AgentModeTabs active="grid" market={v.m.id} running={v.runningN} />
{" "}
<div style={{ display: "flex", alignItems: "center", gap: "4px", padding: "8px 14px" }}>
{" "}
{(v.posTabs || []).map((t, __i0) => (<React.Fragment key={__i0}>
{" "}
<button type="button" className={t.cls} onClick={t.pick} style={{ height: "28px", fontSize: "13px" }}>
{t.label}
</button>
{" "}
</React.Fragment>))}
{" "}
<span style={{ flex: "1" }} />
{" "}
<label style={{ display: "flex", alignItems: "center", gap: "6px", fontSize: "12px", color: "var(--ink-3)" }}>
<input type="checkbox" checked={v.hideOther} onChange={v.toggleHideOther} style={{ accentColor: "#86dc57" }} />
{"Hide other markets"}
</label>
{" "}
</div>
{" "}
{v.posTab === "orders" ? <GridOpenOrders market={v.hideOther ? v.m.id : null} /> : v.posTab === "funding" ? <OwnerFundingTab strategyId="grid" market={v.hideOther ? v.m.id : null} /> : <GridAgentsPanel tab={v.posTab} onRunning={v.onAgentsRunning} market={v.hideOther ? v.m.id : null} onPickMarket={v.pickAgentMarket} empty={(
<div style={{ flex: "1", minHeight: "0", overflow: "auto", display: "flex", flexDirection: "column", alignItems: "center", padding: "12px 16px 20px" }}>
<span style={{ fontSize: "12px", color: "var(--ink-3)" }}>
{"No agents found"}
</span>
<RelatedStrategyCards strategy="grid" market={v.m.id} onSelect={setup => this.openSetup(setup)} />
</div>
)} />}
{" "}
</section>
{" "}
</div>
{" "}
<button type="button" className="cd-split" role="separator" aria-orientation="vertical" aria-label="Resize settings panel" onPointerDown={v.startV} onKeyDown={v.keyV} style={{ width: "6px", height: "100%", cursor: "col-resize", borderLeft: "1px solid var(--line-1)" }} />
{" "}
<aside className="cd-side" aria-label="Grid settings" style={css(v.sideStyle)}>
{" "}
{" "}
<div style={{ display: "flex", alignItems: "center", gap: "22px", padding: "0 18px", marginTop: "10px", borderBottom: "1px solid var(--line-1)" }}>
{" "}
{(v.modeTabs || []).map((t, __i0) => (<React.Fragment key={__i0}>
{" "}
<button type="button" className={t.cls} onClick={t.pick} style={{ display: "flex", alignItems: "center", gap: "6px" }}>
{t.label}
</button>
{" "}
</React.Fragment>))}
<QuickGuideButton strategy="grid" />
{" "}
</div>
{" "}
<div style={css(v.bodyStyle)}>
{" "}
{" "}
{v.isAi ? (<>
{" "}
<div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
{" "}
<div style={{ display: "flex", gap: "10px", alignItems: "flex-start" }}>
{" "}
<span style={{ flex: "0 0 auto", display: "flex", alignItems: "center", justifyContent: "center", width: "26px", height: "26px", borderRadius: "8px", background: "var(--raised-3)" }}>
<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
<path d="M12 3.5l1.9 5 5 1.9-5 1.9-1.9 5-1.9-5-5-1.9 5-1.9z" />
<path d="M18.5 15.5l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8z" />
</svg>
</span>
{" "}
{v.aiBusy ? (
<span role="status" style={{ display: "flex", alignItems: "center", gap: "8px", minHeight: "26px", fontSize: "13px", lineHeight: "1.5", color: "var(--ink-2)" }}>
<span className="cp__working__dots" aria-hidden="true"><span /><span /><span /></span>
{v.aiThinking}
</span>
) : (
<span style={{ fontSize: "13px", lineHeight: "1.5", color: "var(--ink-2)" }}>
{v.aiIntro}
</span>
)}
{" "}
</div>
{" "}
<button type="button" className="fl-btn fl-btn--secondary fl-btn--lg fl-btn--block" onClick={v.analyze} disabled={v.aiBusy || !!v.aiEmpty}>{v.analyzeLabel}</button>
{v.aiError ? <p role="status" style={{ margin: 0, fontSize: "13px", color: "var(--ink-2)" }}>{v.aiError}</p> : null}
{v.aiEmpty ? <p role="status" style={{ margin: 0, fontSize: "13px", color: "var(--ink-2)" }}>{v.aiEmpty}</p> : null}
{" "}
<div style={{ display: "flex", flexDirection: "column", gap: "14px", padding: "16px", border: "1px solid var(--line-2)", borderRadius: "12px", background: "var(--raised)", opacity: v.aiBusy ? 0.45 : 1, transition: "opacity 160ms" }}>
{" "}
<div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
{" "}
<span style={{ font: "700 15px/1.2 var(--font-sans)" }}>
{v.ai.title}
</span>
{" "}
<span className="sol-tag" style={css(v.ai.levStyle)}>
{v.ai.lev}
</span>
{" "}
<span style={{ flex: "1" }} />
{" "}
{v.ai.isPick ? (<>
<span className="sol-tag" style={{ height: "18px", padding: "0 6px", fontSize: "10px", background: "rgb(134 220 87 / 0.14)", color: "#86dc57" }}>
{"AI pick"}
</span>
</>) : null}
{" "}
</div>
{" "}
<div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
{" "}
<span style={{ font: "600 13px/1 var(--font-sans)" }}>
{"Backtest"}
</span>
{" "}
<div style={{ display: "flex", alignItems: "flex-end", justifyContent: "space-between", gap: "8px" }}>
{" "}
<span style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
<span className="sol-dotted" style={{ alignSelf: "flex-start", fontSize: "11px", color: "var(--ink-3)" }}>
{"Median 30-day PnL"}
</span>
<span style={{ font: "700 26px/1 var(--font-sans)", color: "var(--profit)" }}>
{v.ai.apr}
</span>
</span>
{" "}
<span style={{ display: "flex", flexDirection: "column", gap: "8px", alignItems: "flex-end" }}>
<span style={{ fontSize: "11px", color: "var(--ink-3)" }}>
{v.ai.runtimeLabel}
</span>
<span style={{ font: "600 15px/1 var(--font-sans)" }}>
{v.ai.runtime}
</span>
</span>
{" "}
</div>
{" "}
</div>
{" "}
<button type="button" onClick={v.toggleDetails} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "0", border: "none", background: "none", cursor: "pointer", color: "var(--ink-1)", font: "600 13px/1 var(--font-sans)" }}>
{"Details"}
<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={css(v.detailsChevron)}>
<path d="M7 10l5 5 5-5" />
</svg>
</button>
{" "}
{v.showDetails ? (<>
{" "}
<div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
{" "}
{v.aiRead ? (
<div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
<p style={{ margin: 0, fontSize: "13px", lineHeight: "1.5", color: "var(--ink-1)" }}>{v.aiRead}</p>
<span style={{ fontSize: "11px", color: "var(--ink-3)" }}>{"AI read, valid until " + v.aiUntil + "."}</span>
</div>
) : null}
<div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: "8px", padding: "12px", borderRadius: "8px", background: "var(--raised-2)" }}>
{" "}
{(v.ai.dist || []).map((s, __i0) => (<React.Fragment key={__i0}>
{" "}
<span style={css(s.cell)}>
<span style={{ fontSize: "11px", color: "var(--ink-3)" }}>
{s.label}
</span>
<span style={{ font: "600 14px/1 var(--font-sans)", color: s.color }}>
{s.value}
</span>
</span>
{" "}
</React.Fragment>))}
{" "}
</div>
{" "}
<div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
{" "}
{(v.ai.rows || []).map((r, __i0) => (<React.Fragment key={__i0}>
{" "}
<div style={{ display: "flex", justifyContent: "space-between", gap: "8px", fontSize: "12px" }}>
<span style={{ color: "var(--ink-3)" }}>
{r.label}
</span>
<span style={{ fontWeight: "600", color: r.color }}>
{r.value}
</span>
</div>
{" "}
</React.Fragment>))}
{" "}
</div>
{" "}
</div>
{" "}
</>) : null}
{" "}
{/* As on Futures DCA: the setup goes to the Manual form, where the amount, the review and Hire Now live. */}
<button type="button" className="fl-btn fl-btn--block" onClick={v.useAi} style={css(v.aiCreateStyle)}>
{"Use this setup"}
</button>
{" "}
</div>
{" "}
<div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
{" "}
{(v.more || []).length ? (
<span style={{ fontSize: "13px", color: "var(--ink-2)" }}>
{"Want another setup? Pick one below."}
</span>
) : null}
{" "}
<div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "10px" }}>
{" "}
{(v.more || []).map((x, __i0) => (<React.Fragment key={__i0}>
{" "}
<button type="button" onClick={x.pick} style={{ display: "flex", flexDirection: "column", gap: "10px", padding: "14px", border: "1px solid var(--line-2)", borderRadius: "12px", background: "var(--raised)", color: "var(--ink-1)", textAlign: "left", cursor: "pointer" }}>
{" "}
<span style={{ font: "700 13px/1.25 var(--font-sans)" }}>
{x.title}
</span>
{" "}
<span style={{ fontSize: "12px", color: "var(--ink-3)" }}>
{"Median 30-day PnL "}
<span style={{ color: "var(--profit)", fontWeight: "600" }}>
{x.apr}
</span>
</span>
{" "}
<span style={{ fontSize: "12px", color: "var(--ink-3)" }}>
{x.runtimeLabel}{" "}
<span style={{ color: "var(--ink-1)", fontWeight: "600" }}>
{x.runtime}
</span>
</span>
{" "}
</button>
{" "}
</React.Fragment>))}
{" "}
</div>
{" "}
</div>
{" "}
</div>
{" "}
</>) : null}
{" "}
{v.isManual ? (<GridTicket t={v.ticket} />) : null}
{" "}
</div>
{" "}
</aside>
{" "}
</div>
{" "}

{" "}
<div className="sol-ticker">
<TickerScreen />
</div>
{" "}
</div>
{" "}
</>
    );
  }
}
