// Code builds every question card's options from product facts. The model only names the slot.
import { formatMicro, microFromWhole } from "../money";
import type { QuestionEvent, Strategy } from "../types";

export const SLOTS = ["strategy", "market", "preset", "amount"] as const;
export type Slot = (typeof SLOTS)[number];

export function isSlot(x: unknown): x is Slot {
  return typeof x === "string" && (SLOTS as readonly string[]).includes(x);
}

/** Amount presets that fall inside the strategy's limits: the minimum, then round steps. */
export function amountOptions(s: Strategy): string[] {
  const min = BigInt(s.minAmountMicro);
  const max = BigInt(s.maxAmountMicro);
  const picks = new Set<string>([min.toString()]);
  for (const usdc of [100, 250, 500, 1000]) {
    const v = BigInt(microFromWhole(usdc));
    if (v > min && v <= max) picks.add(v.toString());
    if (picks.size >= 4) break;
  }
  return [...picks];
}

/**
 * The presets a market may use. A market listed in presetsByMarket gets exactly those (HYPE: 35 % and 25 %);
 * any other market gets the presets that carry no `markets` limit. With no market yet, the general presets.
 */
export function presetsForMarket(s: Strategy, market: string | undefined): Strategy["presets"] {
  const listed = market ? s.presetsByMarket?.[market] : undefined;
  if (listed) return s.presets.filter((p) => listed.includes(p.id));
  return s.presets.filter((p) => !p.markets || (market !== undefined && p.markets.includes(market)));
}

export function buildQuestion(
  slot: Slot,
  strategies: Strategy[],
  strategyId: string | undefined,
  questionId: string,
  market?: string,
): QuestionEvent | null {
  const s = strategies.find((x) => x.id === strategyId) ?? (strategies.length === 1 ? strategies[0] : undefined);
  switch (slot) {
    case "strategy":
      return {
        questionId,
        header: "Strategy",
        question: "Which agent do you want to set up?",
        multiSelect: false,
        allowOther: false,
        options: strategies.map((x) => ({ id: x.id, label: x.name, description: x.tagline })),
      };
    case "market":
      if (!s) return null;
      return {
        questionId,
        header: "Market",
        question: "Which market should the agent trade?",
        multiSelect: false,
        allowOther: false,
        options: s.markets.map((m) => ({ id: m, label: m, description: m === s.defaultMarket ? "Default" : undefined })),
      };
    case "preset":
      if (!s) return null;
      return {
        questionId,
        header: "Preset",
        question: "How much of the deposit should stay as a USDC buffer?",
        multiSelect: false,
        allowOther: false,
        options: presetsForMarket(s, market).map((p) => {
          const bps = Number(p.params.bufferBps);
          return {
            id: p.id,
            label: p.label,
            description: Number.isFinite(bps) ? `Keeps ${bps / 100} % of the deposit as a USDC buffer.` : undefined,
          };
        }),
      };
    case "amount":
      if (!s) return null;
      return {
        questionId,
        header: "Amount",
        question: `How much USDC do you want to deposit? Between ${formatMicro(s.minAmountMicro)} and ${formatMicro(s.maxAmountMicro)} USDC.`,
        multiSelect: false,
        allowOther: true,
        otherPlaceholder: "Another amount in USDC",
        options: amountOptions(s).map((micro) => ({ id: `usdc:${micro}`, label: `${formatMicro(micro)} USDC` })),
      };
  }
}
