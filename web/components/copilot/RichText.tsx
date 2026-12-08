import { Fragment, type ReactNode } from "react";

/** Allow only https:// links; drop javascript: and data: schemes. Returns null if href is unsafe or not https. */
export function sanitizeHref(href: string): string | null {
  const trimmed = href.trim();
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("javascript:")) return null;
  if (lower.startsWith("data:")) return null;
  if (!lower.startsWith("https://")) return null;
  return trimmed;
}

/** A line that is only a heading: "### Why" or "**Why**" (short, no sentence end). */
function headingText(line: string): string | null {
  const t = line.trim();
  const h = /^#{1,4}\s+(.+)$/.exec(t);
  if (h) return h[1]!.replace(/\*\*/g, "").trim();
  const b = /^\*\*([^*]{1,60})\*\*:?$/.exec(t);
  // A bold sentence (the verdict line) stays a paragraph.
  return b && !/[.!?]$/.test(b[1]!.trim()) ? b[1]!.trim() : null;
}

/** Table cell: a signed percentage or amount gets the profit or loss colour. */
function cellClass(c: string): string | undefined {
  const t = c.replace(/\*\*/g, "").trim();
  if (/^\+\$?\d/.test(t)) return "rt__num rt__num--profit";
  if (/^[-\u2212]\$?\d/.test(t)) return "rt__num rt__num--loss";
  return /^[$\d]/.test(t) ? "rt__num" : undefined;
}

/** Minimal formatting for model text: headings, paragraphs, "- " bullets, simple tables, **bold**, *italic*, [label](https://…) links. No HTML is ever injected. */
export function RichText({ text }: { text: string }) {
  // A heading line starts its own block, so "**Why**\ntext" renders as a heading and a paragraph.
  const blocks = text
    .replace(/\r/g, "")
    .split("\n")
    .flatMap((l) => (headingText(l) ? ["", l, ""] : [l]))
    .join("\n")
    .split(/\n{2,}/)
    .filter((b) => b.trim());
  return (
    <>
      {blocks.map((b, i) => {
        const lines = b.split("\n").filter((l) => l.trim());
        const heading = lines.length === 1 ? headingText(lines[0]!) : null;
        if (heading) {
          return (
            <h4 key={i} className="rt__h">
              {inline(heading)}
            </h4>
          );
        }
        if (lines.length >= 2 && lines.every((l) => l.trim().startsWith("|"))) {
          const rows = lines
            .filter((l) => !/^\s*\|[\s:|-]+\|\s*$/.test(l))
            .map((l) => l.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim()));
          const [head, ...body] = rows;
          return (
            <div key={i} className="rt__tablewrap"><table className="rt__table">
              <thead>
                <tr>{head?.map((c, j) => <th key={j}>{inline(c)}</th>)}</tr>
              </thead>
              <tbody>
                {body.map((r, k) => (
                  <tr key={k}>{r.map((c, j) => <td key={j} className={j > 0 ? cellClass(c) : undefined}>{inline(c)}</td>)}</tr>
                ))}
              </tbody>
            </table></div>
          );
        }
        if (lines.length && lines.every((l) => /^\s*([-*]|\d+\.)\s+/.test(l))) {
          return (
            <ul key={i} className="rt__list">
              {lines.map((l, j) => (
                <li key={j}>{inline(l.replace(/^\s*([-*]|\d+\.)\s+/, ""))}</li>
              ))}
            </ul>
          );
        }
        return (
          <p key={i} className="rt__p">
            {lines.map((l, j) => (
              <Fragment key={j}>
                {j > 0 && <br />}
                {inline(l.replace(/^#+\s*/, ""))}
              </Fragment>
            ))}
          </p>
        );
      })}
    </>
  );
}

// Matches [label](url), **bold**, *italic*, in that precedence order.
const INLINE_RE = /(\[[^\]]*\]\([^)]*\)|\*\*[^*]+\*\*|\*[^*\s][^*]*\*)/g;

function inline(s: string): ReactNode[] {
  return s.split(INLINE_RE).map((part, i) => {
    if (part.startsWith("[") && part.includes("](")) {
      const labelEnd = part.indexOf("](");
      const label = part.slice(1, labelEnd);
      const url = part.slice(labelEnd + 2, -1);
      const safe = sanitizeHref(url);
      if (safe) {
        return (
          <a key={i} href={safe} target="_blank" rel="noopener noreferrer">
            {label}
          </a>
        );
      }
      // Unsafe href: render label as plain text only
      return <Fragment key={i}>{label}</Fragment>;
    }
    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
      return <strong key={i}>{part.slice(2, -2)}</strong>;
    }
    if (part.startsWith("*") && part.endsWith("*") && part.length > 2) {
      return <em key={i}>{part.slice(1, -1)}</em>;
    }
    return <Fragment key={i}>{part}</Fragment>;
  });
}
