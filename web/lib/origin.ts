/**
 * This app's own origin, as the browser sees it, for the same-origin checks on write routes and the Origin the
 * plane receives. Behind a host's proxy (Railway), `next start` builds `req.url` from its own listen address
 * (http://localhost:PORT), so the public deploy sets PUBLIC_ORIGIN, for example https://sol.4lpha.tech. The local
 * HTTPS server leaves it unset: there `req.url` already carries the browser's origin. A malformed PUBLIC_ORIGIN
 * matches no browser Origin, so every checked write is refused (fail closed).
 */
export function appOrigin(req: Request): string {
  const configured = process.env.PUBLIC_ORIGIN?.trim();
  if (!configured) return new URL(req.url).origin;
  try {
    const u = new URL(configured);
    // "sol.4lpha.tech:443" parses with the host as the scheme and origin "null", which a sandboxed frame also sends.
    return u.protocol === "https:" || u.protocol === "http:" ? u.origin : "invalid-public-origin";
  } catch {
    return "invalid-public-origin";
  }
}
