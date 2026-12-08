// Shapes from docs/API.md v0.1. Money is a string of integer micro-USDC.

export type ApiError = { code: string; message: string };
export type ApiResponse<T> = { data: T; error?: ApiError; meta?: Record<string, unknown> };

export type PermissionKind = "allow" | "deny" | "info";
export type Permission = { kind: PermissionKind; text: string };

/** `markets`, when set, limits the preset to those markets (HYPE has its own buffer levels). */
export type Preset = { id: string; label: string; params: Record<string, unknown>; markets?: string[] };

export type Strategy = {
  id: string;
  name: string;
  enabled: boolean;
  tagline: string;
  markets: string[];
  defaultMarket: string;
  minAmountMicro: string;
  maxAmountMicro: string;
  presets: Preset[];
  /** Market-specific allowed preset ids; a market not listed gets the presets without a `markets` limit. */
  presetsByMarket?: Record<string, string[]>;
  defaultPreset: string;
  fees: { venueTakerBps: number; venueMakerBps: number; builderBps: number | null };
  rules: string[];
  risks: string[];
  permissions: Permission[];
};

export type Market = {
  symbol: string;
  markPrice: string;
  fundingRate1h: string;
  fundingApr: string;
  dayVolumeUsd: string;
  openInterestUsd: string;
  maxLeverage: number;
  collateral: { accepted: boolean; symbol: string; marginDiscountBps: number; perTraderCap: string; globalRoom: string };
  asOf: string;
};

export type DraftRequest = {
  strategyId: string;
  market: string;
  preset: string;
  params: Record<string, unknown>;
  amountMicro: string;
};

export type DraftError = { field: string; rule: string; message: string; nearestValid?: string };

export type DraftResult = {
  ok: boolean;
  errors: DraftError[];
  normalized?: DraftRequest;
  summary?: string[];
  permissions?: Permission[];
  minimums?: { amountMicro: string };
  warnings?: string[];
};

// Copilot transport (COPILOT-UI.md, "Transport").
export type QuestionOption = { id: string; label: string; description?: string };
export type QuestionEvent = {
  questionId: string;
  header: string;
  question: string;
  multiSelect: boolean;
  allowOther: boolean;
  otherPlaceholder?: string;
  options: QuestionOption[];
};
export type StrategyCardEvent = {
  draftId: string;
  summary: string[];
  permissions: Permission[];
  normalized: DraftRequest;
};

export type HistoryCardEvent = {
  cardId: string;
  eyebrow: string;
  title: string;
  subtitle: string;
  columns: string[];
  rows: Array<{ cells: string[]; tone?: "muted" }>;
  stats: Array<{ label: string; value: string }>;
  notes: string[];
};

export type AgentCardEvent = {
  cardId: string;
  strategyId: string;
  name: string;
  tagline: string;
  market: string;
  markets: string[];
  facts: Array<{ label: string; value: string }>;
  permissions: Permission[];
  /** Backtest history per market (labelled, never a forecast), when the plane has one. */
  history?: Record<string, AgentHistory>;
};

export type AgentHistory = {
  label: string;
  stats: Array<{ label: string; value: string; tone?: "profit" | "loss" }>;
  byYear: Array<{ label: string; value: number; text: string }>;
  note: string;
};

/** A button the copilot offers. It either sends a message (optionally with a code-checked choice) or opens a page. */
export type CopilotAction = {
  id: string;
  label: string;
  primary?: boolean;
  send?: { text: string; select?: { strategyId: string; market: string } };
  href?: string;
};

export type NextStepsEvent = { cardId: string; title: string; actions: CopilotAction[] };

export type SignalCardEvent = {
  cardId: string;
  strategyName: string;
  market: string;
  state: "met" | "not_met" | "unknown" | "up" | "down" | "range" | "unclear";
  eyebrow?: string;
  headline: string;
  rule: string;
  rows: Array<{ label: string; value: string }>;
  notes: string[];
  actions: CopilotAction[];
};

export type CopilotEvent =
  | { type: "next_steps"; card: NextStepsEvent }
  | { type: "signal_card"; card: SignalCardEvent }
  | { type: "history_card"; card: HistoryCardEvent }
  | { type: "agent_card"; card: AgentCardEvent }
  | { type: "text_delta"; text: string }
  | { type: "disclaimer"; text: string }
  | { type: "tool_start"; toolId: string; tool: string; activity: ToolActivity; startedAt: string }
  | { type: "tool_result"; toolId: string; tool: string; ok: boolean; durationMs: number; sources: SourceRef[] }
  | { type: "block"; namespace: "sigma"; blockType: string; version: number; data: unknown }
  | { type: "question"; question: QuestionEvent }
  | { type: "strategy_card"; card: StrategyCardEvent }
  | { type: "error"; message: string }
  /** Free messages left in this guest session (code-built; shown under the composer). */
  | { type: "quota"; limit: number; remaining: number; enforced: boolean; signedIn: boolean }
  | { type: "done" };

export type LegacyCopilotEvent = { type: "tool_start" | "tool_result"; tool: string; label: string };

export type ToolActivity = {
  action: "read" | "search" | "analyze" | "backtest" | "preview" | "collect";
  domains: Array<"market" | "derivatives" | "strategy" | "portfolio" | "docs" | "risk">;
  visibility: "primary" | "secondary" | "hidden";
  label: { running: string; done: string };
};

export type SourceRef = {
  provider: "phoenix" | "hyperliquid" | "4lpha-backtest" | "phoenix-docs";
  label: string;
  url?: string;
  asOf?: string;
};
