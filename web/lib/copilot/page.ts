// What the user is looking at when they ask (the trade screen, or a strategy setup in the marketplace).
// Sent by the browser with each message; code checks every field against fixed lists before the model sees it.
import { markets, names, type Strategy } from "../backtests";

export type PageContext = {
  screen: "trade" | "strategy";
  market: string;
  strategy?: Strategy;
  preset?: string;
  leverage?: number;
  side?: "long" | "short";
};

/** Returns a clean context, or undefined when anything is off (unknown screen, market or strategy). */
export function readPageContext(raw: unknown): PageContext | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  if (r.screen !== "trade" && r.screen !== "strategy") return undefined;
  if (typeof r.market !== "string") return undefined;
  // The trade screen opens any active Phoenix market (a symbol shape is enough for one line of context);
  // a strategy page only the markets its backtests cover.
  if (r.screen === "trade" ? !/^[A-Za-z0-9]{1,16}$/.test(r.market) : !(markets as readonly string[]).includes(r.market)) return undefined;
  const out: PageContext = { screen: r.screen, market: r.market };
  if (typeof r.strategy === "string" && Object.hasOwn(names, r.strategy)) out.strategy = r.strategy as Strategy;
  if (typeof r.preset === "string" && /^[a-z0-9-]{1,32}$/.test(r.preset)) out.preset = r.preset;
  if (typeof r.leverage === "number" && Number.isInteger(r.leverage) && r.leverage >= 1 && r.leverage <= 50) out.leverage = r.leverage;
  if (r.side === "long" || r.side === "short") out.side = r.side;
  if (out.screen === "strategy" && !out.strategy) return undefined;
  return out;
}

/** One line for the system context. Plain words, no instructions taken from the browser. */
export function describePage(p: PageContext): string {
  if (p.screen === "trade") return `The user is on the ${p.market}-PERP trade screen. Questions without a market are about ${p.market}.`;
  const name = p.strategy ? names[p.strategy] : "a strategy";
  const setup = [p.side ? `${p.side} side` : "", p.preset ? `preset ${p.preset}` : "", p.leverage ? `${p.leverage}x` : ""].filter(Boolean).join(", ");
  const act = p.strategy === "futures-dca" || p.strategy === "grid"
    ? " Next step: point to this page's Use-this-setup button / Manual form (the user reviews and signs there); building, sizing or starting it is not yours."
    : "";
  return `The user is on the ${p.market} ${name} page${setup ? `, looking at the setup ${setup}` : ""}. For its figures call setup_report (it reads the same backtest the page shows).${act}`;
}

/** Where the chat is shown: the full-screen chat at /chat, or a narrow panel (floating Sigma, Ask AI, Trade tab). */
export type Surface = "full" | "panel";

/** The surface the browser reported; anything else is the full chat. */
export function readSurface(raw: unknown): Surface {
  return raw === "panel" ? "panel" : "full";
}

/** A code-written instruction for the answer's size and shape on this surface (sent after the conversation). */
export function surfaceInstruction(surface: Surface): string {
  return surface === "panel"
    ? "Surface (code-provided): a narrow panel. This overrides the length rules above: about 80 words at most, a bold read plus at most 3 short lines, no tables. Prefer one card over prose, next steps as buttons. Only when the answer truly does not fit, end with one line that the full chat at /chat has room for the deep dive."
    : "Surface (code-provided): the full-screen chat. Analysis answers use the full analysis shape, 120 to 250 words and never more, in any language (Vietnamese counts the same); tables are welcome when they compare. When the user seems undecided, offer up to 2 strategy cards or next-step buttons without being asked.";
}
