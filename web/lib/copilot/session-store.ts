import { mkdir, readdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ChatMessage } from "../llm";

export type SessionRecord = {
  id: string;
  ownerSession?: boolean;
  walletAddress?: string | null;
  messages: ChatMessage[];
  answers: { strategyId?: string; market?: string; preset?: string; amountMicro?: string };
  lastActive: number;
  turns?: number;
  windowStart?: number | null;
  /** Paper account and order drafts; validated on load (restoreOrderState). */
  orderState?: unknown;
};

export interface SessionStore {
  load(id: string): Promise<SessionRecord | null>;
  save(session: SessionRecord): Promise<void>;
}

/** Session files older than this are deleted. */
export const SESSION_FILE_TTL_MS = 24 * 60 * 60_000;
/** Most session files kept; the oldest go first. */
export const MAX_SESSION_FILES = 2000;
const PRUNE_EVERY_MS = 60 * 60_000;

export class FileSessionStore implements SessionStore {
  private lastPrune = 0;
  private writesSincePrune = 0;

  constructor(private readonly directory = path.join(process.cwd(), ".data", "sessions")) {}

  /**
   * Deletes files older than the TTL and the oldest beyond the cap. Runs at most once an hour,
   * or sooner when enough new files may have pushed the folder past the cap. Never throws.
   */
  async prune(now = Date.now(), force = false): Promise<void> {
    if (!force && now - this.lastPrune < PRUNE_EVERY_MS && this.writesSincePrune < MAX_SESSION_FILES / 4) return;
    this.lastPrune = now;
    this.writesSincePrune = 0;
    try {
      const names = (await readdir(this.directory)).filter((n) => /^[A-Za-z0-9_-]{8,64}\.json$/.test(n));
      const files = (
        await Promise.all(
          names.map(async (name) => {
            const file = path.join(this.directory, name);
            try {
              return { file, mtime: (await stat(file)).mtimeMs };
            } catch {
              return null;
            }
          }),
        )
      ).filter((f): f is { file: string; mtime: number } => f !== null);
      files.sort((a, b) => b.mtime - a.mtime);
      const doomed = files.filter((f, i) => now - f.mtime > SESSION_FILE_TTL_MS || i >= MAX_SESSION_FILES);
      await Promise.all(doomed.map((f) => unlink(f.file).catch(() => {})));
    } catch {
      // Missing or unreadable folder: nothing to prune.
    }
  }

  private file(id: string): string {
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(id)) throw new Error("Invalid session id.");
    return path.join(this.directory, `${id}.json`);
  }

  async load(id: string): Promise<SessionRecord | null> {
    try {
      const parsed: unknown = JSON.parse(await readFile(this.file(id), "utf8"));
      if (!isSessionRecord(parsed) || parsed.id !== id) return null;
      return {
        ...parsed,
        turns: parsed.turns ?? 0,
        windowStart: parsed.windowStart ?? null,
        ownerSession: parsed.ownerSession === true,
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" || error instanceof SyntaxError) return null;
      throw error;
    }
  }

  async save(session: SessionRecord): Promise<void> {
    const file = this.file(session.id);
    await mkdir(this.directory, { recursive: true });
    await writeFile(file, JSON.stringify(session), { encoding: "utf8", mode: 0o600 });
    this.writesSincePrune++;
    await this.prune();
  }
}

function isSessionRecord(value: unknown): value is SessionRecord {
  if (!value || typeof value !== "object") return false;
  const record = value as Partial<SessionRecord>;
  return typeof record.id === "string" && Array.isArray(record.messages) && !!record.answers && typeof record.answers === "object" && typeof record.lastActive === "number";
}

const stores = globalThis as typeof globalThis & { __copilotSessionStore?: SessionStore };

export function getSessionStore(): SessionStore {
  return (stores.__copilotSessionStore ??= new FileSessionStore());
}
