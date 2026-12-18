import { NextResponse } from "next/server";
import { EVM_RE, payBalances, SOL_RE } from "@/lib/server/starknet/payBalances";
import { callerIp, apiFail } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// GET ?evm=0x…&sol=… -> the "Pay with" picker's other-chain balances (raw, decimals, USD price), keyless:
// one Multicall3 call per EVM chain, two Solana calls, cached 15 s (lib/server/starknet/payBalances.ts).
export async function GET(req: Request) {
  if (!rateLimit(`sn:paybal:${callerIp(req)}`, 60, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
  try {
    const u = new URL(req.url).searchParams;
    const evm = u.get("evm");
    const sol = u.get("sol");
    if ((evm && !EVM_RE.test(evm)) || (sol && !SOL_RE.test(sol))) return NextResponse.json({ error: "bad address" }, { status: 400 });
    if (!evm && !sol) return NextResponse.json({ at: Date.now(), rows: [], unread: [] });
    return NextResponse.json(await payBalances(evm, sol), { headers: { "cache-control": "private, max-age=10" } });
  } catch (e) {
    return apiFail("starknet pay balances", e);
  }
}
