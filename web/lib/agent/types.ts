// Shapes of the plane's agent routes (docs/API.md v0.4: drafts/validate for Grid, owner actions, agent reads).

export type OwnerOpKind = 'deploy' | 'withdraw' | 'revoke' | 'swap_in' | 'swap_out';

export interface Permission {
  readonly kind: 'allow' | 'deny' | 'info';
  readonly text: string;
}

export interface FieldError {
  readonly field: string;
  readonly rule: string;
  readonly message: string;
  readonly nearestValid?: string;
}

export interface GridDraftInput {
  readonly strategyId: 'grid';
  readonly market: string;
  readonly preset?: string;
  readonly range?: { readonly lowerPrice: string; readonly upperPrice: string; readonly gridCount: number };
  /** The user's own stop prices (Manual tab); without them the plane puts the stops 2 grid steps outside. */
  readonly stops?: { readonly lowerPrice: string; readonly upperPrice: string };
  readonly amountMicro: string;
}

export interface GridNormalized {
  readonly strategyId: 'grid';
  readonly market: string;
  readonly preset: string | null;
  readonly range: { readonly lowerPrice: string; readonly upperPrice: string; readonly gridCount: number };
  readonly stops: { readonly lowerPrice: string; readonly upperPrice: string };
  readonly params: { readonly leverage: number };
  readonly amountMicro: string;
}

export interface GridDistribution {
  readonly market: string;
  readonly preset: string | null;
  readonly leverage: number;
  readonly period: { readonly from: string; readonly to: string };
  readonly horizonDays: number;
  readonly windows: number;
  readonly positiveShare: string;
  readonly median: string;
  readonly p10: string;
  readonly worst: string;
  readonly best: string;
  readonly stoppedShare: string;
  readonly liquidations: number;
  readonly stress: { readonly median: string; readonly p10: string; readonly worst: string; readonly positiveShare: string };
}

export interface GridEstimate {
  readonly markPrice: string;
  readonly lowerPrice: string;
  readonly upperPrice: string;
  readonly stepPrice: string;
  readonly stepBps: string;
  readonly stopLowerPrice: string;
  readonly stopUpperPrice: string;
  readonly buyOrders: number;
  readonly sellOrders: number;
  readonly qtyPerOrder: string;
  readonly maxLongQty: string;
  readonly maxShortQty: string;
  readonly worstLossAtStopMicro: string;
  readonly worstLossAtStopShare: string;
  readonly distribution: GridDistribution;
  readonly asOf: string;
}

export type GridValidation =
  | {
      readonly ok: true;
      readonly errors: readonly [];
      readonly normalized: GridNormalized;
      readonly summary: readonly string[];
      readonly permissions: readonly Permission[];
      readonly minimums: { readonly amountMicro: string };
      readonly warnings: readonly string[];
      readonly estimate: GridEstimate;
    }
  | { readonly ok: false; readonly errors: readonly FieldError[] };

/** Arbitrage (Neutral Carry): the draft the plane validates; the buffer comes from the safety level. */
export interface CarryDraftInput {
  readonly strategyId: 'neutral-carry';
  readonly market: string;
  readonly preset: string;
  readonly params: Readonly<Record<string, never>>;
  readonly amountMicro: string;
}
export interface CarryNormalized {
  readonly strategyId: 'neutral-carry';
  readonly market: string;
  readonly preset: string;
  readonly params: { readonly bufferBps: number };
  readonly amountMicro: string;
}
export interface CarryEstimate {
  readonly markPrice: string;
  readonly baseQty: string;
  readonly collateralSymbol: string;
  readonly spotNotionalMicro: string;
  readonly bufferMicro: string;
  /** b / (1 - b) as a decimal fraction, computed by the plane (ruling 8). */
  readonly bufferCoversRise: string;
  /** The 7-day average funding on Phoenix, a year, decimal fraction (history, not a return). */
  readonly fundingApr7d: string | null;
  readonly fundingRuleNow: 'enter' | 'stay_out';
  readonly asOf: string;
}
export type CarryValidation =
  | {
      readonly ok: true;
      readonly errors: readonly [];
      readonly normalized: CarryNormalized;
      readonly summary: readonly string[];
      readonly permissions: readonly Permission[];
      readonly minimums: { readonly amountMicro: string };
      readonly warnings: readonly string[];
      readonly estimate: CarryEstimate;
    }
  | { readonly ok: false; readonly errors: readonly FieldError[] };

/** One run of the carry backtest (research section "10. Carry backtest", rules mode): returns within each calendar year. */
export interface CarryRun {
  readonly from: string;
  readonly to: string;
  readonly apr: string;
  readonly byYear: Readonly<Record<string, string>>;
  readonly byYearDays: Readonly<Record<string, number>>;
  readonly maxDrawdown: string;
  readonly timeInMarket: string;
}
export interface CarryBacktest {
  readonly strategyId: 'neutral-carry';
  readonly markets: readonly {
    readonly symbol: string;
    readonly levels?: readonly { readonly preset: string; readonly bufferBps: number; readonly hyperliquid: CarryRun; readonly phoenix: CarryRun }[];
  }[];
}

export interface ExpectedInstruction {
  readonly programId: string;
  readonly accounts: readonly { readonly address: string; readonly signer: boolean; readonly writable: boolean }[];
  readonly dataBase64: string;
  readonly kind: string;
  readonly named: Readonly<Record<string, string>>;
  readonly amountMicro?: string;
}

export interface PreparedOperation {
  readonly operationId: string;
  readonly kind: OwnerOpKind;
  readonly agentId: string;
  readonly account: { readonly portfolioIndex: number; readonly subaccountIndex: number };
  readonly agentKey: string;
  readonly permissions: readonly Permission[];
  readonly transactions: readonly { readonly id: string; readonly base64: string; readonly summary: readonly string[] }[];
  readonly expected: {
    readonly depositMicro?: string;
    readonly withdrawMicro?: string;
    readonly positionAuthority?: string;
    readonly swapsEnabled?: boolean;
    readonly programs: readonly string[];
    readonly instructions: Readonly<Record<string, readonly ExpectedInstruction[]>>;
    readonly feePayer: string;
    readonly signers: readonly string[];
    readonly messageBase64: string;
    /** Swaps (v0.5): each lookup table of the message with its resolved addresses. */
    readonly lookupTables?: Readonly<Record<string, readonly string[]>>;
    /** Swaps (v0.5): base units of the input and output. */
    readonly swap?: { readonly direction: string; readonly market: string; readonly asset: string; readonly amountInAtoms: string; readonly minOutAtoms: string; readonly fairOutAtoms: string };
  };
  readonly expiresAt: string;
}

export type OperationStatus = 'awaiting_signatures' | 'submitted' | 'confirmed' | 'failed' | 'expired';

export interface OperationView {
  readonly operationId: string;
  readonly kind: OwnerOpKind | string;
  readonly status: OperationStatus;
  readonly transactions: readonly { readonly id: string; readonly signature: string | null; readonly landed: boolean; readonly slot: string | null; readonly error?: string }[];
  readonly hints?: readonly { readonly signature: string; readonly status: string }[];
  readonly observed?: Readonly<Record<string, unknown>> | null;
  readonly updatedAt: string;
}

export interface ConfirmResult {
  readonly operation: OperationView;
  readonly agent: { readonly agentId: string; readonly state: string; readonly heldReason: string | null };
}

export type AgentState = 'preparing' | 'running' | 'paused' | 'held' | 'stopping' | 'stopped' | 'error' | string;

export interface AgentView {
  readonly side?: 'long' | 'short';
  readonly range?: { lowerPrice: string; upperPrice: string; gridCount: number } | null;
  readonly stops?: { lowerPrice: string; upperPrice: string } | null;
  readonly agentId: string;
  readonly owner: string;
  readonly agentKey: string;
  readonly state: AgentState;
  readonly heldReason: string | null;
  readonly strategyId: string;
  readonly market: string;
  readonly preset: string | null;
  readonly params: Readonly<Record<string, unknown>>;
  readonly startedAt: string | null;
  readonly stoppedAt?: string | null;
  readonly pnlMicro?: string | null;
  readonly valuationAt?: string | null;
  readonly finalEquity?: boolean;
  readonly depositedMicro: string;
  readonly equityMicro: string | null;
  readonly positions: readonly { readonly symbol: string; readonly side: string; readonly size: string; readonly entryPrice: string; readonly markPrice?: string; readonly unrealizedPnlMicro?: string }[];
  /** Neutral Carry's owner-signed swap record (v0.5), null for other strategies. Amounts in whole tokens. */
  readonly swap?: AgentSwap | null;
  /** Futures DCA's round status from the hosted worker (docs/API.md "Agent status block"), null otherwise. */
  readonly dca?: DcaStatus | null;
  /** Smart Switch's mode block (docs/specs/regime-switch-worker.md section 8), null for other strategies. */
  readonly regime?: RegimeStatus | null;
  readonly asOf: string;
  /** Demo Mode only: the agent's own virtual account, which its table row reads instead of the main account. */
  readonly demoBook?: { readonly equityMicro?: string | null; readonly positions: readonly unknown[]; readonly orders: readonly unknown[]; readonly triggers?: readonly unknown[] };
  /** Demo Mode only: Withdraw or Revoke is still open for this agent (each demo agent has its own account). */
  readonly demoOpen?: boolean;
}

/** Smart Switch (plane id `regime`): the draft the plane validates. The preset is a Neutral Carry safety level. */
export type RegimeMode = 'grid' | 'carry' | 'flat';
export interface RegimeDraftInput {
  readonly strategyId: 'regime';
  readonly market: string;
  readonly preset: string;
  readonly amountMicro: string;
}
export interface RegimeNormalized {
  readonly strategyId: 'regime';
  readonly market: string;
  readonly preset: string;
  readonly params: { readonly bufferBps: number };
  readonly amountMicro: string;
}
/** What the rules pick now (display only, labelled "now"); null fields when candles or funding are unusable. */
export interface RegimeNow {
  readonly regime: 'range' | 'trend' | 'unknown' | null;
  readonly adx: number | null;
  readonly atr: number | null;
  /** Annualised 7-day Phoenix funding as a decimal fraction ("0.075" is 7.5 %): history, never a return. */
  readonly fundingApr7d: string | null;
  readonly mode: RegimeMode | null;
  readonly reason: string;
}
/** The grid leg at today's mark and ATR: a preview, the real grid is rebuilt when the leg starts. */
export interface RegimeGridEstimate {
  readonly lowerPrice: string;
  readonly upperPrice: string;
  readonly gridCount: number;
  readonly stopLowerPrice: string;
  readonly stopUpperPrice: string;
  readonly qtyPerOrder: string;
  readonly worstLossMicro: string;
  readonly halfWidthBps: number;
}
export interface RegimeCarryEstimate {
  readonly spotNotionalMicro: string;
  readonly baseQty: string;
  readonly bufferMicro: string;
  readonly bufferCoversRise: string;
  readonly collateralSymbol: string;
}
export interface RegimeEstimate {
  readonly markPrice: string;
  readonly asOf: string;
  readonly now: RegimeNow;
  readonly grid: RegimeGridEstimate | null;
  readonly carry: RegimeCarryEstimate | null;
}
export type RegimeValidation =
  | {
      readonly ok: true;
      readonly errors: readonly [];
      readonly normalized: RegimeNormalized;
      readonly summary: readonly string[];
      readonly permissions: readonly Permission[];
      readonly minimums: { readonly amountMicro: string };
      readonly warnings: readonly string[];
      readonly estimate: RegimeEstimate;
    }
  | { readonly ok: false; readonly errors: readonly FieldError[] };
/** The active grid leg of a running Smart Switch agent. */
export interface RegimeGridView {
  readonly lowerPrice: string;
  readonly upperPrice: string;
  readonly gridCount: number;
  readonly stopLowerPrice: string;
  readonly stopUpperPrice: string;
  readonly qtyPerOrder: string;
}
/** The agent view's `regime` block (docs/specs/regime-switch-worker.md section 8). */
export interface RegimeStatus {
  readonly mode: RegimeMode | string;
  readonly legPhase: 'idle' | 'starting' | 'running' | 'exiting' | string;
  readonly regime: 'range' | 'trend' | 'unknown' | null;
  readonly adx: number | null;
  readonly fundingApr7d: string | null;
  readonly target: 'grid' | 'carry' | 'flat' | 'hold' | null;
  readonly reason: string | null;
  readonly source: 'rules' | 'forced' | 'llm' | string;
  readonly testMode: boolean;
  readonly decidedAt: string | null;
  readonly nextCheckAt: string | null;
  readonly lastSwitch: { readonly at: string; readonly from: string; readonly to: string; readonly price: string | null } | null;
  readonly grid: RegimeGridView | null;
  readonly carry: 'not_active' | string | null;
}

/** Futures DCA (docs/API.md "Futures DCA"): the draft the plane validates. Shape fields only for `custom`. */
export interface DcaShapeParams {
  readonly stepBps: number;
  readonly stepScalePct: number;
  readonly adds: number;
  readonly baseWeight: number;
  readonly addWeight: number;
  readonly takeProfitBps: number;
  readonly stopLossBps: number;
}
export interface DcaDraftInput {
  readonly strategyId: 'futures-dca';
  readonly market: string;
  readonly side: 'long' | 'short';
  readonly shape: string;
  readonly params: { readonly leverage: number } & Partial<DcaShapeParams>;
  readonly amountMicro: string;
}
export interface DcaNormalized {
  readonly strategyId: 'futures-dca';
  readonly market: string;
  readonly side: 'long' | 'short';
  readonly shape: string;
  readonly params: { readonly leverage: number } & DcaShapeParams;
  readonly amountMicro: string;
}
export interface DcaOrderView {
  readonly k: number;
  readonly price: string;
  readonly qty: string;
  readonly lots: string;
  readonly notionalMicro: string;
}
/** One distribution of 30-day windows (fractions as numbers, the plane's simulator output). */
export interface DcaDistribution {
  readonly windows: number;
  readonly omitted: number;
  readonly from: string;
  readonly to: string;
  readonly meanReturn: number;
  readonly median: number;
  readonly p10: number;
  readonly worst: number;
  readonly best: number;
  readonly positiveShare: number;
  readonly stoppedShare: number;
  readonly riskEvents: number;
  readonly minOrderShare: number;
}
export interface DcaEstimate {
  readonly markPrice: string;
  readonly baseLimitPrice: string;
  readonly base: DcaOrderView;
  readonly adds: readonly DcaOrderView[];
  readonly provisionalBracket: { readonly takeProfitPrice: string; readonly stopLossPrice: string };
  readonly worstLossMicro: string;
  readonly worstLossShare: string;
  readonly equityFloorMicro: string;
  readonly baseMarginMicro?: string;
  readonly addMarginMicro?: string;
  readonly allFilled?: { readonly averagePrice: string; readonly takeProfitPrice: string; readonly stopLossPrice: string };
  readonly distribution: { readonly base: DcaDistribution; readonly stress: DcaDistribution };
  readonly asOf: string;
}
export type DcaValidation =
  | {
      readonly ok: true;
      readonly errors: readonly [];
      readonly normalized: DcaNormalized;
      readonly summary: readonly string[];
      readonly permissions: readonly Permission[];
      readonly minimums: { readonly amountMicro: string; readonly researchMinOrderMarginMicro: string };
      readonly warnings: readonly string[];
      readonly disclosures: readonly string[];
      readonly estimate: DcaEstimate;
    }
  | { readonly ok: false; readonly errors: readonly FieldError[] };
export interface DcaStatus {
  readonly roundNo: number;
  readonly roundPhase: 'idle' | 'opening' | 'active' | 'closing' | string;
  readonly phase: string;
  readonly heldReason: string | null;
  readonly stopReason: string | null;
  readonly lastRefusal: string | null;
  readonly side: 'long' | 'short';
  readonly addsTotal: number;
  readonly addsFilled: number;
  readonly adds: readonly { readonly k: number; readonly price: string; readonly filled: boolean }[];
  readonly basisPrice: string | null;
  readonly takeProfitPrice: string | null;
  readonly stopLossPrice: string | null;
  readonly roundsSettled: number;
  readonly settledNetMicro: string;
  readonly capitalMicro: string;
  readonly observedSlot: string;
  /** Newest first: the current round, then each settled take profit (absent from an older plane). */
  readonly rounds?: readonly DcaRoundRow[];
}

/** One round of a Futures DCA agent (docs/API.md "Agent status block"). */
export interface DcaRoundRow {
  readonly roundNo: number;
  readonly result: 'open' | 'take_profit' | 'ended' | string;
  readonly netMicro: string | null;
  readonly openedAt: string | null;
  readonly closedAt: string | null;
  readonly openSignature: string | null;
}

export type SwapPhase = 'awaiting_swap_in' | 'hedging' | 'hedged' | 'awaiting_swap_out' | 'closing' | 'done';
export interface AgentSwap {
  readonly phase: SwapPhase | string;
  readonly owned: string;
  readonly remaining: string;
  readonly unattributed: string;
  readonly receiptMismatch: boolean;
  readonly hedgeIncompleteSince: string | null;
  readonly swapInDeadline: string | null;
}

export interface ActivityItem {
  readonly t: string;
  readonly kind: string;
  readonly text: string;
  readonly signature: string | null;
}

export interface OwnerAccount {
  readonly owner: string;
  readonly registered: boolean;
  readonly manualLocked: boolean;
  readonly lockedByAgentId?: string | null;
  readonly equityMicro: string;
  readonly availableMicro: string;
  readonly positions: readonly unknown[];
  readonly orders: readonly unknown[];
  readonly triggers: readonly unknown[];
  /** Demo Mode only: agents run in accounts of their own, so this account's positions do not block a start. */
  readonly demo?: boolean;
}

export interface WalletBalances {
  readonly owner: string;
  readonly usdcMicro: string;
  readonly solLamports: string;
  readonly minSolLamportsToStart: string;
}

/** What the user reviewed, against which the prepared transaction is checked. */
export type OwnerReview =
  | { readonly kind: 'deploy'; readonly owner: string; readonly amountMicro: string }
  | { readonly kind: 'withdraw'; readonly owner: string; readonly agentKey: string }
  | { readonly kind: 'revoke'; readonly owner: string; readonly agentKey: string }
  | { readonly kind: 'swap_in' | 'swap_out'; readonly owner: string; readonly agent: AgentView };
