// Small helpers for the read-only market routes: { data, error } envelopes, sanitized errors.
import { NextResponse } from "next/server";

export function ok<T>(data: T, maxAgeSeconds: number) {
  return NextResponse.json({ data }, { headers: { "cache-control": "public, max-age=" + maxAgeSeconds } });
}

export function fail(status: number, code: string, message: string) {
  return NextResponse.json({ error: { code, message } }, { status });
}

export function upstream(err: unknown) {
  // Log the detail on the server; send the browser a plain message only.
  console.error("[market]", err instanceof Error ? err.message : String(err));
  return fail(502, "upstream_unavailable", "Market data is unavailable right now.");
}
