import { afterEach, describe, expect, it, vi } from "vitest";
import GridConfigureScreen, { gridMinUsdc, gridsForMin, lotsPerOrder } from "../components/design/GridConfigure.jsx";
import { replayCatalog } from "../lib/marketplaceReplay";
import { pct } from "../lib/backtests";

vi.mock("../lib/market/live", async original => ({
  ...await original(),
  subscribeCandles: () => () => {},
  subscribeTickers: () => () => {},
  subscribeTradeMarkets: () => () => {},
}));

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

function openScreen(market, preset, leverage = 1) {
  vi.useFakeTimers();
  vi.stubGlobal("window", {
    location:{search:new URLSearchParams({strategy:"grid", market, preset, leverage:String(leverage)}).toString()},
    addEventListener:()=>{}, removeEventListener:()=>{},
  });
  const screen=new GridConfigureScreen({availableUsdc:null});
  screen.setState=patch=>{
    Object.assign(screen.state, typeof patch==="function"?patch(screen.state):patch);
  };
  screen.componentDidMount();
  return screen;
}

describe("Grid detail report selection", () => {
  it("opens every tested range by exact geometry while wallet and price are unavailable", () => {
    for(const row of replayCatalog.filter(r=>r.strategy==="grid")) {
      const screen=openScreen(row.market,row.preset,row.leverage);
      try {
        const v=screen.renderVals();
        expect([v.m.id,screen.state.preset,v.isChart,Number(v.grids)]).toEqual([row.market,row.preset,true,row.params.gridCount]);
        v.chartTabs.find(tab=>tab.label==="Backtest outcomes").pick();
        expect(screen.renderVals().isBacktest).toBe(true);
        expect(v.bt.stats).toContainEqual(expect.objectContaining({label:"Net backtest APR",value:pct(row.apr,true)}));
        expect(v.bt.stats).toContainEqual(expect.objectContaining({label:"Mean 30d",value:pct(row.windows.mean,true)}));
        expect(v.bt.stats).toContainEqual(expect.objectContaining({label:"Stress worst",value:pct(row.windows.stressWorst,true)}));
        expect(v.bt.caption).toContain("43 overlapping");
        expect(v.createOff).toBe(true);
        expect(v.presetPills.length).toBeLessThanOrEqual(4);
      } finally { screen.componentWillUnmount(); }
    }
  });

  it("fills the linked relative range from a fresh market quote at the 10 USDC minimum, with the stops set", () => {
    const screen=openScreen("HYPE","range-3000-32");
    try {
      expect(screen.state.mode).toBe("manual");
      const prev={...screen.state};
      screen.setState({tickers:[{symbol:"HYPE",markPrice:100,indexPrice:100,timestampMs:Date.now(),
        fundingHourlyPct:0.01,volume24hUsd:1_000_000,change24hPct:0}]});
      screen.componentDidUpdate(screen.props,prev);
      const view=screen.renderVals();
      // The tested range, with the grids cut to what 10 USDC carries: 10 x 100 / (100 x 1.02) = 9 lots of 0.01 HYPE.
      expect([view.lower,view.upper,view.grids]).toEqual(["70.00","130.00","9"]);
      expect(view.sliderDisabled).toBe(true);
      expect(screen.state.amount).toBe("10");
      expect(view.ticket.minText).toBe("Min 10.00 USDC");
      // Stops two steps outside the range (step 60 / 9), floored below and ceiled above.
      expect([view.ticket.stopLo,view.ticket.stopHi]).toEqual(["56.66","143.34"]);
      screen.setState({amount:"100"});
      expect([screen.renderVals().deployHint,screen.renderVals().deployDraft]).toEqual([null,{strategyId:"grid",market:"HYPE",
        range:{lowerPrice:"70.00",upperPrice:"130.00",gridCount:9},stops:{lowerPrice:"56.66",upperPrice:"143.34"},amountMicro:"100000000"}]);
      screen.renderVals().ticket.setStopLo("60"); screen.renderVals().ticket.setStopHi("140");
      expect(screen.renderVals().deployDraft).toEqual({strategyId:"grid",market:"HYPE",range:{lowerPrice:"70.00",upperPrice:"130.00",gridCount:9},
        stops:{lowerPrice:"60",upperPrice:"140"},amountMicro:"100000000"});
      view.setLower({target:{value:"69.50"}});
      expect(screen.renderVals().bt.caption).toContain("No backtest");
      screen.renderVals().autoFill();
      // Auto-fill keeps the range and cuts the grids to what 10 USDC carries: 10 x 100 / (100 x 1.02) = 9 HYPE lots of 0.01.
      expect([screen.state.lower,screen.state.upper,screen.state.grids]).toEqual(["70.00","130.00","9"]);
      expect(screen.renderVals().ticket.minText).toBe("Min 10.00 USDC");
      expect(screen.renderVals().levBtns.map(btn=>btn.label)).toEqual(["1x"]);
    } finally { screen.componentWillUnmount(); }
  });

  it("opens a link to an archived 2x row at 1x, the only leverage Grid runs", () => {
    const screen=openScreen("BTC","standard",2);
    try {
      const view=screen.renderVals();
      expect(screen.state.lev).toBe(1);
      expect(view.levBtns.map(btn=>btn.label)).toEqual(["1x"]);
      expect(view.bt.caption).not.toContain("2x");
    } finally {screen.componentWillUnmount();}
  });
});

describe("Grid form follows the plane's Grid rules", () => {
  const quote={symbol:"SOL",markPrice:100,indexPrice:100,timestampMs:Date.now(),fundingHourlyPct:0.01,volume24hUsd:1_000_000,change24hPct:0};
  function manualScreen(fields) {
    const screen=openScreen("SOL","standard");
    screen.setState({tickers:[{...quote,timestampMs:Date.now()}],mode:"manual",lower:"85",upper:"115",grids:"30",pendingRange:false,amount:"100",...fields});
    return screen;
  }
  it("offers arithmetic lines, 1x and no start price", () => {
    const screen=manualScreen({});
    try {
      const v=screen.renderVals();
      expect(v.geoBtns).toBeUndefined();
      expect(v.trigOn).toBeUndefined();
      expect(v.levBtns.map(btn=>btn.label)).toEqual(["1x"]);
      expect([v.gridsLimit,v.amountPlaceholder]).toEqual(["2 - 40","10 - 2,000"]);
      expect(v.rangeBad).toBe(false);
    } finally { screen.componentWillUnmount(); }
  });
  it("refuses more than 40 grids and steps under 0.25% of the price", () => {
    for (const [fields,hint] of [[{grids:"41"},"Grids: 2 to 40"],[{lower:"99",upper:"101",grids:"40"},"at least 0.25%"]]) {
      const screen=manualScreen(fields);
      try {
        const v=screen.renderVals();
        expect(v.rangeHint).toContain(hint);
        expect(v.createOff).toBe(true);
      } finally { screen.componentWillUnmount(); }
    }
  });
  it("refuses a range the price is outside of, or wider than half to twice the price", () => {
    for (const [fields,hint] of [[{lower:"105",upper:"130"},"must be inside the range"],[{lower:"40",upper:"130"},"between half and twice"],[{lower:"80",upper:"210"},"between half and twice"]]) {
      const screen=manualScreen(fields);
      try {
        const v=screen.renderVals();
        expect(v.rangeHint).toContain(hint);
        expect(v.createOff).toBe(true);
      } finally { screen.componentWillUnmount(); }
    }
  });
  it("takes 10 to 2,000 USDC", () => {
    for (const [amount,hint] of [["9","Minimum 10 USDC"],["2001","Maximum 2,000 USDC"],["10",""],["2000",""]]) {
      const screen=manualScreen({amount,grids:"10"});
      try { expect(screen.renderVals().amtHint).toBe(hint); } finally { screen.componentWillUnmount(); }
    }
  });
  it("sets both stops two steps outside the range until the user types one, then takes the user's prices", () => {
    const screen=manualScreen({});
    try {
      let v=screen.renderVals();
      expect([v.ticket.stopLo,v.ticket.stopHi,v.deployHint]).toEqual(["83.00","117.00",null]);
      expect(v.deployDraft.stops).toEqual({lowerPrice:"83.00",upperPrice:"117.00"});
      expect(v.levels.filter(l=>l.title==="SL").map(l=>l.price)).toEqual([83,117]);
      v.ticket.setGrids("10");
      expect([screen.renderVals().ticket.stopLo,screen.renderVals().ticket.stopHi]).toEqual(["79.00","121.00"]);
      screen.renderVals().ticket.setStopLo("78");
      expect([screen.state.stopAuto,screen.state.stopLo,screen.state.stopHi]).toEqual([false,"78","121.00"]);
      for (const [lo,hi,hint] of [["90","120","below 85.00"],["80","110","above 115.00"],["-1","120","lower stop as a price"],["80","1e3","upper stop as a price"]]) {
        screen.setState({stopLo:lo,stopHi:hi});
        expect(screen.renderVals().ticket.stopHint).toContain(hint);
        expect(screen.renderVals().deployDraft).toBeNull();
      }
      screen.setState({stopLo:"80",stopHi:"120"});
      v=screen.renderVals();
      expect([v.ticket.stopHint,v.deployHint]).toEqual(["",null]);
      expect(v.deployDraft.stops).toEqual({lowerPrice:"80",upperPrice:"120"});
      expect(v.levels.filter(l=>l.title==="SL").map(l=>l.price)).toEqual([80,120]);
      v.ticket.setGrids("20");
      expect(screen.renderVals().deployDraft.stops).toEqual({lowerPrice:"80",upperPrice:"120"});
      screen.renderVals().ticket.autoFill();
      expect(screen.state.stopAuto).toBe(true);
      screen.setState({stopAuto:false});
      screen.renderVals().setMarket({target:{value:"BTC"}});
      expect([screen.state.stopAuto,screen.state.stopLo,screen.state.stopHi]).toEqual([true,"",""]);
    } finally { screen.componentWillUnmount(); }
  });
  it("counts USDC in the Phoenix account, shows the plane's minimum and caps the amount at both balances", () => {
    const screen=manualScreen({stopLo:"80",stopHi:"120",grids:"10"});
    try {
      expect([screen.renderVals().ticket.available,screen.renderVals().ticket.minText]).toEqual(["--","Min 10.00 USDC"]);
      screen.onDeployStatus({phoenixMicro:"5000000",minimumMicro:"12000000"});
      const v=screen.renderVals();
      expect(v.ticket.available).toBe("5.00");
      screen.props={availableUsdc:20};
      const w=screen.renderVals();
      expect([w.ticket.available,w.ticket.maxText,w.amtHint]).toEqual(["25.00","Max 25.00 USDC","Above your USDC (wallet and Phoenix account)"]);
      expect(w.deployDraft).toBeNull();
      w.ticket.setPct(50);
      expect(screen.state.amount).toBe("12.50");
      expect(screen.renderVals().deployDraft.amountMicro).toBe("12500000");
    } finally { screen.componentWillUnmount(); }
  });
  it("computes the minimum from the grids, the price and Phoenix lots, live as the grids change", () => {
    expect([gridMinUsdc(30,100,2),gridMinUsdc(10,100,2),gridMinUsdc(40,60,2),gridMinUsdc(2,45000,4),gridMinUsdc(3,45000,4),gridMinUsdc(7,1416,3)]).toEqual([30,10,24,10,14,10]);
    expect([gridsForMin(30,60,2),gridsForMin(30,62,2),gridsForMin(30,1416,3),gridsForMin(30,45000,4),gridsForMin(8,60,2),gridsForMin(30,200000,4)]).toEqual([16,15,6,2,8,2]);
    expect([lotsPerOrder(18,30,60,2),lotsPerOrder(17.99,30,60,2),lotsPerOrder(100,30,60,2)]).toEqual([1,0,5]);
    const screen=manualScreen({stopLo:"80",stopHi:"120",grids:"10"});
    try {
      expect(screen.renderVals().ticket.minText).toBe("Min 10.00 USDC");
      screen.renderVals().ticket.setGrids("30");
      let v=screen.renderVals();
      expect([v.ticket.minText,v.amtHint]).toEqual(["Min 30.00 USDC",""]);
      expect(v.ticket.rows).toEqual([["Profit per grid","0.86% - 1.17%"],["Qty per order","0.03 SOL"],["All orders","90.00 USDC"]]);
      screen.setState({amount:"20"});
      v=screen.renderVals();
      expect([v.amtHint,v.deployDraft]).toEqual(["Minimum 30 USDC for 30 grids",null]);
      screen.setState({markets:[{symbol:"SOL",lotDecimals:3}]});
      expect(screen.renderVals().ticket.minText).toBe("Min 10.00 USDC");
    } finally { screen.componentWillUnmount(); }
  });
  it("auto-fills a range whose grids run from 10 USDC, and sets the amount to 10 when it is below", () => {
    const screen=manualScreen({grids:"40",amount:"",lower:"1",upper:"2"});
    try {
      screen.setState({tickers:[{...quote,markPrice:60,timestampMs:Date.now()}]});
      screen.renderVals().ticket.autoFill();
      const v=screen.renderVals();
      expect([screen.state.lower,screen.state.upper,screen.state.grids,screen.state.amount]).toEqual(["51.00","69.00","16","10"]);
      expect([v.ticket.minText,v.rangeHint,v.amtHint]).toEqual(["Min 10.00 USDC","",""]);
      screen.setState({amount:"100"});
      screen.renderVals().ticket.autoFill();
      expect(screen.state.amount).toBe("100");
    } finally { screen.componentWillUnmount(); }
  });
  it("opens at the 10 USDC minimum and keeps to the server's agent ceiling from the plane", () => {
    const screen=manualScreen({stopLo:"80",stopHi:"120",grids:"10",amount:"10"});
    try {
      screen.onDeployStatus({phoenixMicro:"28850000",minimumMicro:null});
      screen.props={availableUsdc:0};
      expect(screen.renderVals().ticket.maxText).toBe("Max 28.85 USDC");
      screen.setState({gridMaxUsdc:20,amount:"25"});
      let v=screen.renderVals();
      expect([v.ticket.maxText,v.amtHint,v.deployDraft]).toEqual(["Max 20.00 USDC","Maximum 20 USDC on this server",null]);
      v.ticket.setPct(100);
      expect(screen.state.amount).toBe("20.00");
      expect(screen.renderVals().deployDraft.amountMicro).toBe("20000000");
      screen.setState({amount:"50"});
      screen.renderVals().ticket.autoFill();
      expect(screen.state.amount).toBe("20");
      v=screen.renderVals();
      expect(v.quick.find(q=>q.label==="50").disabled).toBe(true);
      expect(v.quick.find(q=>q.label==="Max").disabled).toBe(false);
    } finally { screen.componentWillUnmount(); }
  });
});

describe("Grid Ask AI when no range fits the owner's USDC", () => {
  it("BTC with 15.72 USDC: Analyze stays open on ranges inside the server's limits", () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", { location:{search:"market=BTC"}, addEventListener:()=>{}, removeEventListener:()=>{} });
    const screen=new GridConfigureScreen({availableUsdc:15.72});
    screen.setState=patch=>{ Object.assign(screen.state, typeof patch==="function"?patch(screen.state):patch); };
    screen.componentDidMount();
    try {
      const prev={...screen.state};
      screen.setState({tickers:[{symbol:"BTC",markPrice:47700,indexPrice:47700,timestampMs:Date.now(),fundingHourlyPct:0.001,volume24hUsd:1_000_000,change24hPct:0}]});
      screen.componentDidUpdate(screen.props,prev);
      const v=screen.renderVals();
      expect(v.m.id).toBe("BTC");
      expect(v.aiEmpty).toBe("");
      expect(screen.aiPoolIds.length).toBeGreaterThan(0);
    } finally { screen.componentWillUnmount(); }
  });
});
