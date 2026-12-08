"use client";
import { useEffect, useState } from "react";
import { Icon } from "@/components/ds/Icon";
import styles from "./DeployCard.module.css";

export type DeployBlockData = {
  strategyId: string;
  strategyName: string;
  market: string;
  operationId?: string | null;
};

/** Operation status from docs/API.md (deploy, withdraw, revoke), plus "unknown" when it cannot be read. */
export const OPERATION_STATUSES = ["awaiting_signatures", "submitted", "partially_landed", "confirmed", "failed", "expired"] as const;
export type OperationStatus = (typeof OPERATION_STATUSES)[number] | "unknown";

type OperationState = {
  status: OperationStatus;
  /** The first landed transaction's signature, for the Solscan link. */
  txSignature?: string | null;
};

const STATUS_LABEL: Record<OperationStatus, string> = {
  awaiting_signatures: "Waiting for your signature",
  submitted: "Confirming on-chain",
  partially_landed: "One of two transactions went through",
  confirmed: "Deployed",
  failed: "Failed",
  expired: "Expired",
  unknown: "Status unknown",
};

/** Reads `GET /v1/operations/:id` (`{ kind, status, transactions: [{ id, signature, landed, error? }], updatedAt }`). */
export function parseOperation(json: unknown): OperationState {
  const d = (json as { data?: { status?: unknown; transactions?: unknown } } | null)?.data;
  const raw = typeof d?.status === "string" ? d.status : "";
  const status: OperationStatus = (OPERATION_STATUSES as readonly string[]).includes(raw) ? (raw as OperationStatus) : "unknown";
  const txs = Array.isArray(d?.transactions) ? (d.transactions as Array<{ signature?: unknown; landed?: unknown }>) : [];
  const landed = txs.find((t) => t && t.landed === true && typeof t.signature === "string");
  return { status, txSignature: landed ? (landed.signature as string) : null };
}

async function fetchOperationStatus(operationId: string): Promise<OperationState> {
  try {
    const res = await fetch(`/api/plane/v1/operations/${encodeURIComponent(operationId)}`);
    if (!res.ok) return { status: "unknown" };
    return parseOperation(await res.json());
  } catch {
    return { status: "unknown" };
  }
}

function statusIcon(s: OperationStatus): string {
  if (s === "confirmed") return "success";
  if (s === "failed" || s === "expired" || s === "partially_landed" || s === "unknown") return "warning";
  return "refresh";
}

type OpFetchState = { loaded: false } | { loaded: true; op: OperationState };

export function DeployCard({ data }: { data: DeployBlockData }) {
  const [fetchState, setFetchState] = useState<OpFetchState>({ loaded: false });

  useEffect(() => {
    if (!data.operationId) return;
    fetchOperationStatus(data.operationId).then((s) => {
      setFetchState({ loaded: true, op: s });
    }).catch(() => {
      setFetchState({ loaded: true, op: { status: "unknown" } });
    });
  }, [data.operationId]);

  const deployHref = data.strategyId === "neutral-carry" || data.strategyId === "grid" || data.strategyId === "regime"
    ? `/deploy/${encodeURIComponent(data.strategyId)}`
    : `/hire/fund`;

  const loading = !!data.operationId && !fetchState.loaded;
  const op = fetchState.loaded ? fetchState.op : null;
  const spin = loading || op?.status === "awaiting_signatures" || op?.status === "submitted";
  const statusLabel = loading ? "Checking status" : (op ? STATUS_LABEL[op.status] : null);

  return (
    <div className={styles.card} role="region" aria-label={`Deploy ${data.strategyName}`}>
      <div className={styles.head}>
        <span className={styles.glyph}>
          <Icon name="activate" size={16} />
        </span>
        <div className={styles.info}>
          <span className={styles.name}>{data.strategyName}</span>
          <span className={styles.market}>{data.market}-PERP</span>
        </div>
        {statusLabel && (
          <span className={`${styles.badge} ${op?.status === "confirmed" ? styles.badgeOk : op?.status === "failed" || op?.status === "expired" ? styles.badgeErr : styles.badgePending}`} aria-live="polite">
            <Icon name={statusIcon(op?.status ?? "submitted")} size={12} className={spin ? styles.spin : undefined} />
            {statusLabel}
          </span>
        )}
      </div>
      <a
        href={deployHref}
        className="fl-btn fl-btn--primary"
        style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: "6px", textDecoration: "none" }}
      >
        Configure and deploy
        <Icon name="arrow-right" size={14} />
      </a>
      <p className={styles.note}>You review permissions and sign every transaction. Only your wallet can withdraw.</p>
    </div>
  );
}
