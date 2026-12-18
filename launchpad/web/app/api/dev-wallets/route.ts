import { NextResponse } from "next/server";
import { getMove, isMoveChain } from "@/lib/server/moveRead";
import { apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { discoverAnswer } from "@/lib/server/discover";
import { devWalletsFor } from "@/lib/server/devWallets";
import { canonical } from "@/lib/devWallets";

export const dynamic = "force-dynamic";
// CACHE DIRECTIVE, NOT A PREFERENCE: see app/api/tokens/route.ts.
export const fetchCache = "force-no-store";

/**
 * GET /api/dev-wallets?chain=&address= -> DevWallets (lib/devWallets.ts): the launch creator plus
 * the wallets it funded in the launch transaction. Used by the chart to mark dev trades and by the
 * token stats for "Dev sold". `linkedRead: false` = only the creator is known.
 */
export async function GET(req: Request) {
  if (!rateLimit(`dev-wallets:${callerIp(req)}`, 120, 60_000)) return NextResponse.json({ error: "Too many requests." }, { status: 429 });
  const u = new URL(req.url);
  const chain = u.searchParams.get("chain") ?? "";
  const address = (u.searchParams.get("address") ?? "").trim();
  if (!chain || !address || address.length > 200) return NextResponse.json({ error: "chain and address are required" }, { status: 400 });
  try {
    // Move/NEAR/Stellar launches are known by the feed only (their creator); EVM and Starknet
    // resolve on their own.
    const a = canonical(address);
    const known = chain === "starknet" ? undefined : (await discoverAnswer()).tokens.find((t) => t.chain === chain && (canonical(t.address) === a || (!!t.coinType && canonical(t.coinType) === a)));
    // Move markets aren't all in the Discover feed: read the market itself (null = not a market).
    const move = !known && isMoveChain(chain) ? await getMove(chain, address).catch(() => null) : null;
    const d = await devWalletsFor(chain, address, known ?? move ?? undefined);
    if (!d) return NextResponse.json({ error: "not a launch on this network" }, { status: 404 });
    // A launch tx never changes: a READ answer can be cached hard; a partial one briefly.
    return NextResponse.json(d, { headers: { "cache-control": d.linkedRead ? "public, max-age=300, s-maxage=3600" : "public, max-age=0, s-maxage=30" } });
  } catch (e) {
    return apiFail("dev-wallets", e);
  }
}
