import { Icon } from "@/components/ds/Icon";
import type { VerdictBlockData, VerdictRow } from "@/lib/copilot/verdict";
import styles from "./VerdictCard.module.css";

function stateLabel(state: VerdictBlockData["state"]): string {
  if (state === "worth_it_by_rule") return "Worth It by Rule";
  if (state === "not_now") return "Not Now";
  return "Unknown";
}

function stateMod(state: VerdictBlockData["state"]): string {
  if (state === "worth_it_by_rule") return styles.go ?? "";
  if (state === "not_now") return styles.wait ?? "";
  return styles.unknown ?? "";
}

function rowValueClass(row: VerdictRow): string {
  if (row.tone === "profit") return "fl-num fl-num--profit";
  if (row.tone === "loss") return "fl-num fl-num--loss";
  return "fl-num";
}

function RowList({ rows }: { rows: VerdictRow[] }) {
  return (
    <>
      {rows.map((row) => (
        <div key={row.label} className={styles.row}>
          <span className={styles.rowLabel}>{row.label}</span>
          <span className={rowValueClass(row)}>{row.value}</span>
        </div>
      ))}
    </>
  );
}

/** Renders a sigma.verdict@1 block. Data comes from code, never from the model. */
export function VerdictCard({ data }: { data: VerdictBlockData }) {
  const asOfDate = new Date(data.asOf).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });

  return (
    <div className={styles.card}>
      <div className={styles.head}>
        <span className="fl-eyebrow">Arbitrage</span>
        <div className={styles.market}>{data.market}</div>
        <div className={`${styles.stateBadge} ${stateMod(data.state)}`}>
          {stateLabel(data.state)}
        </div>
        <div className={styles.meta}>
          {data.holdDays}-day hold · {data.preset} · as of {asOfDate}
        </div>
      </div>

      <div className={styles.section}>
        <div className={styles.sectionLabel}>Economics</div>
        <RowList rows={data.table} />
      </div>

      <div className={styles.section}>
        <div className={styles.sectionLabel}>Entry and exit costs</div>
        <RowList rows={data.costs} />
      </div>

      <div className={styles.section}>
        <div className={styles.sectionLabel}>Risks</div>
        <RowList rows={data.risks} />
      </div>

      <div className={styles.change}>
        <Icon name="info" size={13} />
        <span>{data.changeCondition}</span>
      </div>

      <div className={styles.next}>
        <span className={styles.nextLabel}>Next:</span>
        <span>{data.nextStep}</span>
      </div>
    </div>
  );
}
