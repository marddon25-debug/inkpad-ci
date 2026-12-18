import { NextResponse } from "next/server";
import { isAddress } from "viem";
import { apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { otcChain } from "@/lib/otc/config";
import { isSolAddress } from "@/lib/otc/b58";
import { balancesOf } from "@/lib/server/otc/chain";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// GET /api/otc/balances?chain=&owner=&tokens=a,b[&nfts=coll:id,coll:id]
// Raw base-unit balances (public chain data). null = the read failed, never a silent 0.
export async function GET(req: Request) {
  try {
    if (!rateLimit(`otc:bal:${callerIp(req)}`, 120, 60_000)) return NextResponse.json({ error: "Too many requests - slow down." }, { status: 429 });
    const q = new URL(req.url).searchParams;
    const c = otcChain(q.get("chain"));
    const owner = (q.get("owner") ?? "").trim();
    if (!c) return NextResponse.json({ error: "unknown chain" }, { status: 400 });
    const ok = (a: string) => (c.family === "evm" ? isAddress(a) : isSolAddress(a) || a === "11111111111111111111111111111111");
    if (!ok(owner)) return NextResponse.json({ error: "owner is not an address on this chain" }, { status: 400 });
    const tokens = (q.get("tokens") ?? "").split(",").map((x) => x.trim()).filter(Boolean).slice(0, 20);
    const nfts = (q.get("nfts") ?? "").split(",").map((x) => x.trim()).filter(Boolean).slice(0, 20);
    if (tokens.some((t) => !ok(t))) return NextResponse.json({ error: "bad token address" }, { status: 400 });
    if (c.family !== "evm" && nfts.length) return NextResponse.json({ error: "nfts are EVM only (Solana NFTs are tokens)" }, { status: 400 });
    if (nfts.some((k) => { const [a, id] = k.split(":"); return !isAddress(a ?? "") || !/^\d{1,78}$/.test(id ?? ""); })) return NextResponse.json({ error: "nfts must be collection:id" }, { status: 400 });
    return NextResponse.json(await balancesOf(c, owner, tokens, nfts), { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return apiFail("otc-balances", e, {});
  }
}
