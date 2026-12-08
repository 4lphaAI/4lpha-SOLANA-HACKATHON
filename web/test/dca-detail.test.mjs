// The Futures DCA screen's state: it opens on Manual at Balanced 2x with 20 USDC, the adds follow the shape and are cut
// silently to what the plane says the amount carries, a typed adds count stays with a fix offered, and a Marketplace
// link opens its research shape at 3x at most.
import { afterEach, describe, expect, it, vi } from "vitest";
import DcaDetailScreen from "../components/design/DcaDetail.jsx";
import { replayCatalog } from "../lib/marketplaceReplay";

vi.mock("../lib/market/live", async original => ({
  ...await original(),
  subscribeCandles: () => () => {},
  subscribeTickers: () => () => {},
  subscribeTradeMarkets: () => () => {},
}));

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

function openScreen(search = "") {
  vi.useFakeTimers();
  vi.stubGlobal("window", { location: { search }, addEventListener: () => {}, removeEventListener: () => {}, history: { state: null, replaceState: () => {} } });
  vi.stubGlobal("fetch", () => Promise.reject(new Error("offline")));
  const screen = new DcaDetailScreen({ availableUsdc: null });
  screen.setState = patch => { Object.assign(screen.state, typeof patch === "function" ? patch(screen.state) : patch); };
  screen.componentDidMount();
  // A fresh quote, as the ticker feed gives it.
  screen.state.tickers = ["SOL", "BTC", "ETH", "HYPE"].map(symbol => ({ symbol, markPrice: 60.54, indexPrice: 60.5, fundingHourlyPct: 0.0013, volume24hUsd: 1e6, change24hPct: 5, timestampMs: Date.now() }));
  return screen;
}
const refusal = (fit) => ({ ok: false, errors: [
  { field: "amountMicro", rule: "too_small_for_orders", message: "Every order must be at least one Phoenix lot and 5 USDC.", nearestValid: "27000000" },
  ...(fit ? [{ field: "params.adds", rule: "too_many_for_amount", message: "At 20 USDC, up to " + fit + " adds of this shape fit.", nearestValid: String(fit) }] : []),
] });

describe("Futures DCA screen", () => {
  it("opens on Manual at Balanced 2x with 20 USDC and sends the named shape", () => {
    const screen = openScreen();
    try {
      const v = screen.renderVals();
      expect([screen.state.mode, screen.state.shapeBase, screen.state.lev, screen.state.amount, screen.state.side]).toEqual(["manual", "balanced", 2, "20", "long"]);
      expect(v.ticket.leverageOptions).toEqual([1, 2, 3]);
      expect(v.ticket.chips).toBeUndefined(); // no shape chips on the form (operator, 2026-12-07)
      expect(v.ticket.draft).toEqual({ strategyId: "futures-dca", market: "SOL", side: "long", shape: "balanced", params: { leverage: 2 }, amountMicro: "20000000" });
      expect(v.ticket.deployHint).toBeNull();
      expect(v.planLevels).toEqual([]);
    } finally { screen.componentWillUnmount(); }
  });

  it("cuts the adds to what the plane says 20 USDC carries, then follows the shape again after a change", () => {
    const screen = openScreen();
    try {
      screen.onValidation(refusal(5));
      let v = screen.renderVals();
      expect(v.ticket.adds).toBe("5");
      expect(v.ticket.addsNote).toBeNull(); // the automatic cut is silent (operator, 2026-12-07)
      expect(v.ticket.addsFix).toBeNull();
      expect(screen.state.shapeBase).toBe("balanced");
      expect(v.ticket.draft).toMatchObject({ shape: "custom", params: { leverage: 2, adds: 5, stepBps: 100, baseWeight: 30, addWeight: 15, takeProfitBps: 120, stopLossBps: 1200 } });
      // A plane answer with no adds hint (accepted) keeps the cut.
      screen.onValidation({ ok: true, errors: [], normalized: { market: "SOL", side: "long" }, estimate: { base: { price: "60.54" }, adds: [{ price: "59.93" }], provisionalBracket: { takeProfitPrice: "61.88", stopLossPrice: "53.81" } } });
      v = screen.renderVals();
      expect(v.ticket.adds).toBe("5");
      expect(v.planLevels.map(l => l.title)).toEqual(["Base", "DCA 1", "TP", "SL"]);
      // A larger amount drops the cut: the full shape is asked again and the plane cuts it anew.
      v.ticket.setAmount("40");
      expect(screen.renderVals().ticket.adds).toBe("8");
    } finally { screen.componentWillUnmount(); }
  });

  it("keeps an adds count the user typed, and offers the plane's fit as a fix", () => {
    const screen = openScreen();
    try {
      screen.renderVals().ticket.set("adds", "8");
      screen.onValidation(refusal(5));
      const v = screen.renderVals();
      expect(v.ticket.adds).toBe("8");
      expect(v.ticket.addsNote).toBe("At this amount, up to 5 adds fit (each order at least 5 USDC).");
      v.ticket.addsFix.apply();
      expect(screen.renderVals().ticket.adds).toBe("5");
    } finally { screen.componentWillUnmount(); }
  });

  it("marks the shape custom once a field leaves it, and back when it matches again", () => {
    const screen = openScreen();
    try {
      screen.renderVals().ticket.set("takeProfit", "1.5");
      expect(screen.state.shapeBase).toBe("custom");
      screen.renderVals().ticket.set("takeProfit", "1.2");
      expect(screen.state.shapeBase).toBe("balanced");
    } finally { screen.componentWillUnmount(); }
  });

  it("Auto-fill fixes only what the plane would refuse: a bad field, the adds, the amount; a valid field stays", () => {
    const screen = openScreen();
    try {
      const t = screen.renderVals().ticket;
      t.set("step", "9"); // outside 0.5% to 5%
      screen.renderVals().ticket.set("takeProfit", "1.5"); // valid: kept
      screen.renderVals().ticket.set("adds", "8");
      screen.renderVals().ticket.setAmount("5"); // below the 10 USDC minimum
      screen.onValidation(refusal(5));
      expect(screen.renderVals().ticket.draft).toBeNull();
      screen.renderVals().ticket.autoFill();
      const v = screen.renderVals();
      expect([screen.state.step, screen.state.takeProfit, screen.state.amount, screen.state.lev, screen.state.addsAuto]).toEqual(["1", "1.5", "10", 2, true]);
      expect(v.ticket.adds).toBe("5"); // the plane's fit
      expect(v.ticket.fieldHint).toBeNull();
      expect(v.ticket.amtHint).toBe("");
      expect(v.ticket.draft).toMatchObject({ market: "SOL", side: "long", shape: "custom", amountMicro: "10000000", params: { leverage: 2, adds: 5, stepBps: 100, takeProfitBps: 150 } });
      // A form that already fits is left as it is.
      const before = { ...screen.state };
      screen.renderVals().ticket.autoFill();
      expect([screen.state.step, screen.state.takeProfit, screen.state.amount]).toEqual([before.step, before.takeProfit, before.amount]);
    } finally { screen.componentWillUnmount(); }
  });

  it("Auto-fill never raises the amount above the server maximum: it cuts the adds instead (live 2026-12-07)", () => {
    const screen = openScreen();
    try {
      screen.state.dcaMaxUsdc = 20;
      const t = screen.renderVals().ticket;
      t.setSide("short");
      screen.renderVals().ticket.set("step", "0.5");
      screen.renderVals().ticket.set("takeProfit", "0.6");
      screen.renderVals().ticket.set("adds", "5");
      screen.renderVals().ticket.setAmount("27");
      screen.state.minMicro = "27000000"; // the plane's minimum for 5 adds of this shape
      screen.renderVals().ticket.autoFill();
      expect([screen.state.amount, screen.state.addsAuto, screen.state.step, screen.state.takeProfit]).toEqual(["20", true, "0.5", "0.6"]);
      expect(screen.renderVals().ticket.amtHint).toBe("");
      // the plane answers for 20 USDC: two adds fit, and the form follows
      screen.onValidation(refusal(2));
      expect(screen.renderVals().ticket.adds).toBe("2");
      // a plane minimum that fits under the maximum does raise a too small amount
      screen.renderVals().ticket.setAmount("12");
      screen.state.minMicro = "15000000";
      screen.renderVals().ticket.autoFill();
      expect(screen.state.amount).toBe("15");
    } finally { screen.componentWillUnmount(); }
  });

  it("guides the amount with the plane limits and blocks a bad field", () => {
    const screen = openScreen();
    try {
      screen.state.dcaMaxUsdc = 20;
      screen.renderVals().ticket.setAmount("25");
      expect(screen.renderVals().ticket.amtHint).toBe("Maximum 20 USDC on this server");
      screen.renderVals().ticket.setAmount("5");
      expect(screen.renderVals().ticket.amtHint).toBe("Minimum 10 USDC");
      screen.renderVals().ticket.setAmount("20");
      screen.renderVals().ticket.set("step", "9");
      const v = screen.renderVals();
      expect(v.ticket.fieldHint).toEqual({ field: "step", text: "Step: 0.5% to 5%, at most two decimals" });
      expect(v.ticket.draft).toBeNull();
    } finally { screen.componentWillUnmount(); }
  });

  it("opens a Marketplace link with its research shape at 3x at most", () => {
    for (const row of replayCatalog.filter(r => r.strategy === "futures-dca").slice(0, 12)) {
      const screen = openScreen(new URLSearchParams({ strategy: "futures-dca", market: row.market, preset: row.preset, leverage: String(row.leverage) }).toString());
      try {
        expect(screen.state).toMatchObject({ market: row.market, side: row.params.side, lev: Math.min(3, row.leverage), mode: "manual", step: String(row.params.step),
          takeProfit: String(row.params.tp), stopLoss: String(row.params.sl), adds: String(row.params.n), baseWeight: String(row.params.base), addWeight: String(row.params.dca) });
        if (row.leverage > 3) expect(screen.state.linkNote).toContain("Futures DCA runs at 3x at most");
      } finally { screen.componentWillUnmount(); }
    }
  });

  it("shows only positive Ask AI setups and uses one to fill the Manual form", () => {
    const screen = openScreen();
    try {
      screen.renderVals().modeTabs.find(t => t.label === "Ask AI").pick();
      let v = screen.renderVals();
      expect(v.isAi).toBe(true);
      // SOL's positive 2026 setups are all short: the card follows that side and Long cannot be picked.
      expect(v.ai.title.startsWith("Short · ")).toBe(true);
      expect(v.ai.apr.startsWith("+")).toBe(true);
      expect(v.sideBtns.find(b => b.label === "Long").disabled).toBe(true);
      for (const m of v.more) expect(m.apr.startsWith("+")).toBe(true);
      // No "AI pick" until Analyze has answered.
      expect(v.ai.isPick).toBe(false);
      const other = v.more.find(m => m.title === "Steady wide steps · 2x");
      other.pick();
      v = screen.renderVals();
      expect(v.ai.title).toBe("Short · Steady wide steps");
      v.useAi();
      expect([screen.state.mode, screen.state.side, screen.state.lev]).toEqual(["manual", "short", 2]);
    } finally { screen.componentWillUnmount(); }
  });
});
