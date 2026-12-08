// Background looks for the Sigma workspace (/copilot). The choice is a cosmetic preference, kept in
// this browser only (localStorage). Anything unknown or malformed falls back to the default.

export const BACKGROUND_KEY = "4lpha-sol:copilot-bg:v1";
const CHANGE_EVENT = "4lpha-sol:copilot-bg-change";

export const BACKGROUNDS = [
  { id: "void", name: "Void Signal", note: "Calm dark with a faint lime halo. The default." },
  { id: "feed", name: "Terminal Feed", note: "Drifting status lines in Sigma's own words." },
  { id: "pixel", name: "Pixel Grid", note: "A 16 px dot grid that matches the pixel mascot." },
  { id: "aurora", name: "Aurora Mint", note: "Slow lime and teal light on deep green." },
  { id: "circuit", name: "Circuit Trace", note: "Teal traces from Sigma's collar, with lime pulses." },
  { id: "horizon", name: "Horizon Run", note: "Sigma on a teal grid horizon." },
] as const;

export type BackgroundId = (typeof BACKGROUNDS)[number]["id"];
export const DEFAULT_BACKGROUND: BackgroundId = "void";

const IDS: readonly string[] = BACKGROUNDS.map((b) => b.id);

/** Accept a stored value only when it names a known background. */
export function parseBackground(raw: string | null | undefined): BackgroundId {
  return raw && IDS.includes(raw) ? (raw as BackgroundId) : DEFAULT_BACKGROUND;
}

export function loadBackground(): BackgroundId {
  if (typeof window === "undefined") return DEFAULT_BACKGROUND;
  try {
    return parseBackground(window.localStorage.getItem(BACKGROUND_KEY));
  } catch {
    return DEFAULT_BACKGROUND; // storage blocked (private mode, policy): keep the default
  }
}

export function saveBackground(id: BackgroundId): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(BACKGROUND_KEY, id);
  } catch {
    // not persisted; the live change below still applies for this page view
  }
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

/** For useSyncExternalStore: fires on a change here and on a change from another tab. */
export function subscribeBackground(onChange: () => void): () => void {
  const onStorage = (e: StorageEvent) => {
    if (e.key === null || e.key === BACKGROUND_KEY) onChange();
  };
  window.addEventListener(CHANGE_EVENT, onChange);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(CHANGE_EVENT, onChange);
    window.removeEventListener("storage", onStorage);
  };
}
