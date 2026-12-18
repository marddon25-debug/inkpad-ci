import { cachedGET } from "@/lib/server/routeCache";
import { NextResponse } from "next/server";
import { createProposal, castVote, listProposals, getProposal, ctoTeam, multisigPreview } from "@/lib/server/dao";
import { readJsonCapped, callerIp, apiFail } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
// CACHE DIRECTIVE, NOT A PREFERENCE. `dynamic = "force-dynamic"` sets `forceDynamic` and
// nothing else, leaving `store.revalidate = false`, under which Next FILES EVERY fetch this
// route makes - JSON-RPC POSTs included - in the on-disk Data Cache at `revalidate: 31536000`.
// This is the one directive that turns that off for the whole request. See lib/server/client.ts.
export const fetchCache = "force-no-store";

// GET ?id=…            -> one proposal + its ballots (&voter=0x… marks the caller's own)
// GET ?chain=…&token=… -> the proposal board for a chain, optionally one token's space
async function getUncached(req: Request) {
  const url = new URL(req.url);
  // The tally walks the whole vote store, so an unauthenticated GET is real work.
  if (!rateLimit(`dao:read:${callerIp(req)}`, 120)) {
    return NextResponse.json({ error: "Too many requests." }, { status: 429 });
  }
  try {
    const id = url.searchParams.get("id");
    if (id) {
      const r = await getProposal(id, url.searchParams.get("voter") ?? undefined);
      if (!r) return NextResponse.json({ error: "not found" }, { status: 404 });
      return NextResponse.json(r);
    }
    const team = url.searchParams.get("ctoTeam");
    if (team) return NextResponse.json({ team: await ctoTeam(team) });
    const chain = url.searchParams.get("chain") ?? "";
    // Read a payout target's real owners BEFORE anyone signs a proposal naming it. Its own
    // tighter budget: unlike the tally this reaches the chain, twice, per call.
    const ms = url.searchParams.get("multisig");
    if (ms) {
      if (!rateLimit(`dao:ms:${callerIp(req)}`, 20, 60_000)) {
        return NextResponse.json({ error: "Too many requests." }, { status: 429 });
      }
      // Both halves capped: the pair is a cache key, and an uncapped one lets a caller
      // grow each of the cache's bounded entries to the size of a URL.
      return NextResponse.json({ multisig: await multisigPreview(`${chain.slice(0, 40)}|${ms.slice(0, 42)}`) });
    }
    return NextResponse.json({
      proposals: await listProposals(
        chain,
        url.searchParams.get("token") ?? undefined,
        url.searchParams.get("voter") ?? undefined,
      ),
    });
  } catch (e: any) {
    return apiFail("dao", e, { proposals: [] });
  }
}

// POST { action: "propose" | "vote", … } - both are signature-gated AND balance-gated
// on-chain inside lib/server/dao.ts; this layer only rate-limits and shapes errors.
export async function POST(req: Request) {
  try {
    const ip = callerIp(req);
    const b = await readJsonCapped(req, 16384);
    const action = String(b?.action ?? "");

    if (action === "propose") {
      if (!rateLimit(`dao:new:${ip}`, 5, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
      return NextResponse.json({ proposal: await createProposal(b, b.signature) });
    }
    if (action === "vote") {
      if (!rateLimit(`dao:vote:${ip}`, 30, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
      const r = await castVote(String(b.id), String(b.voter), Number(b.choice), b.signature);
      return NextResponse.json(r);
    }
    return NextResponse.json({ error: "unknown action" }, { status: 400 });
  } catch (e: any) {
    return apiFail("dao", e);
  }
}

// Public answer, cached briefly (lib/server/routeCache.ts): identical requests share one read.
export async function GET(req: Request) {
  return cachedGET(req, 15000, 300000, (r) => getUncached(r));
}
