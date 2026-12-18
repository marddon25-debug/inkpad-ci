import { cachedGET } from "@/lib/server/routeCache";
import { NextResponse } from "next/server";
import { cdnHeaders } from "@/lib/server/cdnCache";
import { actOnCommunity, readCommunity, readDirectory } from "@/lib/server/communities";
import { readJsonCapped, callerIp, apiFail } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// Joining and leaving are signature-gated inside lib/server/communities.ts; this layer only
// rate limits, caps the body and shapes errors.

// GET ?chain=…&token=…[&me=0x…]  -> one community
// GET ?directory=1[&limit=50]     -> the largest communities
async function getUncached(req: Request) {
  const url = new URL(req.url);
  if (!rateLimit(`community:read:${callerIp(req)}`, 120)) return NextResponse.json({ error: "Too many requests." }, { status: 429 });
  try {
    if (url.searchParams.get("directory")) {
      return NextResponse.json({ communities: await readDirectory(Number(url.searchParams.get("limit") ?? 50) || 50) }, { headers: cdnHeaders(60, 600) });
    }
    const v = await readCommunity(url.searchParams.get("chain") ?? "", url.searchParams.get("token") ?? "", url.searchParams.get("me"));
    return NextResponse.json(v, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return apiFail("community", e);
  }
}

// POST { action: "join" | "leave", chain, token, wallet, walletKind?: "evm"|"solana"|"sui"|"starknet", at, signature, symbol? }
export async function POST(req: Request) {
  const ip = callerIp(req);
  if (!rateLimit(`community:write:${ip}`, 20, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
  try {
    // A Starknet signature is an array of felts, a Sui zkLogin one a long base64 blob.
    const body = await readJsonCapped(req, 16384);
    const wallet = String(body?.wallet ?? "").trim().slice(0, 100);
    if (wallet && !rateLimit(`community:write:w:${wallet}`, 30, 600_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
    return NextResponse.json(await actOnCommunity(body ?? {}));
  } catch (e) {
    return apiFail("community", e);
  }
}

// Public answer, cached briefly (lib/server/routeCache.ts): identical requests share one read.
export async function GET(req: Request) {
  return cachedGET(req, 5000, 60000, (r) => getUncached(r));
}
