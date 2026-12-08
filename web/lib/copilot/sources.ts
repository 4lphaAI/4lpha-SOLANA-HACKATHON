// Source references extracted from tool results and shown as "N sources" chips.
// SourceRef type mirrors SIGMA-WORKPLAN.md section 3; Luna will re-export from types.ts (see HANDOFF request).

export type SourceRef = {
  provider: "phoenix" | "hyperliquid" | "4lpha-backtest" | "phoenix-docs";
  label: string;
  url?: string;
  asOf?: string;
};

const PROVIDER_KEYS = new Set(["provider", "source", "dataSource"]);
const URL_KEYS = new Set(["url", "href", "link", "source_url", "website_url", "canonical_url"]);
const LABEL_KEYS = new Set(["label", "name", "title", "description"]);
const AS_OF_KEYS = new Set(["asOf", "as_of", "timestamp", "updatedAt", "updated_at"]);

const KNOWN_PROVIDERS = new Set<string>(["phoenix", "hyperliquid", "4lpha-backtest", "phoenix-docs"]);

function isKnownProvider(v: unknown): v is SourceRef["provider"] {
  return typeof v === "string" && KNOWN_PROVIDERS.has(v);
}

/** Walk a tool result object (at most 250 nodes, depth 6) to collect SourceRef[]. */
export function walkToolResult(result: unknown): SourceRef[] {
  const out: SourceRef[] = [];
  let nodes = 0;

  function walk(node: unknown, depth: number): void {
    if (depth > 6 || nodes >= 250) return;
    if (node === null || typeof node !== "object") return;
    nodes++;

    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }

    const obj = node as Record<string, unknown>;

    // Collect fields from this object level.
    let provider: SourceRef["provider"] | undefined;
    let url: string | undefined;
    let label: string | undefined;
    let asOf: string | undefined;

    for (const [k, v] of Object.entries(obj)) {
      if (PROVIDER_KEYS.has(k) && isKnownProvider(v)) provider = v;
      else if (URL_KEYS.has(k) && typeof v === "string" && v.length > 0) url = v;
      else if (LABEL_KEYS.has(k) && typeof v === "string" && v.length > 0 && !label) label = v;
      else if (AS_OF_KEYS.has(k) && typeof v === "string" && v.length > 0) asOf = v;
    }

    if (provider) {
      out.push({ provider, label: label ?? provider, ...(url ? { url } : {}), ...(asOf ? { asOf } : {}) });
    }

    // Recurse into nested values.
    for (const v of Object.values(obj)) {
      if (v !== null && typeof v === "object") walk(v, depth + 1);
    }
  }

  walk(result, 0);
  return out;
}

/** Merge source arrays across a turn, deduplicating by provider + url (or provider + label when no url). */
export function mergeSources(turnSources: SourceRef[][]): SourceRef[] {
  const seen = new Set<string>();
  const out: SourceRef[] = [];
  for (const batch of turnSources) {
    for (const src of batch) {
      const key = `${src.provider}::${src.url ?? src.label}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push(src);
      }
    }
  }
  return out;
}

/**
 * Build a human-readable step-group label from an array of running tool labels.
 * Mirrors Minara's "group by action, at most 2 clauses, 3 domains" display logic.
 * When WP-L1 adds activity metadata, callers can pass structured action/domain strings instead.
 */
export function buildGroupLabel(labels: string[]): string {
  const unique = [...new Set(labels.filter(Boolean))];
  if (unique.length === 0) return "Working";
  if (unique.length <= 2) return unique.join(", ");
  return `${unique[0]}, ${unique[1]} +${unique.length - 2} more`;
}
