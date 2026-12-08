import { Icon } from "@/components/ds/Icon";
import type { HistoryCardEvent } from "@/lib/types";
import { YearBars } from "./MiniChart";

function tone(v: string): string {
  if (v.startsWith("+")) return "fl-num fl-num--profit";
  if (v.startsWith("-")) return "fl-num fl-num--loss";
  return "fl-num";
}

/** "+27.6 %" -> 0.276; null when the cell is not a percentage. */
function pctValue(cell: string | undefined): number | null {
  const m = /^([+-]?\d+(?:\.\d+)?)\s*%$/.exec((cell ?? "").trim());
  return m ? Number(m[1]) / 100 : null;
}

/** Year rows ("2024", "2026 (to date)") with one percentage each become bars. */
function yearSeries(card: HistoryCardEvent): Array<{ label: string; value: number; text: string }> | null {
  if (card.columns.length !== 2 || card.rows.length < 2) return null;
  const out: Array<{ label: string; value: number; text: string }> = [];
  for (const r of card.rows) {
    const y = /^(\d{4})/.exec(r.cells[0] ?? "");
    const v = pctValue(r.cells[1]);
    if (!y || v === null) return null;
    out.push({ label: r.cells[0]!.includes("to date") ? `${y[1]}*` : y[1]!, value: v, text: r.cells[1]! });
  }
  return out;
}

/** Labelled history: by-year bars (or a table) built by code from plane data; the model never writes these numbers. */
export function HistoryCard({ card }: { card: HistoryCardEvent }) {
  const years = yearSeries(card);
  const notes = card.notes.filter((n) => !n.startsWith("Not financial advice"));
  return (
    <div className="hc">
      <div className="hc__head">
        <span className="fl-eyebrow">{card.eyebrow}</span>
        <div className="hc__title">{card.title}</div>
        <div className="hc__sub">{card.subtitle}</div>
      </div>
      {years ? (
        <div className="hc__chart">
          <YearBars data={years} />
          {years.some((y) => y.label.endsWith("*")) && <span className="hc__chart-note">* year to date</span>}
        </div>
      ) : (
        card.rows.length > 0 && (
          <div className="hc__scroll">
            <table className="hc__table">
              <thead>
                <tr>
                  {card.columns.map((c, i) => (
                    <th key={c} className={i === 0 ? undefined : "hc__num"}>
                      {c}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {card.rows.map((r) => (
                  <tr key={r.cells[0]} className={r.tone === "muted" ? "hc__row--muted" : undefined}>
                    {r.cells.map((c, i) =>
                      i === 0 ? (
                        <td key={i}>{c}</td>
                      ) : (
                        <td key={i} className="hc__num">
                          <span className={tone(c)}>{c}</span>
                        </td>
                      ),
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
      )}
      {card.stats.length > 0 && (
        <div className="hc__stats">
          {card.stats.map((s) => (
            <div key={s.label} className="hc__stat">
              <span className="hc__stat-label">{s.label}</span>
              <span className="fl-num hc__stat-value">{s.value}</span>
            </div>
          ))}
        </div>
      )}
      {notes.length > 0 && (
        <ul className="hc__notes">
          {notes.map((n) => (
            <li key={n}>
              <Icon name="info" size={12} />
              <span>{n}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
