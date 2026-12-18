import { NextResponse } from "next/server";
import { planSwap } from "@/lib/server/starknet/swap";
import { planCurveTrade } from "@/lib/server/starknet/curve";
import { readJsonCapped, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { envInt, gateOrWait } from "@/lib/server/loadShed";
import { stageBuyRefusal } from "@/lib/server/starknet/launchStage";
import { planWithRetry } from "@/lib/server/starknet/swapRescue";
import { legError, planBatchLegs, readPlanBatch } from "@/lib/server/starknet/planBatch";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// POST { legs: [{ kind: "swap", taker, sell, buy, amount, slippageBps } | { kind: "curve", taker, token, side, amount, slippageBps }] }
// -> { results: [{ ok: true, plan } | { ok: false, error }] }, in leg order. One request per bundle chunk instead of one per
// wallet (the per-wallet routes allow 60 a minute, so wallet 61 of a bundle used to fail with "slow down"). Each leg is
// planned and dry-run exactly as the single routes plan it, with its own quote and its own minimum. Nothing is sent.
export async function POST(req: Request) {
  const ip = callerIp(req);
  // 12 batches a minute and 600 legs a minute per IP; past that the caller waits (the client retries on 429).
  if (!rateLimit(`sn:planbatch:${ip}`, 12, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429, headers: { "retry-after": "5" } });
  let legs;
  try {
    legs = readPlanBatch(await readJsonCapped(req, 64_000));
  } catch (e) {
    return NextResponse.json({ error: String((e as Error)?.message ?? "bad request").slice(0, 200) }, { status: 400 });
  }
  for (let i = 0; i < legs.length; i++) {
    if (!rateLimit(`sn:planbatch:legs:${ip}`, 600, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429, headers: { "retry-after": "10" } });
  }
  // At most STARKNET_PLAN_BATCH_INFLIGHT batches run at once site-wide (each plans PLAN_BATCH_LANES legs at a time), so a
  // large bundle never starves the swap box's quotes. Past that a batch waits up to 20 s for a slot, then runs anyway.
  const release = await gateOrWait("starknet-plan-batch", envInt("STARKNET_PLAN_BATCH_INFLIGHT", 3), 20_000);
  try {
    const results = await planBatchLegs(legs, async (leg) => {
      try {
        // staged access (flag-dark): as /api/starknet/swap
        const staged = leg.kind === "curve" ? (leg.side === "buy" ? await stageBuyRefusal(leg.token, leg.taker) : "") : await stageBuyRefusal(leg.buy, leg.taker);
        if (staged) return { ok: false as const, error: staged };
        const plan = leg.kind === "curve"
          ? await planCurveTrade({ action: "trade", taker: leg.taker, token: leg.token, side: leg.side, amount: leg.amount, slippageBps: leg.slippageBps, ...(leg.ownTx === false ? { ownTx: false } : {}) })
          : await planWithRetry(() => planSwap({ taker: leg.taker, sell: leg.sell, buy: leg.buy, amount: leg.amount, slippageBps: leg.slippageBps, ...(leg.quoteOnly === true ? { quoteOnly: true } : {}) } as Parameters<typeof planSwap>[0]));
        return { ok: true as const, plan };
      } catch (e) {
        return { ok: false as const, error: legError(e) };
      }
    });
    return NextResponse.json({ results }, { headers: { "cache-control": "no-store" } });
  } finally {
    release();
  }
}

