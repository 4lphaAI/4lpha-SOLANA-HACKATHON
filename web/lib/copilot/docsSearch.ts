import fs from "fs";
import path from "path";
import type { SourceRef, ToolActivity } from "@/lib/types";

export const DOCS_SEARCH_ACTIVITY: ToolActivity = {
  action: "search",
  domains: ["docs"],
  visibility: "primary",
  label: { running: "Searching docs", done: "Docs searched" },
};

type DocFile = { name: string; content: string; path: string };

let cachedDocs: DocFile[] | null = null;

function loadDocs(): DocFile[] {
  if (cachedDocs) return cachedDocs;

  // The app runs from web/ (next dev, next start); scripts and tests may run from the repo root.
  const docsDir = [path.join(process.cwd(), "content", "docs"), path.join(process.cwd(), "web", "content", "docs")].find((d) => fs.existsSync(d));
  const files: DocFile[] = [];

  if (!docsDir) {
    return [];
  }

  const mdFiles = fs.readdirSync(docsDir).filter((f) => f.endsWith(".md"));
  mdFiles.forEach((file) => {
    const filePath = path.join(docsDir, file);
    const content = fs.readFileSync(filePath, "utf-8");
    files.push({
      name: file.replace(/\.md$/, ""),
      content: content.toLowerCase(),
      path: `/docs/${file.replace(/\.md$/, "")}`,
    });
  });

  cachedDocs = files;
  return files;
}

function simpleScore(query: string, text: string): number {
  const q = query.toLowerCase();
  if (!text.includes(q)) return 0;

  let score = 0;
  const words = q.split(/\s+/).filter((w) => w.length > 0);

  words.forEach((word) => {
    // Count plain occurrences: the query comes from the model, so it is never used as a regex.
    const count = text.split(word).length - 1;
    score += count * (word.length / 2);
  });

  return score;
}

export function docsSearch(query: string): {
  results: Array<{ path: string; label: string; score: number }>;
  sources: SourceRef[];
} {
  const docs = loadDocs();
  const q = query.trim();

  if (!q || q.length < 2) {
    return { results: [], sources: [] };
  }

  const scored = docs
    .map((doc) => ({
      path: doc.path,
      label: doc.name,
      score: simpleScore(q, doc.content),
    }))
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3);

  // No URL: the corpus has no public page yet, and a made-up link would pass the link filter.
  // Without a URL the source shows as a label and the model cannot cite a link for it.
  const sources: SourceRef[] = scored.map((r) => ({
    provider: "phoenix-docs",
    label: r.label,
  }));

  return { results: scored, sources };
}
