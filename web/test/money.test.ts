import { describe, expect, it } from "vitest";
import { formatMicro, parseUsdcToMicro } from "@/lib/money";

describe("parseUsdcToMicro", () => {
  it.each([
    ["150", "150000000"],
    ["1,250.5", "1250500000"],
    ["200 usdc", "200000000"],
    ["$75", "75000000"],
    ["0.000001", "1"],
  ])("%s -> %s", (input, out) => expect(parseUsdcToMicro(input)).toBe(out));

  it.each(["", "abc", "-5", "1.1234567", "10 SOL", "1e6", "100 or 200"])("rejects %j", (input) => expect(parseUsdcToMicro(input)).toBeNull());
});

describe("formatMicro", () => {
  it("formats", () => {
    expect(formatMicro("100420000")).toBe("100.42");
    expect(formatMicro("2000000000")).toBe("2,000");
    expect(formatMicro("50000000")).toBe("50");
  });
});
