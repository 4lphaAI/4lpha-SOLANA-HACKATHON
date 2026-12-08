// Server-side filter for model-generated text: strip markdown links whose URLs are not
// in this turn's sources, and block javascript: links unconditionally.
import type { SourceRef } from "./sources";

// Matches [label](url), allowing one level of balanced parentheses inside the URL
// (needed for cases like `javascript:alert(1)` or Wikipedia-style URLs).
const MD_LINK = /\[([^\]]*)\]\(([^()]*(?:\([^()]*\)[^()]*)*)\)/g;

function isAllowed(url: string, sources: SourceRef[]): boolean {
  const trimmed = url.trim();
  if (trimmed.toLowerCase().startsWith("javascript:")) return false;
  return sources.some((s) => s.url === trimmed);
}

/**
 * Filter markdown links in model-generated text.
 * - `javascript:` links → plain label text.
 * - Any link whose URL is not present in `sources` → plain label text.
 * - Allowed links are left unchanged.
 * Plain text with no links is returned unchanged.
 */
export function filterLinks(text: string, sources: SourceRef[]): string {
  return text.replace(MD_LINK, (_match, label: string, url: string) => {
    if (isAllowed(url, sources)) return `[${label}](${url})`;
    return label;
  });
}
