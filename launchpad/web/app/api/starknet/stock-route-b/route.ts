import { NextResponse } from "next/server";
import {
  loadRouteBOrder, routeBUserOrders, routeBView, stockRouteBConfig, stockRouteBConfirm, stockRouteBEnabled, stockRouteBHealth, stockRouteBOrder,
  stockRouteBBuyMax, stockRouteBQuote, stockRouteBSafety, stockRouteBSubmitted, stockRouteBTick,
} from "@/lib/server/starknet/stockRouteB";
import { assertRouteBAccess, routeBAccess } from "@/lib/server/starknet/stockRouteBGuard";
import { FINAL_STATES } from "@/lib/starknet/stockRouteB";
import { apiFail, callerIp, readJsonCapped } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// STARKPad stock route B (lib/server/starknet/stockRouteB.ts). DARK: every answer is 404 unless STARKNET_STOCK_ROUTE_B=1
// and lib/starknet/stockRouteB.json holds a deployed route.
// GET  ?health=1                  -> flag, deployment, keeper, and stage 0's status (validator freshness per lane in
//                                    plain words, "-" = unknown; whether new orders are held; the access stage)
// GET  ?access=1[&user=0x<Starknet>] -> may this caller trade: the region (CF-IPCountry, checked here on the server) and
//                                    the access stage (owner allowlist / $STARKPAD holders / public), with the plain reason
// quote and confirm are refused (403, the plain reason) for a blocked region or a wallet outside the current stage;
// confirm also needs ack: true (the not-a-US-person notice). Orders already made are never blocked from finishing.
// GET  ?order=0x<hash>            -> the order's status timeline (showRow only with the Starknet success receipt)
// GET  ?user=0x<Starknet>         -> that account's recent orders (and nudges unfinished ones on); an order nobody
//                                    signed yet is not listed (its hash stays with the page that made it)
// POST {action:"quote", side, ticker, amount, slippageBps?}                -> preview (no swap created)
// POST {action:"confirm", side, ticker, amount, snUser, salt, slippageBps?} -> order + Layerswap swap + box + exact calls
// POST {action:"submitted", hash, snTx}                                   -> hint: the wallet sent it (a candidate only:
//                                                                            the keeper reads Starknet, the hint decides nothing)
// POST {action:"tick", hash}                                              -> moves the order on (idempotent)
const NO_STORE = { headers: { "cache-control": "no-store" } };
const off = () => !stockRouteBEnabled() || !stockRouteBConfig();
const notFound = () => NextResponse.json({ error: "Not found." }, { status: 404 });
// Keeper passes started by requests (audit M2): a budget per caller beside the per-order pace the keeper itself keeps
// (one pass per order per second). Over it the caller still gets its answers; they just start no pass.
const TICKS_PER_MIN = 90;
// In the web role (STOCK_ROUTE_B_ROLE=web) stockRouteBTick steps nothing: the keeper worker steps every order.
/** Quotes and confirms per IP a minute (owner 2026-12-14: no cool-down between trades; the page re-quotes every 15 s
 *  and on each keystroke pause, and a few orders in a row must never meet "slow down"). Was 30. */
const QUOTES_PER_MIN = 120;
const mayTick = (req: Request) => rateLimit(`sn:srb:tick:${callerIp(req)}`, TICKS_PER_MIN, 60_000);
const snUserOf = (v: unknown) => (typeof v === "string" && /^0x[0-9a-fA-F]{1,64}$/.test(v) ? v : null);

export async function GET(req: Request) {
  if (off()) return notFound();
  if (!rateLimit(`sn:srb:${callerIp(req)}`, 240, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
  try {
    const u = new URL(req.url);
    if (u.searchParams.get("health") === "1") return NextResponse.json({ ...stockRouteBHealth(), ...(await stockRouteBSafety()), ...(await stockRouteBBuyMax()) }, NO_STORE);
    if (u.searchParams.get("access") === "1") return NextResponse.json(await routeBAccess(req.headers, snUserOf(u.searchParams.get("user"))), NO_STORE);
    const h = u.searchParams.get("order");
    if (h) {
      const o = await stockRouteBOrder(h);
      if (!FINAL_STATES.has(o.state) && mayTick(req)) void stockRouteBTick(o.hash).catch(() => {});
      return NextResponse.json(routeBView(o), NO_STORE);
    }
    const user = u.searchParams.get("user");
    if (user) {
      const orders = await routeBUserOrders(user);
      for (const o of orders.filter((x) => !x.final).slice(0, 3)) if (mayTick(req)) void stockRouteBTick(o.hash).catch(() => {});
      return NextResponse.json({ orders }, NO_STORE);
    }
    return NextResponse.json({ error: "Send health=1, order or user." }, { status: 400 });
  } catch (e) {
    return apiFail("starknet stock route b", e);
  }
}

export async function POST(req: Request) {
  if (off()) return notFound();
  let body: { action?: string; hash?: string; snUser?: unknown; ack?: unknown } | null;
  try { body = (await readJsonCapped(req, 8_000)) as typeof body; } catch (e) { return apiFail("starknet stock route b", e); }
  const a = body?.action;
  const cheap = a === "tick" || a === "submitted";
  if (!rateLimit(`sn:srb:${cheap ? "t" : "q"}:${callerIp(req)}`, cheap ? 240 : QUOTES_PER_MIN, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
  try {
    // web audit M8: region and stage are decided HERE, from the request, before anything is quoted or made
    if (a === "quote") {
      await assertRouteBAccess(req.headers, snUserOf(body?.snUser));
      return NextResponse.json(await stockRouteBQuote(body), NO_STORE);
    }
    if (a === "confirm") {
      await assertRouteBAccess(req.headers, snUserOf(body?.snUser), { ack: body?.ack, needAck: true });
      return NextResponse.json(await stockRouteBConfirm(body, callerIp(req)), NO_STORE);
    }
    if (a === "submitted") {
      const view = await stockRouteBSubmitted(body);
      if (mayTick(req)) void stockRouteBTick(view.hash).catch(() => {}); // the keeper checks the hint on Starknet
      return NextResponse.json(view, NO_STORE);
    }
    if (a === "tick" && /^0x[0-9a-fA-F]{64}$/.test(String(body?.hash))) {
      if (!(await loadRouteBOrder(String(body!.hash)))) return NextResponse.json({ error: "No such order." }, { status: 404 });
      if (!mayTick(req)) return NextResponse.json(routeBView((await loadRouteBOrder(String(body!.hash)))!), NO_STORE);
      return NextResponse.json(await stockRouteBTick(String(body!.hash)), NO_STORE);
    }
    return NextResponse.json({ error: "Send action quote, confirm, submitted or tick." }, { status: 400 });
  } catch (e) {
    return apiFail("starknet stock route b", e);
  }
}
