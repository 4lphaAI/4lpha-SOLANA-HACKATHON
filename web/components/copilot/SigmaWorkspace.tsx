"use client";

import { useCallback, useState, useSyncExternalStore } from "react";
import { Icon } from "@/components/ds/Icon";
import { loadSessions, removeSession, saveSessions, titleFrom, upsertSession, type StoredSession } from "@/lib/copilot/sessions";
import { scrubStored } from "@/lib/copilot/scrub-core";
import { Copilot, restoreItems, type Item } from "./Copilot";

// The app's wallpaper (components/wallpaper, chosen from the header) is the chat's background; the sidebar keeps
// only the sessions (operator, 2026-12-07).

const newId = () => crypto.randomUUID();
const noSubscribe = () => () => {};

/**
 * Chats saved before the browser scrubbed input may hold a pasted secret: scrub items and
 * titles on load and write the cleaned list back at once, so the raw text leaves storage.
 */
function loadScrubbedSessions(): StoredSession<Item>[] {
  const list = loadSessions<Item>();
  let changed = false;
  const clean = list.map((s) => {
    const items = restoreItems(s.items);
    const firstUser = items.find((x) => x.kind === "user");
    const rawFirst = s.items.find((x) => x.kind === "user");
    const firstChanged = !!firstUser && firstUser.kind === "user" && !!rawFirst && rawFirst.kind === "user" && firstUser.text !== rawFirst.text;
    const title = firstChanged && firstUser.kind === "user" ? titleFrom(firstUser.text) : scrubStored(s.title);
    if (title !== s.title || JSON.stringify(items) !== JSON.stringify(s.items)) changed = true;
    return { ...s, title, items };
  });
  if (changed) saveSessions(clean);
  return clean;
}

/** Minara-style workspace in 4lpha colours: sidebar with navigation and sessions, chat in the main pane. */
export function SigmaWorkspace({ initialQuestion = "" }: { initialQuestion?: string }) {
  // False on the server and during hydration, true after: stored chats render only in the browser,
  // so the server render and the hydrating render match.
  const ready = useSyncExternalStore(noSubscribe, () => true, () => false);
  const [sessions, setSessions] = useState<StoredSession<Item>[]>(() => (typeof window === "undefined" ? [] : loadScrubbedSessions()));
  const [activeId, setActiveId] = useState<string>(newId);
  const [navOpen, setNavOpen] = useState(false);

  const active = sessions.find((s) => s.id === activeId);

  const onItems = useCallback(
    (items: Item[]) => {
      if (items.length === 0) return;
      setSessions((list) => {
        const prev = list.find((s) => s.id === activeId);
        const firstUser = items.find((x) => x.kind === "user");
        const title = prev?.title ?? (firstUser && firstUser.kind === "user" ? titleFrom(firstUser.text) : "New chat");
        const next = upsertSession(list, { id: activeId, title, updatedAt: Date.now(), items });
        saveSessions(next);
        return next;
      });
    },
    [activeId],
  );

  const openSession = (id: string) => {
    setActiveId(id);
    setNavOpen(false);
  };
  const newChat = () => {
    setActiveId(newId());
    setNavOpen(false);
  };
  const deleteSession = (id: string) => {
    setSessions((list) => {
      const next = removeSession(list, id);
      saveSessions(next);
      return next;
    });
    if (id === activeId) setActiveId(newId());
  };

  return (
    <div className={`sw${navOpen ? " sw--nav" : ""}`}>
      <aside className="sw-side" aria-label="Sigma navigation">
        <div className="sw-side__top">
          <button type="button" className="sw-iconbtn sw-side__close" aria-label="Close menu" onClick={() => setNavOpen(false)}>
            <Icon name="close" size={15} />
          </button>
        </div>

        <div className="sw-sessions">
          <div className="sw-sessions__head">
            <span>Sessions</span>
            <button type="button" className="sw-iconbtn" aria-label="New chat" onClick={newChat}>
              <Icon name="plus" size={15} />
            </button>
          </div>
          {!ready || sessions.length === 0 ? (
            <p className="sw-sessions__empty">Your chats appear here. They stay in this browser only.</p>
          ) : (
            <ul className="sw-sessions__list">
              {sessions.map((s) => (
                <li key={s.id} className={`sw-session${s.id === activeId ? " sw-session--on" : ""}`}>
                  <button type="button" className="sw-session__open" onClick={() => openSession(s.id)} title={s.title}>
                    {s.title}
                  </button>
                  <button type="button" className="sw-iconbtn sw-session__del" aria-label={`Delete ${s.title}`} onClick={() => deleteSession(s.id)}>
                    <Icon name="close" size={13} />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </aside>

      <button type="button" className="sw-scrim" aria-label="Close menu" onClick={() => setNavOpen(false)} />

      <main className="sw-main">
        <header className="sw-bar">
          <button type="button" className="sw-iconbtn sw-bar__menu" aria-label="Open menu" onClick={() => setNavOpen(true)}>
            <Icon name="activity" size={16} />
          </button>
          <span className="sw-bar__title">
            <Icon name="spark" size={14} />
            {(ready && active?.title) || "New chat"}
          </span>
          <span className="sw-bar__spacer" />
          <button type="button" className="sw-bar__new" onClick={newChat}>
            <Icon name="plus" size={14} />
            New chat
          </button>
        </header>
        {ready && (
          <Copilot
            key={activeId}
            sessionId={activeId}
            surface="full"
            initialItems={active?.items ?? []}
            initialQuestion={active ? "" : initialQuestion}
            onItems={onItems}
          />
        )}
      </main>
    </div>
  );
}
