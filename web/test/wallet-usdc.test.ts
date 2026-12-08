import { afterEach, expect, it, vi } from "vitest";
import { GET } from "../app/api/wallet/usdc/route";

vi.mock("../lib/serverEnv", () => ({ webEnv: () => "https://rpc.example.test" }));
const owner = "11111111111111111111111111111111";
const mint = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const request = () => new Request("http://localhost/api/wallet/usdc?owner=" + owner);
afterEach(() => vi.unstubAllGlobals());

function mockAccounts(rows: [string, string][]) {
  const fetch = vi.fn(async (_url: string, options: RequestInit) => {
    const query = JSON.parse(String(options.body));
    const value = rows.map(([amount, state]) => ({ account: { data: { parsed: { info: {
      owner, mint, state, tokenAmount: { amount, decimals: 6 },
    } } } } }));
    return Response.json({ jsonrpc: "2.0", id: query.id, result: { context: { slot: 1 }, value } });
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

it("sums spendable native USDC across the owner's accounts", async () => {
  const rpc = mockAccounts([["1234567", "initialized"], ["2000000", "initialized"], ["9999999", "frozen"]]);
  const result = await GET(request());
  expect(await result.json()).toEqual({ data: { owner, atoms: "3234567" } });
  const query = JSON.parse(String(rpc.mock.calls[0]?.[1].body));
  expect(query).toMatchObject({ method: "getTokenAccountsByOwner", params: [owner, { mint }, { commitment: "confirmed", encoding: "jsonParsed" }] });
});

it("distinguishes an empty wallet from an unavailable RPC", async () => {
  mockAccounts([]);
  expect(await (await GET(request())).json()).toEqual({ data: { owner, atoms: "0" } });
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
  const response = await GET(request());
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ data: null });
});
