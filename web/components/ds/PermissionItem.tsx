// Ported from design-system/components/agents/PermissionItem.jsx on 2026-12-03.
import type { ReactNode } from "react";
import { Icon } from "./Icon";

const MARK = { allow: "success", deny: "close", info: "info" } as const;

/** A permission written as a sentence a non-crypto user can check. Never shows a hex address. */
export function PermissionItem({ kind = "allow", children, note }: { kind?: keyof typeof MARK; children: ReactNode; note?: ReactNode }) {
  return (
    <div className="fl-perm">
      <span className={`fl-perm__mark fl-perm__mark--${kind}`}>
        <Icon name={MARK[kind]} size={13} />
      </span>
      <div>
        <div className="fl-perm__text">{children}</div>
        {note && <div className="fl-perm__note">{note}</div>}
      </div>
    </div>
  );
}
