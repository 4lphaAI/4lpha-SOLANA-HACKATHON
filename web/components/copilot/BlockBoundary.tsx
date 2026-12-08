"use client";
import { Component, type ReactNode } from "react";
import { Icon } from "@/components/ds/Icon";

/** Format a block reference string: `namespace.blockType@version`. */
export function makeBlockRef(namespace: string, blockType: string, version: number): string {
  return `${namespace}.${blockType}@${version}`;
}

/** Keys this app knows how to render. Format: `"blockType@version"`. */
export const KNOWN_BLOCK_KEYS = new Set<string>([
  "history@1",
  "signal@1",
  "agent@1",
  "strategy@1",
  "next_steps@1",
  "question_panel@1",
  "verdict@1",
  "deploy@1",
  "order@1",
  "brief@1",
  "scan@1",
  "setup@1",
]);

/** True when this app knows how to render the block. */
export function isKnownBlock(blockType: string, version: number): boolean {
  return KNOWN_BLOCK_KEYS.has(`${blockType}@${version}`);
}

/** Shown when a block type is not recognised or rendering throws. */
export function BlockFallback({ blockRef }: { blockRef: string }) {
  return (
    <div className="bb-fallback" role="note" aria-label="Card unavailable">
      <Icon name="warning" size={14} />
      <span>
        This card needs an updated app.{" "}
        <code className="bb-fallback__ref">{blockRef}</code>
      </span>
    </div>
  );
}

type BoundaryProps = { blockRef: string; children: ReactNode };
type BoundaryState = { error: boolean };

/** Error boundary for a single block card. Render errors show BlockFallback. */
export class BlockBoundary extends Component<BoundaryProps, BoundaryState> {
  state: BoundaryState = { error: false };
  static getDerivedStateFromError(): BoundaryState {
    return { error: true };
  }
  render() {
    if (this.state.error) {
      return <BlockFallback blockRef={this.props.blockRef} />;
    }
    return this.props.children;
  }
}
