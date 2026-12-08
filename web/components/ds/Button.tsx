// Ported from design-system/components/primitives/Button.jsx on 2026-12-03.
import type { ButtonHTMLAttributes, ReactNode } from "react";

type Props = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "primary" | "secondary" | "ghost" | "danger";
  size?: "sm" | "md" | "lg";
  block?: boolean;
  icon?: ReactNode;
  iconRight?: ReactNode;
};

/** Primary is reserved for the single most important action on a screen. */
export function Button({ variant = "primary", size = "md", block, icon, iconRight, children, className = "", type = "button", ...rest }: Props) {
  const cls = ["fl-btn", `fl-btn--${variant}`, size !== "md" ? `fl-btn--${size}` : "", block ? "fl-btn--block" : "", className].filter(Boolean).join(" ");
  return (
    <button type={type} className={cls} {...rest}>
      {icon}
      {children}
      {iconRight}
    </button>
  );
}
