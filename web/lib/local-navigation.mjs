export const localOrigin = "https://localhost:3443";

/** Trade in the installed local runtime opens the Manual tab for the requested market. */
export function manualPagePath(pathname) {
  const match = /^\/trade(?:\/([a-z0-9]{1,16}))?\/?$/i.exec(pathname);
  return match ? "/trade/" + (match[1] || "sol").toLowerCase() + "/manual" : null;
}

/** The retired HTTP origin serves bookmarks only.
 * @returns {{status: number, headers: Record<string,string>}}
 */
export function previewResponse(method, host, requestTarget) {
  const headers = { "cache-control": "no-store", "referrer-policy": "no-referrer" };
  if (!["localhost:3017", "127.0.0.1:3017", "[::1]:3017"].includes(host))
    return { status: 400, headers };
  if (method !== "GET" && method !== "HEAD")
    return { status: 405, headers: { ...headers, allow: "GET, HEAD" } };
  if (!requestTarget?.startsWith("/") || requestTarget.startsWith("//") || requestTarget.includes("\\"))
    return { status: 400, headers };
  const url = new URL(requestTarget, localOrigin);
  if (/^\/(?:api|_next)(?:\/|$)/i.test(url.pathname)) return { status: 404, headers };

  const target = new URL(localOrigin);
  target.pathname = manualPagePath(url.pathname) ?? url.pathname;
  if (!target.pathname.startsWith("/trade/")) {
    for (const key of ["page", "family", "market", "strategy", "preset", "leverage"]) {
      const value = url.searchParams.get(key);
      if (value && /^[a-z0-9_.-]{1,80}$/i.test(value)) target.searchParams.set(key, value);
    }
  }
  return { status: 307, headers: { ...headers, location: target.href } };
}
