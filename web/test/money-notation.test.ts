import { describe, expect, it } from "vitest";
import { expandThousands, numbersNotFromUser, parseAmountToMicro, parseOrderText, unusedUserNumbers } from "@/lib/copilot/order/parse";
import { numbersIn as gradeNumbers, ungroundedNumbers } from "./eval/grade";

const SYMBOLS = ["SOL", "BTC", "ETH", "HYPE"];
const size = (text: string) => parseOrderText(text, SYMBOLS).fields.size;

describe("money notation in chat orders", () => {
  it.each([
    ["long $10 SOL", "10"],
    ["long 10$ SOL", "10"],
    ["long 10U SOL", "10"],
    ["long 10u SOL", "10"],
    ["long 10 USD SOL", "10"],
    ["long 10 USDT SOL", "10"],
    ["long 10 USDC SOL", "10"],
    ["long $1k SOL", "1000"],
    ["long 1k usd SOL", "1000"],
    ["long 1K USDC SOL", "1000"],
    ["long $1.5k SOL", "1500"],
    ["long 1.5K usdt SOL", "1500"],
    ["long 2.25k U SOL", "2250"],
    ["long 10.5 USDT SOL", "10.5"],
  ])("%s reads as %s USDC of margin", (text, value) => {
    expect(size(text)).toEqual({ value, unit: "usd_margin" });
    // The user's own text grounds the number, so the order is not refused as "not your number".
    const p = parseOrderText(text, SYMBOLS);
    expect(numbersNotFromUser(p.fields, text)).toEqual([]);
    expect(unusedUserNumbers(p.fields, text)).toEqual([]);
  });

  it("notional and USDT words work together", () => {
    expect(size("long 1k USDT position SOL")).toEqual({ value: "1000", unit: "usd_notional" });
    expect(size("long $1.5k notional BTC")).toEqual({ value: "1500", unit: "usd_notional" });
  });

  it("not money: a word starting with U, minutes, millions", () => {
    expect(size("long 10 Ukraine SOL")).toBeUndefined();
    expect(size("long SOL 3x on 5m candles")).toBeUndefined();
    const m = parseOrderText("long $2.5m SOL", SYMBOLS);
    expect(m.fields.size).toBeUndefined();
    expect(unusedUserNumbers(m.fields, "long $2.5m SOL")).toEqual(["2.5"]);
  });

  it("expands only a k suffix, exactly", () => {
    expect(expandThousands("$1k, 1.5K, 0.75k, 12,000 and 1kg, 5m")).toBe("$1000, 1500, 750, 12,000 and 1kg, 5m");
    expect(expandThousands("1.2345k")).toBe("1234.5");
  });

  it("strategy amounts take the same forms", () => {
    expect(parseAmountToMicro("150")).toBe("150000000");
    expect(parseAmountToMicro("$1.5k")).toBe("1500000000");
    expect(parseAmountToMicro("1K USDC")).toBe("1000000000");
    expect(parseAmountToMicro("200u")).toBe("200000000");
    expect(parseAmountToMicro("300 USDT")).toBe("300000000");
    expect(parseAmountToMicro("10$")).toBe("10000000");
    expect(parseAmountToMicro("10 Ukraine")).toBeNull();
  });

  it("the eval grader grounds 1000 in an answer when the user wrote 1k", () => {
    expect(gradeNumbers("$1k and 1.5K")).toEqual([1000, 1500]);
    expect(ungroundedNumbers("At 1,000 USDC of margin the stop costs 12.5 USDC.", ['{"loss":"12.5"}', "long $1k SOL"])).toEqual([]);
    expect(ungroundedNumbers("At 1,500 USDC of margin.", ["long $1.5k SOL"])).toEqual([]);
  });
});
