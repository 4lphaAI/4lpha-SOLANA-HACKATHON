// Server-Sent Events: streams the Phoenix topics a page asks for, from the shared hub.
// GET /api/market/stream?topics=stats,book:SOL,candle:SOL:1h
import { parseTopic, phoenixHub, type Topic, type TopicValue } from "../../../../lib/market/hub";
import { fail } from "../../../../lib/market/respond";
import { phoenixCryptoSymbols } from "../../../../lib/market/phoenix";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_TOPICS = 12;
const MIN_GAP_MS = 250; // at most four updates a second per topic

export async function GET(request: Request) {
  const raw = (new URL(request.url).searchParams.get("topics") ?? "").split(",").filter(Boolean);
  let known: ReadonlySet<string> = new Set();
  try {
    known = await phoenixCryptoSymbols();
  } catch {
    // Without Phoenix metadata only the four agent markets are allowed.
  }
  const topics = [...new Set(raw)].map((t) => parseTopic(t, known));
  if (!topics.length || topics.length > MAX_TOPICS || topics.some((t) => t === null)) {
    return fail(400, "validation_failed", "Ask for 1 to 12 known topics.");
  }
  const wanted = topics as Topic[];
  const enc = new TextEncoder();
  let cleanup = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const sentAt = new Map<Topic, number>();
      const pending = new Map<Topic, TopicValue>();
      const timers = new Map<Topic, ReturnType<typeof setTimeout>>();
      let closed = false;
      const write = (chunk: string) => {
        if (closed) return;
        try {
          controller.enqueue(enc.encode(chunk));
        } catch {
          cleanup();
        }
      };
      const flush = (topic: Topic) => {
        timers.delete(topic);
        const v = pending.get(topic);
        if (!v) return;
        pending.delete(topic);
        sentAt.set(topic, Date.now());
        write("event: " + topic + "\ndata: " + JSON.stringify({ ...v, mode: phoenixHub().mode }) + "\n\n");
      };
      const unsubscribe = phoenixHub().subscribe(wanted, (topic, value) => {
        if (!wanted.includes(topic)) return;
        pending.set(topic, value);
        if (timers.has(topic)) return;
        const wait = Math.max(0, (sentAt.get(topic) ?? 0) + MIN_GAP_MS - Date.now());
        timers.set(topic, setTimeout(() => flush(topic), wait));
      });
      const ping = setInterval(() => write(": ping\n\n"), 15000);
      write("retry: 3000\n\n");
      cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(ping);
        for (const t of timers.values()) clearTimeout(t);
        unsubscribe();
        try {
          controller.close();
        } catch {
          // already closed
        }
      };
      request.signal.addEventListener("abort", () => cleanup());
    },
    cancel() {
      cleanup();
    },
  });
  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  });
}
