import { NextResponse } from "next/server";
import { apiFail, callerIp, readJsonCapped } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { fastEnv, liveInstantDeps, liveQuoteDeps } from "@/lib/server/starknet/stockFastLive";
import { instantCheck, instantHealth, instantQuote, instantResult } from "@/lib/server/starknet/stockFastInstantQuote";
import { fastHealth, fastOrder, fastQuote, fastSubmitted } from "@/lib/server/starknet/stockFastQuote";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// STARKPad stocks fast lane (design S v2; lib/server/starknet/stockFastQuote.ts). DARK: every answer is 404 unless
// STARKNET_STOCK_FAST=1, NEXT_PUBLIC_STARKNET_STOCKS_FAST=1, STARKNET_STOCK_ROUTE_B=1 and both pinned files
// (lib/starknet/stockFast.json, stockRouteB.json) hold a deployment.
// GET  ?health=1          -> { open, reason, text }: may the page offer the fast lane at all right now
// GET  ?order=0x<id>      -> the order's steps (showRow only once the fill's success receipt is accepted on L2)
// POST {action:"quote", side, ticker, user, amount, slippageBps?}
//        -> { lane:"fast", quote, eta, feeBps }  or  { lane:"standard"|"none", reason, text, retryAfterS }
//           (never a fast quote when float, gas, validator freshness, release room, caps, the price band or the
//            session rule says no; "standard" = the standard route can take the order instead)
// POST {action:"submitted", quoteId, orderId, tx} -> a hint only: the solver acts on chain events, never on this
// Instant mode (the primary path when stockFast.json pins a quoteKey and this process signs as "quoter"):
// POST {action:"instant", side, ticker, user, amount} -> { lane:"instant", wire } or { lane:"order"|"none", reason, text, retryAfterS }
// POST {action:"instant_check", quoteId, user, minOut} -> { ok:true } or { ok:false, fix:"requote"|"fallback"|"paused"|"wallet"|"unknown", text }
//        (simulates the exact two calls from the user's account; nothing is sent)
// GET  ?swap=0x<tx>&quote=0x<id> -> { status:"pending" } | { status:"done", swap } (ONLY from a success receipt carrying
//        this quote's SwapBuy / SwapSell) | { status:"reverted", fix, text }
// GET  ?health=1 also carries instant: { open, reason }
const NO_STORE = { headers: { "cache-control": "no-store" } };
const off = () => !fastEnv();
const notFound = () => NextResponse.json({ error: "Not found." }, { status: 404 });

export async function GET(req: Request) {
  if (off()) return notFound();
  try {
    const ip = callerIp(req);
    if (!rateLimit(`sn:fast:get:${ip}`, 240, 60_000)) return NextResponse.json({ error: "Too many requests: try again shortly." }, { status: 429, ...NO_STORE });
    const url = new URL(req.url), d = liveQuoteDeps(req.headers, ip);
    const swap = url.searchParams.get("swap");
    if (swap) return NextResponse.json(await instantResult(liveInstantDeps(req.headers, ip), url.searchParams.get("quote"), swap), NO_STORE);
    const order = url.searchParams.get("order");
    if (order) {
      const v = await fastOrder(d, order);
      return v ? NextResponse.json({ order: v }, NO_STORE) : NextResponse.json({ error: "Unknown order." }, { status: 404, ...NO_STORE });
    }
    const [h, instant] = await Promise.all([fastHealth(d), instantHealth(liveInstantDeps(req.headers, ip)).catch(() => ({ open: false, reason: "instant_off" }))]);
    return NextResponse.json({ ...h, instant }, NO_STORE);
  } catch (e) {
    return apiFail("starknet/stock-fast", e);
  }
}

export async function POST(req: Request) {
  if (off()) return notFound();
  try {
    const ip = callerIp(req);
    if (!rateLimit(`sn:fast:post:${ip}`, 60, 60_000)) return NextResponse.json({ error: "Too many requests: try again shortly." }, { status: 429, ...NO_STORE });
    const body = await readJsonCapped(req, 4096);
    const d = liveQuoteDeps(req.headers, ip);
    if (body?.action === "quote") return NextResponse.json(await fastQuote(d, body), NO_STORE);
    if (body?.action === "submitted") return NextResponse.json(await fastSubmitted(d, body), NO_STORE);
    if (body?.action === "instant") return NextResponse.json(await instantQuote(liveInstantDeps(req.headers, ip), body), NO_STORE);
    if (body?.action === "instant_check") return NextResponse.json(await instantCheck(liveInstantDeps(req.headers, ip), body), NO_STORE);
    return NextResponse.json({ error: "Unknown action." }, { status: 400, ...NO_STORE });
  } catch (e) {
    return apiFail("starknet/stock-fast", e);
  }
}
