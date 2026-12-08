export default {
  transpilePackages: ["@4lpha/phoenix-manual"],
  serverExternalPackages: ["@ellipsis-labs/rise"],
  devIndicators: false,
  // A detached Windows dev server otherwise opens a console for each short-lived Next worker.
  experimental: process.platform === "win32" && process.env.NODE_ENV === "development" ? { workerThreads: true } : {},
  // next dev would otherwise write an AGENTS.md into web/ on every start.
  agentRules: false,
  turbopack: { root: import.meta.dirname },
  async redirects() {
    return [
      // 2026-12-05 Claude Design export (*.dc.html artboards).
      {
        source: "/Main.dc.html",
        destination: "/",
        permanent: false,
      },
      {
        source: "/CarryDetail.dc.html",
        destination: "/strategies/neutral-carry",
        permanent: false,
      },
      {
        source: "/HireFund.dc.html",
        destination: "/hire/fund",
        permanent: false,
      },
      {
        source: "/HirePermissions.dc.html",
        destination: "/hire/permissions",
        permanent: false,
      },
      {
        source: "/HireConfirm.dc.html",
        destination: "/hire/confirm",
        permanent: false,
      },
      {
        source: "/GridConfigure.dc.html",
        destination: "/deploy/grid",
        permanent: false,
      },
      {
        source: "/DcaDetail.dc.html",
        destination: "/strategies/futures-dca",
        permanent: false,
      },
      {
        source: "/RegimeDetail.dc.html",
        destination: "/strategies/regime-switch",
        permanent: false,
      },
      {
        source: "/Dashboard.dc.html",
        destination: "/agent",
        permanent: false,
      },
      {
        source: "/StopWithdraw.dc.html",
        destination: "/agent/stop",
        permanent: false,
      },
      {
        source: "/Copilot.dc.html",
        destination: "/copilot",
        permanent: false,
      },
      {
        source: "/Trade.dc.html",
        destination: "/trade/sol",
        permanent: false,
      },
      {
        source: "/Chat.dc.html",
        destination: "/chat",
        permanent: false,
      },
      // 2026-12-03 export.
      {
        source: "/chat.html",
        destination: "/chat",
        permanent: false,
      },
      {
        source: "/copilot-draft.html",
        destination: "/copilot/draft",
        permanent: false,
      },
      {
        source: "/copilot-panel.html",
        destination: "/copilot",
        permanent: false,
      },
      {
        source: "/dashboard.html",
        destination: "/agent",
        permanent: false,
      },
      {
        source: "/dashboard-paused.html",
        destination: "/agent/paused",
        permanent: false,
      },
      {
        source: "/grid-configure.html",
        destination: "/deploy/grid",
        permanent: false,
      },
      {
        source: "/hire-1-fund.html",
        destination: "/hire/fund",
        permanent: false,
      },
      {
        source: "/hire-2-permissions.html",
        destination: "/hire/permissions",
        permanent: false,
      },
      {
        source: "/hire-3-confirm.html",
        destination: "/hire/confirm",
        permanent: false,
      },
      {
        source: "/hire-3-mismatch.html",
        destination: "/hire/mismatch",
        permanent: false,
      },
      {
        source: "/hire-success.html",
        destination: "/hire/success",
        permanent: false,
      },
      {
        source: "/index.html",
        destination: "/screens",
        permanent: false,
      },
      {
        source: "/marketplace.html",
        destination: "/",
        permanent: false,
      },
      {
        source: "/marketplace-futures-dca.html",
        destination: "/marketplace/futures-dca",
        permanent: false,
      },
      {
        source: "/stop-withdraw.html",
        destination: "/agent/stop",
        permanent: false,
      },
      {
        source: "/strategy-neutral-carry.html",
        destination: "/strategies/neutral-carry",
        permanent: false,
      },
      {
        source: "/trade.html",
        destination: "/trade/sol",
        permanent: false,
      },
      {
        source: "/trade-agent-running.html",
        destination: "/trade/sol/running",
        permanent: false,
      },
      {
        source: "/trade-manual.html",
        destination: "/trade/sol/manual",
        permanent: false,
      },
      {
        source: "/withdraw-done.html",
        destination: "/agent/withdraw/done",
        permanent: false,
      },
      {
        source: "/withdraw-ready.html",
        destination: "/agent/withdraw",
        permanent: false,
      },
    ];
  },
};
