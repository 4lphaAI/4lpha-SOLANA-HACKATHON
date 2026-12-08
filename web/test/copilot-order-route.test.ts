// /api/copilot/order: only this app's own pages may place or close a chat order (the plane signs live drafts),
// and only the owner's 4lpha session cookie is sent on to the plane.
import { describe, expect, it, vi } from "vitest";
import { POST } from "../app/api/copilot/order/route";
import { sessionCookie } from "../lib/copilot/order/live";
import { appOrigin } from "../lib/origin";

const URL_ = "https://localhost:3443/api/copilot/order";
const req = (headers: Record<string, string>, body = "{}") => new Request(URL_, { method: "POST", headers, body });

describe("copilot order route", () => {
  it("refuses a request without this app's Origin, a cross-site fetch, or a non-JSON body", async () => {
    const cases: Array<Record<string, string>> = [
      { "content-type": "application/json" },
      { origin: "https://evil.example", "content-type": "application/json" },
      { origin: "https://app.localhost:3443", "content-type": "application/json" },
      { origin: "https://localhost:3443", "content-type": "text/plain" },
      { origin: "https://localhost:3443", "content-type": "application/json", "sec-fetch-site": "cross-site" },
    ];
    for (const headers of cases) {
      const res = await POST(req(headers, JSON.stringify({ sessionId: "s", action: "execute", orderId: "ord_12345678" })));
      expect(res.status).toBe(403);
    }
  });

  it("lets a same-origin JSON request through to the normal checks", async () => {
    const res = await POST(req({ origin: "https://localhost:3443", "content-type": "application/json; charset=utf-8", "sec-fetch-site": "same-origin" }, JSON.stringify({ action: "execute" })));
    expect(res.status).toBe(400);
  });
});

describe("sessionCookie", () => {
  it("keeps only the 4lpha session cookie", () => {
    expect(sessionCookie("a=1; __Host-4lpha-session=abc; __Host-4lpha-challenge=x")).toBe("__Host-4lpha-session=abc");
    expect(sessionCookie("a=1; b=2")).toBeNull();
    expect(sessionCookie(null)).toBeNull();
  });
});

describe("behind a host's proxy (PUBLIC_ORIGIN)", () => {
  // `next start` sees its own listen address in req.url, not the public host.
  const internal = (headers: Record<string, string>) =>
    new Request("http://localhost:8080/api/copilot/order", { method: "POST", headers, body: JSON.stringify({ action: "execute" }) });

  it("accepts the configured public origin and refuses the internal one", async () => {
    vi.stubEnv("PUBLIC_ORIGIN", "https://sol.4lpha.tech");
    try {
      expect((await POST(internal({ origin: "https://sol.4lpha.tech", "content-type": "application/json" }))).status).toBe(400);
      expect((await POST(internal({ origin: "http://localhost:8080", "content-type": "application/json" }))).status).toBe(403);
      expect((await POST(internal({ origin: "https://evil.example", "content-type": "application/json" }))).status).toBe(403);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("appOrigin: unset uses req.url, a path is dropped, a malformed value matches nothing", () => {
    const r = new Request("http://localhost:8080/x");
    expect(appOrigin(r)).toBe("http://localhost:8080");
    vi.stubEnv("PUBLIC_ORIGIN", "https://sol.4lpha.tech/");
    expect(appOrigin(r)).toBe("https://sol.4lpha.tech");
    vi.stubEnv("PUBLIC_ORIGIN", "not a url");
    expect(appOrigin(r)).toBe("invalid-public-origin");
    for (const noScheme of ["sol.4lpha.tech:443", "localhost:3021"]) {
      vi.stubEnv("PUBLIC_ORIGIN", noScheme);
      expect(appOrigin(r)).toBe("invalid-public-origin");
    }
    vi.unstubAllEnvs();
  });
});
