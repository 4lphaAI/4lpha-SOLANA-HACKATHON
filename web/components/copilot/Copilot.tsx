"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { Icon } from "@/components/ds/Icon";
import { DRAFT_KEY, streamCopilot, type Handlers } from "@/lib/copilot/client";
import type { AgentCardEvent, CopilotAction, HistoryCardEvent, NextStepsEvent, QuestionEvent, SignalCardEvent, StrategyCardEvent } from "@/lib/types";
import { buildGroupLabel, mergeSources, type SourceRef } from "@/lib/copilot/sources";
import { NextSteps } from "./NextSteps";
import { SignalCard } from "./SignalCard";
import { AgentSuggestCard } from "./AgentSuggestCard";
import { HistoryCard } from "./HistoryCard";
import { QuestionCard, type AnswerPayload } from "./QuestionCard";
import { RichText } from "./RichText";
import { SourcesChip } from "./SourcesChip";
import { StrategyCard } from "./StrategyCard";
import { BlockBoundary, BlockFallback, isKnownBlock, makeBlockRef } from "./BlockBoundary";
import { MultiQuestionPanel, type PanelAnswerPayload, type PanelQuestion } from "./MultiQuestionPanel";
import { VerdictCard } from "./VerdictCard";
import { MarketBriefCard } from "./MarketBriefCard";
import { ScanCard } from "./ScanCard";
import { surveyAnswerText, type ScanBlockData } from "@/lib/copilot/survey";
import type { BriefBlockData } from "@/lib/copilot/brief";
import type { PageContext, Surface } from "@/lib/copilot/page";
import type { VerdictBlockData } from "@/lib/copilot/verdict";
import { DeployCard, type DeployBlockData } from "./DeployCard";
import { SigmaPet } from "./SigmaPet";
import { OrderCard } from "./OrderCard";
import { SetupPickCard } from "./SetupPickCard";
import type { SetupBlockData } from "@/lib/copilot/setupChat";
import type { ComputedOrder } from "@/lib/copilot/order/compute";
import type { OrderBlockData } from "@/lib/copilot/order/handler";
import { ACCESS_KEY, ACCESS_SKIP_CONFIRM_KEY, DEFAULT_ACCESS, MAX_AUTO_STEPS, parseAccessMode, pickAutoStep, readsAsQuestion, type AccessMode, type AutoSource, type AutoStep } from "@/lib/copilot/access";
import { SECRET_WARNING, scrubClient } from "@/lib/copilot/scrub-client";
import { LIVE_CAPS } from "@/lib/copilot/order/live-caps";
import { REDACTED, scrubStored } from "@/lib/copilot/scrub-core";

/** True when scrubbed text still says something besides the removed secret. */
function hasContent(text: string): boolean {
  return text.split(REDACTED).join("").replace(/[\s\p{P}\p{S}]/gu, "").length > 0;
}

type StepItem = { label: string; done: boolean; startedAt: number };

/** A page's own answer to a chat message: text, or text with small buttons (internal links or messages). */
/** Markets the 4lpha agents run on. */
const AGENT_MARKETS = ["SOL", "BTC", "ETH", "HYPE"];

export type InterceptReply = string | { text: string; actions?: CopilotAction[] };

export type Item =
  | { id: string; kind: "user"; text: string }
  | { id: string; kind: "assistant"; text: string }
  | { id: string; kind: "status"; label: string; done: boolean }
  | { id: string; kind: "step_group"; steps: StepItem[]; done: boolean; durationMs?: number; open: boolean }
  | { id: string; kind: "sources_chip"; sources: SourceRef[] }
  | { id: string; kind: "question"; q: QuestionEvent; answered?: string }
  | { id: string; kind: "card"; card: StrategyCardEvent }
  | { id: string; kind: "history"; card: HistoryCardEvent }
  | { id: string; kind: "agent"; card: AgentCardEvent }
  | { id: string; kind: "next"; card: NextStepsEvent }
  | { id: string; kind: "signal"; card: SignalCardEvent }
  | { id: string; kind: "disclaimer"; text: string }
  | { id: string; kind: "error"; text: string }
  /** Code-built: the browser removed a pasted secret before it was shown, saved or sent. */
  | { id: string; kind: "secret_warning"; text: string }
  | { id: string; kind: "block"; namespace: string; blockType: string; version: number; data: unknown }
  | { id: string; kind: "panel"; panelId: string; questions: PanelQuestion[]; answered?: string };

type ModeId = "research" | "setup" | "mine";

/** The three entry modes on the empty screen. Each opens a short list of starter questions. */
const MODES: Array<{ id: ModeId; icon: string; title: string; text: string; prompts: string[]; pet: import("@/lib/copilot/pet").PetState }> = [
  {
    id: "research",
    icon: "activity",
    pet: "review",
    title: "Learn",
    text: "How agents work, past funding, costs.",
    prompts: [
      "How does Arbitrage work?",
      "SOL funding by year",
      "Can the agent withdraw my funds?",
    ],
  },
  {
    id: "setup",
    icon: "activate",
    pet: "running",
    title: "Set up",
    text: "Pick an agent and market. You sign.",
    prompts: ["Set up Arbitrage on SOL", "Grid outcomes on BTC", "How does Smart Switch pick?"],
  },
  {
    id: "mine",
    icon: "wallet",
    pet: "waving",
    title: "My agent",
    text: "Status, positions, stop and withdraw.",
    prompts: ["How is my agent doing?", "Why is it holding?", "Stop and withdraw"],
  },
];

/**
 * Follow-up prompts the user can take with Tab: the text of the buttons Sigma offered after the last message
 * (next steps, the market brief, signal cards), else the starter suggestions of an empty chat. Code wrote them.
 */
export function followUpPrompts(items: Item[], suggestions: string[] = []): string[] {
  const lastUser = items.findLastIndex((x) => x.kind === "user");
  if (lastUser < 0) return suggestions.slice(0, 6);
  const out: string[] = [];
  const take = (actions: CopilotAction[] | undefined) => {
    for (const a of actions ?? []) if (a.send?.text && !out.includes(a.send.text)) out.push(a.send.text);
  };
  for (const it of items.slice(lastUser + 1)) {
    if (it.kind === "next" || it.kind === "signal") take(it.card.actions);
    else if (it.kind === "block" && (it.blockType === "brief" || it.blockType === "next_steps" || it.blockType === "signal")) take((it.data as { actions?: CopilotAction[] } | null)?.actions);
  }
  return out.slice(0, 6);
}

/**
 * Where Deploy goes: the operator's own page for that strategy, with the market and preset chosen in chat
 * (the same query the marketplace cards use). The page connects Solflare and asks for the signature.
 */
export function deployHref(n: { strategyId: string; market: string; preset: string }): string {
  const q = (strategy: string, preset: string) =>
    new URLSearchParams({ strategy, market: n.market, preset, leverage: "1" }).toString();
  if (n.strategyId === "neutral-carry") return `/hire/fund?${q("neutral-carry", n.preset.replace(/-hype$/, ""))}`;
  if (n.strategyId === "grid") return `/deploy/grid?${q("grid", n.preset)}`;
  if (n.strategyId === "regime") return `/strategies/regime-switch?${q("regime", "adx-4h")}`;
  return "/";
}

// Random ids: a module counter restarts on hot reload and would collide with items already on screen.
const nextId = () => `i_${crypto.randomUUID()}`;

/** Items restored from storage: a step that was running when the page closed is no longer running. */
export function restoreItems(items: Item[]): Item[] {
  return items.map((x) => {
    // Chats saved before the browser scrubbed input: drop any phrase or key-shaped text on the way in.
    if (x.kind === "user") return { ...x, text: scrubStored(x.text) };
    if (x.kind === "question" && x.answered) return { ...x, answered: scrubStored(x.answered) };
    if (x.kind === "status" && !x.done) return { ...x, done: true };
    if (x.kind === "step_group" && !x.done) return { ...x, done: true, open: false };
    return x;
  });
}

/** Saved access mode for this browser session; manual on the server, when unset or when storage is blocked. */
function readAccess(): AccessMode {
  if (typeof window === "undefined") return DEFAULT_ACCESS;
  try {
    return parseAccessMode(sessionStorage.getItem(ACCESS_KEY));
  } catch {
    return DEFAULT_ACCESS;
  }
}

/** Format milliseconds as "X.X s". */
function fmtDuration(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`;
}

type Props = {
  sessionId: string;
  initialItems?: Item[];
  initialQuestion?: string;
  /** Quick-start chips shown above the input when the chat is empty (panel mode). */
  suggestions?: string[];
  onItems?: (items: Item[]) => void;
  /** Reports when a turn starts and ends (the floating launcher animates Sigma from it). */
  onBusyChange?: (busy: boolean) => void;
  /** Reports whether the chat has any messages (panel header shows new-chat button). */
  onHasMessages?: (has: boolean) => void;
  /** Filled by Copilot with its reset() fn so the panel header can trigger new chat. */
  newChatRef?: React.RefObject<(() => void) | null>;
  /** Filled by Copilot with a send function, so a page button ("Ask Copilot") can ask a question. */
  sendRef?: React.RefObject<((text: string) => void) | null>;
  /** Placeholder for the composer. */
  placeholder?: string;
  /** Skip the big welcome screen (embedded in a side panel): show only the suggestion chips. */
  minimalHome?: boolean;
  /** Embedded in a page panel (trade screen, strategy Ask AI): no banners, no access switch, a taller box. */
  inline?: boolean;
  /** The screen the user asks from; sent with each message so Sigma knows the market or setup on screen. */
  page?: PageContext;
  /** Full-screen chat or a narrow panel; the answer's size follows it. Default: panel when inline, else full. */
  surface?: Surface;
  /** Called with each message the user sends (the page can react, e.g. pick a setup). */
  onUserSend?: (text: string) => void;
  /**
   * A page may answer some messages itself (the Trade screen turns "long or short?" into its Analyze card).
   * Returns the code-written reply shown in the chat, or null to send the message to Sigma as usual.
   */
  intercept?: (text: string) => InterceptReply | Promise<InterceptReply> | null;
  /** Trade screen: a valid chat order fills the Manual ticket for the owner to review and sign (ruling 11). */
  onReviewOrder?: (order: ComputedOrder, opts?: { autoSign?: boolean }) => void;
};

export function Copilot({ sessionId, initialItems = [], initialQuestion = "", suggestions = [], onItems, onBusyChange, onHasMessages, newChatRef, sendRef, placeholder, minimalHome = false, inline = false, page, surface, onUserSend, intercept, onReviewOrder }: Props) {
  const surfaceRef = useRef<Surface>(surface ?? (inline ? "panel" : "full"));
  surfaceRef.current = surface ?? (inline ? "panel" : "full");
  const router = useRouter();
  const [items, setItems] = useState<Item[]>(() => restoreItems(initialItems));
  const [input, setInput] = useState(initialQuestion);
  const [busy, setBusy] = useState(false);
  // Free messages left in this guest session, from the server (null until the first answer).
  const [mode, setMode] = useState<ModeId | null>(null);
  const [hoveredMode, setHoveredMode] = useState<ModeId | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editText, setEditText] = useState("");
  const abortRef = useRef<AbortController | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const onItemsRef = useRef(onItems);
  const pageRef = useRef(page);
  const onUserSendRef = useRef(onUserSend);
  useEffect(() => {
    pageRef.current = page;
    onUserSendRef.current = onUserSend;
  });
  // Access mode: manual by default; full access takes code-built setup steps without a click.
  const [access, setAccess] = useState<AccessMode>(() => readAccess());
  const [confirmFull, setConfirmFull] = useState(false);
  const [skipConfirmTick, setSkipConfirmTick] = useState(false);
  // Inline (page panel): the access mode is a small menu that opens upward from the composer bar.
  const [accessMenu, setAccessMenu] = useState(false);
  const accessMenuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!accessMenu) return;
    const onDown = (e: PointerEvent) => {
      if (!accessMenuRef.current?.contains(e.target as Node)) setAccessMenu(false);
    };
    const onEsc = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") setAccessMenu(false);
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onEsc);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onEsc);
    };
  }, [accessMenu]);
  // Live full access (ruling 12): from the server. Live orders need the server switch AND the plane
  // reporting the owner's account delegated to their Sigma key; otherwise orders stay on paper.
  const [liveStatus, setLiveStatus] = useState<{ enabled: boolean; delegated: boolean }>({ enabled: false, delegated: false });
  const liveOn = access === "full-access" && liveStatus.enabled && liveStatus.delegated;
  const autoStepsRef = useRef(0);
  const autoHandledRef = useRef<Set<string>>(new Set());

  // Tracking active step group and sources for the current turn.
  const activeGroupIdRef = useRef<string | null>(null);
  const turnStartRef = useRef<number>(0);
  const turnSourcesRef = useRef<SourceRef[][]>([]);

  useEffect(() => {
    onItemsRef.current = onItems;
  }, [onItems]);

  const onBusyRef = useRef(onBusyChange);
  useEffect(() => {
    onBusyRef.current = onBusyChange;
  }, [onBusyChange]);
  useEffect(() => {
    onBusyRef.current?.(busy);
  }, [busy]);

  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    onItemsRef.current?.(items);
    onHasMessages?.(items.length > 0);
  }, [items, onHasMessages]);

  const changeAccess = (next: AccessMode) => {
    setAccess(next);
    setConfirmFull(false);
    autoStepsRef.current = 0;
    try {
      sessionStorage.setItem(ACCESS_KEY, next);
    } catch {
      // Storage blocked: the mode lasts until the page closes.
    }
  };

  const refreshLiveStatus = useCallback(async () => {
    try {
      const res = await fetch("/api/sigma/status", { cache: "no-store" });
      const json = (await res.json()) as { data?: { enabled?: unknown; delegated?: unknown } };
      setLiveStatus({ enabled: json.data?.enabled === true, delegated: json.data?.delegated === true });
    } catch {
      setLiveStatus({ enabled: false, delegated: false });
    }
  }, []);

  useEffect(() => {
    if (access === "full-access" || confirmFull) void refreshLiveStatus();
  }, [access, confirmFull, refreshLiveStatus]);

  /** Full access button: the popup explains the mode, unless the user ticked "Don't show this again". */
  const requestFullAccess = () => {
    let skip = false;
    try {
      skip = localStorage.getItem(ACCESS_SKIP_CONFIRM_KEY) === "1";
    } catch {
      // Storage blocked: always show the popup.
    }
    if (skip) changeAccess("full-access");
    else {
      setSkipConfirmTick(false);
      setConfirmFull(true);
    }
  };

  const confirmFullAccess = () => {
    if (skipConfirmTick) {
      try {
        localStorage.setItem(ACCESS_SKIP_CONFIRM_KEY, "1");
      } catch {
        // Storage blocked: the popup shows again next time.
      }
    }
    changeAccess("full-access");
  };

  useEffect(() => {
    if (!confirmFull) return;
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") setConfirmFull(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [confirmFull]);

  // Leaving the session (switch, new chat, unmount) stops a running turn.
  useEffect(() => () => abortRef.current?.abort(), []);

  const toggleGroup = (id: string) =>
    setItems((xs) =>
      xs.map((x) => (x.id === id && x.kind === "step_group" ? { ...x, open: !x.open } : x)),
    );

  const handlers = useCallback((): Handlers => {
    return {
      text: (t) => setItems((xs) => [...xs, { id: nextId(), kind: "assistant", text: t }]),

      toolStart: (label) => {
        const startedAt = Date.now();
        const step: StepItem = { label, done: false, startedAt };
        const gid = activeGroupIdRef.current;
        if (gid) {
          // Add step to existing group.
          setItems((xs) =>
            xs.map((x) =>
              x.id === gid && x.kind === "step_group" ? { ...x, steps: [...x.steps, step] } : x,
            ),
          );
        } else {
          // Open a new group for this turn.
          const id = nextId();
          activeGroupIdRef.current = id;
          setItems((xs) => [
            ...xs,
            { id, kind: "step_group", steps: [step], done: false, open: false },
          ]);
        }
      },

      toolResult: (label) => {
        const gid = activeGroupIdRef.current;
        if (!gid) {
          // Fallback: legacy single-status items (no active group).
          setItems((xs) => {
            const i = xs.findLastIndex((x) => x.kind === "status" && x.label === label && !x.done);
            if (i < 0) return xs;
            const copy = xs.slice();
            copy[i] = { ...(copy[i] as Extract<Item, { kind: "status" }>), done: true };
            return copy;
          });
          return;
        }
        setItems((xs) =>
          xs.map((x) => {
            if (x.id !== gid || x.kind !== "step_group") return x;
            // Mark the first undone step matching label as done.
            let marked = false;
            const steps = x.steps.map((s) => {
              if (!marked && !s.done && s.label === label) {
                marked = true;
                return { ...s, done: true };
              }
              return s;
            });
            return { ...x, steps };
          }),
        );
      },

      question: (q) => setItems((xs) => [...xs, { id: nextId(), kind: "question", q }]),
      card: (card) => setItems((xs) => [...xs, { id: nextId(), kind: "card", card }]),
      history: (card) => setItems((xs) => [...xs, { id: nextId(), kind: "history", card }]),
      agent: (card) => setItems((xs) => [...xs, { id: nextId(), kind: "agent", card }]),
      nextSteps: (card) => setItems((xs) => [...xs, { id: nextId(), kind: "next", card }]),
      signal: (card) => setItems((xs) => [...xs, { id: nextId(), kind: "signal", card }]),
      disclaimer: (text) => setItems((xs) => [...xs, { id: nextId(), kind: "disclaimer", text }]),
      error: (text) => setItems((xs) => [...xs, { id: nextId(), kind: "error", text }]),
      block: (ev) => {
        if (ev.blockType === "question_panel") {
          const d = ev.data as { panelId?: string; questions?: PanelQuestion[] } | null;
          if (d?.questions) {
            setItems((xs) => [
              ...xs,
              { id: nextId(), kind: "panel", panelId: d.panelId ?? nextId(), questions: d.questions! },
            ]);
            return;
          }
        }
        setItems((xs) => [
          ...xs,
          { id: nextId(), kind: "block", namespace: ev.namespace, blockType: ev.blockType, version: ev.version, data: ev.data },
        ]);
      },
    };
  }, []);

  const flushTurn = useCallback((aborted: boolean) => {
    const gid = activeGroupIdRef.current;
    const elapsed = Date.now() - turnStartRef.current;

    if (gid && !aborted) {
      setItems((xs) =>
        xs.map((x) =>
          x.id === gid && x.kind === "step_group"
            ? { ...x, done: true, open: false, durationMs: elapsed, steps: x.steps.map((s) => ({ ...s, done: true })) }
            : x,
        ),
      );
    } else if (gid && aborted) {
      setItems((xs) =>
        xs.map((x) =>
          x.id === gid && x.kind === "step_group"
            ? { ...x, done: true, open: false, steps: x.steps.map((s) => ({ ...s, done: true })) }
            : x,
        ),
      );
    }

    // Attach sources chip when there are any sources for this turn.
    const allSources = mergeSources(turnSourcesRef.current);
    if (allSources.length > 0 && !aborted) {
      setItems((xs) => [...xs, { id: nextId(), kind: "sources_chip", sources: allSources }]);
    }

    activeGroupIdRef.current = null;
    turnSourcesRef.current = [];
  }, []);

  const run = useCallback(
    async (path: string, body: unknown) => {
      const ac = new AbortController();
      abortRef.current = ac;
      activeGroupIdRef.current = null;
      turnStartRef.current = Date.now();
      turnSourcesRef.current = [];
      setBusy(true);
      try {
        await streamCopilot(path, { ...(body as object), surface: surfaceRef.current, ...(pageRef.current ? { page: pageRef.current } : {}) }, handlers(), ac.signal);
        flushTurn(false);
      } catch {
        if (!ac.signal.aborted) handlers().error("The connection dropped. Try again.");
        flushTurn(true);
      } finally {
        if (abortRef.current === ac) abortRef.current = null;
        setBusy(false);
        inputRef.current?.focus();
      }
    },
    [handlers, flushTurn],
  );

  const stop = () => {
    const ac = abortRef.current;
    if (!ac) return;
    ac.abort();
    // Stop also ends the automatic chain until the user sends again.
    autoStepsRef.current = MAX_AUTO_STEPS;
    flushTurn(true);
    setItems((xs) => [
      ...xs.map((x) => (x.kind === "status" && !x.done ? { ...x, done: true } : x)),
      { id: nextId(), kind: "error", text: "Stopped. Nothing after this point was sent to you." },
    ]);
  };

  const reset = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setItems([]);
    setInput("");
    setMode(null);
    setHoveredMode(null);
    setBusy(false);
  }, []);

  // Expose reset for the panel header's new-chat button.
  useEffect(() => {
    if (newChatRef) newChatRef.current = reset;
  }, [newChatRef, reset]);

  // Set while the browser scrubs a message, so a double press does not send twice.
  const scrubbingRef = useRef(false);

  const send = useCallback(
    async (text: string, select?: { strategyId: string; market: string }) => {
      const raw = text.trim();
      // TODO(WP-L2): two modes - interrupt (send while running, steer at next step boundary)
      // vs queue (auto-queue after current turn). Default to rejecting input while busy for now.
      if (!raw || busy || scrubbingRef.current) return;
      setInput("");
      setMode(null);
      scrubbingRef.current = true;
      let t: string;
      let found: boolean;
      try {
        // Scrub before the text reaches the chat items, the title, localStorage or the request.
        const r = await scrubClient(raw);
        t = r.text;
        found = r.found.length > 0;
      } finally {
        scrubbingRef.current = false;
      }
      const sendable = !found || hasContent(t);
      // Open questions are closed as skipped by the server when a new message arrives.
      setItems((xs) => [
        ...(sendable ? xs.map((x) => (x.kind === "question" && !x.answered ? { ...x, answered: "Skipped" } : x)) : xs),
        { id: nextId(), kind: "user", text: t },
        ...(found ? [{ id: nextId(), kind: "secret_warning" as const, text: SECRET_WARNING }] : []),
      ]);
      if (sendable) void run("/api/copilot/turn", { sessionId, text: t, select, live: liveOn });
    },
    [busy, run, sessionId, liveOn],
  );

  const act = (a: CopilotAction) => {
    if (a.href?.startsWith("https://")) window.open(a.href, "_blank", "noopener,noreferrer");
    else if (a.href) router.push(a.href);
    else if (a.send) void send(a.send.text, a.send.select);
  };

  const answer = async (itemId: string, q: QuestionEvent, a: AnswerPayload) => {
    // The "Other" field is typed text: scrub it before it is shown, saved or sent.
    const other = a.otherText === undefined ? undefined : await scrubClient(a.otherText);
    const shown = other?.found.length ? other.text : a.shown;
    setItems((xs) => [
      ...xs.map((x) => (x.id === itemId ? { ...x, answered: shown } : x)),
      ...(other?.found.length ? [{ id: nextId(), kind: "secret_warning" as const, text: SECRET_WARNING }] : []),
    ]);
    if (other?.found.length) return;
    void run("/api/copilot/answer", {
      sessionId,
      questionId: q.questionId,
      optionIds: a.optionIds,
      otherText: other?.text,
      skip: a.skip,
    });
  };

  const panelAnswer = (itemId: string, answers: PanelAnswerPayload) => {
    const label = `${answers.filter((a) => !a.skip && a.optionIds.length > 0).length} answered`;
    const panel = items.find((x) => x.id === itemId);
    setItems((xs) => xs.map((x) => (x.id === itemId && x.kind === "panel" ? { ...x, answered: label } : x)));
    // Sigma's survey: the answers go back as one plain message in the user's words, then Sigma answers.
    if (panel && panel.kind === "panel" && panel.panelId.startsWith("survey_")) {
      void send(surveyAnswerText(panel.questions, answers));
      return;
    }
    // Send each answer sequentially, starting the loop on the first one.
    // TODO(WP-L2): replace with a batch endpoint when available.
    const toSend = answers.filter((a) => !a.skip || a.optionIds.length > 0);
    if (toSend.length === 0) return;
    const first = toSend[0]!;
    void (async () => {
      const other = first.otherText === undefined ? undefined : await scrubClient(first.otherText);
      if (other?.found.length) {
        setItems((xs) => [...xs, { id: nextId(), kind: "secret_warning", text: SECRET_WARNING }]);
        return;
      }
      void run("/api/copilot/answer", {
        sessionId,
        questionId: first.questionId,
        optionIds: first.optionIds,
        otherText: other?.text,
        skip: first.skip,
      });
    })();
  };

  const startEdit = (itemId: string, currentText: string) => {
    setEditingId(itemId);
    setEditText(currentText);
  };

  const submitEdit = async (itemId: string) => {
    const raw = editText.trim();
    if (!raw || busy || scrubbingRef.current) return;
    const messageIndex = items.findIndex((x) => x.id === itemId);
    if (messageIndex < 0) return;
    setEditingId(null);
    setEditText("");
    scrubbingRef.current = true;
    let r: Awaited<ReturnType<typeof scrubClient>>;
    try {
      r = await scrubClient(raw);
    } finally {
      scrubbingRef.current = false;
    }
    const t = r.text;
    const found = r.found.length > 0;
    const warning: Item[] = found ? [{ id: nextId(), kind: "secret_warning", text: SECRET_WARNING }] : [];
    if (found && !hasContent(t)) {
      // Nothing left to send: keep the chat as it was, show the scrubbed text and the warning.
      setItems((xs) => [...xs.map((x) => (x.id === itemId && x.kind === "user" ? { ...x, text: t } : x)), ...warning]);
      return;
    }
    // The server counts only the user's own messages, so send which of them this is.
    const userOrdinal = items.slice(0, messageIndex).filter((x) => x.kind === "user").length;
    const target = items[messageIndex];
    const originalText = target && target.kind === "user" ? target.text : "";
    setItems((xs) => [...xs.slice(0, messageIndex + 1).map((x) => (x.id === itemId && x.kind === "user" ? { ...x, text: t } : x)), ...warning]);
    void run("/api/copilot/edit", { sessionId, userOrdinal, originalText, text: t });
  };

  const retry = () => {
    if (busy) return;
    void run("/api/copilot/retry", { sessionId });
  };

  const [placing, setPlacing] = useState<string | null>(null);

  /** Replaces the order card's data in place (same item), so the card turns into its result. */
  const updateOrder = (orderId: string, patch: (d: OrderBlockData) => OrderBlockData) =>
    setItems((xs) =>
      xs.map((x) => (x.kind === "block" && x.blockType === "order" && (x.data as OrderBlockData).orderId === orderId ? { ...x, data: patch(x.data as OrderBlockData) } : x)),
    );

  const placeOrder = async (orderId: string) => {
    setPlacing(orderId);
    try {
      const res = await fetch("/api/copilot/order", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId, action: "execute", orderId }) });
      const json = (await res.json()) as { data?: OrderBlockData; error?: { message: string } };
      if (json.data) updateOrder(orderId, () => json.data!);
      else handlers().error(json.error?.message ?? "The order could not be placed. Try again.");
    } catch {
      handlers().error("The order could not be placed. Try again.");
    } finally {
      setPlacing(null);
    }
  };

  const closePaperPosition = async (orderId: string, positionId: string) => {
    try {
      const res = await fetch("/api/copilot/order", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId, action: "close", positionId }) });
      const json = (await res.json()) as { data?: { pnlUsdc: string; account: OrderBlockData["account"] }; error?: { message: string } };
      if (json.data) {
        const { pnlUsdc, account } = json.data;
        updateOrder(orderId, (d) => ({ ...d, account }));
        setItems((xs) => [...xs, { id: nextId(), kind: "status", label: `Paper position closed. Result after fees: ${pnlUsdc} USDC`, done: true }]);
      } else handlers().error(json.error?.message ?? "The position could not be closed.");
    } catch {
      handlers().error("The position could not be closed.");
    }
  };

  const deploy = (card: StrategyCardEvent) => {
    try {
      sessionStorage.setItem(DRAFT_KEY, JSON.stringify({ v: 1, normalized: card.normalized, savedAt: Date.now() }));
    } catch {
      // Storage blocked: the deploy page starts empty and the user fills it in.
    }
    router.push(deployHref(card.normalized));
  };

  // A message the user types starts a fresh budget of automatic steps.
  /**
   * Follow-up buttons in a page panel: at most two. On a market the agents do not run on (they run on SOL, BTC,
   * ETH and HYPE), agent buttons would point elsewhere, so the panel offers that market's own read and order.
   */
  const inlineCard = (card: NextStepsEvent): NextStepsEvent => {
    const m = page?.market;
    if (m && !AGENT_MARKETS.includes(m)) {
      return { ...card, actions: [
        { id: "page_side", label: `Should I long or short ${m}?`, primary: true, send: { text: `Should I long or short ${m}?` } },
        { id: "page_order", label: `Set up a ${m} position for me`, send: { text: `Set up a ${m} position for me` } },
      ] };
    }
    return { ...card, actions: card.actions.slice(0, 2) };
  };

  const sendFromUser = (text: string) => {
    autoStepsRef.current = 0;
    const t = text.trim();
    if (t && !busy) {
      onUserSendRef.current?.(t);
      const reply = intercept?.(t) ?? null;
      // The page's code-written answer, plus small buttons under it (internal links or messages).
      const answerItems = (r: InterceptReply, id = nextId()): Item[] => {
        const { text: answerText, actions = [] } = typeof r === "string" ? { text: r } : r;
        const out: Item[] = [{ id, kind: "assistant", text: answerText }];
        if (actions.length) out.push({ id: nextId(), kind: "next", card: { cardId: `page_${id}`, title: "Next", actions } });
        return out;
      };
      if (reply instanceof Promise) {
        // The page reads the market itself; a status line shows until its code-written answer arrives.
        const statusId = nextId();
        setItems((xs) => [...xs, { id: nextId(), kind: "user", text: t }, { id: statusId, kind: "status", label: "Reading the market", done: false }]);
        setInput("");
        void reply
          .catch((): InterceptReply => "The analysis is unavailable right now. Try again in a minute.")
          .then((answer: InterceptReply) => setItems((xs) => xs.flatMap((x) => (x.id === statusId ? answerItems(answer, statusId) : [x]))));
        return;
      }
      if (reply) {
        setItems((xs) => [...xs, { id: nextId(), kind: "user", text: t }, ...answerItems(reply)]);
        setInput("");
        return;
      }
    }
    void send(text);
  };

  // A page button outside the chat ("Ask Copilot" on a strategy card) asks through this.
  const sendFromUserRef = useRef(sendFromUser);
  useEffect(() => {
    sendFromUserRef.current = sendFromUser;
  });
  useEffect(() => {
    if (!sendRef) return;
    sendRef.current = (text: string) => sendFromUserRef.current(text);
    return () => {
      sendRef.current = null;
    };
  }, [sendRef]);

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    sendFromUser(input);
  };
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // Tab takes Sigma's suggested follow-up word for word; Tab again moves to the next one.
    if (e.key === "Tab" && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey && followUps.length) {
      const typed = input.trim().toLowerCase();
      const at = followUps.findIndex((f) => f === input);
      const prefix = typed ? followUps.find((f) => f.toLowerCase().startsWith(typed) && f !== input) : undefined;
      const next = at >= 0 ? followUps[(at + 1) % followUps.length] : !typed ? followUps[0] : prefix;
      if (next !== undefined && (followUps.length > 1 || next !== input)) {
        e.preventDefault();
        setInput(next);
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      sendFromUser(input);
    }
  };

  /** The Manual ticket opens these markets only. */
  const MANUAL_MARKETS = ["SOL", "BTC", "ETH", "HYPE"];
  const reviewFor = (d: OrderBlockData, autoSign = false) => {
    const o = d.order;
    if (o && !MANUAL_MARKETS.includes(o.symbol)) return { note: `The Manual ticket opens SOL, BTC, ETH and HYPE only, so ${o.symbol} cannot be ordered from here yet.` };
    return {
      onReview: o && onReviewOrder ? () => onReviewOrder(o, { autoSign }) : undefined,
      note: "Review order fills the Manual ticket with these numbers. You check it and sign in your wallet; nothing is placed before that.",
    };
  };
  /** Full access on the Trade screen: the next step for a valid order is opening its review, never placing it. */
  const reviewById = (orderId: string) => {
    for (const x of items) {
      if (x.kind !== "block" || x.blockType !== "order") continue;
      const d = x.data as OrderBlockData;
      // Full access: the ticket gets the plane's quote and opens Solflare itself when the quote allows signing.
      if (d.orderId === orderId) reviewFor(d, true).onReview?.();
    }
  };

  const runAutoStep = (step: AutoStep) => {
    const label =
      step.kind === "send"
        ? `Full access: continued with "${step.text}"`
        : step.kind === "open_deploy"
          ? "Full access: opening your validated plan to sign"
          : step.kind === "execute_order"
            ? onReviewOrder
              ? "Full access: filled the Manual ticket and asked your wallet for your signature"
              : liveOn
              ? "Full access: placing your live order on Phoenix"
              : "Full access: placing your order on the paper account"
            : "Full access: opening the next page";
    setItems((xs) => [...xs, { id: nextId(), kind: "status", label, done: true }]);
    if (step.kind === "send") void send(step.text, step.select);
    else if (step.kind === "navigate") router.push(step.href);
    else if (step.kind === "execute_order") {
      if (onReviewOrder) reviewById(step.orderId);
      else void placeOrder(step.orderId);
    }
    else deploy(step.card);
  };
  // Full access: after a turn ends, take the first code-built setup step among the new items.
  useEffect(() => {
    if (busy || access !== "full-access") return;
    const lastUser = items.findLastIndex((x) => x.kind === "user");
    // A question gets its answer only: no agent set up, no page change (it once jumped to Futures DCA).
    const asked = lastUser >= 0 ? items[lastUser] : null;
    if (asked?.kind === "user" && readsAsQuestion(asked.text)) return;
    for (const it of items.slice(lastUser + 1)) {
      if (autoHandledRef.current.has(it.id)) continue;
      autoHandledRef.current.add(it.id);
      const source: AutoSource | null =
        it.kind === "agent" || it.kind === "next" || it.kind === "card"
          ? it
          : it.kind === "block"
            ? { kind: "block", blockType: it.blockType, version: it.version, data: it.data }
            : null;
      if (!source) continue;
      const step = pickAutoStep(source, access, autoStepsRef.current, { live: liveOn });
      if (!step) continue;
      autoStepsRef.current += 1;
      runAutoStep(step);
      return;
    }
  });



  const empty = items.length === 0;
  const followUps = busy ? [] : followUpPrompts(items, suggestions);
  const tabHint = followUps.length > 0 && (!input.trim() || followUps.some((f) => f.toLowerCase().startsWith(input.trim().toLowerCase()) && f !== input) || followUps.includes(input)) ? (followUps.includes(input) && followUps.length > 1 ? "next suggestion" : "use suggestion") : null;

  return (
    <section className={`cp${inline ? " cp--inline" : ""}`} aria-label="Sigma copilot">
      <div className="cp__list" ref={listRef} aria-live="polite">
        {empty && minimalHome ? (
          <div className="sw-mini-home">
            <SigmaPet state="idle" size={44} />
            <p>Ask about agents, funding or a trade.</p>
          </div>
        ) : empty ? (
          <div className="sw-home">
            <div className="sw-home__head">
              <span className="sw-home__avatar">
                <SigmaPet state={mode ? "waving" : "idle"} size={70} />
                <span className="sw-home__dot" aria-hidden="true" />
              </span>
              <div className="sw-home__text">
                <h1 className="sw-home__title">Your Perps Desk on Solana.</h1>
              </div>
            </div>

            {/* A chosen mode's starter questions take the whole area; the three cards come back with Back. */}
            {mode ? (
              (() => {
                const m = MODES.find((x) => x.id === mode)!;
                return (
                  <div className={`sw-prompts sw-prompts--full sw-mode--${m.id}`} role="region" aria-label={`${m.title} questions`}>
                    <div className="sw-prompts__head">
                      <span className="sw-prompts__title">
                        <SigmaPet state={m.pet} size={28} animate={false} />
                        {m.title}
                      </span>
                      <button type="button" className="sw-iconbtn" aria-label="Back" onClick={() => setMode(null)}>
                        <Icon name="close" size={14} />
                      </button>
                    </div>
                    <span className="sw-prompts__hint">Tap a question to start</span>
                    {m.prompts.map((p) => (
                      <button key={p} type="button" className="sw-prompt" onClick={() => sendFromUser(p)}>
                        {p}
                        <Icon name="arrow-right" size={14} />
                      </button>
                    ))}
                  </div>
                );
              })()
            ) : (
            <div className="sw-modes">
              {MODES.map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    className={`sw-mode sw-mode--${m.id}`}
                    onClick={() => setMode(m.id)}
                    onMouseEnter={() => setHoveredMode(m.id)}
                    onMouseLeave={() => setHoveredMode(null)}
                    onFocus={() => setHoveredMode(m.id)}
                    onBlur={() => setHoveredMode(null)}
                  >
                    <span className="sw-mode__glow" aria-hidden="true" />
                    <span className="sw-mode__art" aria-hidden="true">
                      <SigmaPet
                        state={hoveredMode === m.id ? m.pet : "idle"}
                        size={132}
                        animate={hoveredMode === m.id}
                      />
                    </span>
                    <span className="sw-mode__content">
                      <span className="sw-mode__title">{m.title}</span>
                      <span className="sw-mode__text">{m.text}</span>
                    </span>
                  </button>
              ))}
            </div>
            )}
          </div>
        ) : (
          items.map((it) => {
            switch (it.kind) {
              case "user":
                return (
                  <div key={it.id} className="cp__msg cp__msg--user">
                    {editingId === it.id ? (
                      <form
                        className="cp__edit-form"
                        onSubmit={(e) => { e.preventDefault(); void submitEdit(it.id); }}
                      >
                        <textarea
                          className="sw-composer__input"
                          rows={2}
                          value={editText}
                          maxLength={2000}
                          autoFocus
                          onChange={(e) => setEditText(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void submitEdit(it.id); }
                            if (e.key === "Escape") { setEditingId(null); setEditText(""); }
                          }}
                          aria-label="Edit message"
                        />
                        <div className="cp__edit-actions">
                          <button type="submit" className="fl-btn fl-btn--primary" disabled={!editText.trim() || busy}>Send</button>
                          <button type="button" className="fl-btn fl-btn--secondary" onClick={() => { setEditingId(null); setEditText(""); }}>Cancel</button>
                        </div>
                      </form>
                    ) : (
                      <>
                        {it.text}
                        <button
                          type="button"
                          className="sw-iconbtn cp__msg-edit"
                          aria-label="Edit message"
                          title="Edit message"
                          disabled={busy}
                          onClick={() => startEdit(it.id, it.text)}
                        >
                          <Icon name="copy" size={12} />
                        </button>
                      </>
                    )}
                  </div>
                );
              case "assistant": {
                const isLast = items.findLastIndex((x) => x.kind === "assistant") === items.indexOf(it);
                return (
                  <div key={it.id} className="cp__msg cp__msg--bot">
                    <span className="cp__msg__avatar"><SigmaPet size={30} animate={false} /></span>
                    <div className="cp__msg__body">
                      <RichText text={it.text} />
                      {isLast && (
                        <button
                          type="button"
                          className="sw-iconbtn cp__msg-retry"
                          aria-label="Retry"
                          title="Retry last response"
                          disabled={busy}
                          onClick={retry}
                        >
                          <Icon name="refresh" size={12} />
                        </button>
                      )}
                    </div>
                  </div>
                );
              }
              case "status":
                return (
                  <div key={it.id} className={`cp__status${it.done ? " cp__status--done" : ""}`}>
                    <Icon name={it.done ? "success" : "refresh"} size={13} className={it.done ? undefined : "cp__spin"} />
                    {it.label}
                  </div>
                );
              case "step_group": {
                const allDone = it.done;
                const groupLabel = buildGroupLabel(it.steps.map((s) => s.label));
                return (
                  <div key={it.id} className={`cp__group${allDone ? " cp__group--done" : ""}`}>
                    <button
                      type="button"
                      className="cp__group__head"
                      aria-expanded={it.open}
                      onClick={() => toggleGroup(it.id)}
                    >
                      <span className="cp__group__icon" aria-hidden="true">
                        <Icon name={allDone ? "success" : "refresh"} size={13} className={!allDone ? "cp__spin" : undefined} />
                      </span>
                      <span className="cp__group__label">{groupLabel}</span>
                      {allDone && it.durationMs !== undefined && (
                        <span className="cp__group__dur">Work complete in {fmtDuration(it.durationMs)}</span>
                      )}
                      <span className="cp__group__chevron" aria-hidden="true">
                        <Icon name={it.open ? "chevron-up" : "chevron-down"} size={12} />
                      </span>
                    </button>
                    {it.open && (
                      <div className="cp__group__body">
                        {it.steps.map((s, i) => (
                          <div key={i} className={`cp__status${s.done ? " cp__status--done" : ""}`}>
                            <Icon name={s.done ? "success" : "refresh"} size={12} className={!s.done ? "cp__spin" : undefined} />
                            {s.label}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                );
              }
              case "sources_chip":
                return (
                  <div key={it.id} className="cp__sources-row">
                    <SourcesChip sources={it.sources} />
                  </div>
                );
              case "question":
                return <QuestionCard key={it.id} q={it.q} answered={it.answered} disabled={busy} onAnswer={(a) => void answer(it.id, it.q, a)} />;
              case "card":
                return <StrategyCard key={it.id} card={it.card} onDeploy={() => deploy(it.card)} />;
              case "history":
                return <HistoryCard key={it.id} card={it.card} />;
              case "agent":
                return (
                  <AgentSuggestCard
                    key={it.id}
                    card={it.card}
                    disabled={busy}
                    onSetUp={(market) => void send(`Set up ${it.card.name} on ${market}`, { strategyId: it.card.strategyId, market })}
                  />
                );
              case "next":
                return <NextSteps key={it.id} card={inline ? inlineCard(it.card) : it.card} disabled={busy} onAction={act} />;
              case "signal":
                return <SignalCard key={it.id} card={it.card} disabled={busy} onAction={act} />;
              case "disclaimer":
                return (
                  <p key={it.id} className="cp__disclaimer">
                    {it.text}
                  </p>
                );
              case "block": {
                const bref = makeBlockRef(it.namespace, it.blockType, it.version);
                if (!isKnownBlock(it.blockType, it.version)) {
                  return <BlockFallback key={it.id} blockRef={bref} />;
                }
                // Inline per-type rendering; avoids passing callbacks to an external fn (oxlint false positive).
                const bkey = `${it.blockType}@${it.version}`;
                return (
                  <BlockBoundary key={it.id} blockRef={bref}>
                    {bkey === "history@1" && <HistoryCard card={it.data as HistoryCardEvent} />}
                    {bkey === "signal@1" && <SignalCard card={it.data as SignalCardEvent} disabled={busy} onAction={act} />}
                    {bkey === "agent@1" && (
                      <AgentSuggestCard
                        card={it.data as AgentCardEvent}
                        disabled={busy}
                        onSetUp={(market) => {
                          const c = it.data as AgentCardEvent;
                          void send(`Set up ${c.name} on ${market}`, { strategyId: c.strategyId, market });
                        }}
                      />
                    )}
                    {bkey === "strategy@1" && <StrategyCard card={it.data as StrategyCardEvent} onDeploy={() => deploy(it.data as StrategyCardEvent)} />}
                    {bkey === "next_steps@1" && <NextSteps card={inline ? inlineCard(it.data as NextStepsEvent) : (it.data as NextStepsEvent)} disabled={busy} onAction={act} />}
                    {bkey === "verdict@1" && <VerdictCard data={it.data as VerdictBlockData} />}
                    {bkey === "scan@1" && <ScanCard data={it.data as ScanBlockData} />}
                    {bkey === "brief@1" && <MarketBriefCard data={it.data as BriefBlockData} disabled={busy} onAction={act} />}
                    {bkey === "deploy@1" && <DeployCard data={it.data as DeployBlockData} />}
                    {bkey === "setup@1" && <SetupPickCard data={it.data as SetupBlockData} />}
                    {bkey === "order@1" && (
                      <OrderCard
                        data={it.data as OrderBlockData}
                        pending={placing === (it.data as OrderBlockData).orderId}
                        fullAccess={access === "full-access"}
                        disabled={busy}
                        onPlace={() => void placeOrder((it.data as OrderBlockData).orderId)}
                        onClose={(positionId) => void closePaperPosition((it.data as OrderBlockData).orderId, positionId)}
                        review={onReviewOrder ? reviewFor(it.data as OrderBlockData) : undefined}
                      />
                    )}
                  </BlockBoundary>
                );
              }
              case "panel":
                return (
                  <MultiQuestionPanel
                    key={it.id}
                    panelId={it.panelId}
                    questions={it.questions}
                    answered={it.answered}
                    disabled={busy}
                    onAnswerAll={(answers) => panelAnswer(it.id, answers)}
                  />
                );
              case "error":
              case "secret_warning":
                return (
                  <div key={it.id} className="cp__error" role="alert">
                    <Icon name="warning" size={14} />
                    {it.text}
                  </div>
                );
            }
          })
        )}
        {busy && (
          <div className="cp__working" role="status">
            <SigmaPet state="running" size={26} />
            <span className="cp__working__dots" aria-hidden="true">
              <span />
              <span />
              <span />
            </span>
            Sigma is working
          </div>
        )}
      </div>

      {confirmFull && (
        <div className="sw-access-modal" onClick={() => setConfirmFull(false)}>
          <div
            className="sw-access-confirm"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="sw-access-title"
            onClick={(e) => e.stopPropagation()}
          >
            <h2 id="sw-access-title" className="sw-access-confirm__title">
              Turn on full access
            </h2>
            <p>Sigma places the orders you type, with no confirmation step.</p>
            <p className="sw-access-confirm__note">
              {liveStatus.enabled && liveStatus.delegated
                ? `Real funds on Phoenix, any active market. Up to ${LIVE_CAPS.maxMarginUsdc} USDC margin per order at up to the market's maximum leverage, stop loss always on.`
                : liveStatus.enabled
                  ? "Approve Sigma once in Solflare to trade live. Until then, orders run on paper."
                  : "Orders run on the paper account."}
            </p>
            <label className="sw-access-confirm__skip">
              <input type="checkbox" checked={skipConfirmTick} onChange={(e) => setSkipConfirmTick(e.target.checked)} />
              Don&apos;t show this again
            </label>
            <div className="sw-access-confirm__actions">
              <button type="button" className="fl-btn fl-btn--primary fl-btn--sm" onClick={confirmFullAccess} autoFocus>
                Turn on
              </button>
              <button type="button" className="fl-btn fl-btn--secondary fl-btn--sm" onClick={() => setConfirmFull(false)}>
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}
      {(empty || minimalHome) && !mode && suggestions.length > 0 && items.length === 0 && (
        <div className="sw-chips" aria-label="Try asking">
          {suggestions.map((s) => (
            <button
              key={s}
              type="button"
              className="sw-chip"
              onClick={() => sendFromUser(s)}
              disabled={busy}
            >
              {s}
            </button>
          ))}
        </div>
      )}
      <form className="sw-composer" onSubmit={onSubmit}>
        <textarea
          ref={inputRef}
          className="sw-composer__input"
          rows={2}
          value={input}
          maxLength={2000}
          placeholder={busy ? "Sigma is working. Stop it to send a new message." : !input && followUps[0] && !empty ? (inline || surface === "panel" ? followUps[0] : `${followUps[0]}  (Tab)`) : placeholder ?? "Ask about an agent, funding or your account"}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={onKey}
          aria-label="Message"
        />
        <div className="sw-composer__bar">
          {(
          <div className="sw-accessmenu" ref={accessMenuRef}>
            <button
              type="button"
              className={`sw-accessmenu__btn${access === "full-access" ? " sw-accessmenu__btn--full" : ""}`}
              aria-haspopup="menu"
              aria-expanded={accessMenu}
              aria-label={`Access mode: ${access === "full-access" ? "Full access" : "Manual"}`}
              onClick={() => setAccessMenu((v) => !v)}
            >
              {access === "full-access" ? "Full access" : "Manual"}
            </button>
            {accessMenu && (
              <div className="sw-accessmenu__list" role="menu" aria-label="Access mode">
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={access === "manual"}
                  className="sw-accessmenu__item"
                  onClick={() => {
                    setAccessMenu(false);
                    if (access !== "manual") changeAccess("manual");
                  }}
                >
                  <Icon name="key" size={13} />
                  <span>
                    <strong>Manual</strong>
                    <small>Sigma asks you before every step. Only your wallet signs.</small>
                  </span>
                </button>
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={access === "full-access"}
                  className="sw-accessmenu__item sw-accessmenu__item--full"
                  onClick={() => {
                    setAccessMenu(false);
                    if (access !== "full-access") requestFullAccess();
                  }}
                >
                  <Icon name="activate" size={13} />
                  <span>
                    <strong>Full access</strong>
                    <small>Places the orders you type on the paper account and takes setup steps without asking.</small>
                  </span>
                </button>
              </div>
            )}
          </div>
          )}
          {tabHint && !inline && surface !== "panel" && (
            <span className="sw-tabhint" aria-hidden="true">
              <kbd>Tab</kbd> <span className="sw-tabhint__text">{tabHint}</span>
            </span>
          )}
          <span className="sw-composer__spacer" />
          {busy ? (
            <button type="button" className="sw-send sw-send--stop" onClick={stop} aria-label="Stop generating">
              <span className="sw-send__square" aria-hidden="true" />
            </button>
          ) : (
            <button type="submit" className="sw-send" disabled={!input.trim()} aria-label="Send">
              <Icon name="arrow-right" size={16} />
            </button>
          )}
        </div>
      </form>
      {inline || empty ? null : (
        <p className="cp__fine">
          {liveOn
            ? "Live full access: orders you type are placed on Phoenix with real funds, within the caps. Sigma cannot deposit or withdraw."
            : "Sigma explains and prepares. You sign every transaction in your wallet."}
        </p>
      )}
    </section>
  );
}
