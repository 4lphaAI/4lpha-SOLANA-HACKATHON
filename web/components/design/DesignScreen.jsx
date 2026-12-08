"use client";
// Client-only loader for the screens generated from the 2026-12-05 Claude Design
// export. The screens read the clock and the window while rendering, so they
// skip server rendering to avoid hydration mismatches.
import dynamic from "next/dynamic";
import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { useWallet } from "../../lib/wallet/WalletProvider";
import { useAvailableUsdc } from "../../lib/wallet/useAvailableUsdc";

const SCREENS = {
  Main: dynamic(() => import("./Main"), { ssr: false }),
  CarryDetail: dynamic(() => import("./CarryDetail"), { ssr: false }),
  GridConfigure: dynamic(() => import("./GridConfigure"), { ssr: false }),
  DcaDetail: dynamic(() => import("./DcaDetail"), { ssr: false }),
  RegimeDetail: dynamic(() => import("./RegimeDetail"), { ssr: false }),
  HireFund: dynamic(() => import("./HireFund"), { ssr: false }),
  HirePermissions: dynamic(() => import("./HirePermissions"), { ssr: false }),
  HireConfirm: dynamic(() => import("./HireConfirm"), { ssr: false }),
  Dashboard: dynamic(() => import("./Dashboard"), { ssr: false }),
  StopWithdraw: dynamic(() => import("./StopWithdraw"), { ssr: false }),
  Copilot: dynamic(() => import("./Copilot"), { ssr: false }),
  Trade: dynamic(() => import("./Trade"), { ssr: false }),
  Chat: dynamic(() => import("./Chat"), { ssr: false }),
};

/** @param {{ name: keyof typeof SCREENS, market?: string, initialSettings?: object }} props */
export default function DesignScreen({ name, market, initialSettings }) {
  const Screen = SCREENS[name];
  const { address } = useWallet();
  const agentPanel = ["CarryDetail", "GridConfigure", "DcaDetail", "RegimeDetail"].includes(name);
  const availableUsdc = useAvailableUsdc(agentPanel ? address : null);
  return <Screen market={market} availableUsdc={availableUsdc} initialSettings={initialSettings} />;
}

/**
 * A modal screen opened over the screen it belongs to (hire over Marketplace,
 * stop over Account, copilot drawer over Account). Escape or a click on the
 * scrim goes to closeHref.
 * @param {{ base: keyof typeof SCREENS, modal: keyof typeof SCREENS, closeHref: string }} props
 */
export function OverlayScreen({ base, modal, closeHref }) {
  const router = useRouter();
  const Base = SCREENS[base];
  const Modal = SCREENS[modal];
  useEffect(() => {
    const onKey = (e) => {
      if (e.key === "Escape") router.push(closeHref);
    };
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    window.addEventListener("keydown", onKey);
    return () => {
      document.body.style.overflow = prev;
      window.removeEventListener("keydown", onKey);
    };
  }, [router, closeHref]);
  const onClick = (e) => {
    const t = e.target;
    if (t instanceof HTMLElement && (t.classList.contains("sol-overlay") || t.classList.contains("sol-drawer"))) router.push(closeHref);
  };
  return (
    <>
      <div aria-hidden="true" inert>
        <Base />
      </div>
      <div onClick={onClick}>
        <Modal />
      </div>
    </>
  );
}
