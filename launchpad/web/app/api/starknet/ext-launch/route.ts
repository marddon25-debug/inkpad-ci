import { NextResponse } from "next/server";
import { apiFail, callerIp, readJsonCapped } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { planExtLaunch } from "@/lib/server/starknet/extLaunch";
import { STARKTOOLS_LAUNCH } from "@/lib/starknet/starktools/flag";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// POST { creator, name, symbol, buyStrk?, wallets?: string[] } -> a launch on the other Ekubo launchpad for the
// creator's own wallet: calls + a mainnet dry run (lib/server/starknet/extLaunch.ts). Nothing is signed or sent here.
// One dry run per request (a heavy RPC call): 10 a minute per caller.
export async function POST(req: Request) {
  if (!STARKTOOLS_LAUNCH) return NextResponse.json({ error: "not found" }, { status: 404 });
  if (!rateLimit(`sn:extlaunch:${callerIp(req)}`, 10, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
  try {
    const body = ((await readJsonCapped(req, 32_000)) ?? {}) as Record<string, unknown>;
    return NextResponse.json(await planExtLaunch(body), { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return apiFail("starknet ext launch", e);
  }
}
