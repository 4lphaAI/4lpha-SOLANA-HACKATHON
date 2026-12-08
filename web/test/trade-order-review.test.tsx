import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { OrderCard } from "@/components/copilot/OrderCard";
import type { OrderBlockData } from "@/lib/copilot/order/handler";

const data: OrderBlockData = {
  orderId: "ord_test-0001",
  text: "long $10 btc, 3x, stoploss 20%",
  execution: "paper",
  status: "draft",
  order: {
    symbol: "BTC", side: "long", orderType: "market", leverage: "3", leverageDefaulted: false, entryPrice: "47469.00", markPrice: "47469.00",
    marginUsdc: "10.00", notionalUsdc: "30.00", sizeBase: "0.000632", liquidationPrice: "32239.36", stopPrice: "37975.20", takeProfitPrice: null,
    lossAtStopUsdc: "6.00", gainAtTakeProfitUsdc: null, feeUsdc: "0.01", readings: [], asOf: "2026-12-07T12:00:00Z",
  },
  errors: [],
  fill: null,
  account: { cashUsdc: "1000.00", realizedPnlUsdc: "0.00", positions: [] },
  sample: false,
};

describe("chat order card on the Trade screen (ruling 11)", () => {
  it("offers Review order and never a paper or live placement", () => {
    const html = renderToStaticMarkup(<OrderCard data={data} fullAccess review={{ onReview: () => {}, note: "Review order fills the Manual ticket." }} />);
    expect(html).toContain("Review order");
    expect(html).not.toContain("Place paper order");
    expect(html).not.toContain("Paper account");
    expect(html).not.toContain("Full access: placing");
  });

  it("without a ticket for the market, explains and shows no button", () => {
    const html = renderToStaticMarkup(<OrderCard data={data} review={{ note: "The Manual ticket opens SOL, BTC, ETH and HYPE only." }} />);
    expect(html).not.toContain(">Review order<");
    expect(html).toContain("SOL, BTC, ETH and HYPE only");
  });

  it("elsewhere (the /chat page) keeps the paper order", () => {
    expect(renderToStaticMarkup(<OrderCard data={data} />)).toContain("Place paper order");
  });
});
