import { randomUUID } from 'node:crypto';
import type { Market } from '../domain/markets.ts';
import { minBig, formatScaled, numberToDecimal } from '../lib/decimal.ts';
import { createMemoryStore, type MemoryStore } from '../store/memory.ts';
import type { ActivityKind, AgentState, HeldReason } from '../store/types.ts';
import { checkCaps, increaseRoomLots } from '../strategies/neutral-carry/caps.ts';
import { BACKTEST_REBALANCE, BACKTEST_RULES, MAX_AMOUNT_MICRO, MIN_AMOUNT_MICRO, presetsForMarket, type RebalanceConfig } from '../strategies/neutral-carry/config.ts';
import { decideFunding, type CarryPhase } from '../strategies/neutral-carry/funding-rules.ts';
import { decideRebalance, marginHealth, type MarginHealth } from '../strategies/neutral-carry/rebalance.ts';
import { sizeEntry } from '../strategies/neutral-carry/sizing.ts';
import type { ExecutionAccount, ExecutionInstruction } from '../venue/execution.ts';
import { decimal } from '../venue/paper/account.ts';
import type { PaperFrame } from '../venue/paper/feed.ts';
import { PaperRefusal, PaperVenue, type MarketEvents } from '../venue/paper/venue.ts';

export type PaperControl = 'pause' | 'resume' | 'stop';
export interface PaperRunOptions {
  market: Market;
  preset: string;
  amountMicro: bigint;
  now?: () => number;
  store?: MemoryStore;
  slippageBps?: bigint;
  builderBps?: bigint;
  rebalanceConfig?: RebalanceConfig;
}

// Public capacity does not include this simulated account. Overlay its exposure before asking the cap engine.
function capacity(f: PaperFrame, a: ExecutionAccount) {
  const traderSpotAtoms = a.spotAtoms.get(f.collateral.symbol) ?? 0n;
  const lots = a.positionLots.get(f.market) ?? 0n;
  const oi = f.venueMarket.openInterestLots;
  return {
    traderSpotAtoms,
    venueMarket: { ...f.venueMarket, openInterestLots: oi === null ? null : oi + (lots < 0n ? -lots : lots) },
    collateral: { ...f.collateral, currGlobalAtoms: f.collateral.currGlobalAtoms + traderSpotAtoms },
  };
}

export class PaperCarryRunner {
  readonly agentId = 'paper-' + randomUUID();
  readonly store: MemoryStore;
  readonly venue: PaperVenue;
  private readonly options: PaperRunOptions;
  private readonly now: () => number;
  private readonly bufferBps: number;
  private state: AgentState = 'preparing';
  private held: HeldReason | null = null;
  private phase: CarryPhase = { inTrade: false, lastExitAtMs: null };
  private exitReason: string | null = null;
  private lastBand: number | null = null;
  private lastRebalance: number | null = null;
  private nonUrgentRebalances: number[] = [];
  private lastObservation?: Pick<PaperFrame, 'collateral' | 'venueMarket'>;
  private pendingControl: PaperControl | undefined;
  private autoSale = false;
  private busy = false;
  private health: MarginHealth = 'ok';
  private pendingHours = 0;

  constructor(options: PaperRunOptions) {
    const preset = presetsForMarket(options.market).find(p => p.id === options.preset);
    if (!preset || options.amountMicro < MIN_AMOUNT_MICRO || options.amountMicro > MAX_AMOUNT_MICRO) {
      throw new Error('Invalid Neutral Carry preset or deposit');
    }
    this.options = { ...options };
    this.bufferBps = preset.bufferBps;
    this.now = options.now ?? Date.now;
    this.store = options.store ?? createMemoryStore(() => new Date(this.now()));
    this.venue = new PaperVenue(options.amountMicro, options);
  }

  private async log(at: number, kind: ActivityKind, message: string) {
    const record = { mode: 'paper' as const, agentId: this.agentId, kind, t: new Date(at).toISOString(), text: '[paper] ' + message, signature: null };
    await this.store.appendActivity(record);
  }

  private async transition(at: number, state: AgentState, heldReason: HeldReason | null, kind?: ActivityKind, text = '') {
    if (this.state === state && this.held === heldReason) return;
    await this.store.updateAgent(this.agentId, {
      state, heldReason, ...(state === 'stopped' ? { stoppedAt: new Date(at).toISOString() } : {}),
    }, this.state);
    this.state = state;
    this.held = heldReason;
    if (kind) await this.log(at, kind, text);
  }

  private async start(at: number) {
    const { market, preset, amountMicro } = this.options;
    const t = new Date(at).toISOString();
    await this.store.insertAgent({
      agentId: this.agentId, owner: this.agentId, agentKey: 'paper', portfolioIndex: 0, subaccountIndex: 0,
      state: 'running', heldReason: null, strategyId: 'neutral-carry', market, preset, params: { bufferBps: this.bufferBps },
      depositedMicro: amountMicro, createdAt: t, startedAt: t, updatedAt: t, stoppedAt: null,
    });
    this.state = 'running';
  }

  /** One writer per simulation. Controls take effect on this frame before strategy decisions. */
  async tick(frame: PaperFrame, control?: PaperControl) {
    if (this.busy) throw new Error('Concurrent paper tick');
    this.busy = true;
    try {
      const at = this.now();
      if (this.state === 'preparing') await this.start(at);
      if (this.state !== 'stopped') await this.processFrame(frame, at, control);
      const account = this.venue.readAccount();
      this.store.savePaperAccount(this.agentId, account);
      const observation = this.lastObservation;
      const deltaDecimals = observation?.collateral.decimals ?? 0;
      const deltaAtoms = observation ? (account.spotAtoms.get(observation.collateral.symbol) ?? 0n) +
        (account.positionLots.get(this.options.market) ?? 0n) * 10n ** BigInt(deltaDecimals - observation.venueMarket.baseLotsDecimals) : 0n;
      const health = account.health === 'act' || this.health === 'act' ? 'act' : account.health === 'watch' ? 'watch' : this.health;
      return { mode: 'paper' as const, at, state: this.state, heldReason: this.held, account, deltaAtoms, deltaDecimals, health, pendingFundingHours: this.pendingHours };
    } finally {
      this.busy = false;
    }
  }

  private async processFrame(frame: PaperFrame, at: number, control?: PaperControl) {
    if (this.state === 'stopping' || this.pendingControl === 'stop') control = 'stop';
    else control ??= this.pendingControl ?? (this.state === 'paused' ? 'pause' : undefined);
    let events: MarketEvents;
    try {
      if (frame.market !== this.options.market) throw new Error('Wrong paper market');
      events = this.venue.advance(frame, at);
    } catch (error) {
      this.pendingControl = control;
      await this.transition(at, 'held', 'venue_unavailable');
      await this.log(at, 'held', 'Observation refused. ' + (error instanceof Error ? error.message : 'Invalid market data.'));
      return;
    }
    this.pendingControl = undefined;
    const { venueMarket, collateral } = frame;
    if (!this.lastObservation) {
      await this.log(at, 'deployed', 'Paper simulation. Swap slippage ' + formatScaled(this.venue.slippageBps, 2) +
        '%, builder ' + formatScaled(this.venue.builderBps, 2) + '%, taker ' + numberToDecimal(venueMarket.takerFeeBps / 100, 6) +
        '%, maker ' + numberToDecimal(venueMarket.makerFeeBps / 100, 6) + '%.');
    }
    this.lastObservation = { venueMarket, collateral };
    this.pendingHours = events.pendingHours;
    for (const s of events.settlements) await this.log(s.hour * 1000, 'funding_paid', 'Hourly settlement ' + s.amountMicro + ' micro-USDC.');
    for (const [market, atoms] of events.autoSales) {
      this.autoSale = true;
      await this.log(at, 'rebalanced', 'Automatic sale of ' + atoms + ' collateral atoms on ' + market + '.');
    }
    try {
      await this.act(frame, at, control);
    } catch (error) {
      if (!(error instanceof PaperRefusal)) throw error;
      if (this.state === 'stopping') await this.log(at, 'held', 'Stop pending. ' + error.message);
      else await this.transition(at, 'held', 'venue_unavailable', 'held', error.message);
    }
  }

  private async act(f: PaperFrame, at: number, control?: PaperControl) {
    if (control === 'stop') await this.transition(at, 'stopping', null);
    if (this.state === 'stopping') {
      await this.flatten(f, at, 'Operator stop');
      await this.transition(at, 'stopped', null, 'stopped', 'Flat in USDC.');
      return;
    }
    if (this.venue.readAccount().liquidated) {
      await this.transition(at, 'error', null, 'error', 'Liquidation threshold crossed. Strategy halted.');
      return;
    }
    if (this.exitReason) {
      await this.flatten(f, at, this.exitReason);
      return;
    }
    if (control === 'pause') await this.transition(at, 'paused', null, 'paused', 'Strategy paused.');
    if (control === 'resume' && this.state === 'paused') await this.transition(at, 'running', null, 'resumed', 'Strategy resumed.');
    if (this.state === 'paused') return;
    const evaluation = decideFunding(f.funding, at, this.phase, BACKTEST_RULES, Number(f.stats.fundingApr));
    if (this.phase.inTrade && evaluation.evaluable) this.phase = { ...this.phase, lastEvaluableAtMs: at };
    const d = evaluation.decision;
    switch (d.action) {
      case 'exit':
      case 'exit_now': return this.flatten(f, at, d.reason);
      case 'stay_out': return this.transition(at, 'held', 'funding_exit', 'held', d.reason);
      case 'enter': return this.enter(f, at);
      case 'hold': return this.rebalance(f, at);
    }
  }

  private async enter(f: PaperFrame, at: number) {
    const a = this.venue.readAccount();
    const amount = this.options.amountMicro;
    const size = sizeEntry({ depositMicro: minBig(amount, a.equityMicro), bufferBps: this.bufferBps,
      markPrice: f.stats.markPrice, baseLotsDecimals: f.venueMarket.baseLotsDecimals, collateralDecimals: f.collateral.decimals });
    if (!size.ok) return this.transition(at, 'held', 'cap_reached', 'held', size.reason);
    const used = await this.store.activeDepositsMicro(f.market, new Date(at - 600_000).toISOString());
    const issues = checkCaps({ market: f.market, ...capacity(f, a), plan: { ...size.plan, depositMicro: amount }, platformUsedMicro: used - amount });
    if (issues.length) return this.transition(at, 'held', 'cap_reached', 'held', issues.map(issue => issue.rule).join(', '));
    this.venue.execute([
      { kind: 'swap', side: 'buy', market: f.market, atoms: size.plan.spotAtoms },
      { kind: 'market', side: 'sell', market: f.market, lots: size.plan.shortLots },
    ]);
    this.phase = { inTrade: true, enteredAtMs: at, lastEvaluableAtMs: at };
    this.lastBand = at;
    this.lastRebalance = null;
    this.health = 'ok';
    await this.transition(at, 'running', null);
    await this.log(at, 'opened', 'Bought spot and shorted ' + size.plan.shortLots + ' lots.');
  }

  private async flatten(f: PaperFrame, at: number, reason: string) {
    this.exitReason = reason;
    const a = this.venue.readAccount();
    const lots = a.positionLots.get(f.market) ?? 0n;
    const atoms = a.spotAtoms.get(f.collateral.symbol) ?? 0n;
    this.venue.execute(a.orders.map(o => ({ kind: 'cancel', id: o.id })));
    const actions: ExecutionInstruction[] = [];
    if (lots) actions.push({ kind: 'close', market: f.market, lots: lots < 0n ? -lots : lots });
    if (atoms) actions.push({ kind: 'swap', side: 'sell', market: f.market, atoms });
    this.venue.execute(actions);
    if (this.phase.inTrade || lots || atoms) await this.log(at, 'exited', 'Flattened to USDC. ' + reason);
    this.phase = { inTrade: false, lastExitAtMs: at };
    this.exitReason = null;
    this.autoSale = false;
    this.health = 'ok';
    if (this.state !== 'stopping') await this.transition(at, 'held', 'funding_exit', 'held', reason);
  }

  private async rebalance(f: PaperFrame, at: number) {
    const a: ExecutionAccount = this.venue.readAccount();
    const spotAtoms = a.spotAtoms.get(f.collateral.symbol) ?? 0n;
    const shortLots = -(a.positionLots.get(f.market) ?? 0n);
    const room = capacity(f, a);
    const lotsRoom = increaseRoomLots(room);
    const cfg = this.options.rebalanceConfig ?? BACKTEST_REBALANCE;
    this.nonUrgentRebalances = this.nonUrgentRebalances.filter(t => t > at - 86_400_000);
    const evaluation = decideRebalance({
      inTrade: true, priceMicro: decimal(f.stats.markPrice, 6), baseLotsDecimals: f.venueMarket.baseLotsDecimals,
      collateralDecimals: f.collateral.decimals, spotAtoms, shortLots, bufferMicro: a.usdcMicro, bufferBps: this.bufferBps,
      allocationMicro: this.options.amountMicro, agentEquityMicro: a.equityMicro, increaseRoomLots: lotsRoom, autoSaleDetected: this.autoSale,
    }, { lastBandCheckAtMs: this.lastBand, lastRebalanceAtMs: this.lastRebalance, nonUrgentLast24h: this.nonUrgentRebalances.length }, at, cfg);
    this.health = marginHealth(evaluation, cfg);
    const d = evaluation.decision;
    if (d.action === 'exit') return this.flatten(f, at, d.reason);
    const actions: ExecutionInstruction[] = [];
    const market = f.market;
    if (d.action === 'realign_short') {
      const add = d.targetShortLots - shortLots;
      if (add > 0n) {
        if (room.venueMarket.openInterestLots === null || add > room.venueMarket.openInterestCapLots - room.venueMarket.openInterestLots) {
          return this.transition(at, 'held', 'cap_reached', 'held', 'Open interest capacity insufficient for hedge.');
        }
        actions.push({ kind: 'market', market, side: 'sell', lots: add });
      } else if (add < 0n) actions.push({ kind: 'close', market, lots: -add });
    }
    if (d.action === 'rebalance') {
      const atoms = d.spotLots * 10n ** BigInt(f.collateral.decimals - f.venueMarket.baseLotsDecimals);
      const reducing = d.direction === 'reduce';
      if (atoms) actions.push({ kind: 'swap', market, side: reducing ? 'sell' : 'buy', atoms });
      if (d.shortLots) actions.push(reducing ? { kind: 'close', market, lots: d.shortLots } :
        { kind: 'market', market, side: 'sell', lots: d.shortLots });
    }
    if (actions.length) {
      this.venue.execute(actions);
      this.lastRebalance = at;
      if ((d.action === 'rebalance' || d.action === 'realign_short') && !d.urgent) this.nonUrgentRebalances.push(at);
      await this.log(at, 'rebalanced', d.reason);
    }
    if (evaluation.bandChecked) this.lastBand = at;
    this.autoSale = false;
    await this.transition(at, 'running', null);
  }
}
