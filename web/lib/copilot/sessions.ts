// Browser-side session list for the Sigma workspace (localStorage). Pure helpers, tested offline.
// Stores only what the user already saw on screen. The browser scrubs typed text (scrub-client.ts)
// before it becomes a chat item or a title, and SigmaWorkspace scrubs older saved chats on load,
// so a pasted seed phrase or key is not written here. The server scrubs again before the model.

export const SESSIONS_KEY = "4lpha-sol:sigma-sessions:v1";
export const MAX_SESSIONS = 30;
export const MAX_ITEMS = 200;
const TITLE_MAX = 48;

export type StoredSession<T = unknown> = { id: string; title: string; updatedAt: number; items: T[] };

/** A title from the first user message: one line, trimmed, cut at a word boundary. */
export function titleFrom(text: string): string {
  const one = text.replace(/\s+/g, " ").trim();
  if (one.length <= TITLE_MAX) return one || "New chat";
  const cut = one.slice(0, TITLE_MAX);
  const sp = cut.lastIndexOf(" ");
  return `${(sp > 20 ? cut.slice(0, sp) : cut).trim()}...`;
}

/** Insert or update one session, newest first, capped in count and length. */
export function upsertSession<T>(list: StoredSession<T>[], s: StoredSession<T>): StoredSession<T>[] {
  const items = s.items.slice(-MAX_ITEMS);
  const rest = list.filter((x) => x.id !== s.id);
  return [{ ...s, items }, ...rest].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_SESSIONS);
}

export function removeSession<T>(list: StoredSession<T>[], id: string): StoredSession<T>[] {
  return list.filter((x) => x.id !== id);
}

/** Parse stored JSON defensively: anything malformed is dropped, never thrown. */
export function parseSessions<T>(raw: string | null): StoredSession<T>[] {
  if (!raw) return [];
  try {
    const v: unknown = JSON.parse(raw);
    if (!Array.isArray(v)) return [];
    return v
      .filter(
        (x): x is StoredSession<T> =>
          !!x &&
          typeof x === "object" &&
          typeof (x as StoredSession).id === "string" &&
          /^[A-Za-z0-9_-]{8,64}$/.test((x as StoredSession).id) &&
          typeof (x as StoredSession).title === "string" &&
          typeof (x as StoredSession).updatedAt === "number" &&
          Array.isArray((x as StoredSession).items),
      )
      .slice(0, MAX_SESSIONS);
  } catch {
    return [];
  }
}

export function loadSessions<T>(): StoredSession<T>[] {
  try {
    return parseSessions<T>(localStorage.getItem(SESSIONS_KEY));
  } catch {
    return [];
  }
}

export function saveSessions<T>(list: StoredSession<T>[]): void {
  try {
    localStorage.setItem(SESSIONS_KEY, JSON.stringify(list));
  } catch {
    // Storage full or blocked: the chat keeps working, only history is lost.
  }
}
