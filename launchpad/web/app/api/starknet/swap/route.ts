import { NextResponse } from "next/server";
import { planSwap } from "@/lib/server/starknet/swap";
import { readJsonCapped, callerIp, apiFail } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { coalesced, envInt, gateOrWait, jsonBody } from "@/lib/server/loadShed";
import { stageBuyRefusal } from "@/lib/server/starknet/launchStage";
import { curveOnPad, explainNoRoute, markRouted, noRouteAsSlow, planWithRetry } from "@/lib/server/starknet/swapRescue";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

/** planSwap, remembering the pair once it routes; a "no route" for a pair that routed recently is a slow network (503,
 *  planned once more), never a final "no route" (lib/server/starknet/swapRescue.ts noRouteAsSlow). */
async function planRouted(r: Record<string, unknown>, bridgeFee: boolean) {
  try {
    const p = await planSwap(r as Parameters<typeof planSwap>[0], bridgeFee ? { bridgeFee: true } : {});
    markRouted(r.sell, r.buy);
    return p;
  } catch (e) {
    throw noRouteAsSlow(e, r.sell, r.buy);
  }
}

// POST { taker, sell, buy, amount, slippageBps?, purpose? } -> the best route's calls, dry-run, with the
// minimum the chain will enforce. Nothing is sent.
export async function POST(req: Request) {
  if (!rateLimit(`sn:swap:${callerIp(req)}`, 60, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
  let body: unknown = null;
  try {
    body = await readJsonCapped(req, 2_048);
    // `purpose: "bridge-in"`: a bridge's arrival swap, which carries that bridge's one fee at the
    // bridge rate (what the bridge quoted) instead of the app swap fee. It can only select the
    // bridge rate, never lower a fee: anything else is an ordinary swap at the app rate.
    const bridgeFee = !!body && typeof body === "object" && (body as { purpose?: unknown }).purpose === "bridge-in";
    const r = (body ?? {}) as Record<string, unknown>;
    // staged access (flag-dark): a launch not yet open to everyone is planned only for its creator / $STARKPAD holders.
    // STARKPad's own planner only: the pool itself is public on chain.
    const staged = await stageBuyRefusal(r.buy, r.taker);
    if (staged) return NextResponse.json({ error: staged, staged: true }, { status: 403, headers: { "cache-control": "no-store" } });
    if (r.quoteOnly === true) {
      // Capacity pass 2026-12-07: a quote fans out to AVNU, Ekubo and the RPC. The SAME quote asked again within 2 s
      // (re-renders, the 15 s requote of an open box, a double click) shares one plan; and at most
      // STARKNET_QUOTE_MAX_INFLIGHT distinct quotes run at once. Past that a quote waits up to 1.5 s for a slot and
      // then runs anyway: a quote is never refused (owner rule; audit 2026-12-07 A1 - a 503 here failed every joined
      // viewer and the box showed an error). Plans to SIGN are never shared and never gated here.
      const key = JSON.stringify([r.taker, r.sell, r.buy, r.amount, r.slippageBps ?? null, bridgeFee]);
      return jsonBody(await coalesced(`snquote:${key}`, 2_000, async () => {
        // (only a quote that actually runs takes a slot: callers joining a running one wait on it for free)
        const release = await gateOrWait("starknet-quote", envInt("STARKNET_QUOTE_MAX_INFLIGHT", 48), 1_500);
        // (a transient failure - no node answered, every leg timed out - is planned once more: lib/server/starknet/swapRescue.ts)
        try { return await planWithRetry(() => planRouted(r, bridgeFee)); } finally { release(); }
      }), "no-store");
    }
    return NextResponse.json(await planWithRetry(() => planRouted((body ?? {}) as Record<string, unknown>, bridgeFee)), { headers: { "cache-control": "no-store" } });
  } catch (e0) {
    // "no route" for a token still on its STARKPad bonding curve: say where it trades (and which token), not a blank box
    const b = (body ?? {}) as Record<string, unknown>;
    const e = (await explainNoRoute(e0, b.sell, b.buy, curveOnPad).catch(() => e0)) as { curveToken?: string };
    return apiFail("starknet swap", e, e?.curveToken ? { curveToken: e.curveToken } : {});
  }
}
