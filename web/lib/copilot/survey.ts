// The short survey Sigma shows before a broad "what should I buy / which strategy" answer, and the
// one-table scan of the most traded Phoenix markets. Both are built by code; the model only decides to show them.
import type { PanelQuestion } from "@/components/copilot/MultiQuestionPanel";
import type { BriefBlockData } from "./brief";

export const SURVEY_ANSWER_PREFIX = "My answers:";

/** Three questions, fixed options. Labels avoid order words (long, short) so the answers never read as an order. */
export function surveyQuestions(): PanelQuestion[] {
  return [
    {
      questionId: "horizon",
      header: "Horizon",
      question: "How long do you want to hold?",
      multiSelect: false,
      allowOther: true,
      otherPlaceholder: "Your own horizon",
      options: [
        { id: "days", label: "Days to weeks", description: "A trade with a clear exit." },
        { id: "months", label: "1 to 6 months", description: "A swing, or an agent that runs for you." },
        { id: "year", label: "A year or more", description: "Build a position over time." },
      ],
    },
    {
      questionId: "risk",
      header: "Risk",
      question: "How much risk are you comfortable with?",
      multiSelect: false,
      allowOther: true,
      otherPlaceholder: "Describe your risk",
      options: [
        { id: "neutral", label: "Low: no bet on price", description: "Delta-neutral carry that earns funding." },
        { id: "range", label: "Medium: range trading", description: "Grid inside a set range, stops outside it." },
        { id: "directional", label: "High: directional with leverage", description: "Perp positions that can be liquidated.", highRisk: true },
      ],
    },
    {
      questionId: "amount",
      header: "Amount",
      question: "How much USDC would you put in?",
      multiSelect: false,
      allowOther: true,
      otherPlaceholder: "Another amount in USDC",
      options: [
        { id: "small", label: "Under 100 USDC" },
        { id: "mid", label: "100 to 500 USDC" },
        { id: "large", label: "500 to 2,000 USDC" },
      ],
    },
  ];
}

/** True once the user has answered (or skipped) the survey in this conversation. */
export function surveyDone(userTexts: string[]): boolean {
  return userTexts.some((t) => t.startsWith(SURVEY_ANSWER_PREFIX));
}

/** The message the browser sends with the answers: plain words, one line, the user's own picks. */
export function surveyAnswerText(questions: PanelQuestion[], answers: Array<{ questionId: string; optionIds: string[]; otherText?: string; skip?: boolean }>): string {
  const parts: string[] = [];
  for (const q of questions) {
    const a = answers.find((x) => x.questionId === q.questionId);
    if (!a || a.skip) continue;
    const labels = a.optionIds.map((id) => (id === "other" ? (a.otherText ?? "").trim() : q.options.find((o) => o.id === id)?.label ?? "")).filter(Boolean);
    if (labels.length) parts.push(`${q.header.toLowerCase()} ${labels.join(", ")}`);
  }
  return parts.length ? `${SURVEY_ANSWER_PREFIX} ${parts.join("; ")}.` : `${SURVEY_ANSWER_PREFIX} skipped, use sensible defaults.`;
}

export type ScanRow = {
  symbol: string;
  price: string | null;
  change7d: BriefBlockData["change7d"];
  trend: BriefBlockData["trend"];
  fundingNow: string;
  funding7d: string;
  carry: BriefBlockData["carry"];
};

export type ScanBlockData = { asOf: string | null; live: boolean; rows: ScanRow[]; rule: string };

/** One row per market from the same code-built brief, so the scan and the brief never disagree. */
export function scanFromBriefs(briefs: BriefBlockData[], live: boolean): ScanBlockData {
  const val = (b: BriefBlockData, label: string) => b.rows.find((r) => r.label === label)?.value ?? "unknown";
  return {
    asOf: briefs.map((b) => b.asOf).filter(Boolean).sort().at(-1) ?? null,
    live,
    rows: briefs.map((b) => ({
      symbol: b.symbol,
      price: b.price,
      change7d: b.change7d,
      trend: b.trend,
      fundingNow: val(b, "Funding now, a year"),
      funding7d: val(b, "Funding 7-day avg, a year"),
      carry: b.carry,
    })),
    rule: briefs[0]?.rule ?? "",
  };
}
