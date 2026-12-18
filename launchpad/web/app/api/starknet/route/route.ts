import { NextResponse } from "next/server";
import { rateLimitShared } from "@/lib/server/sharedRateLimit";
import { chainTokens, planRoutes, sourceBalance, sourceChains, srcLeg, srcStatus, starknetTokens } from "@/lib/server/starknet/router";
import { readJsonCapped, callerIp, apiFail } from "@/lib/server/apiError";
import { cctpBurn, cctpMintCall, cctpRelay } from "@/lib/server/starknet/cctp";
import { rateLimit } from "@/lib/server/comments";
import { memo, rankInto, withDeadline } from "@/lib/starknet/bridgeRank";
import { revaluePlan } from "@/lib/server/starknet/outputValue";
import { stageBuyRefusal } from "@/lib/server/starknet/launchStage";

// The same plan within 15 s (typing pauses, re-renders, two tabs) is answered once; the default
// route is re-picked by total cost incl. waiting time (lib/starknet/bridgeRank.ts); and no plan
// waits on a stalled provider for more than 20 s.
/** LI.FI chains with no route into Starknet: every ~$25 plan from them failed on 2026-12-17 (stables and majors,
 *  retried slowly). Owner 2026-12-17: "yes remove the dead chains" - not offered rather than failing at the end.
 *  0G, Arbitrum Nova (apart from Arbitrum One, which works), Etherlink, Flow, Fraxtal, Fuse, Somnia, Vana, Viction, XDC. */
const NO_STARKNET_ROUTE = new Set([16661, 42170, 42793, 747, 252, 122, 5031, 1480, 88, 50]);

const planOnce = memo<Awaited<ReturnType<typeof planRoutes>>>(15_000);
const PLAN_DEADLINE_MS = 20_000;
const planKey = (p: Record<string, unknown>) => JSON.stringify(["from", "token", "amount", "to", "starknetAddress", "evmAddress", "solanaAddress", "refuel"].map((k) => p?.[k] ?? null));

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";
export const maxDuration = 60;

// GET ?chains=1                      -> every source chain (~80) with logos
// GET ?tokens=<chainKey>[&q=]        -> that chain's tokens with logos (any token; bridgeable first)
// GET ?starknet=1[&q=]               -> Starknet tokens to receive (~2,500)
// GET ?cctpStatus=<burnTx>&domain=&starknet= -> a CCTP transfer: pending / ready (+ the checked mint call) / minted
// POST { cctpBurn } / { cctpRelay } -> the burn to sign (Circle's current fee) / the relayer submits the mint
// GET ?balance=<chainKey>&token=&owner= -> the sender's balance there (+ gas to keep, native)
// GET ?srcStatus=<id>&provider=&from=&to= -> a source-chain swap/hop's progress
// POST { plan: {...} }               -> routes, best price first
// POST { src: {...} }                -> a source leg's CHECKED transactions, fetched fresh
export async function GET(req: Request) {
  if (!rateLimit(`sn:route:r:${callerIp(req)}`, 240, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
  const u = new URL(req.url).searchParams;
  try {
    if (u.get("chains")) return NextResponse.json({ chains: (await sourceChains()).list.filter((c) => !(c.chainId && NO_STARKNET_ROUTE.has(c.chainId))) }, { headers: { "cache-control": "public, max-age=0, s-maxage=600, stale-while-revalidate=3600" } });
    if (u.get("tokens")) return NextResponse.json({ tokens: await chainTokens(u.get("tokens")!, u.get("q") ?? "") }, { headers: { "cache-control": "public, max-age=0, s-maxage=600, stale-while-revalidate=3600" } });
    if (u.get("starknet")) return NextResponse.json({ tokens: await starknetTokens(u.get("q") ?? "") }, { headers: { "cache-control": "public, max-age=0, s-maxage=600, stale-while-revalidate=3600" } });
    if (u.get("cctpStatus")) return NextResponse.json(await cctpMintCall({ tx: u.get("cctpStatus"), domain: u.get("domain"), starknet: u.get("starknet") }));
    if (u.get("balance")) return NextResponse.json(await sourceBalance({ chain: u.get("balance"), token: u.get("token"), owner: u.get("owner") }));
    if (u.get("srcStatus")) return NextResponse.json(await srcStatus({ provider: u.get("provider"), id: u.get("srcStatus"), fromChainId: u.get("from"), toChainId: u.get("to") }));
    return NextResponse.json({ error: "nothing asked" }, { status: 400 });
  } catch (e) {
    return apiFail("starknet route", e);
  }
}

export async function POST(req: Request) {
  if (!rateLimit(`sn:route:w:${callerIp(req)}`, 60, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
  try {
    const body = (await readJsonCapped(req, 4_096)) ?? {};
    if (body.plan) {
      // staged access: a cross-chain buy INTO a launch not yet open to the receiving wallet is not planned
      const staged = await stageBuyRefusal(body.plan?.to, body.plan?.starknetAddress);
      if (staged) return NextResponse.json({ error: staged, staged: true }, { status: 403 });
      // A plan quotes Layerswap (its keyless budget is shared by every caller): 30 a minute per connection on top of
      // the overall limit; the same plan within 15 s is joined (planOnce) and doesn't spend a quote.
      if (!rateLimit(`sn:route:plan:${callerIp(req)}`, 30, 60_000)) return NextResponse.json({ error: "too many bridge requests from this connection - wait a minute and try again", code: "RATE_LIMITED" }, { status: 429 });
      const plan = await planOnce(planKey(body.plan), () => withDeadline(planRoutes(body.plan), PLAN_DEADLINE_MS, "the bridges are slow to answer - try again").then(revaluePlan).then((r) => ({ ...r, routes: rankInto(r.routes) })));
      return NextResponse.json(plan);
    }
    if (body.src) return NextResponse.json(await srcLeg(body.src));
    if (body.cctpBurn) return NextResponse.json(await cctpBurn(body.cctpBurn));
    if (body.cctpRelay) {
      // The relayer pays gas for every mint: a limit shared across both machines, on top of the route's own.
      if (!(await rateLimitShared(`sn:cctp-relay:${callerIp(req)}`, 10))) return NextResponse.json({ error: "slow down" }, { status: 429 });
      return NextResponse.json(await cctpRelay(body.cctpRelay));
    }
    return NextResponse.json({ error: "nothing asked" }, { status: 400 });
  } catch (e) {
    return apiFail("starknet route", e);
  }
}
