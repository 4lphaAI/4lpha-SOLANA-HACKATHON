// Whether an address or an agent id belongs to a demo session, so a public view (the account's ghost view, a
// Marketplace run page) opened outside Demo Mode still labels demo results as demo (CLAUDE.md "Honest numbers",
// docs/specs/demo-mode.md S5). Read only; it says yes or no and nothing else.
import { sessionByOwner } from "../../../../lib/demo/store";
import { agentById } from "../../../../lib/demo/agents/run";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export function GET(req: Request) {
  const params = new URL(req.url).searchParams;
  const owner = params.get("owner");
  const agent = params.get("agent");
  const demo =
    (owner !== null && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(owner) && sessionByOwner(owner) !== null) ||
    (agent !== null && /^ag_[0-9a-f-]{36}$/.test(agent) && agentById(agent) !== null);
  return Response.json({ data: { demo } }, { headers: { "cache-control": "private, no-store" } });
}
