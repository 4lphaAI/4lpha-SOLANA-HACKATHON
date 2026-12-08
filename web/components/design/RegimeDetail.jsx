"use client";
// Smart Switch (plane id `regime`) on the Grid standard (docs/agents-ui/README.md, docs/agents-ui/smart-switch.md, plane
// spec docs/specs/regime-switch-worker.md). Layout, header, chart and agents panel as the Grid and Futures DCA screens;
// the Manual form is SwitchTicket on the shared DeployPanel, so the plane validates every setting, picks the mode,
// previews the grid and the Arbitrage legs and the review popup shows the replay by year with the honest line. The
// chart keeps the regime bands and the ADX pane (4H), with B and S fills and the running agent's grid lines.
/* eslint-disable */
import { TokenMark } from "../market/MarketPicker";
import React from "react";
import { RelatedStrategyCards } from "../RelatedStrategyCards";
import { DCLogic, css } from "./runtime";
import { backtestFor, pct as reportPct, readSetup, researchPreset } from "../../lib/backtests";
import { replayFor, replayPeriod } from "../../lib/marketplaceReplay";
import { WallpaperButton } from "../wallpaper/Wallpaper";
import { XNavLink } from "../XNavLink";
import { QuickGuideButton } from "../guide/QuickGuide";
import WalletButton from "../wallet/WalletButton";
import { DEFAULT_CHART_TIMEFRAME, freshTicker, currentFunding, subscribeTickers, subscribeCandles, subscribeFunding, adx, designTf, fmtUsdCompact, fmtPct, untilNextHour } from "../../lib/market/live";
import AgentModeTabs, { linkedMarket } from "../market/AgentModeTabs";
import AgentMarketMenu from "../market/AgentMarketMenu";
import { historicalMode, switchColors } from "../market/switchBands";
import TickerScreen from "./Ticker";
import GridChart from "./GridChart";
import { GridOpenOrders, OpenOrdersCount } from "./GridOrders";
import SwitchTicket from "./SwitchTicket";
import { GridAgentsPanel } from "../../lib/agent/GridAgent";
import { CarryPositions } from "../../lib/agent/CarryPositions";
import { OwnerFundingTab } from "../OwnerFundingTab";
import { regimeAdapter, RegimeAgentWatch } from "../../lib/agent/RegimeAgent";
import {
  SWITCH_DEFAULT, SWITCH_HONEST, SWITCH_STAGE_NOTE, SWITCH_MIN_USDC, SWITCH_RULES, coverText, fundingFracText, fundingPctText, levelOfPreset, modeNowLabel, regimeDraft,
  regimeGridLevels, regimeLabel, switchAccountTab, switchLevels,
} from "../../lib/agent/regime";

const COIN = { BTC: '/assets/design/coin-btc.svg', ETH: '/assets/design/coin-eth.svg', SOL: '/assets/design/coin-sol.svg', HYPE: '/assets/design/coin-hype.svg' };
const GRIDC = switchColors.grid, CARRYC = switchColors.carry;
const RULES = { rangeBelow: 20, trendAbove: 25, carryEnter7d: 5 };

/** The research replay for the Backtest outcomes tab (real backtests, labelled history). */
function switchReport(market, level, archive) {
  if (archive) {
    const report = backtestFor({ strategy: 'regime', market, preset: researchPreset, leverage: 1 });
    if (!report) return null;
    const r = report.row;
    return { period: r.period.from + ' to ' + r.period.to, apr: r.apr, netReturn: r.totalReturn, maxDrawdown: r.maxDrawdown, switches: r.switches,
      timeInMode: r.timeInMode, annualHistory: r.returnByYear, label: 'Archived run · 10% buffer', note: 'Archived 3 Dec 2026 run · Binance USDT-M 1h prices and Hyperliquid funding.' };
  }
  const r = replayFor({ strategy: 'regime', market, preset: 'adx-4h-' + level + (market === 'HYPE' ? '-hype' : ''), leverage: 1 });
  if (!r) return null;
  return { ...r, period: replayPeriod.from + ' to ' + replayPeriod.until + ' (end exclusive)', label: '2026 replay · ' + reportPct(r.params.bufferBps / 10000) + ' buffer',
    note: r.source + ' · ' + replayPeriod.days + ' days · 1x Grid · ' + reportPct(r.params.bufferBps / 10000) + ' buffer.' };
}

/** The confirmed regime path on closed 4h candles (display only: the chart's bands and ADX pane). */
function regimePath(bars, funding = [], carryThreshold = RULES.carryEnter7d) {
  let regime = 'unknown', pending = null, count = 0;
  const points = [];
  const values = adx(bars);
  for (let i = 0; i < bars.length; i++) {
    const value = values[i];
    if (!Number.isFinite(value)) continue;
    const raw = value < RULES.rangeBelow ? 'range' : value > RULES.trendAbove ? 'trend' : regime;
    if (raw === regime) { pending = null; count = 0; }
    else {
      count = raw === pending ? count + 1 : 1;
      pending = raw;
      if (count === 3) { regime = raw; pending = null; count = 0; }
    }
    const time = bars[i].time;
    const mode = historicalMode(regime, time + 14400, funding, carryThreshold);
    points.push({ time, value, mode, color: regime === 'range' ? switchColors.grid : regime === 'trend' ? switchColors.carry : switchColors.flat });
  }
  return { points, regime, pending, count };
}

const modeTag = (mo) => 'height: 20px; padding: 0 8px; font-size: 11px; font-weight: 600; ' + (mo === 'grid' ? 'background: rgb(134 220 87 / 0.16); color: ' + GRIDC
  : mo === 'carry' ? 'background: rgb(110 160 255 / 0.18); color: ' + CARRYC : 'background: var(--raised-3); color: var(--ink-2)');

export default class RegimeDetailScreen extends DCLogic {
  constructor(props) {
    super(props);
    this.state = { market: SWITCH_DEFAULT.market, level: SWITCH_DEFAULT.level, amount: SWITCH_DEFAULT.amount, mode: 'manual', chart: 'chart', tf: DEFAULT_CHART_TIMEFRAME, pos: 'running',
      rightW: 400, topH: 520, drag: null, hideOther: false, phoenixMicro: null, minMicro: null, maxUsdc: null, minUsdc: null, covers: {}, buffers: {}, offered: null,
      validation: null, agent: null, agentsRunning: 0, rules: false, archive: false, ...props.initialSettings };
    this.TOTAL = 880;
    this.onAgentsRunning = (n) => { if (this.state.agentsRunning !== n) this.setState({ agentsRunning: n }); };
    // The deploy panel reports the USDC already in the Phoenix account and the plane's minimum for this setting.
    this.onDeployStatus = (s) => {
      const minMicro = s.minimumMicro ?? this.state.minMicro;
      if (this.state.phoenixMicro !== s.phoenixMicro || this.state.minMicro !== minMicro) this.setState({ phoenixMicro: s.phoenixMicro, minMicro });
    };
    // The plane's answer feeds the "Market now" card and the header (what the rules pick now).
    this.onValidation = (v) => this.setState({ validation: v });
    // The owner's live Smart Switch agent: its mode picks the account tab, its grid draws the chart lines.
    this.onAgent = (a) => this.setState({ agent: a });
    this.adapter = regimeAdapter((v) => this.onValidation(v));
  }
  /** A Marketplace link: its market and safety level, filled at 20 USDC; the archived research run keeps the default level. */
  openSetup(setup, mode = 'manual') {
    if (setup?.strategy !== 'regime' || setup.leverage !== 1) return;
    if (setup.preset === researchPreset) { this.setState({ market: setup.market, level: SWITCH_DEFAULT.level, archive: true, chart: 'chart', mode }); return; }
    const level = levelOfPreset(setup.preset);
    if (level && replayFor(setup)) this.setState({ market: setup.market, level, archive: false, chart: 'chart', mode });
  }
  syncCandles() {
    this.unC?.();
    const market = this.state.market;
    // 4h for the ADX pane and the bands, 1h for the header's 24h high and low.
    const subs = ['4h', '1h'].map((tf) => subscribeCandles(market, tf, bars => this.setState(prev => ({ bars: { ...prev.bars, [market + ':' + tf]: bars } }))));
    this.unC = () => subs.forEach((u) => u());
  }
  syncFunding() {
    this.unF?.();
    const k = this.state.market;
    this.unF = subscribeFunding(k, (f) => this.setState((p) => ({ fund: { ...p.fund, [k]: f } })));
  }
  componentDidUpdate(prevProps, prevState) {
    if (prevState.market !== this.state.market) {
      this.syncCandles();
      this.syncFunding();
    }
  }
  componentDidMount() {
    const market = this.props.initialSettings ? null : linkedMarket();
    if (market && market !== this.state.market) this.renderVals().setMarket({ target: { value: market } });
    const params = new URLSearchParams(window.location.search);
    const setup = readSetup(params);
    // Smart Switch has no Ask AI (operator, 2026-12-07): every link, panel=ai included, opens the Manual form.
    if (!this.props.initialSettings && setup) this.openSetup(setup, 'manual');
    this.unTk = subscribeTickers((tickers) => this.setState({ tickers }));
    // The plane's Smart Switch limits and each level's cover: maxAmountMicro is the server's agent ceiling (the launcher's
    // -MaxUsdc) when one is set. Retried until the plane answers (the launcher opens pages early).
    const loadLimits = (tries) => fetch('/api/agent/plane/strategies', { cache: 'no-store' }).then((r) => r.ok ? r.json() : Promise.reject(r.status)).then((body) => {
      const c = Array.isArray(body?.data) ? body.data.find((x) => x?.id === 'regime') : null;
      const max = Number(c?.maxAmountMicro) / 1e6, min = Number(c?.minAmountMicro) / 1e6;
      if (!(Number.isFinite(max) && max > 0)) throw Error('no regime limits');
      const covers = {}, buffers = {};
      for (const p of Array.isArray(c.presets) ? c.presets : []) {
        if (typeof p?.id !== 'string') continue;
        if (typeof p.bufferCoversRise === 'string') covers[p.id] = coverText(p.bufferCoversRise);
        if (Number.isInteger(p.params?.bufferBps)) buffers[p.id] = p.params.bufferBps;
      }
      const offered = c.presetsByMarket && typeof c.presetsByMarket === 'object' ? c.presetsByMarket : null;
      this.setState((prev) => ({ maxUsdc: max, minUsdc: min > 0 ? min : null, covers, buffers, offered, amount: !this.props.initialSettings && Number(prev.amount) > max ? String(max) : prev.amount }));
    }).catch(() => {
      if (tries > 0 && !this.gone) this.limitsRetry = setTimeout(() => loadLimits(tries - 1), 3000);
    });
    loadLimits(40);
    this.syncCandles();
    this.syncFunding();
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
    this.unF?.();
    this.unTk?.();
    clearInterval(this.clock);
    window.removeEventListener('pointermove', this.onMove);
    window.removeEventListener('pointerup', this.onUp);
  }
  /** The regime path, recomputed only when its inputs change (the 1 s clock would otherwise reset the ADX pane). */
  pathFor(closed, funding) {
    const m = this.pathMemo;
    if (m && m.n === closed.length && m.last === closed.at(-1) && m.funding === funding) return m.value;
    const value = regimePath(closed, funding || []);
    this.pathMemo = { n: closed.length, last: closed.at(-1), funding, value };
    return value;
  }
  /** The same array while the lines are the same, so the chart keeps its price lines between ticks. */
  stableLevels(levels) {
    const key = JSON.stringify(levels);
    if (this.levelsMemo?.key !== key) this.levelsMemo = { key, value: levels };
    return this.levelsMemo.value;
  }
  renderVals() {
    const st = this.state;
    const AVAIL = this.props.availableUsdc ?? null;
    const phoenixUsdc = st.phoenixMicro == null ? null : Number(st.phoenixMicro) / 1e6;
    const FUNDS = AVAIL === null && phoenixUsdc === null ? null : (AVAIL ?? 0) + (phoenixUsdc ?? 0);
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
    const fmtP = (v) => !Number.isFinite(v) ? '--' : v >= 1000 ? Math.round(v).toLocaleString('en-US') : v.toFixed(2);
    const tone = (s) => s === '--' ? 'var(--ink-3)' : s.charAt(0) === '-' ? 'var(--loss)' : 'var(--profit)';
    const change = tk ? fmtPct(tk.change24hPct) : '--';
    const m = { id, coin: COIN[id], price: fmtP(d.price), change, color: tone(change) };

    // Now: the plane's answer for this market when it has one (what the agent would act on), else the chart's own
    // reading of the Phoenix 4h candles (display only).
    const nowMs = st.clock ?? Date.now();
    const bars4h = (st.bars || {})[id + ':4h'];
    const fu = currentFunding(st.fund?.[id]);
    const closed = (bars4h || []).filter((bar) => (bar.time + 14400) * 1000 <= nowMs);
    const path = this.pathFor(closed, fu?.points);
    const webAdx = path.points.at(-1)?.value;
    const webF7 = fu && fu.apr7d !== null ? fu.apr7d : null;
    const webMode = tk && closed.at(-1)?.time >= nowMs / 1000 - 28800 && path.regime !== 'unknown' && (path.regime === 'range' || webF7 !== null)
      ? (path.regime === 'range' ? 'grid' : webF7 > RULES.carryEnter7d ? 'carry' : 'flat') : null;
    const confirmTxt = path.pending ? path.count + ' of 3 candles toward ' + regimeLabel(path.pending) : path.regime === 'unknown' ? 'Waiting for 3 confirming candles.' : 'Confirmed on 3 candles.';
    const pv = st.validation && st.validation.ok && st.validation.normalized.market === id ? st.validation.estimate.now : null;
    const now = pv
      ? { regime: pv.regime, adx: pv.adx, f7: fundingFracText(pv.fundingApr7d), mode: pv.mode, reason: pv.reason, source: 'plane' }
      : { regime: Number.isFinite(webAdx) ? path.regime : null, adx: Number.isFinite(webAdx) ? webAdx : null, f7: fundingPctText(webF7), mode: webMode,
        reason: Number.isFinite(webAdx) ? confirmTxt : 'Waiting for Phoenix candles.', source: 'web' };
    const adxText = typeof now.adx === 'number' && Number.isFinite(now.adx) ? now.adx.toFixed(1) : '--';
    const regColor = now.regime === 'range' ? GRIDC : now.regime === 'trend' ? CARRYC : 'var(--ink-1)';
    const fundTip = 'Annualized, history. Not a return.';
    const stats = [
      { label: 'Mark', value: fmtP(d.price), color: 'var(--ink-1)' },
      { label: 'Index', value: fmtP(d.index), color: 'var(--ink-1)' },
      { label: 'Funding / Countdown', value: d.funding + ' / ' + untilNextHour(nowMs), color: tone(d.funding) },
      { label: '24h high', value: fmtP(d.hi), color: 'var(--ink-1)' },
      { label: '24h low', value: fmtP(d.lo), color: 'var(--ink-1)' },
      { label: '24h volume (USDC)', value: d.vol, color: 'var(--ink-1)' },
      { label: 'ADX(14, 4h)', value: adxText, color: 'var(--ink-1)', tip: 'Trend strength on closed 4h candles. Below 20 is a range, above 25 a trend.' },
      { label: 'Regime', value: regimeLabel(now.regime), color: regColor },
      { label: '7d funding', value: now.f7, color: tone(now.f7), tip: fundTip },
    ];
    const marketNow = {
      regime: regimeLabel(now.regime), regColor, mode: modeNowLabel(now.mode), modeStyle: modeTag(now.mode),
      marker: 'position: absolute; top: 0; width: 0; height: 0; border-left: 6px solid transparent; border-right: 6px solid transparent; border-bottom: 8px solid var(--ink-1); margin-left: -6px; left: '
        + Math.min(100, (typeof now.adx === 'number' ? now.adx : 0) / 50 * 100).toFixed(1) + '%',
      hasAdx: adxText !== '--',
      rows: [
        { label: 'ADX(14, 4h)', value: adxText, color: 'var(--ink-1)' },
        { label: '7d funding', value: now.f7, color: tone(now.f7), tip: fundTip },
        { label: 'Why', value: now.reason || '--', color: 'var(--ink-1)' },
        { label: 'Next check', value: '4h close in ' + new Date(14400000 - nowMs % 14400000).toISOString().slice(11, 19), color: 'var(--ink-1)' },
      ],
    };

    // The owner's live agent: its mode picks the account tab; in Grid mode on this market its grid draws the lines.
    const agent = st.agent;
    const agentMode = agent?.regime?.mode ?? null;
    const acctTab = switchAccountTab(agentMode);
    const gridLines = agent && agent.market === id && agentMode === 'grid' ? regimeGridLevels(agent.regime.grid, d.price) : [];
    const levels = this.stableLevels(gridLines);
    const is4h = st.tf === '4H';

    // Backtest outcomes: the research replay of this market and level (real backtests, labelled history).
    const bt = switchReport(id, st.level, st.archive);
    const btYears = Object.entries(bt?.annualHistory ?? {}).map(([y, v]) => [y, v * 100]);
    const show = (value, signed = false) => Number.isFinite(value) ? reportPct(value, signed) : '--';
    const pctS = (v) => !Number.isFinite(v) ? '--' : (v > 0 ? '+' : '') + v.toFixed(1) + '%';
    const yMax = Math.max(1, ...btYears.map((y) => Math.abs(y[1])));
    const btv = {
      label: bt?.label ?? 'Backtest unavailable',
      period: id + '-PERP · ' + (bt?.period ?? 'Backtest unavailable') + ' · ADX(14, 4h) 20 / 25 · 3-candle confirmation', source: bt?.note,
      stats: [
        { label: 'APR', value: show(bt?.apr, true), color: bt?.apr < 0 ? 'var(--loss)' : 'var(--profit)' },
        { label: 'Max drawdown', value: show(bt?.maxDrawdown), color: 'var(--ink-1)' },
        { label: 'Net PnL', value: show(bt?.netReturn, true), color: 'var(--ink-1)' },
        { label: 'Switches', value: bt?.switches ?? '--', color: 'var(--ink-1)' },
      ],
      wGrid: 'width: ' + (bt?.timeInMode?.grid ?? 0) * 100 + '%; background: ' + GRIDC, wCarry: 'width: ' + (bt?.timeInMode?.carry ?? 0) * 100 + '%; background: ' + CARRYC,
      tGrid: show(bt?.timeInMode?.grid), tCarry: show(bt?.timeInMode?.carry), tFlat: show(bt?.timeInMode?.flat),
      years: btYears.map(([year, v]) => {
        const h = Math.abs(v) / yMax * (v >= 0 ? 62 : 30);
        return {
          year, value: pctS(v),
          bar: 'position: absolute; left: 20%; right: 20%; border-radius: 3px; background: ' + (v >= 0 ? 'rgb(47 212 140 / 0.75)' : 'rgb(229 72 77 / 0.75)') + '; ' + (v >= 0 ? 'bottom: 33.4%; height: ' + h.toFixed(1) + '%' : 'top: 66.6%; height: ' + h.toFixed(1) + '%'),
          valStyle: 'position: absolute; left: 0; right: 0; text-align: center; font: 600 11px/1 var(--font-sans); color: ' + (v >= 0 ? 'var(--profit)' : 'var(--loss)') + '; ' + (v >= 0 ? 'bottom: calc(33.4% + ' + h.toFixed(1) + '% + 4px)' : 'top: calc(66.6% + ' + h.toFixed(1) + '% + 4px)'),
        };
      }),
    };

    // The safety level (used in Arbitrage mode): the plane's presets for this market when its catalog answered.
    const offeredIds = Array.isArray(st.offered?.[id]) ? st.offered[id] : null;
    const all = switchLevels(id);
    const lvList = offeredIds && all.some((l) => offeredIds.includes(l.preset)) ? all.filter((l) => offeredIds.includes(l.preset)) : all;
    const cur = lvList.find((l) => l.level === st.level) ?? lvList.find((l) => l.level === 'standard') ?? lvList[0];
    const levels2 = lvList.map((l) => ({ id: l.level, label: l.label, buffer: +((st.buffers[l.preset] ?? l.bufferBps) / 100).toFixed(2) + '%', cover: st.covers[l.preset] ?? '--' }));

    // The amount: the plane's minimum and the server's agent ceiling; wallet plus Phoenix account when both are known.
    const baseMin = st.minUsdc > 0 ? st.minUsdc : SWITCH_MIN_USDC;
    const minUsdc = st.minMicro ? Math.max(baseMin, Number(st.minMicro) / 1e6) : baseMin;
    const maxUsdc = st.maxUsdc;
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
    const draft = deployHint ? null : regimeDraft({ market: id, level: cur.level, amount: st.amount });
    if (!deployHint && !draft) deployHint = 'Enter an amount in USDC';

    // Layout
    const totalH = this.TOTAL;
    const topH = Math.min(st.topH, totalH - 220);
    const dragging = !!st.drag;
    const tab = (on) => 'sol-tab' + (on ? ' sol-tab--on' : '');
    const clampW = (w) => Math.max(320, Math.min(620, w));
    const clampH = (h) => Math.max(260, Math.min(totalH - 220, h));
    const setMarketTo = (k) => this.setState({ market: k, minMicro: null, validation: null, archive: false, level: switchLevels(k).some((l) => l.level === st.level) ? st.level : SWITCH_DEFAULT.level });
    const acctLabel = acctTab === 'positions' ? 'Positions' : <>{'Open orders'}<OpenOrdersCount market={st.hideOther ? id : null} /></>;
    const posTab = st.pos === 'history' ? 'history' : st.pos === 'funding' ? 'funding' : (st.pos === 'orders' || st.pos === 'positions') && st.pos === acctTab ? acctTab : 'running';
    return {
      m, stats, marketNow, levels, chartTf: CHART_TF, is4h, indicator: is4h ? path.points : undefined, bt: btv,
      rootStyle: 'min-height: 100vh; display: flex; flex-direction: column; background: var(--void); color: var(--ink-1); font-family: var(--font-sans);' + (dragging ? ' user-select: none; cursor: ' + (st.drag === 'v' ? 'col-resize' : 'row-resize') + ';' : ''),
      termStyle: 'display: grid; grid-template-columns: minmax(0, 1fr) 6px ' + st.rightW + 'px; min-width: 0; border-bottom: 1px solid var(--line-1)',
      chartStyle: 'display: flex; flex-direction: column; height: ' + topH + 'px; min-height: 0',
      posStyle: 'display: flex; flex-direction: column; height: ' + (totalH - 6 - topH) + 'px; min-height: 0',
      sideStyle: 'display: flex; flex-direction: column; align-self: stretch; contain: size; overflow-y: auto; border-left: 1px solid var(--line-1); min-width: 0',
      bodyStyle: 'display: flex; flex-direction: column; flex: 1 0 auto',
      chartTabs: [['chart', 'Chart'], ['backtest', 'Backtest outcomes']].map(([k, label]) => ({ label, cls: tab(st.chart === k), pick: () => this.setState({ chart: k }) })),
      tfs: ['5m', '15m', '1H', '4H', '1D', '1W'].map((t) => ({ label: t, pick: () => this.setState({ tf: t }), style: 'height: 24px; padding: 0 7px; border: none; border-radius: 4px; cursor: pointer; font: 600 11px/1 var(--font-sans); background: transparent; color: ' + (st.tf === t ? 'var(--ink-1)' : 'var(--ink-3)') })),
      isChart: st.chart === 'chart', isBacktest: st.chart === 'backtest',
      runningN: st.agentsRunning || 0, onAgentsRunning: this.onAgentsRunning, onAgent: this.onAgent,
      acctTab, posTab,
      posTabs: [['running', 'Running'], ['history', 'History'], [acctTab, acctLabel], ['funding', 'Funding']].map(([k, label]) => ({ key: k, label, cls: 'sol-pill' + (posTab === k ? ' sol-pill--on' : ''), pick: () => this.setState({ pos: k }) })),
      hideOther: st.hideOther, toggleHideOther: () => this.setState({ hideOther: !st.hideOther }),
      pickAgentMarket: (k) => { if (k !== id) setMarketTo(k); this.setState({ chart: 'chart' }); },
      setMarket: (e) => setMarketTo(e.target.value),
      modeTabs: [{ label: 'Manual', cls: tab(true), pick: () => {} }],
      ticket: {
        available: FUNDS === null ? '--' : (Math.floor(FUNDS * 100) / 100).toFixed(2), depositHref: '/trade/' + id.toLowerCase() + '/manual',
        amount: st.amount, pct, sliderDisabled: !(pctRef > 0), amtHint,
        minText: 'Min ' + minUsdc.toFixed(2) + ' USDC', maxText: maxUsdc === null ? 'Max --' : 'Max ' + maxUsdc.toFixed(2) + ' USDC',
        levels: levels2, level: cur.level, rules: SWITCH_RULES, honest: SWITCH_HONEST, showRules: st.rules, toggleRules: () => this.setState({ rules: !st.rules }),
        rows: [], draft, deployHint, adapter: this.adapter,
        setAmount: (v) => this.setState({ amount: v }),
        setPct: (v) => pctRef > 0 && this.setState({ amount: String(Math.floor(pctRef * Number(v) * 10000) / 1e6) }),
        setLevel: (k) => this.setState({ level: k, archive: false }),
        onStatus: this.onDeployStatus,
      },
      startV: (e) => { this.dragInfo = { kind: 'v', x: e.clientX, w: st.rightW }; this.setState({ drag: 'v' }); e.preventDefault(); },
      startH: (e) => { this.dragInfo = { kind: 'h', y: e.clientY, h: topH }; this.setState({ drag: 'h' }); e.preventDefault(); },
      keyV: (e) => { if (e.key === 'ArrowLeft') this.setState({ rightW: clampW(st.rightW + 24) }); if (e.key === 'ArrowRight') this.setState({ rightW: clampW(st.rightW - 24) }); },
      keyH: (e) => { if (e.key === 'ArrowUp') this.setState({ topH: clampH(topH - 24) }); if (e.key === 'ArrowDown') this.setState({ topH: clampH(topH + 24) }); },
    };
  }

  render() {
    const v = this.renderVals();
    const nav = { display: "flex", alignItems: "center", height: "28px", padding: "0 10px", borderRadius: "6px", font: "500 13px/1 var(--font-sans)", color: "var(--text-muted)", textDecoration: "none" };
    return (
<>
<style dangerouslySetInnerHTML={{ __html: "\nbody{margin:0;background:#15191d}\na:not(.fl-btn){color:#86dc57}a:not(.fl-btn):hover{color:#9ce676}\n.fl-btn{transition:background-color 140ms,box-shadow 160ms,transform 160ms,filter 140ms,color 140ms}\na.fl-btn--primary,a.fl-btn--primary:hover,a.fl-btn--primary:visited{color:var(--action-primary-fg)}\n.fl-btn--primary:hover:not(:disabled){background:#9ce676;box-shadow:0 0 0 3px rgb(134 220 87 / 0.18),0 8px 22px -8px rgb(134 220 87 / 0.65);transform:translateY(-1px)}\n.fl-btn:active:not(:disabled){transform:none;box-shadow:none;filter:none}\n.fl-btn--secondary:hover:not(:disabled){border-color:var(--ink-3)}\n.cd-split{background:transparent;border:none;padding:0;transition:background-color 130ms}\n.cd-split:hover,.cd-split:focus-visible{background:rgb(134 220 87 / 0.35);outline:none}\n@media (max-width:960px){.cd-term{grid-template-columns:1fr !important}.cd-split{display:none}.cd-side{border-left:none !important;border-top:1px solid rgb(255 255 255 / 0.07)}}\n" }} />
<RegimeAgentWatch onAgent={v.onAgent} />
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
    <a href="https://docs.4lpha.tech/sol" target="_blank" rel="noopener noreferrer" className="fl-navlink" style={{ ...nav, gap: "6px" }}>{"Docs"}
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M13.6 4.6h5.8v5.8M19.4 4.6 11 13" /><path d="M18 13.6v4.4a1.5 1.5 0 0 1-1.5 1.5H6a1.5 1.5 0 0 1-1.5-1.5V7.5A1.5 1.5 0 0 1 6 6h4.4" /></svg>
    </a>
  </nav>
  <div style={{ display: "flex", alignItems: "center", gap: "8px", marginLeft: "auto" }}>
    <button type="button" className="fl-netbtn" aria-label="Network: Solana">
      <img src="/assets/design/coin-sol.svg" alt="" width="16" height="16" /><span>{"SOLANA"}</span>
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
      <span style={{ fontSize: "11px", color: "var(--ink-3)" }}>{"Smart Switch · Phoenix"}</span>
      <AgentMarketMenu current={v.m.id} onPick={(k) => v.setMarket({ target: { value: k } })} />
    </div>
  </div>
  <div style={{ display: "flex", flexDirection: "column", gap: "5px" }}>
    <span style={{ font: "700 17px/1 var(--font-sans)", color: v.m.color }}>{v.m.price}</span>
    <span style={{ fontSize: "11px", color: v.m.color }}>{v.m.change}</span>
  </div>
  {v.stats.map((s) => (
    <div key={s.label} style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
      <span className="sol-dotted" title={s.tip} style={{ alignSelf: "flex-start", fontSize: "11px", color: "var(--ink-3)" }}>{s.label}</span>
      <span style={{ font: "600 13px/1 var(--font-sans)", color: s.color }}>{s.value}</span>
    </div>
  ))}
</div>
<div className="cd-term" style={css(v.termStyle)}>
  <div style={{ display: "flex", flexDirection: "column", minWidth: "0" }}>
    <section aria-label="Chart" style={css(v.chartStyle)}>
      <div style={{ display: "flex", alignItems: "center", gap: "22px", padding: "0 16px", borderBottom: "1px solid var(--line-1)" }}>
        {v.chartTabs.map((t) => <button key={t.label} type="button" className={t.cls} onClick={t.pick}>{t.label}</button>)}
        {v.isChart ? <span className="gc-source"><img src="/assets/design/phoenix.png" alt="" width="12" height="12" />{"MARK PRICE · PHOENIX"}</span> : null}
      </div>
      {v.isChart && <>
        <div className="sol-chart-key sol-switch-key">
          {v.tfs.map(t => <button type="button" key={t.label} onClick={t.pick} style={css(t.style)}>{t.label}</button>)}
          {v.is4h ? <>
            <span title="Signals at the close of each 4h candle. Unshaded candles have too little data.">{"Signals"}</span>
            <span><i style={{ color: switchColors.grid }} />{"Grid"}</span>
            <span><i style={{ color: switchColors.carry }} />{"Arbitrage"}</span>
            <span><i style={{ color: switchColors.flat }} />{"USDC"}</span>
          </> : <span style={{ color: "var(--ink-3)" }}>{"Signals and ADX on 4H"}</span>}
        </div>
        <GridChart key={v.m.id + v.chartTf} symbol={v.m.id} timeframe={v.chartTf} levels={v.levels} indicator={v.indicator} fill />
      </>}
      {v.isBacktest ? (
        <div style={{ display: "flex", flexDirection: "column", gap: "16px", flex: "1", minHeight: "0", overflow: "auto", padding: "14px 16px" }}>
          <div style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "11px", color: "var(--ink-3)" }}>
            <span>{v.bt.period}</span>
            <span style={{ flex: "1" }} />
            <span>{v.bt.source}</span>
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(4, minmax(0, 1fr))", gap: "8px" }}>
            {v.bt.stats.map((s) => (
              <span key={s.label} style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                <span style={{ fontSize: "11px", color: "var(--ink-3)" }}>{s.label}</span>
                <span style={{ font: "700 18px/1 var(--font-sans)", color: s.color }}>{s.value}</span>
              </span>
            ))}
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
            <span style={{ fontSize: "12px", color: "var(--ink-3)" }}>{"Time in each mode"}</span>
            <div style={{ display: "flex", height: "10px", borderRadius: "999px", overflow: "hidden", background: "var(--raised-3)" }}>
              <div style={css(v.bt.wGrid)} />
              <div style={css(v.bt.wCarry)} />
            </div>
            <div style={{ display: "flex", gap: "16px", fontSize: "12px" }}>
              <span><span style={{ color: switchColors.grid }}>{"Grid"}</span>{" "}{v.bt.tGrid}</span>
              <span><span style={{ color: switchColors.carry }}>{"Arbitrage"}</span>{" "}{v.bt.tCarry}</span>
              <span><span style={{ color: "var(--ink-3)" }}>{"USDC"}</span>{" "}{v.bt.tFlat}</span>
            </div>
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
            <span style={{ fontSize: "12px", color: "var(--ink-3)" }}>{"Calendar-year returns"}</span>
            <div style={{ display: "flex", alignItems: "stretch", gap: "10px", height: "150px" }}>
              {v.bt.years.map((y) => (
                <div key={y.year} style={{ display: "flex", flexDirection: "column", flex: "1", minWidth: "0", maxWidth: "120px" }}>
                  <div style={{ position: "relative", flex: "1" }}>
                    <div style={{ position: "absolute", left: "0", right: "0", top: "66.6%", height: "1px", background: "var(--line-2)" }} />
                    <div style={css(y.bar)} />
                    <span style={css(y.valStyle)}>{y.value}</span>
                  </div>
                  <span style={{ paddingTop: "6px", textAlign: "center", fontSize: "11px", color: "var(--ink-3)" }}>{y.year}</span>
                </div>
              ))}
            </div>
          </div>
          <div style={{ display: "flex", gap: "8px", padding: "10px 12px", borderRadius: "8px", background: "var(--raised-2)", fontSize: "12px", lineHeight: "1.45", color: "var(--ink-2)" }}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flex: "0 0 auto", marginTop: "1px" }}><circle cx="12" cy="12" r="8.6" /><path d="M12 11.2v5.4" /><circle cx="12" cy="8.2" r="1.1" fill="currentColor" stroke="none" /></svg>
            <span>{v.honest + " History, not an expected return." + (SWITCH_STAGE_NOTE ? " " + SWITCH_STAGE_NOTE : "")}</span>
          </div>
        </div>
      ) : null}
    </section>
    <button type="button" className="cd-split" role="separator" aria-orientation="horizontal" aria-label="Resize chart and agents panels" onPointerDown={v.startH} onKeyDown={v.keyH} style={{ height: "6px", width: "100%", cursor: "row-resize", borderTop: "1px solid var(--line-1)" }} />
    <section aria-label="Your agents" style={css(v.posStyle)}>
      <AgentModeTabs active="regime" market={v.m.id} running={v.runningN} />
      <div style={{ display: "flex", alignItems: "center", gap: "4px", padding: "8px 14px" }}>
        {v.posTabs.map((t) => <button key={t.key} type="button" className={t.cls} onClick={t.pick} style={{ height: "28px", fontSize: "13px" }}>{t.label}</button>)}
        <span style={{ flex: "1" }} />
        <label style={{ display: "flex", alignItems: "center", gap: "6px", fontSize: "12px", color: "var(--ink-3)" }}>
          <input type="checkbox" checked={v.hideOther} onChange={v.toggleHideOther} style={{ accentColor: "#86dc57" }} />{"Hide other markets"}
        </label>
      </div>
      {v.posTab === "orders" ? <GridOpenOrders market={v.hideOther ? v.m.id : null} />
        : v.posTab === "positions" ? <div style={{ flex: "1", minHeight: "0", overflow: "auto" }}><CarryPositions market={v.hideOther ? v.m.id : null} /></div>
        : v.posTab === "funding" ? <OwnerFundingTab strategyId="regime" market={v.hideOther ? v.m.id : null} />
        : <GridAgentsPanel strategyId="regime" tab={v.posTab} onRunning={v.onAgentsRunning} market={v.hideOther ? v.m.id : null} onPickMarket={v.pickAgentMarket} empty={(
        <div style={{ flex: "1", minHeight: "0", overflow: "auto", display: "flex", flexDirection: "column", alignItems: "center", padding: "12px 16px 20px" }}>
          <span style={{ fontSize: "12px", color: "var(--ink-3)" }}>{"No agents found"}</span>
          <RelatedStrategyCards strategy="regime" market={v.m.id} onSelect={setup => this.openSetup(setup)} />
        </div>
      )} />}
    </section>
  </div>
  <button type="button" className="cd-split" role="separator" aria-orientation="vertical" aria-label="Resize settings panel" onPointerDown={v.startV} onKeyDown={v.keyV} style={{ width: "6px", height: "100%", cursor: "col-resize", borderLeft: "1px solid var(--line-1)" }} />
  <aside className="cd-side" aria-label="Smart Switch settings" style={css(v.sideStyle)}>
    <section aria-label="Market now" style={{ display: "flex", flexDirection: "column", gap: "12px", padding: "14px 18px 6px" }}>
      <span style={{ font: "600 14px/1 var(--font-sans)" }}>{"Market now"}</span>
      <div style={{ display: "flex", flexDirection: "column", gap: "14px", padding: "14px 16px", borderRadius: "10px", background: "var(--raised-2)" }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
          <span style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
            <span style={{ fontSize: "11px", color: "var(--ink-3)" }}>{"Regime"}</span>
            <span style={{ font: "700 20px/1 var(--font-sans)", color: v.marketNow.regColor }}>{v.marketNow.regime}</span>
          </span>
          <span style={{ display: "flex", flexDirection: "column", gap: "8px", alignItems: "flex-end" }}>
            <span style={{ fontSize: "11px", color: "var(--ink-3)" }}>{"Mode now"}</span>
            <span className="sol-tag" style={css(v.marketNow.modeStyle)}>{v.marketNow.mode}</span>
          </span>
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
          <div style={{ position: "relative", height: "8px", borderRadius: "999px", overflow: "hidden", display: "flex" }}>
            <div style={{ width: "40%", background: "rgb(134 220 87 / 0.35)" }} />
            <div style={{ width: "10%", background: "var(--raised-3)" }} />
            <div style={{ width: "50%", background: "rgb(110 160 255 / 0.4)" }} />
          </div>
          <div style={{ position: "relative", height: "12px" }}>{v.marketNow.hasAdx ? <span style={css(v.marketNow.marker)} /> : null}</div>
          <div style={{ position: "relative", height: "10px", fontSize: "10px", color: "var(--ink-3)" }}>
            <span style={{ position: "absolute", left: "0" }}>{"0"}</span>
            <span style={{ position: "absolute", left: "40%", transform: "translateX(-100%)" }}>{"20"}</span>
            <span style={{ position: "absolute", left: "50%", transform: "translateX(2px)" }}>{"25"}</span>
            <span style={{ position: "absolute", right: "0" }}>{"50"}</span>
          </div>
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: "8px", paddingTop: "12px", borderTop: "1px solid var(--line-1)" }}>
          {v.marketNow.rows.map((r) => (
            <div key={r.label} style={{ display: "flex", justifyContent: "space-between", gap: "12px", fontSize: "12px" }}>
              <span className={r.tip ? "sol-dotted" : undefined} title={r.tip} style={{ flex: "0 0 auto", color: "var(--ink-3)" }}>{r.label}</span>
              <span style={{ fontWeight: "600", color: r.color, textAlign: "right" }}>{r.value}</span>
            </div>
          ))}
        </div>
      </div>
    </section>
    <div style={{ display: "flex", alignItems: "center", gap: "22px", padding: "0 18px", marginTop: "10px", borderBottom: "1px solid var(--line-1)" }}>
      {v.modeTabs.map((t) => <button key={t.label} type="button" className={t.cls} onClick={t.pick} style={{ display: "flex", alignItems: "center", gap: "6px" }}>{t.label}</button>)}<QuickGuideButton strategy="switch" />
    </div>
    <div style={css(v.bodyStyle)}>
      <SwitchTicket t={v.ticket} />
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
