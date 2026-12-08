"use client";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ds/Button";
import { Icon } from "@/components/ds/Icon";

export type PanelOption = {
  id: string;
  label: string;
  description?: string;
  highRisk?: boolean;
};

export type PanelQuestion = {
  questionId: string;
  header: string;
  question: string;
  multiSelect: boolean;
  /** Minimum options the user must pick before advancing. Default: 1. */
  minPicks?: number;
  /** Maximum options the user may pick. Default: unlimited for multi, 1 for single. */
  maxPicks?: number;
  allowOther?: boolean;
  otherPlaceholder?: string;
  options: PanelOption[];
};

export type PanelAnswerPayload = Array<{
  questionId: string;
  optionIds: string[];
  otherText?: string;
  skip?: boolean;
}>;

export type PanelState = {
  currentIndex: number;
  answers: Record<string, string[]>;
  skipped: Record<string, true>;
  otherValues: Record<string, string>;
};

export type PanelAction =
  | { type: "pick"; questionId: string; optionId: string }
  | { type: "other"; questionId: string; value: string }
  | { type: "next" }
  | { type: "back" }
  | { type: "skip"; questionId: string };

export function initialPanelState(): PanelState {
  return { currentIndex: 0, answers: {}, skipped: {}, otherValues: {} };
}

/** Pure reducer for the multi-question panel. Exported for testing. */
export function panelReducer(
  state: PanelState,
  questions: PanelQuestion[],
  action: PanelAction,
): PanelState {
  const q = questions[state.currentIndex];

  switch (action.type) {
    case "pick": {
      if (!q || action.questionId !== q.questionId) return state;
      const current = state.answers[q.questionId] ?? [];
      let next: string[];
      if (!q.multiSelect) {
        next = [action.optionId];
      } else {
        const max = q.maxPicks ?? q.options.length;
        if (current.includes(action.optionId)) {
          next = current.filter((id) => id !== action.optionId);
        } else if (current.length >= max) {
          next = current; // already at max, ignore the extra pick
        } else {
          next = [...current, action.optionId];
        }
      }
      return { ...state, answers: { ...state.answers, [q.questionId]: next } };
    }
    case "other": {
      if (!q || action.questionId !== q.questionId) return state;
      return { ...state, otherValues: { ...state.otherValues, [q.questionId]: action.value } };
    }
    case "next": {
      if (!q) return state;
      const picked = state.answers[q.questionId]?.length ?? 0;
      const hasOther = Boolean(state.otherValues[q.questionId]?.trim());
      const min = q.minPicks ?? 1;
      if (picked < min && !hasOther && !state.skipped[q.questionId]) return state;
      return { ...state, currentIndex: state.currentIndex + 1 };
    }
    case "back": {
      return { ...state, currentIndex: Math.max(0, state.currentIndex - 1) };
    }
    case "skip": {
      if (!q || action.questionId !== q.questionId) return state;
      return {
        ...state,
        skipped: { ...state.skipped, [action.questionId]: true },
        currentIndex: state.currentIndex + 1,
      };
    }
  }
}

type Props = {
  panelId: string;
  questions: PanelQuestion[];
  answered?: string;
  disabled?: boolean;
  onAnswerAll: (answers: PanelAnswerPayload) => void;
};

function buildPayload(state: PanelState, questions: PanelQuestion[]): PanelAnswerPayload {
  return questions.map((q) => ({
    questionId: q.questionId,
    optionIds: state.answers[q.questionId] ?? [],
    otherText: state.otherValues[q.questionId]?.trim() || undefined,
    skip: Boolean(state.skipped[q.questionId]),
  }));
}

/** Multi-question panel: Back, Next, Submit, Skip, min/max picks, High risk tags on options. */
export function MultiQuestionPanel({ panelId, questions, answered, disabled, onAnswerAll }: Props) {
  const [state, setState] = useState<PanelState>(initialPanelState);

  const dispatch = (action: PanelAction) =>
    setState((s) => panelReducer(s, questions, action));

  const submittedRef = useRef(false);
  const isDone = state.currentIndex >= questions.length;
  useEffect(() => {
    if (isDone && !submittedRef.current) {
      submittedRef.current = true;
      onAnswerAll(buildPayload(state, questions));
    }
  }, [isDone, onAnswerAll, questions, state]);

  if (answered) {
    return (
      <div className="qc qc--done" aria-label="Panel complete">
        <span className="fl-eyebrow">Questions</span>
        <span className="qc__answer">{answered}</span>
      </div>
    );
  }

  if (questions.length === 0 || isDone) return null;

  const q = questions[state.currentIndex]!;
  const picked = state.answers[q.questionId] ?? [];
  const otherValue = state.otherValues[q.questionId] ?? "";
  const hasOther = Boolean(otherValue.trim());
  const min = q.minPicks ?? 1;
  const max = q.maxPicks ?? (q.multiSelect ? q.options.length : 1);
  const canAdvance = picked.length >= min || hasOther || Boolean(state.skipped[q.questionId]);
  const isLast = state.currentIndex === questions.length - 1;
  const isFirst = state.currentIndex === 0;

  const togglePick = (optionId: string) => dispatch({ type: "pick", questionId: q.questionId, optionId });

  return (
    <div className="qp qc" role="group" aria-label={`Question panel ${panelId}`}>
      {/* Progress dots */}
      <div className="qp__progress" aria-label={`Question ${state.currentIndex + 1} of ${questions.length}`}>
        {questions.map((_, i) => (
          <span
            key={i}
            className={`qp__dot${i === state.currentIndex ? " qp__dot--on" : i < state.currentIndex ? " qp__dot--done" : ""}`}
            aria-hidden="true"
          />
        ))}
        <span className="qp__counter">{state.currentIndex + 1} / {questions.length}</span>
      </div>

      <span className="fl-eyebrow">{q.header}</span>
      <p className="qc__q">{q.question}</p>
      {q.minPicks !== undefined && q.minPicks > 1 && (
        <p className="qp__hint">
          Choose {q.minPicks} to {max}
        </p>
      )}

      <div className="qc__opts" role={q.multiSelect ? "group" : "radiogroup"}>
        {q.options.map((o) => {
          const on = picked.includes(o.id);
          const atMax = q.multiSelect && picked.length >= max && !on;
          return (
            <button
              key={o.id}
              type="button"
              role={q.multiSelect ? "checkbox" : "radio"}
              aria-checked={on}
              className={`qc__opt${on ? " qc__opt--on" : ""}`}
              onClick={() => togglePick(o.id)}
              disabled={disabled || atMax}
            >
              <span className="qc__mark">{on && <Icon name="success" size={14} />}</span>
              <span className="qc__text">
                <span className="qc__label">
                  {o.label}
                  {o.highRisk && <span className="qp__highrisk">High risk</span>}
                </span>
                {o.description && <span className="qc__desc">{o.description}</span>}
              </span>
            </button>
          );
        })}
        {q.allowOther && (
          <label className={`qc__opt qc__opt--other${hasOther ? " qc__opt--on" : ""}`}>
            <span className="qc__mark">{hasOther && <Icon name="success" size={14} />}</span>
            <input
              className="qc__other"
              inputMode="decimal"
              value={otherValue}
              placeholder={q.otherPlaceholder ?? "Other"}
              onChange={(e) => dispatch({ type: "other", questionId: q.questionId, value: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === "Enter") { e.preventDefault(); if (canAdvance) dispatch({ type: "next" }); }
              }}
              disabled={disabled}
              maxLength={40}
            />
          </label>
        )}
      </div>

      <div className="qp__nav">
        <div className="qp__nav-left">
          <button
            type="button"
            className="sw-iconbtn qp__back"
            aria-label="Back"
            disabled={disabled || isFirst}
            onClick={() => dispatch({ type: "back" })}
          >
            <Icon name="arrow-right" size={14} style={{ transform: "rotate(180deg)" }} />
          </button>
        </div>
        <div className="qc__actions qp__nav-right">
          <Button
            variant="ghost"
            size="sm"
            disabled={disabled}
            onClick={() => dispatch({ type: "skip", questionId: q.questionId })}
          >
            Skip
          </Button>
          <Button
            variant={isLast ? "primary" : "secondary"}
            size="sm"
            disabled={disabled || !canAdvance}
            onClick={() => dispatch({ type: "next" })}
          >
            {isLast ? "Submit" : "Next"}
          </Button>
        </div>
      </div>
    </div>
  );
}
