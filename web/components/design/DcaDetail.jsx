"use client";
// The Futures DCA screen on the Grid standard (docs/agents-ui/README.md, docs/agents-ui/futures-dca.md). Layout, header,
// chart and agents panel as GridConfigure; the Manual form is DcaTicket on the shared DeployPanel, so the plane validates
// every setting, prices the plan and the review popup shows the distribution of exactly that setting. The research
// replay figures (Ask AI cards, Backtest outcomes, Marketplace cards) are real backtests and stay as they are (operator,
// 2026-12-06). Opens on Manual at Balanced 2x with 20 USDC, the adds cut by the plane to what the amount carries.
/* eslint-disable */
import { TokenMark } from "../market/MarketPicker";
import { requestAnalysis } from "../../lib/copilot/analyzeClient";
import { positiveSetups, setupId, setupSide, setupTitle } from "../../lib/strategyPicks";
import React from "react";
import { RelatedStrategyCards } from "../RelatedStrategyCards";
import { DCLogic, css } from "./runtime";
import { noBacktest, pct as reportPct, readSetup } from "../../lib/backtests";
import { replayCatalog, replayFor, replayPeriod, dcaSettingsMatch } from "../../lib/marketplaceReplay";
import { WallpaperButton } from "../wallpaper/Wallpaper";
import { XNavLink } from "../XNavLink";
import { QuickGuideButton } from "../guide/QuickGuide";
import WalletButton from "../wallet/WalletButton";
import { PriceTicker } from "../PriceTicker";
import { availableUsdcLabel } from "../../lib/wallet/useAvailableUsdc";
import { DEFAULT_CHART_TIMEFRAME, freshTicker, subscribeTickers, subscribeCandles, subscribeTradeMarkets, designTf, fmtUsdCompact, fmtPct, untilNextHour } from "../../lib/market/live";
import AgentModeTabs, { linkedMarket } from "../market/AgentModeTabs";
import AgentMarketMenu from "../market/AgentMarketMenu";
import { GridOpenOrders, OpenOrdersCount } from "./GridOrders";
import { OwnerFundingTab } from "../OwnerFundingTab";
import { GridAgentsPanel } from "../../lib/agent/GridAgent";
import { dcaAdapter } from "../../lib/agent/DcaAgent";
import {
  DCA_DEFAULT, DCA_RULES, DCA_SHAPES, addsThatFit, dcaDraft, dcaFormHint, dcaLevels, findShape, namedShapeOf, shapeForm, shapeFrom,
} from "../../lib/agent/dca";
import DcaTicket from "./DcaTicket";
import DcaChart from "./DcaChart";

const dcaReplays = replayCatalog.filter(row => row.strategy === 'futures-dca');
const SHAPE_FIELDS = ['step', 'stepScale', 'adds', 'baseWeight', 'addWeight', 'takeProfit', 'stopLoss'];
const REC = { SOL: 'balanced', BTC: 'steady', ETH: 'balanced', HYPE: 'active' };
const COIN = { BTC: '/assets/design/coin-btc.svg', ETH: '/assets/design/coin-eth.svg', SOL: '/assets/design/coin-sol.svg', HYPE: '/assets/design/coin-hype.svg' };
const LEV_CAP = { SOL: 25, BTC: 40, ETH: 25, HYPE: 10 };
const shapeSub = (s) => +(s.stepBps / 100).toFixed(2) + '% · ' + s.adds + ' adds';

/** The form's fields for a replay row's params (step and take profit in percent, base and add as weights). */
function replayFields(p) {
  return { step: String(p.step), stepScale: Number(p.sm).toFixed(2), adds: String(p.n), baseWeight: String(p.base), addWeight: String(p.dca),
    takeProfit: String(p.tp), stopLoss: String(p.sl) };
}

export default class DcaDetailScreen extends DCLogic {
  constructor(props) {
    super(props);
    const base = findShape(DCA_DEFAULT.shape);
    this.state = { market: 'SOL', side: 'long', mode: 'manual', preset: 'balanced', shapeBase: base.id, ...shapeForm(base), lev: DCA_DEFAULT.leverage,
      amount: DCA_DEFAULT.amount, addsAuto: true, fitAdds: null, adv: false, validation: null, chart: 'chart', tf: DEFAULT_CHART_TIMEFRAME, pos: 'running',
      hideOther: false, phoenixMicro: null, minMicro: null, dcaMaxUsdc: null, dcaMinUsdc: null, agentsRunning: 0, aiPick: null, aiSel: null, aiBusy: false, aiError: '',
      details: false, rightW: 400, topH: 520, drag: null, linkNote: '', ...props.initialSettings };
    this.TOTAL = 880;
    this.onAgentsRunning = (n) => { if (this.state.agentsRunning !== n) this.setState({ agentsRunning: n }); };
    this.onDeployStatus = (s) => {
      const minMicro = s.minimumMicro ?? this.state.minMicro;
      if (this.state.phoenixMicro !== s.phoenixMicro || this.state.minMicro !== minMicro) this.setState({ phoenixMicro: s.phoenixMicro, minMicro });
    };
    // The plane's answer: the chart's plan lines, and the adds that fit the amount while the adds follow the shape.
    this.onValidation = (v) => {
      const fit = addsThatFit(v);
      this.setState((prev) => {
        const next = { validation: v };
        if (prev.addsAuto && fit !== null && fit < Number(prev.adds) && fit !== prev.fitAdds) next.fitAdds = fit;
        return next;
      });
    };
    this.adapter = dcaAdapter((v) => this.onValidation(v));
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
  /** A Marketplace link: its research shape and side, at most 3x (the plane's Futures DCA leverage), adds cut to fit. */
  openSetup(setup, mode = 'manual') {
    const replay = setup?.strategy === 'futures-dca' ? replayFor(setup) : null;
    if (!replay) { this.setState({ chart: 'chart', linkNote: 'That setup has no research row here. The form shows the default.' }); return; }
    const p = replay.params;
    const lev = Math.min(3, replay.leverage);
    const notes = [];
    if (replay.leverage > 3) notes.push('This research setup used ' + replay.leverage + 'x; Futures DCA runs at 3x at most, so the form opens at 3x.');
    if (p.am !== undefined && p.am !== 1) notes.push('This research setup grew each add; Futures DCA keeps every add the same size.');
    const fields = replayFields(p);
    const shape = shapeFrom({ ...fields, market: replay.market, side: p.side, leverage: lev, amount: '1' });
    const named = 'bad' in shape ? null : namedShapeOf(shape);
    this.setState({ market: replay.market, side: p.side === 'short' ? 'short' : 'long', lev, ...fields, shapeBase: named ? named.id : 'custom',
      addsAuto: true, fitAdds: null, mode, marketplaceAi: mode === 'ai' ? replay : null, chart: 'chart', linkNote: notes.join(' ') });
  }
  componentDidMount() {
    const market = this.props.initialSettings ? null : linkedMarket();
    if (market && market !== this.state.market) this.renderVals().setMarket({ target: { value: market } });
    const params = new URLSearchParams(window.location.search);
    const setup = readSetup(params);
    if (!this.props.initialSettings && setup) this.openSetup(setup, params.get('panel') === 'ai' ? 'ai' : 'manual');
    this.unTk = subscribeTickers((tickers) => this.setState({ tickers }));
    this.unM = subscribeTradeMarkets((markets) => this.setState({ markets }));
    // The plane's Futures DCA limits: maxAmountMicro is the server's agent ceiling when one is set. Retried while the
    // plane starts (the launcher opens the page first).
    const loadLimits = (tries) => fetch('/api/agent/plane/strategies', { cache: 'no-store' }).then((r) => r.ok ? r.json() : Promise.reject(r.status)).then((body) => {
      const g = Array.isArray(body?.data) ? body.data.find((x) => x?.id === 'futures-dca') : null;
      const max = Number(g?.maxAmountMicro) / 1e6, min = Number(g?.minAmountMicro) / 1e6;
      if (!(Number.isFinite(max) && max > 0)) throw Error('no futures-dca limits');
      this.setState((prev) => ({ dcaMaxUsdc: max, dcaMinUsdc: min > 0 ? min : null, amount: !this.props.initialSettings && Number(prev.amount) > max ? String(max) : prev.amount }));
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
    this.unTk?.();
    this.unM?.();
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
    const maxUsdc = Math.min(DCA_RULES.maxUsdc, st.dcaMaxUsdc > 0 ? st.dcaMaxUsdc : DCA_RULES.maxUsdc);
    const minUsdc = st.dcaMinUsdc > 0 ? st.dcaMinUsdc : DCA_RULES.minUsdc;
    const maxLabel = maxUsdc.toLocaleString('en-US') + ' USDC' + (maxUsdc < DCA_RULES.maxUsdc ? ' on this server' : '');
    const id = st.market;
    const isLong = st.side === 'long';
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
    const tone = (s) => s.charAt(0) === '-' ? 'var(--loss)' : 'var(--profit)';
    const m = { id, coin: COIN[id], price: fmtP(d.price), change: tk ? fmtPct(tk.change24hPct) : '--' };
    const stats = [
      { label: 'Mark', value: fmtP(d.price), color: 'var(--ink-1)' },
      { label: 'Index', value: fmtP(d.index), color: 'var(--ink-1)' },
      { label: 'Funding / Countdown', value: d.funding + ' / ' + untilNextHour(st.clock || Date.now()), color: tone(d.funding) },
      { label: '24h high', value: fmtP(d.hi), color: 'var(--ink-1)' },
      { label: '24h low', value: fmtP(d.lo), color: 'var(--ink-1)' },
      { label: '24h volume (USDC)', value: d.vol, color: 'var(--ink-1)' },
    ];

    // The form: the adds follow the shape (cut by the plane to what the amount carries) until the user types them.
    const shapeAdds = Number(st.adds);
    const effAdds = st.addsAuto && st.fitAdds !== null && st.fitAdds < shapeAdds ? String(st.fitAdds) : st.adds;
    const form = { market: id, side: st.side, leverage: st.lev, step: st.step, stepScale: st.stepScale, adds: effAdds, baseWeight: st.baseWeight,
      addWeight: st.addWeight, takeProfit: st.takeProfit, stopLoss: st.stopLoss, amount: st.amount };
    const fieldHint = dcaFormHint(form);
    const amt = parseFloat(st.amount);
    const fundsKnown = AVAIL !== null && phoenixUsdc !== null;
    let amtHint = '';
    if (st.amount !== '' && !isFinite(amt)) amtHint = 'Enter an amount in USDC';
    else if (isFinite(amt) && amt < minUsdc) amtHint = 'Minimum ' + minUsdc + ' USDC';
    else if (isFinite(amt) && amt > maxUsdc) amtHint = 'Maximum ' + maxLabel;
    else if (fundsKnown && isFinite(amt) && amt > FUNDS + 1e-9) amtHint = 'Above your USDC (wallet and Phoenix account)';
    let deployHint = null;
    if (!tk) deployHint = 'Waiting for the market price.';
    else if (fieldHint) deployHint = fieldHint.text;
    else if (amtHint || !(amt > 0)) deployHint = amtHint || 'Enter an amount in USDC';
    const draft = deployHint ? null : dcaDraft(form);
    if (!deployHint && !draft) deployHint = 'Check the settings and the amount.';
    const pct = FUNDS > 0 && isFinite(amt) ? Math.max(0, Math.min(100, Math.round(amt / FUNDS * 100))) : 0;
    const resetFit = { fitAdds: null };
    const userFit = !st.addsAuto ? addsThatFit(st.validation) : null;
    const levCap = Math.min(3, LEV_CAP[id] ?? 3);
    const levOpts = DCA_RULES.leverage.filter((x) => x <= levCap);

    // Chart: the plane's round-1 plan for this setting (the running agent's own lines replace it in DcaChart).
    const v = st.validation && st.validation.ok && st.validation.normalized.market === id && st.validation.normalized.side === st.side ? st.validation : null;
    const planLevels = v ? dcaLevels({ entry: v.estimate.base.price, entryTitle: 'Base', adds: v.estimate.adds,
      takeProfit: v.estimate.provisionalBracket.takeProfitPrice, stopLoss: v.estimate.provisionalBracket.stopLossPrice }, st.side) : [];

    // Backtest outcomes: the research replay of exactly this form's setting, when one exists (real backtests).
    const actual = { side: st.side, step: Number(st.step), tp: Number(st.takeProfit), base: Number(st.baseWeight), dca: Number(st.addWeight),
      n: Number(effAdds), sm: Number(st.stepScale), am: 1, lev: st.lev, sl: Number(st.stopLoss), reinvest: true, trigOn: false };
    const replay = dcaReplays.find(r => r.market === id && r.leverage === st.lev && dcaSettingsMatch(r.params, actual)) ?? null;
    const bt = { caption: noBacktest, stats: [], bins: [], ticks: [] };
    if (replay?.windows) {
      const w = replay.windows;
      bt.caption = 'Simulation · ' + replayPeriod.from + ' to ' + replayPeriod.until + ' UTC · ' + w.count + ' overlapping 30d windows · ' + replay.source;
      bt.stats = [['Backtest APR', reportPct(replay.apr, true)], ['Net over 330 days', reportPct(replay.netReturn, true)], ['Max drawdown', reportPct(replay.maxDrawdown)],
        ['Mean 30-day PnL', reportPct(w.mean, true)], ['Made money', reportPct(w.winRate)], ['Median', reportPct(w.median, true)],
        ['Worst 10%', reportPct(w.p10, true)], ['Worst', reportPct(w.worst, true)]]
        .map(([label, value]) => ({ label, value, color: label === 'Max drawdown' ? 'var(--ink-1)' : tone(value) }));
      const low = Math.floor(w.worst * 100), high = Math.ceil(w.best * 100);
      const counts = Array(18).fill(0), width = (high - low || 1) / counts.length;
      for (const value of w.returns) counts[Math.min(17, Math.max(0, Math.floor((100 * value - low) / width)))]++;
      const max = Math.max(1, ...counts);
      bt.ticks = [0, 1, 2, 3].map(i => (low + i * (high - low) / 3).toFixed(1) + '%');
      bt.bins = counts.map((count, i) => ({ tip: (low + i * width).toFixed(1) + '% to ' + (low + (i + 1) * width).toFixed(1) + '%: ' + count + ' windows',
        style: 'flex: 1; min-width: 0; height: ' + 100 * count / max + '%; background: ' + (low + i * width < 0 ? 'var(--loss)' : 'var(--profit)') }));
    }

    // The form has no shape chips (operator, 2026-12-07): the fields keep the shape, named when they match one.
    // Auto-fill (operator, 2026-12-07): each field the plane's bounds refuse takes the default shape's value, a valid one
    // stays; the adds follow what the plane says the amount carries; the leverage stays among this market's options and
    // the amount inside the limits and the funds. Code fills the form; the plane still validates every value.
    const autoFill = () => {
      const def = shapeForm(findShape(DCA_DEFAULT.shape));
      let next = { ...form, adds: st.adds };
      for (let i = 0; i <= SHAPE_FIELDS.length; i++) {
        const h = dcaFormHint(next);
        if (!h) break;
        next = { ...next, [h.field]: def[h.field] };
      }
      const lev = levOpts.includes(st.lev) ? st.lev : Math.min(DCA_DEFAULT.leverage, levCap);
      // The amount never goes above the server's maximum or the funds: the adds are cut to fit it instead. The plane's
      // minimum for this setting only raises it when that stays within (live 2026-12-07: 27 USDC above a 20 USDC max).
      const hi = Math.max(minUsdc, Math.min(maxUsdc, FUNDS === null ? maxUsdc : Math.floor(FUNDS * 100) / 100));
      const planeMin = st.minMicro ? Number(st.minMicro) / 1e6 : 0;
      const lo = planeMin > minUsdc && planeMin <= hi ? planeMin : minUsdc;
      const want = isFinite(amt) && amt > 0 ? amt : Number(DCA_DEFAULT.amount);
      const clamped = Math.min(Math.max(want, lo), hi);
      const amount = clamped <= lo ? Math.min(hi, Math.ceil(lo * 100) / 100) : Math.floor(clamped * 100) / 100;
      const fit = addsThatFit(st.validation);
      const shape = shapeFrom({ ...next, leverage: lev });
      const named = 'bad' in shape ? null : namedShapeOf(shape);
      this.setState({ ...Object.fromEntries(SHAPE_FIELDS.map((k) => [k, next[k]])), lev, amount: String(amount), shapeBase: named ? named.id : 'custom',
        addsAuto: true, fitAdds: fit !== null && fit < Number(next.adds) ? fit : null });
    };
    const setField = (field, value) => {
      if (field === 'adds') { this.setState({ adds: value, addsAuto: false, ...resetFit }); return; }
      const next = { ...form, adds: st.adds, [field]: value };
      const s = shapeFrom(next);
      const named = 'bad' in s ? null : namedShapeOf(s);
      this.setState({ [field]: value, shapeBase: named ? named.id : 'custom', ...resetFit });
    };

    // Ask AI: only setups whose saved 2026 replay came out positive (lib/strategyPicks.ts), at most 3x, real backtests
    // shown as they are. A side with no positive setup cannot be picked here; the card follows the side that has one.
    // A Marketplace link opened with panel=ai shows its own setup first (marketplaceAi).
    const linked = st.marketplaceAi?.market === id && st.marketplaceAi.params.side === st.side ? st.marketplaceAi : null;
    const pool = positiveSetups('futures-dca', id);
    const poolSide = (s) => pool.filter((r) => setupSide(r) === s);
    const aiSide = linked || poolSide(st.side).length ? st.side : (poolSide('long').length ? 'long' : 'short');
    const aiLong = aiSide === 'long';
    const sidePool = poolSide(aiSide);
    const sel = linked || (st.aiSel && st.aiSel.market === id && sidePool.find((r) => setupId(r) === st.aiSel.id)) || sidePool[0] || null;
    // The model's pick from Analyze, while it is valid (30 minutes) and for this market. "AI pick" marks only that.
    const pickNow = st.aiPick && st.aiPick.market === id && (st.clock || Date.now()) < st.aiPick.expiresAtLocal ? st.aiPick : null;
    const shownPick = !!pickNow && !!sel && pickNow.id === setupId(sel);
    const sideCol = aiLong ? 'var(--profit)' : 'var(--loss)';
    const sp = sel ? sel.params : {};
    const ai = sel ? {
      title: (aiLong ? 'Long' : 'Short') + ' · ' + setupTitle(sel), lev: (aiLong ? 'Long ' : 'Short ') + sel.leverage + 'x', isPick: shownPick,
      apr: reportPct(sel.apr, true), runtimeLabel: 'Mean 30-day PnL', runtime: sel.windows ? reportPct(sel.windows.mean, true) : 'Unavailable',
      levStyle: 'height: 18px; padding: 0 6px; font-size: 10px; background: ' + (aiLong ? 'rgb(47 212 140 / 0.14)' : 'rgb(229 72 77 / 0.16)') + '; color: ' + sideCol,
      dist: sel.windows ? [['Made money', reportPct(sel.windows.winRate)], ['Median 30d', reportPct(sel.windows.median, true)], ['Worst 10%', reportPct(sel.windows.p10, true)]]
        .map(([label, value]) => ({ label, value, color: tone(value), cell: 'display: flex; flex-direction: column; gap: 7px' })) : [],
      rows: [
        { label: aiLong ? 'Price drop steps' : 'Price rise steps', value: +Number(sp.step).toFixed(2) + '% · ' + sp.n + ' adds' + (Number(sp.sm) > 1 ? ' · x' + Number(sp.sm).toFixed(2) : ''), color: 'var(--ink-1)' },
        { label: 'Take profit per round', value: +Number(sp.tp).toFixed(2) + '%', color: 'var(--profit)' },
        { label: 'Stop loss', value: (aiLong ? '-' : '+') + +Number(sp.sl).toFixed(2) + '% from avg entry', color: 'var(--loss)' },
        { label: 'Leverage', value: sel.leverage + 'x', color: 'var(--ink-1)' },
      ],
    } : null;
    const more = sidePool.filter((r) => !sel || setupId(r) !== setupId(sel)).slice(0, 2).map((r) => ({ title: setupTitle(r) + ' · ' + r.leverage + 'x', apr: reportPct(r.apr, true),
      runtimeLabel: 'Mean 30-day PnL', runtime: reportPct(r.windows.mean, true), pick: () => this.setState({ aiSel: { market: id, id: setupId(r) }, marketplaceAi: null, linkNote: '' }) }));
    // The Marketplace link path: the row's own settings in the Manual form, where the plane validates them.
    const useAi = () => { if (sel) this.openSetup(sel); };
    // Analyze: the server reads the market and the positive setups, the model picks one, code shows its figures.
    const analyze = async () => {
      if (st.aiBusy) return;
      const market = id;
      this.setState({ aiBusy: true, aiError: '' });
      const res = await requestAnalysis({ kind: 'strategy', strategy: 'futures-dca', market });
      if (this.state.market !== market) { this.setState({ aiBusy: false }); return; }
      if (!res.ok) { this.setState({ aiBusy: false, aiError: res.message }); return; }
      const row = positiveSetups('futures-dca', market).find((r) => setupId(r) === res.data.pick.id);
      if (!row) { this.setState({ aiBusy: false, aiError: 'The analysis is unavailable right now. Try again in a minute.' }); return; }
      this.setState({ aiBusy: false, side: setupSide(row), aiSel: { market, id: setupId(row) }, marketplaceAi: null, linkNote: '', details: false, ...resetFit,
        aiPick: { market, id: setupId(row), read: res.data.read, expiresAtLocal: res.expiresAtLocal } });
    };

    // Layout
    const totalH = this.TOTAL;
    const topH = Math.min(st.topH, totalH - 220);
    const dragging = !!st.drag;
    const tab = (on) => 'sol-tab' + (on ? ' sol-tab--on' : '');
    const clampW = (w) => Math.max(320, Math.min(620, w));
    const clampH = (h) => Math.max(260, Math.min(totalH - 220, h));
    const setMarketTo = (k) => this.setState({ market: k, lev: Math.min(st.lev, Math.min(3, LEV_CAP[k] ?? 3)), preset: st.mode === 'ai' ? REC[k] : st.preset, minMicro: null, validation: null, ...resetFit });
    return {
      m, stats, planLevels, chartTf: CHART_TF, bt,
      rootStyle: 'min-height: 100vh; display: flex; flex-direction: column; background: var(--void); color: var(--ink-1); font-family: var(--font-sans);' + (dragging ? ' user-select: none; cursor: ' + (st.drag === 'v' ? 'col-resize' : 'row-resize') + ';' : ''),
      termStyle: 'display: grid; grid-template-columns: minmax(0, 1fr) 6px ' + st.rightW + 'px; min-width: 0; border-bottom: 1px solid var(--line-1)',
      chartStyle: 'display: flex; flex-direction: column; height: ' + topH + 'px; min-height: 0',
      posStyle: 'display: flex; flex-direction: column; height: ' + (totalH - 6 - topH) + 'px; min-height: 0',
      sideStyle: 'display: flex; flex-direction: column; align-self: stretch; contain: size; overflow-y: auto; border-left: 1px solid var(--line-1); min-width: 0',
      bodyStyle: st.mode === 'ai' ? 'display: flex; flex-direction: column; gap: 18px; padding: 16px 18px 22px' : 'display: flex; flex-direction: column; flex: 1 0 auto',
      chartTabs: [['chart', 'Chart'], ['backtest', 'Backtest outcomes']].map(([k, label]) => ({ label, cls: tab(st.chart === k), pick: () => this.setState({ chart: k }) })),
      tfs: ['5m', '15m', '1H', '4H', '1D', '1W'].map((t) => ({ label: t, pick: () => this.setState({ tf: t }), style: 'height: 24px; padding: 0 7px; border: none; border-radius: 4px; cursor: pointer; font: 600 11px/1 var(--font-sans); background: transparent; color: ' + (st.tf === t ? 'var(--ink-1)' : 'var(--ink-3)') })),
      isChart: st.chart === 'chart', isBacktest: st.chart === 'backtest',
      runningN: st.agentsRunning || 0, onAgentsRunning: this.onAgentsRunning,
      posTabs: [['running', 'Running'], ['history', 'History'], ['orders', <>{'Open orders'}<OpenOrdersCount market={st.hideOther ? id : null} /></>], ['funding', 'Funding']].map(([k, label]) => ({ label, cls: 'sol-pill' + (st.pos === k ? ' sol-pill--on' : ''), pick: () => this.setState({ pos: k }) })),
      posTab: st.pos === 'history' ? 'history' : st.pos === 'orders' ? 'orders' : st.pos === 'funding' ? 'funding' : 'running',
      hideOther: st.hideOther, toggleHideOther: () => this.setState({ hideOther: !st.hideOther }),
      pickAgentMarket: (k) => { if (k !== id) setMarketTo(k); this.setState({ chart: 'chart' }); },
      setMarket: (e) => setMarketTo(e.target.value),
      modeTabs: [['ai', 'Ask AI'], ['manual', 'Manual']].map(([k, label]) => ({ label, cls: tab(st.mode === k), pick: () => this.setState({ mode: k }) })),
      isAi: st.mode === 'ai', isManual: st.mode !== 'ai',
      sideBtns: [['long', 'Long'], ['short', 'Short']].map(([k, label]) => {
        const ok = poolSide(k).length > 0, on = aiSide === k;
        return { label, on, disabled: !ok, title: ok ? undefined : 'No ' + label + ' setup on ' + id + ' had a positive 2026 backtest.',
          pick: () => { if (ok) this.setState({ side: k, ...resetFit }); },
          style: 'height: 30px; border: none; border-radius: 6px; cursor: ' + (ok ? 'pointer' : 'not-allowed') + '; font: 600 13px/1 var(--font-sans); background: ' + (on ? (k === 'long' ? 'var(--profit)' : 'var(--loss)') : 'transparent') + '; color: ' + (on ? (k === 'long' ? 'var(--ink-inverse)' : '#FFFFFF') : 'var(--ink-3)') + (ok ? '' : '; opacity: 0.45') };
      }),
      analyze, aiBusy: st.aiBusy, aiError: st.aiError, analyzeLabel: st.aiBusy ? 'Reading ' + id : 'Analyze ' + id,
      aiThinking: 'Reading ' + id + ': trend, volatility, funding and the backtests',
      aiEmpty: 'No Futures DCA setup on ' + id + ' had a positive 2026 backtest.',
      aiRead: shownPick ? pickNow.read : null,
      aiUntil: shownPick ? new Date(pickNow.expiresAtLocal).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '',
      ai, more, useAi,
      aiIntro: 'Analyze reads trend, volatility and funding on ' + id + '-PERP and picks from the setups below.',
      showDetails: st.details, toggleDetails: () => this.setState({ details: !st.details }), detailsChevron: st.details ? 'transform: rotate(180deg)' : '',
      useStyle: 'height: 44px; font-weight: 600; background: ' + sideCol + '; color: ' + (aiLong ? 'var(--ink-inverse)' : '#FFFFFF'),
      linkNote: st.linkNote,
      ticket: {
        available: FUNDS === null ? '--' : (Math.floor(FUNDS * 100) / 100).toFixed(2), depositHref: '/trade/' + id.toLowerCase() + '/manual', mark: fmtP(d.price),
        side: st.side, setSide: (s) => this.setState({ side: s, ...resetFit }),
        leverage: st.lev, leverageOptions: levOpts, setLeverage: (x) => this.setState({ lev: x, ...resetFit }),
        step: st.step, stepScale: st.stepScale, adds: effAdds, baseWeight: st.baseWeight, addWeight: st.addWeight, takeProfit: st.takeProfit, stopLoss: st.stopLoss,
        set: setField, fieldHint, autoFill,
        addsNote: userFit !== null ? 'At this amount, up to ' + userFit + ' adds fit (each order at least 5 USDC).' : null,
        addsFix: userFit !== null ? { label: 'Use ' + userFit + ' adds', apply: () => this.setState({ adds: String(userFit), addsAuto: false, ...resetFit }) } : null,
        showAdvanced: st.adv, toggleAdvanced: () => this.setState({ adv: !st.adv }),
        amount: st.amount, setAmount: (t) => this.setState({ amount: t, ...resetFit }), pct, sliderDisabled: !(FUNDS > 0),
        setPct: (p) => { if (FUNDS > 0) this.setState({ amount: p ? (Math.floor(Math.min(FUNDS, maxUsdc) * p) / 100).toFixed(2) : '', ...resetFit }); },
        amtHint, minText: 'Min ' + (st.minMicro ? Math.max(minUsdc, Number(st.minMicro) / 1e6) : minUsdc).toFixed(2) + ' USDC',
        maxText: 'Max ' + (FUNDS === null ? maxUsdc.toFixed(2) : Math.min(maxUsdc, Math.floor(FUNDS * 100) / 100).toFixed(2)) + ' USDC',
        rows: [['Total margin', isFinite(amt) && amt > 0 ? amt.toFixed(2) + ' USDC' : '--'], ['Position if all fill', isFinite(amt) && amt > 0 ? (amt * st.lev).toFixed(2) + ' USDC' : '--']],
        draft, deployHint, adapter: this.adapter, onStatus: this.onDeployStatus,
      },
      startV: (e) => { this.dragInfo = { kind: 'v', x: e.clientX, w: st.rightW }; this.setState({ drag: 'v' }); e.preventDefault(); },
      startH: (e) => { this.dragInfo = { kind: 'h', y: e.clientY, h: topH }; this.setState({ drag: 'h' }); e.preventDefault(); },
      keyV: (e) => { if (e.key === 'ArrowLeft') this.setState({ rightW: clampW(st.rightW + 24) }); if (e.key === 'ArrowRight') this.setState({ rightW: clampW(st.rightW - 24) }); },
      keyH: (e) => { if (e.key === 'ArrowUp') this.setState({ topH: clampH(topH - 24) }); if (e.key === 'ArrowDown') this.setState({ topH: clampH(topH + 24) }); },
    };
  }

  render() {
    const v = this.renderVals();
    const navLink = { display: "flex", alignItems: "center", height: "28px", padding: "0 10px", borderRadius: "6px", font: "500 13px/1 var(--font-sans)", color: "var(--text-muted)", textDecoration: "none" };
    return (
<>
<style dangerouslySetInnerHTML={{ __html: "\nbody{margin:0;background:#15191d}\na:not(.fl-btn){color:#86dc57}a:not(.fl-btn):hover{color:#9ce676}\n.fl-btn{transition:background-color 140ms,box-shadow 160ms,transform 160ms,filter 140ms,color 140ms}\na.fl-btn--primary,a.fl-btn--primary:hover,a.fl-btn--primary:visited{color:var(--action-primary-fg)}\n.fl-btn--primary:hover:not(:disabled){background:#9ce676;box-shadow:0 0 0 3px rgb(134 220 87 / 0.18),0 8px 22px -8px rgb(134 220 87 / 0.65);transform:translateY(-1px)}\n.fl-btn:active:not(:disabled){transform:none;box-shadow:none;filter:none}\n.fl-btn--secondary:hover:not(:disabled){border-color:var(--ink-3)}\n.cd-split{background:transparent;border:none;padding:0;transition:background-color 130ms}\n.cd-split:hover,.cd-split:focus-visible{background:rgb(134 220 87 / 0.35);outline:none}\n.gc-link{border:none;background:none;padding:0;cursor:pointer;font:500 12px/1 var(--font-sans);color:#86dc57}\n.gc-link:hover{color:#9ce676}\n@media (max-width:960px){.cd-term{grid-template-columns:1fr !important}.cd-split{display:none}.cd-side{border-left:none !important;border-top:1px solid rgb(255 255 255 / 0.07)}}\n" }} />
<div className="sol-agent-root" style={css(v.rootStyle)}>
<header className="fl-header">
  <a href="/" aria-label="4lpha home" style={{ display: "flex", alignItems: "center", textDecoration: "none" }}>
    <img src="/assets/design/logo-wordmark.png" alt="4lpha" style={{ height: "24px", width: "auto", display: "block" }} />
  </a>
  <nav className="sol-hide-sm" style={{ display: "flex", alignItems: "center", gap: "2px" }}>
    <a href="/chat" className="fl-navlink" style={navLink}>{"Chat"}</a>
    <a href="/" className="fl-navlink fl-navlink--active" style={{ ...navLink, color: "var(--brand)" }}>{"Marketplace"}</a>
    <a href="/trade/sol" className="fl-navlink" style={navLink}>{"Trade"}</a>
    <a href="/agent" className="fl-navlink" style={navLink}>{"Account"}</a>
    <XNavLink />
    <a href="https://docs.4lpha.tech/sol" target="_blank" rel="noopener noreferrer" className="fl-navlink" style={{ ...navLink, gap: "6px" }}>{"Docs"}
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
      <span style={{ fontSize: "11px", color: "var(--ink-3)" }}>{"Futures DCA · Phoenix"}</span>
      <AgentMarketMenu current={v.m.id} onPick={(k) => v.setMarket({ target: { value: k } })} />
    </div>
  </div>
  <div style={{ display: "flex", flexDirection: "column", gap: "5px" }}>
    <span style={{ font: "700 17px/1 var(--font-sans)", color: v.m.change.startsWith("-") ? "var(--loss)" : "var(--profit)" }}>{v.m.price}</span>
    <span style={{ fontSize: "11px", color: v.m.change.startsWith("-") ? "var(--loss)" : "var(--profit)" }}>{v.m.change}</span>
  </div>
  {v.stats.map((s) => (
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
        {v.chartTabs.map((t) => <button key={t.label} type="button" className={t.cls} onClick={t.pick}>{t.label}</button>)}
        {v.isChart ? <span className="gc-source"><img src="/assets/design/phoenix.png" alt="" width="12" height="12" />{"MARK PRICE · PHOENIX"}</span> : null}
      </div>
      {v.isChart && <>
        <div className="sol-chart-key">{v.tfs.map(t => <button type="button" key={t.label} onClick={t.pick} style={css(t.style)}>{t.label}</button>)}</div>
        <DcaChart symbol={v.m.id} timeframe={v.chartTf} planLevels={v.planLevels} />
      </>}
      {v.isBacktest ? (
        <div style={{ display: "flex", flexDirection: "column", flex: "1", minHeight: "0" }}>
          <div style={{ display: "flex", alignItems: "center", gap: "4px", padding: "8px 12px" }}>
            <span style={{ flex: "1" }} />
            <span style={{ fontSize: "11px", color: "var(--ink-3)" }}>{v.bt.caption}</span>
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(4, minmax(0, 1fr))", gap: "8px", padding: "6px 16px 10px" }}>
            {v.bt.stats.map((s) => (
              <span key={s.label} style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                <span style={{ fontSize: "11px", color: "var(--ink-3)" }}>{s.label}</span>
                <span style={{ font: "700 16px/1 var(--font-sans)", color: s.color }}>{s.value}</span>
              </span>
            ))}
          </div>
          <div style={{ position: "relative", flex: "1", minHeight: "0" }}>
            <div style={{ position: "absolute", left: "16px", right: "16px", top: "8px", bottom: "26px", display: "flex", alignItems: "flex-end", gap: "3px", borderBottom: "1px solid var(--line-2)" }}>
              {v.bt.bins.map((b, i) => <div key={i} title={b.tip} style={css(b.style)} />)}
            </div>
            <div style={{ position: "absolute", left: "16px", right: "16px", bottom: "6px", display: "flex", justifyContent: "space-between", fontSize: "10px", color: "var(--ink-3)" }}>
              {v.bt.ticks.map((t, i) => <span key={i}>{t}</span>)}
            </div>
          </div>
        </div>
      ) : null}
    </section>
    <button type="button" className="cd-split" role="separator" aria-orientation="horizontal" aria-label="Resize chart and agents panels" onPointerDown={v.startH} onKeyDown={v.keyH} style={{ height: "6px", width: "100%", cursor: "row-resize", borderTop: "1px solid var(--line-1)" }} />
    <section aria-label="Your agents" style={css(v.posStyle)}>
      <AgentModeTabs active="dca" market={v.m.id} running={v.runningN} />
      <div style={{ display: "flex", alignItems: "center", gap: "4px", padding: "8px 14px" }}>
        {v.posTabs.map((t, i) => <button key={i} type="button" className={t.cls} onClick={t.pick} style={{ height: "28px", fontSize: "13px" }}>{t.label}</button>)}
        <span style={{ flex: "1" }} />
        <label style={{ display: "flex", alignItems: "center", gap: "6px", fontSize: "12px", color: "var(--ink-3)" }}>
          <input type="checkbox" checked={v.hideOther} onChange={v.toggleHideOther} style={{ accentColor: "#86dc57" }} />{"Hide other markets"}
        </label>
      </div>
      {v.posTab === "orders" ? <GridOpenOrders market={v.hideOther ? v.m.id : null} /> : v.posTab === "funding" ? <OwnerFundingTab strategyId="futures-dca" market={v.hideOther ? v.m.id : null} /> : <GridAgentsPanel strategyId="futures-dca" tab={v.posTab} onRunning={v.onAgentsRunning} market={v.hideOther ? v.m.id : null} onPickMarket={v.pickAgentMarket} empty={(
        <div style={{ flex: "1", minHeight: "0", overflow: "auto", display: "flex", flexDirection: "column", alignItems: "center", padding: "12px 16px 20px" }}>
          <span style={{ fontSize: "12px", color: "var(--ink-3)" }}>{"No agents found"}</span>
          <RelatedStrategyCards strategy="futures-dca" market={v.m.id} onSelect={setup => this.openSetup(setup)} />
        </div>
      )} />}
    </section>
  </div>
  <button type="button" className="cd-split" role="separator" aria-orientation="vertical" aria-label="Resize settings panel" onPointerDown={v.startV} onKeyDown={v.keyV} style={{ width: "6px", height: "100%", cursor: "col-resize", borderLeft: "1px solid var(--line-1)" }} />
  <aside className="cd-side" aria-label="Futures DCA settings" style={css(v.sideStyle)}>
    <div style={{ display: "flex", alignItems: "center", gap: "22px", padding: "0 18px", marginTop: "10px", borderBottom: "1px solid var(--line-1)" }}>
      {v.modeTabs.map((t) => <button key={t.label} type="button" className={t.cls} onClick={t.pick} style={{ display: "flex", alignItems: "center", gap: "6px" }}>{t.label}</button>)}<QuickGuideButton strategy="dca" />
    </div>
    <div style={css(v.bodyStyle)}>
      {v.linkNote ? <p className="ticket-caption" role="status" style={{ margin: v.isAi ? "0" : "12px 18px 0" }}>{v.linkNote}</p> : null}
      {v.isAi ? (<>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "4px", padding: "3px", borderRadius: "8px", background: "var(--raised-3)" }}>
          {v.sideBtns.map((b) => <button key={b.label} type="button" aria-pressed={b.on} disabled={b.disabled} title={b.title} onClick={b.pick} style={css(b.style)}>{b.label}</button>)}
        </div>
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
        <button type="button" className="fl-btn fl-btn--secondary fl-btn--lg fl-btn--block" onClick={v.analyze} disabled={v.aiBusy}>{v.analyzeLabel}</button>
        {v.aiError ? <p role="status" style={{ margin: 0, fontSize: "13px", color: "var(--ink-2)" }}>{v.aiError}</p> : null}
        {!v.ai ? <p role="status" style={{ margin: 0, fontSize: "13px", color: "var(--ink-2)" }}>{v.aiEmpty}</p> : (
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
              {v.ai.dist.length ? (
                <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: "8px", padding: "12px", borderRadius: "8px", background: "var(--raised-2)" }}>
                  {v.ai.dist.map((s) => (
                    <span key={s.label} style={css(s.cell)}>
                      <span style={{ fontSize: "11px", color: "var(--ink-3)" }}>{s.label}</span>
                      <span style={{ font: "600 14px/1 var(--font-sans)", color: s.color }}>{s.value}</span>
                    </span>
                  ))}
                </div>
              ) : null}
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
          <button type="button" className="fl-btn fl-btn--block" onClick={v.useAi} style={css(v.useStyle)}>{"Use this setup"}</button>
        </div>
        )}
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
      {v.isManual ? <DcaTicket t={v.ticket} /> : null}
    </div>
  </aside>
</div>
<PriceTicker />
</div>
</>
    );
  }
}
