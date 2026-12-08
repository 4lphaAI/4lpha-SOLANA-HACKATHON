// Ported from design-system/components/icons/Icon.jsx on 2026-12-03.
import type { CSSProperties } from "react";

const PATHS: Record<string, string> = {
  "grid-trading": `<path d="M4.9 6.6h14.2"/><path d="M4.9 17.4h14.2"/><path d="M6.1 13.6 10.1 9.6 13.8 13.3 17.7 9.6"/>`,
  "lp-rebalance": `<path d="M12 8.4c-1.9 2.2-3.1 3.7-3.1 5.1a3.1 3.1 0 0 0 6.2 0c0-1.4-1.2-2.9-3.1-5.1z"/><path d="M5.76 8.4A7.2 7.2 0 0 1 19.2 12"/><path d="M7.84 7.2 5.76 8.4 5.76 6"/><path d="M4.8 12a7.2 7.2 0 0 0 13.44 3.6"/><path d="M16.16 16.8 18.24 15.6 18.24 18"/>`,
  "yield": `<rect x="4.4" y="15.6" width="4" height="4.8" rx="0.8"/><rect x="10" y="13" width="4" height="7.4" rx="0.8"/><rect x="15.6" y="10" width="4" height="10.4" rx="0.8"/><path d="M4.4 12.6 19.4 4.2"/><path d="M16.61 4.07 19.4 4.2 18.06 6.65"/>`,
  "health-shield": `<path d="M12 3.1 4.8 5.9v6c0 4.4 3.1 7.6 7.2 9 4.1-1.4 7.2-4.6 7.2-9v-6z"/><path d="M10.75 8.8h2.5v2.15h2.15v2.5h-2.15v2.15h-2.5v-2.15H8.6v-2.5h2.15z" fill="currentColor" stroke="none"/>`,
  "wallet": `<rect x="3" y="5.6" width="18" height="12.8" rx="2.4"/><path d="M3 10.1h18"/><circle cx="16.6" cy="14.6" r="1.3" fill="currentColor" stroke="none"/>`,
  "activate": `<path d="M12 3.6v6.2"/><path d="M6.9 7.6a7.4 7.4 0 1 0 10.2 0"/>`,
  "pause": `<path d="M9.5 5v14M14.5 5v14"/>`,
  "key": `<circle cx="8.4" cy="15.6" r="3.6"/><path d="M11 13 20 4M16.4 7.6l2.4 2.4M14.4 9.6l2 2"/>`,
  "revoke": `<circle cx="12" cy="12" r="8.6"/><path d="M6.4 17.6 17.6 6.4"/>`,
  "live": `<circle cx="12" cy="12" r="2.3" fill="currentColor" stroke="none"/><path d="M8.2 8.2a5.4 5.4 0 0 0 0 7.6M15.8 15.8a5.4 5.4 0 0 0 0-7.6M5.4 5.4a9.3 9.3 0 0 0 0 13.2M18.6 18.6a9.3 9.3 0 0 0 0-13.2"/>`,
  "verified": `<path d="M8.8 3.5h6.4l4.3 4.3v6.4l-4.3 4.3H8.8l-4.3-4.3V7.8z"/><path d="M8.9 11.9l2.4 2.4 4.4-4.8"/>`,
  "identity": `<path d="M12 3.2l7.4 4.3v8.6L12 20.4 4.6 16.1V7.5z"/><path d="M12 8.2l3.3 1.9v3.8L12 15.8l-3.3-1.9v-3.8z"/>`,
  "payment": `<circle cx="12" cy="12" r="8.6"/><path d="M12 7.2v9.6M9.4 10.1h5.2M9.4 13.9h5.2"/>`,
  "activity": `<circle cx="4.6" cy="7" r="1.2" fill="currentColor" stroke="none"/><circle cx="4.6" cy="12" r="1.2" fill="currentColor" stroke="none"/><circle cx="4.6" cy="17" r="1.2" fill="currentColor" stroke="none"/><path d="M8.2 7h12M8.2 12h9M8.2 17h11"/>`,
  "eye": `<path d="M2.8 12S6.2 5.8 12 5.8 21.2 12 21.2 12 17.8 18.2 12 18.2 2.8 12 2.8 12z"/><circle cx="12" cy="12" r="2.8"/>`,
  "search": `<circle cx="10.8" cy="10.8" r="6.3"/><path d="M15.4 15.4 20.5 20.5"/>`,
  "filter": `<path d="M3.6 5.6h16.8l-6.5 7.7v5.5l-3.8 2.2v-7.7z"/>`,
  "settings": `<path d="M3.5 8h5M12.5 8h8M3.5 16h9M16.5 16h4"/><circle cx="10.5" cy="8" r="2"/><circle cx="14.5" cy="16" r="2"/>`,
  "sort": `<path d="M6 4.6v14.8M3 16.4l3 3 3-3M18 19.4V4.6M15 7.6l3-3 3 3"/>`,
  "external": `<path d="M13.6 4.6h5.8v5.8M19.4 4.6 11 13"/><path d="M18 13.6v4.4a1.5 1.5 0 0 1-1.5 1.5H6a1.5 1.5 0 0 1-1.5-1.5V7.5A1.5 1.5 0 0 1 6 6h4.4"/>`,
  "warning": `<path d="M12 4.2 21 19.3H3z"/><path d="M12 9.6v4.2"/><circle cx="12" cy="16.7" r="1.1" fill="currentColor" stroke="none"/>`,
  "success": `<circle cx="12" cy="12" r="8.6"/><path d="M8.3 12.2l2.7 2.7 4.9-5.6"/>`,
  "info": `<circle cx="12" cy="12" r="8.6"/><path d="M12 11.2v5.4"/><circle cx="12" cy="8.2" r="1.1" fill="currentColor" stroke="none"/>`,
  "refresh": `<path d="M20 12a8 8 0 1 1-2.6-5.9"/><path d="M20 4.2V9h-4.8"/>`,
  "clock": `<circle cx="12" cy="12" r="8.6"/><path d="M12 7.4V12l3.3 2"/>`,
  "copy": `<rect x="8.5" y="8.5" width="11" height="11" rx="2.2"/><path d="M5.5 15.5A1.5 1.5 0 0 1 4 14V6a1.5 1.5 0 0 1 1.5-1.5H14A1.5 1.5 0 0 1 15.5 6"/>`,
  "chevron-right": `<path d="M10 7l5 5-5 5"/>`,
  "chevron-down": `<path d="M7 10l5 5 5-5"/>`,
  "close": `<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>`,
  "plus": `<path d="M12 5v14M5 12h14"/>`,
  "arrow-right": `<path d="M4.5 12h15M14 6.5l5.5 5.5-5.5 5.5"/>`,
  "spark": `<path d="M12 3c.4 3.2 1.4 5.6 3 7.2 1.6 1.6 4 2.6 7.2 3-3.2.4-5.6 1.4-7.2 3-1.6 1.6-2.6 4-3 7.2-.4-3.2-1.4-5.6-3-7.2-1.6-1.6-4-2.6-7.2-3 3.2-.4 5.6-1.4 7.2-3 1.6-1.6 2.6-4 3-7.2z" fill="currentColor" stroke="none"/>`,
  "gem": `<path d="M12 3.6 19.8 12 12 20.4 4.2 12z"/><path d="M12 8 15.8 12 12 16 8.2 12z"/>`,
};

export type IconName = keyof typeof PATHS;
export const iconNames = Object.keys(PATHS);

/** 4lpha icon. 24px geometric grid, 1.75px stroke, currentColor. */
export function Icon({ name, size = 16, strokeWidth = 1.75, title, className, style }: {
  name: string; size?: number; strokeWidth?: number; title?: string; className?: string; style?: CSSProperties;
}) {
  const d = PATHS[name];
  if (!d) return null;
  return (
    <svg
      className={className}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden={title ? undefined : true}
      role={title ? "img" : undefined}
      style={{ display: "block", flex: "0 0 auto", ...style }}
      dangerouslySetInnerHTML={{ __html: (title ? `<title>${title}</title>` : "") + d }}
    />
  );
}
