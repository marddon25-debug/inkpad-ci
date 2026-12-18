import { NextResponse } from "next/server";
import { CHART_TF, chartPoolOf, chartPoolsOf, chartQuoteOf, starknetCandles, type ChartTf } from "@/lib/server/starknet/chart";
import { apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { clampOutlierCandles } from "@/lib/chartOutliers";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// GET ?token=0x..&tf=15m -> { candles } in USD (Ekubo history + the real pools' on-chain fills); `pool` the price pool,
// `pools` the real pools whose fills the page folds into its newest candles (lib/starknet/poolSet.ts).
export async function GET(req: Request) {
  if (!rateLimit(`sn:chart:${callerIp(req)}`, 120, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
  try {
    const u = new URL(req.url);
    const token = u.searchParams.get("token") ?? "";
    const tf = (u.searchParams.get("tf") ?? "15m") as ChartTf;
    if (!/^0x[0-9a-fA-F]{1,64}$/.test(token) || !Object.hasOwn(CHART_TF, tf)) return NextResponse.json({ error: "bad request" }, { status: 400 });
    // (one bad print never scales the chart: lib/chartOutliers.ts)
    const candles = clampOutlierCandles(await starknetCandles(token, tf));
    // An empty answer (nothing read yet) is never cached at the edge: the next poll asks again.
    const cache = candles.length ? "public, max-age=0, s-maxage=20, stale-while-revalidate=300" : "no-store";
    return NextResponse.json({ tf, candles, quote: chartQuoteOf(token) ?? null, pool: chartPoolOf(token) ?? null, pools: chartPoolsOf(token) ?? null }, { headers: { "cache-control": cache } });
  } catch (e) {
    return apiFail("starknet chart", e);
  }
}
