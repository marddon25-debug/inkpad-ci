import { NextResponse } from "next/server";
import { stockRouteBConfig, stockRouteBEnabled, stockRouteBRescue } from "@/lib/server/starknet/stockRouteB";
import { apiFail, callerIp, readJsonCapped } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// STARKPad stock route B, GET /rescue/:hash?action=pay&payTo=0x..[&seq=] or POST {action:"layerswap"[, seq]} (design §5.7,
// §11.2): the user's own rescue request as exactly ONE Starknet call, mailbox.dispatch(4663, route, body, fee 0,
// Some(empty), Some(ZeroFeeHook)). The browser rebuilds the body from its saved order and refuses anything else. When
// the Layerswap action can't run, the 409 / 503 answer carries `holding`: where the money is, in plain words, with the
// swap id and Layerswap's support path when Layerswap holds it. DARK: 404 unless STARKNET_STOCK_ROUTE_B=1 and
// stockRouteB.json holds a deployed route.
export async function GET(req: Request, { params }: { params: Promise<{ hash: string }> }) {
  if (!stockRouteBEnabled() || !stockRouteBConfig()) return NextResponse.json({ error: "Not found." }, { status: 404 });
  if (!rateLimit(`sn:srb:rescue:${callerIp(req)}`, 30, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
  try {
    const { hash } = await params;
    const u = new URL(req.url);
    const q = { action: u.searchParams.get("action"), payTo: u.searchParams.get("payTo"), seq: u.searchParams.get("seq") };
    // audit L4: the Layerswap action creates a Layerswap swap and a store row, so it is never served to a GET
    if (q.action === "layerswap") return NextResponse.json({ error: "Send the Layerswap rescue as a POST." }, { status: 405, headers: { allow: "POST", "cache-control": "no-store" } });
    return NextResponse.json(await stockRouteBRescue(hash, q), { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return apiFail("starknet stock route b rescue", e, (e as { data?: Record<string, unknown> })?.data ?? {});
  }
}

/** POST {action: "layerswap"[, seq]} (audit L4): the one rescue action with a side effect (a Layerswap swap, reused
 *  for the box while it still fits: lsRescueSwap). Tighter limit than the read-only GET. */
export async function POST(req: Request, { params }: { params: Promise<{ hash: string }> }) {
  if (!stockRouteBEnabled() || !stockRouteBConfig()) return NextResponse.json({ error: "Not found." }, { status: 404 });
  if (!rateLimit(`sn:srb:rescue:ls:${callerIp(req)}`, 10, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
  try {
    const { hash } = await params;
    const body = ((await readJsonCapped(req, 2_000)) ?? {}) as { action?: unknown; seq?: unknown };
    if (body.action !== "layerswap") return NextResponse.json({ error: "Send action layerswap." }, { status: 400 });
    const seq = typeof body.seq === "string" || typeof body.seq === "number" ? String(body.seq) : null;
    return NextResponse.json(await stockRouteBRescue(hash, { action: "layerswap", payTo: null, seq }), { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return apiFail("starknet stock route b rescue", e, (e as { data?: Record<string, unknown> })?.data ?? {});
  }
}
