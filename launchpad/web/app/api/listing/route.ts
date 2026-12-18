import { NextResponse } from "next/server";
import { apiFail, callerIp, readJsonCapped } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { agentTexts, draft, kick, listForOwner, markRefund, order, ordersFor, packagesFor, setSite } from "@/lib/server/listing/orders";

export const dynamic = "force-dynamic";
// CACHE DIRECTIVE, NOT A PREFERENCE: see app/api/kyc-fee/route.ts. Every receipt read this route
// makes must be a fresh read.
export const fetchCache = "force-no-store";

/**
 * "Get listed" (lib/server/listing/orders.ts).
 *
 * GET  ?action=orders&chain=&token=                 public: the token's orders and per-site status
 * GET  ?action=packages&id=                          the ready-to-send packages of an order
 * POST {action:"draft", chain, token, details?, addons?}     free: gathered data + every package + the price
 * POST {action:"agent", chain, token, details?, sites}    free: the agent's application text per picked site
 * POST {action:"order", chain, token, details, addons, digest, txHash, confirm:true}   verify the payment, open the order
 * POST {action:"list", owner, issuedAt, signature}            owner only: every order with contacts
 * POST {action:"site", id, site, state, note, owner, signature}   owner only: record a site's outcome / an add-on purchase
 * POST {action:"refund", id, txHash, owner, signature}        owner only: record a refund paid
 */
export async function GET(req: Request) {
  if (!rateLimit(`listing:get:${callerIp(req)}`, 90)) return NextResponse.json({ error: "Too many requests." }, { status: 429 });
  const u = new URL(req.url);
  kick();
  try {
    const action = u.searchParams.get("action") ?? "orders";
    if (action === "orders") {
      return NextResponse.json({ orders: await ordersFor(u.searchParams.get("chain") ?? "", u.searchParams.get("token") ?? "") }, { headers: { "cache-control": "no-store" } });
    }
    if (action === "packages") {
      return NextResponse.json(await packagesFor(u.searchParams.get("id") ?? ""), { headers: { "cache-control": "no-store" } });
    }
    return NextResponse.json({ error: "unknown action" }, { status: 400 });
  } catch (e) {
    return apiFail("listing", e);
  }
}

export async function POST(req: Request) {
  const ip = callerIp(req);
  try {
    const b = await readJsonCapped(req, 98_304);
    const action = String(b?.action ?? "");
    if (action === "draft") {
      if (!rateLimit(`listing:draft:${ip}`, 30)) return NextResponse.json({ error: "Slow down." }, { status: 429 });
      return NextResponse.json(await draft(b), { headers: { "cache-control": "no-store" } });
    }
    if (action === "agent") {
      if (!rateLimit(`listing:agent:${ip}`, 20)) return NextResponse.json({ error: "Slow down." }, { status: 429 });
      return NextResponse.json(await agentTexts(b), { headers: { "cache-control": "no-store" } });
    }
    if (action === "order") {
      if (!rateLimit(`listing:order:${ip}`, 10)) return NextResponse.json({ error: "Slow down." }, { status: 429 });
      return NextResponse.json(await order(b));
    }
    if (action === "list") {
      if (!rateLimit(`listing:list:${ip}`, 30)) return NextResponse.json({ error: "Slow down." }, { status: 429 });
      return NextResponse.json({ orders: await listForOwner(b) }, { headers: { "cache-control": "no-store" } });
    }
    if (action === "site") {
      if (!rateLimit(`listing:site:${ip}`, 60)) return NextResponse.json({ error: "Slow down." }, { status: 429 });
      return NextResponse.json(await setSite(b));
    }
    if (action === "refund") {
      if (!rateLimit(`listing:refund:${ip}`, 20)) return NextResponse.json({ error: "Slow down." }, { status: 429 });
      return NextResponse.json(await markRefund(b));
    }
    return NextResponse.json({ error: "unknown action" }, { status: 400 });
  } catch (e) {
    return apiFail("listing", e);
  }
}
