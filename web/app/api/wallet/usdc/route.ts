import { address, createSolanaRpc, isAddress } from "@solana/kit";
import { webEnv } from "../../../../lib/serverEnv";
import { demoWalletUsdc } from "../../../../lib/demo/web-routes";

const mint = address("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
const headers = { "Cache-Control": "private, no-store" };

export async function GET(request: Request) {
  // Demo Mode: a demo address holds virtual USDC in its demo wallet.
  const demo = demoWalletUsdc(request);
  if (demo) return demo;
  const owner = new URL(request.url).searchParams.get("owner");
  if (!owner || !isAddress(owner)) return Response.json({ data: null }, { status: 400, headers });
  try {
    const rpc = createSolanaRpc(webEnv("WEB_SOLANA_RPC_URL") || "https://api.mainnet-beta.solana.com");
    const accounts = await rpc.getTokenAccountsByOwner(owner, { mint }, {
      commitment: "confirmed", encoding: "jsonParsed",
    }).send({ abortSignal: AbortSignal.timeout(6000) });
    let atoms = 0n;
    for (const { account } of accounts.value) {
      const info = account.data.parsed.info;
      if (info.state === "frozen") continue;
      if (info.mint !== mint || info.owner !== owner || info.tokenAmount.decimals !== 6) throw Error("Invalid token account");
      atoms += BigInt(info.tokenAmount.amount);
    }
    return Response.json({ data: { owner, atoms: atoms.toString() } }, { headers });
  } catch {
    return Response.json({ data: null }, { status: 503, headers });
  }
}
