import { NextResponse } from "next/server";
import { stockRouteBuyQuote, stockRouteLive, stockRouteSellQuote, stockRouteTick, userOrders } from "@/lib/server/starknet/stockRoute";
import { callerIp, apiFail, readJsonCapped } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// Direct Uni stocks on Starknet (lib/server/starknet/stockRoute.ts): no reserve, the Arc instant route per order.
// GET  ?live=1                      -> { live }
// GET  ?user=0x… (Starknet)         -> that account's recent orders
// POST {action:"buy", snUser, token, usdcIn, ref?}  -> the ONE Starknet multicall + what lands
// POST {action:"sell", snUser, token, amount}       -> the ONE Starknet multicall + what lands
// POST {action:"tick", id}                          -> moves the order on (idempotent; the page polls it)
const NO_STORE = { headers: { "cache-control": "no-store" } };

export async function GET(req: Request) {
  if (!rateLimit(`sn:sroute:${callerIp(req)}`, 120, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
  try {
    const u = new URL(req.url);
    if (u.searchParams.get("live") === "1") return NextResponse.json({ live: stockRouteLive() }, NO_STORE);
    const user = u.searchParams.get("user");
    if (user) {
      const orders = await userOrders(user);
      // the page's order list also nudges unfinished orders on (each tick is idempotent and single-flight)
      for (const o of orders.filter((x) => !["done", "refunded", "returned"].includes(x.stage) && Date.now() - x.created < 7 * 86_400_000).slice(0, 3)) void stockRouteTick(o.id).catch(() => {});
      return NextResponse.json({ orders }, NO_STORE);
    }
    return NextResponse.json({ error: "Send live=1 or user." }, { status: 400 });
  } catch (e) {
    return apiFail("starknet stock route", e);
  }
}

export async function POST(req: Request) {
  let body: { action?: string; id?: string } | null;
  try { body = (await readJsonCapped(req, 8_000)) as typeof body; } catch (e) { return apiFail("starknet stock route", e); }
  const tick = body?.action === "tick";
  if (!rateLimit(`sn:sroute:${tick ? "t" : "q"}:${callerIp(req)}`, tick ? 240 : 30, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
  try {
    if (body?.action === "buy") return NextResponse.json(await stockRouteBuyQuote(body), NO_STORE);
    if (body?.action === "sell") return NextResponse.json(await stockRouteSellQuote(body), NO_STORE);
    if (tick && /^0x[0-9a-f]{32}$/.test(String(body?.id))) return NextResponse.json(await stockRouteTick(String(body!.id)), NO_STORE);
    return NextResponse.json({ error: "Send action buy, sell or tick." }, { status: 400 });
  } catch (e) {
    return apiFail("starknet stock route", e);
  }
}
