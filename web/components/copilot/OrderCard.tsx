"use client";
import { Icon } from "@/components/ds/Icon";
import type { OrderBlockData } from "@/lib/copilot/order/handler";
import { LIVE_CAPS } from "@/lib/copilot/order/live-caps";
import styles from "./OrderCard.module.css";

type Props = {
  data: OrderBlockData;
  /** "placing" while the paper order request runs. */
  pending?: boolean;
  fullAccess?: boolean;
  disabled?: boolean;
  onPlace?: () => void;
  onClose?: (positionId: string) => void;
  /**
   * Trade screen: the card fills the Manual ticket instead of placing anything (ruling 11). The owner reviews
   * the ticket and signs it in Solflare; the plane builds and checks the transaction as for any manual order.
   */
  review?: { onReview?: () => void; note: string };
};

function Row({ label, value, tone }: { label: string; value: string; tone?: "profit" | "loss" }) {
  return (
    <div className={styles.row}>
      <span className={styles.label}>{label}</span>
      <span className={`${styles.value}${tone ? ` ${styles[tone]}` : ""}`}>{value}</span>
    </div>
  );
}

const STATUS: Record<OrderBlockData["status"], string> = {
  draft: "Draft",
  invalid: "Needs a fix",
  filled: "Filled",
  rejected: "Not placed",
  submitted: "Sent",
  unknown: "Check status",
};

const BASE58_SIG = /^[1-9A-HJ-NP-Za-km-z]{64,90}$/;

/** sigma.order@1: a chat order on the paper account. Every number comes from code, never from the model. */
export function OrderCard({ data, pending, fullAccess, disabled, onPlace, onClose, review }: Props) {
  const o = data.order;
  const sideTone = o?.side === "short" ? "loss" : "profit";
  const filledPos = data.fill ? data.account?.positions.find((p) => p.id === data.fill!.positionId) : undefined;
  const live = data.execution === "live";
  const sig = data.signature && BASE58_SIG.test(data.signature) ? data.signature : null;
  return (
    <div className={styles.card} role="region" aria-label="Order">
      <div className={styles.head}>
        {o ? (
          <span className={`${styles.side} ${styles[sideTone]}`}>{o.side.toUpperCase()}</span>
        ) : (
          <Icon name="warning" size={14} />
        )}
        <span className={styles.title}>{o ? `${o.symbol}-PERP` : "Order"}</span>
        {o && <span className={styles.meta}>{o.orderType === "limit" ? "Limit" : "Market"} · {o.leverage}x</span>}
        {live && <span className={styles.liveTag}>LIVE</span>}
        <span className={`${styles.status} ${styles[`st_${data.status}`]}`}>{pending ? "Placing" : STATUS[data.status]}</span>
      </div>

      <p className={styles.quote}>“{data.text}”</p>

      {o && (
        <div className={styles.grid}>
          <Row label={data.status === "filled" ? "Fill price" : "Entry (est.)"} value={data.fill?.price ?? o.entryPrice} />
          <Row label="Size" value={`${o.sizeBase} ${o.symbol}`} />
          <Row label="Notional" value={`${o.notionalUsdc} USDC`} />
          <Row label="Margin" value={`${o.marginUsdc} USDC`} />
          <Row label="Liquidation (est.)" value={o.liquidationPrice} tone="loss" />
          <Row label="Fee (taker)" value={`${o.feeUsdc} USDC`} />
          {o.stopPrice && (
            <Row label={data.stopDefaulted ? `Stop loss (default ${LIVE_CAPS.defaultStopPct} %)` : "Stop loss"} value={`${o.stopPrice} · -${o.lossAtStopUsdc} USDC`} tone="loss" />
          )}
          {o.takeProfitPrice && <Row label="Take profit" value={`${o.takeProfitPrice} · +${o.gainAtTakeProfitUsdc} USDC`} tone="profit" />}
        </div>
      )}

      {data.errors.length > 0 && (
        <ul className={styles.errors}>
          {data.errors.map((e) => (
            <li key={e.code + e.field}>
              <strong>{e.message}</strong> {e.hint}
              {e.nearestValid && <span className={styles.nearest}> Nearest valid: {e.nearestValid}</span>}
            </li>
          ))}
        </ul>
      )}

      {o && data.status === "draft" && (
        <details className={styles.readings}>
          <summary>How your words were read</summary>
          <ul>
            {o.readings.map((r) => (
              <li key={r}>{r}</li>
            ))}
          </ul>
        </details>
      )}

      {data.account && !review && (
        <div className={styles.account}>
          <Icon name="wallet" size={13} />
          Paper account: {data.account.cashUsdc} USDC free · {data.account.positions.length} open
        </div>
      )}

      <div className={styles.actions}>
        {data.status === "draft" && review?.onReview && (
          <button type="button" className="fl-btn fl-btn--primary fl-btn--sm" disabled={disabled} onClick={review.onReview}>
            Review order
          </button>
        )}
        {data.status === "draft" && !review && (
          <button type="button" className="fl-btn fl-btn--primary fl-btn--sm" disabled={disabled || pending} onClick={onPlace}>
            {live ? "Place live order" : "Place paper order"}
          </button>
        )}
        {data.status === "draft" && fullAccess && !review && (
          <span className={styles.auto}>{live ? "Full access: placing on Phoenix with real funds" : "Full access: placing on the paper account"}</span>
        )}
        {sig && (
          <a className="fl-btn fl-btn--secondary fl-btn--sm" href={`https://solscan.io/tx/${sig}`} target="_blank" rel="noopener noreferrer">
            View on Solscan
          </a>
        )}
        {filledPos && onClose && (
          <button type="button" className="fl-btn fl-btn--secondary fl-btn--sm" disabled={disabled} onClick={() => onClose(filledPos.id)}>
            Close position
          </button>
        )}
      </div>
      <p className={styles.note}>
        {review
          ? review.note
          : live
          ? `Live order on Phoenix with real funds, signed by your Sigma key (it cannot withdraw). Up to ${LIVE_CAPS.maxMarginUsdc} USDC margin per order, leverage up to the market's maximum. Estimates until filled.`
          : `Paper trading: ${data.sample ? "sample" : "live Phoenix"} prices, no real funds. Estimates until filled.`}
      </p>
    </div>
  );
}
