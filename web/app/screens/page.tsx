export const metadata = { title: "UI screens" };

type Screen = { href: string; title: string; note: string };

// Screens from the 2026-12-05 Claude Design export (components/design/).
const CURRENT: { group: string; screens: Screen[] }[] = [
  {
    group: "Discover",
    screens: [
      { href: "/", title: "Marketplace", note: "Main.dc.html" },
      { href: "/strategies/neutral-carry", title: "Arbitrage detail", note: "CarryDetail.dc.html" },
      { href: "/trade/sol", title: "Trade: manual + copilot", note: "Trade.dc.html" },
      { href: "/chat", title: "Chat tab (reserved)", note: "Chat.dc.html" },
    ],
  },
  {
    group: "Deploy",
    screens: [
      { href: "/hire/fund", title: "Hire 1: Fund", note: "HireFund.dc.html" },
      { href: "/hire/permissions", title: "Hire 2: Permissions", note: "HirePermissions.dc.html" },
      { href: "/hire/confirm", title: "Hire 3: Check and sign", note: "HireConfirm.dc.html" },
      { href: "/deploy/grid", title: "Grid detail", note: "GridConfigure.dc.html" },
      { href: "/strategies/futures-dca", title: "Futures DCA detail", note: "DcaDetail.dc.html" },
      { href: "/strategies/regime-switch", title: "Smart Switch detail", note: "RegimeDetail.dc.html" },
    ],
  },
  {
    group: "Run",
    screens: [
      { href: "/agent", title: "Account: agents and portfolio PnL", note: "Dashboard.dc.html" },
      { href: "/agent/stop", title: "Stop and withdraw", note: "StopWithdraw.dc.html" },
      { href: "/copilot", title: "Copilot panel", note: "Copilot.dc.html" },
    ],
  },
];

// States from the 2026-12-03 export that the new export has no artboard for.
const LEGACY: Screen[] = [
  { href: "/hire/mismatch", title: "Hire 3: transaction mismatch", note: "03/12 design" },
  { href: "/hire/success", title: "Hire success", note: "03/12 design" },
  { href: "/agent/paused", title: "Dashboard, paused", note: "03/12 design" },
  { href: "/agent/withdraw", title: "Withdraw ready", note: "03/12 design" },
  { href: "/agent/withdraw/done", title: "Withdraw done", note: "03/12 design" },
  { href: "/copilot/draft", title: "Copilot order draft", note: "03/12 design" },
  { href: "/trade/sol/manual", title: "Trade, manual", note: "03/12 design" },
  { href: "/trade/sol/running", title: "Trade, agent running", note: "03/12 design" },
  { href: "/marketplace/futures-dca", title: "Marketplace, Futures DCA", note: "03/12 design" },
];

function List({ screens }: { screens: Screen[] }) {
  return (
    <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: "8px" }}>
      {screens.map((s) => (
        <li key={s.href}>
          <a
            href={s.href}
            className="sol-mcard"
            style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", padding: "14px 16px", textDecoration: "none" }}
          >
            <span style={{ font: "500 14px/1.3 var(--font-sans)", color: "var(--ink-1)" }}>{s.title}</span>
            <span style={{ font: "400 12px/1 var(--font-sans)", color: "var(--ink-3)" }}>
              {s.href} · {s.note}
            </span>
          </a>
        </li>
      ))}
    </ul>
  );
}

export default function Page() {
  return (
    <main
      style={{
        minHeight: "100vh",
        background: "var(--void)",
        color: "var(--ink-1)",
        fontFamily: "var(--font-sans)",
      }}
    >
      <div style={{ maxWidth: "880px", margin: "0 auto", padding: "40px 24px 64px", display: "grid", gap: "28px" }}>
        <header style={{ display: "grid", gap: "6px" }}>
          <h1 style={{ margin: 0, font: "600 26px/1.2 var(--font-sans)" }}>UI screens</h1>
          <span style={{ color: "var(--ink-2)", fontSize: "14px" }}>
            Claude Design export of 2026-12-05. Every number is placeholder data; nothing calls a wallet or the plane yet.
          </span>
        </header>
        {CURRENT.map((g) => (
          <section key={g.group} style={{ display: "grid", gap: "10px" }}>
            <h2 style={{ margin: 0, font: "600 15px/1 var(--font-sans)", color: "var(--ink-2)" }}>{g.group}</h2>
            <List screens={g.screens} />
          </section>
        ))}
        <section style={{ display: "grid", gap: "10px" }}>
          <h2 style={{ margin: 0, font: "600 15px/1 var(--font-sans)", color: "var(--ink-2)" }}>
            Earlier states (03/12 design, no new artboard yet)
          </h2>
          <List screens={LEGACY} />
        </section>
      </div>
    </main>
  );
}
