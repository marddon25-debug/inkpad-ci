import { NextResponse } from "next/server";
import { apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { discoverAnswer } from "@/lib/server/discover";
import { tokenStats, type StatsTarget } from "@/lib/server/tokenStats";
import { getToken } from "@/lib/server/read";
import { getMove } from "@/lib/server/moveRead";
import { approvedTokens, isApprovedIn } from "@/lib/server/kycApplications";
import { CHAINS } from "@/lib/chains";
import { hotInputOf, hotScore } from "@/lib/tokenStats";
import { canonical } from "@/lib/devWallets";

export const dynamic = "force-dynamic";
// CACHE DIRECTIVE, NOT A PREFERENCE: see app/api/tokens/route.ts.
export const fetchCache = "force-no-store";
export const maxDuration = 30;

/** GET /api/token-stats?chain=&address= : one token's card stats (the token page header), from the
 *  same cache the Discover cards read, so a card and its page agree. */
export async function GET(req: Request) {
  if (!rateLimit(`token-stats:${callerIp(req)}`, 120, 60_000)) return NextResponse.json({ error: "Too many requests." }, { status: 429 });
  const u = new URL(req.url);
  const chain = u.searchParams.get("chain") ?? "";
  const address = (u.searchParams.get("address") ?? "").trim();
  if (!chain || !address || address.length > 200) return NextResponse.json({ error: "chain and address are required" }, { status: 400 });
  try {
    const feed = await discoverAnswer();
    const a = canonical(address);
    const hit = feed.tokens.find((t) => t.chain === chain && (canonical(t.address) === a || (!!t.coinType && canonical(t.coinType) === a)));
    let target: StatsTarget | null = hit ? { chain, family: hit.family, token: hit } : null;
    if (!target && chain === "starknet") {
      // A STARKPad launch: UniPad's feed is Arc-only (ARC_ONLY), so read it from STARKPad's own registry
      const { getLaunch } = await import("@/lib/server/starknet/launches");
      const l = await getLaunch(address).catch(() => null);
      if (l) {
        const token = { address: l.token, name: l.name, symbol: l.symbol, creator: l.creator, createdAt: Math.floor((l.createdAt || 0) / (l.createdAt > 1e12 ? 1000 : 1)), quote: l.quote, quoteSymbol: l.quoteSymbol ?? "STRK", kyc: !!l.kyc?.verified } as unknown as StatsTarget["token"];
        target = { chain, family: "starknet", token };
      }
    }
    if (!target) {
      // Not on the feed (an older launch past the feed's window, or a Sui/Aptos market: UniPad's feed
      // leaves them out): read the launch itself. A Move market answers from its own object (age from
      // its launch, creator, curve/pool reserves); null = not a market (404), a chain error throws.
      const c = CHAINS.find((x) => x.key === chain);
      if (c && c.kind === "move") {
        const t = await getMove(chain, address);
        if (t) target = { chain, family: "move", token: t };
      } else if (c) {
        const t = await getToken(chain, address).catch(() => null);
        if (t) target = { chain, family: "evm", token: t };
      }
    }
    if (!target) return NextResponse.json({ error: "not a launch on this network" }, { status: 404 });
    const [stats, approved] = await Promise.all([tokenStats(target), approvedTokens().catch(() => null)]);
    const createdAt = target.token.createdAt || stats.createdAt || 0;
    return NextResponse.json(
      { stats, hot: hotScore(hotInputOf(stats, createdAt), Math.floor(Date.now() / 1000)), kyc: target.token.kyc || isApprovedIn(approved, chain, target.token.address, target.token.creator), createdAt },
      { headers: { "cache-control": "public, max-age=0, s-maxage=10, stale-while-revalidate=60" } },
    );
  } catch (e) {
    return apiFail("token-stats", e);
  }
}
