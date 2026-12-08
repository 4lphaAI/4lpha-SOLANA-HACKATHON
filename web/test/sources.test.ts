import { describe, expect, it } from "vitest";
import { filterLinks } from "@/lib/copilot/links";
import { buildGroupLabel, mergeSources, walkToolResult, type SourceRef } from "@/lib/copilot/sources";

// ---------------------------------------------------------------------------
// filterLinks
// ---------------------------------------------------------------------------

describe("filterLinks", () => {
  const src: SourceRef[] = [
    { provider: "phoenix", label: "Phoenix", url: "https://phoenix.trade/" },
    { provider: "hyperliquid", label: "HL", url: "https://hyperliquid.xyz/" },
  ];

  it("keeps a markdown link whose URL is present in sources", () => {
    expect(filterLinks("[Phoenix]( https://phoenix.trade/ )", src)).toBe("[Phoenix]( https://phoenix.trade/ )");
    // exact match only
    expect(filterLinks("[Phoenix](https://phoenix.trade/)", src)).toBe("[Phoenix](https://phoenix.trade/)");
  });

  it("strips a link whose URL is not in sources, leaving the label text", () => {
    const out = filterLinks("See [docs](https://unknown.example.com) for details.", src);
    expect(out).toBe("See docs for details.");
  });

  it("strips javascript: links unconditionally", () => {
    expect(filterLinks("[click](javascript:alert(1))", src)).toBe("click");
    expect(filterLinks("[x](javascript:void(0))", [])).toBe("x");
  });

  it("returns plain text unchanged when it has no markdown links", () => {
    const plain = "SOL funding was 11 % last month.";
    expect(filterLinks(plain, src)).toBe(plain);
  });

  it("handles multiple links in one string: keeps allowed, strips unknown", () => {
    const text = "See [Phoenix](https://phoenix.trade/) and [blog](https://blog.example.com).";
    expect(filterLinks(text, src)).toBe("See [Phoenix](https://phoenix.trade/) and blog.");
  });

  it("strips all links when sources list is empty; plain text survives", () => {
    const text = "Here [link](https://example.com) and plain text.";
    expect(filterLinks(text, [])).toBe("Here link and plain text.");
  });
});

// ---------------------------------------------------------------------------
// mergeSources
// ---------------------------------------------------------------------------

describe("mergeSources", () => {
  it("returns empty array for empty input", () => {
    expect(mergeSources([])).toEqual([]);
  });

  it("returns the single source unchanged", () => {
    const s: SourceRef = { provider: "phoenix", label: "Phoenix market", url: "https://phoenix.trade/" };
    expect(mergeSources([[s]])).toEqual([s]);
  });

  it("deduplicates same provider + url across two turns", () => {
    const s: SourceRef = { provider: "phoenix", label: "Phoenix", url: "https://phoenix.trade/" };
    expect(mergeSources([[s], [s]])).toHaveLength(1);
  });

  it("keeps sources with the same url but different providers", () => {
    const a: SourceRef = { provider: "phoenix", label: "Phoenix", url: "https://phoenix.trade/" };
    const b: SourceRef = { provider: "hyperliquid", label: "HL", url: "https://phoenix.trade/" };
    expect(mergeSources([[a], [b]])).toHaveLength(2);
  });

  it("preserves all distinct sources and keeps stable order", () => {
    const a: SourceRef = { provider: "phoenix", label: "A", url: "https://a.example/" };
    const b: SourceRef = { provider: "hyperliquid", label: "B", url: "https://b.example/" };
    const c: SourceRef = { provider: "4lpha-backtest", label: "C" };
    const result = mergeSources([[a], [b, c]]);
    expect(result).toHaveLength(3);
    expect(result[0]).toBe(a);
    expect(result[1]).toBe(b);
    expect(result[2]).toBe(c);
  });
});

// ---------------------------------------------------------------------------
// walkToolResult
// ---------------------------------------------------------------------------

describe("walkToolResult", () => {
  it("extracts a SourceRef from a flat object with provider and url keys", () => {
    const result = walkToolResult({ provider: "phoenix", url: "https://phoenix.trade/", label: "Phoenix data" });
    expect(result).toHaveLength(1);
    expect(result[0]!.provider).toBe("phoenix");
    expect(result[0]!.url).toBe("https://phoenix.trade/");
    expect(result[0]!.label).toBe("Phoenix data");
  });

  it("extracts a source from a nested object at depth 2", () => {
    const result = walkToolResult({ meta: { source: { provider: "hyperliquid", url: "https://hyperliquid.xyz/" } } });
    expect(result.some((s) => s.provider === "hyperliquid")).toBe(true);
  });

  it("extracts sources from an array of objects at the top level", () => {
    const arr = [
      { provider: "phoenix" as const, url: "https://phoenix.trade/" },
      { provider: "hyperliquid" as const, url: "https://hyperliquid.xyz/" },
    ];
    const result = walkToolResult(arr);
    expect(result).toHaveLength(2);
  });

  it("includes asOf when present", () => {
    const result = walkToolResult({ provider: "phoenix", url: "https://p.trade/", asOf: "2026-12-05T12:00:00Z" });
    expect(result[0]!.asOf).toBe("2026-12-05T12:00:00Z");
  });

  it("returns an empty array when no recognizable keys are present", () => {
    expect(walkToolResult({ foo: "bar", baz: 42 })).toEqual([]);
    expect(walkToolResult(null)).toEqual([]);
    expect(walkToolResult(42)).toEqual([]);
  });

  it("does not descend beyond depth 6", () => {
    // Build a chain: { a: { a: { a: { a: { a: { a: { a: { provider: "phoenix" } } } } } } } }
    // The provider is at depth 7, so it should not be found.
    let deep: Record<string, unknown> = { provider: "phoenix", url: "https://deep.example/" };
    for (let i = 0; i < 7; i++) deep = { a: deep };
    const result = walkToolResult(deep);
    // The root has no provider. The source is at depth 7, beyond the limit.
    expect(result).toHaveLength(0);
  });

  it("stops at the 250-node limit and does not throw", () => {
    // Build a wide flat array of 300 objects, most without recognized keys.
    const many = Array.from({ length: 300 }, (_, i) => ({ index: i }));
    // Should not throw and should return empty (none have provider key).
    expect(() => walkToolResult(many)).not.toThrow();
    expect(walkToolResult(many)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// buildGroupLabel
// ---------------------------------------------------------------------------

describe("buildGroupLabel", () => {
  it("returns a single label as-is", () => {
    expect(buildGroupLabel(["Checking SOL funding"])).toBe("Checking SOL funding");
  });

  it("joins two labels with a comma", () => {
    expect(buildGroupLabel(["Reading markets", "Reading strategies"])).toBe("Reading markets, Reading strategies");
  });

  it("truncates beyond 2 labels with a +N count", () => {
    const labels = ["Reading markets", "Checking funding", "Looking up backtest"];
    expect(buildGroupLabel(labels)).toBe("Reading markets, Checking funding +1 more");
  });

  it("deduplicates identical labels before formatting", () => {
    expect(buildGroupLabel(["Reading markets", "Reading markets"])).toBe("Reading markets");
  });

  it("returns 'Working' for empty input", () => {
    expect(buildGroupLabel([])).toBe("Working");
  });
});
