import { NextResponse } from "next/server";
import { apiFail, callerIp, readJsonCapped } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { LIVE_ORDERS_ENABLED } from "@/lib/live/flag";
import { conditionAuthorized } from "@/lib/server/live/conditionAuth";
import { snConditionAuthorized } from "@/lib/server/starknet/conditions";
import { snKey } from "@/lib/starknet/conditions";
import { addSubscription, removeSubscription, validSubscription, vapidKeys } from "@/lib/server/push/push";

// Browser push for order alerts (the watcher pushes when one of your watched orders triggers).
// GET  -> {publicKey} (the VAPID applicationServerKey)
// POST {maker, action:"subscribe", subscription} | {maker, action:"unsubscribe", endpoint}
//      (a sign-in session or the order capability for `maker`)
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

const off = () => NextResponse.json({ error: "not found" }, { status: 404 });

export async function GET(req: Request) {
  if (!LIVE_ORDERS_ENABLED) return off();
  try {
    if (!rateLimit(`push:${callerIp(req)}`, 30)) return NextResponse.json({ error: "Too many requests." }, { status: 429 });
    return NextResponse.json({ publicKey: (await vapidKeys()).publicKey });
  } catch (e) {
    return apiFail("push key", e);
  }
}

export async function POST(req: Request) {
  if (!LIVE_ORDERS_ENABLED) return off();
  try {
    if (!rateLimit(`push-post:${callerIp(req)}`, 10)) return NextResponse.json({ error: "Too many requests." }, { status: 429 });
    const b = await readJsonCapped(req, 4096);
    // Same authority as managing the orders themselves: a sign-in session or the order capability.
    // Arc/EVM makers: their order capability; Starknet makers: the SNIP-12 order capability (keyed like their orders)
    const who = typeof b.maker !== "string" ? ""
      : /^0x[0-9a-fA-F]{40}$/.test(b.maker) ? ((await conditionAuthorized(req, b.maker)) ? b.maker.toLowerCase() : "")
      : snKey(b.maker) && (await snConditionAuthorized(req, b.maker)) ? snKey(b.maker) : "";
    if (!who) return NextResponse.json({ error: "Sign in to turn on alerts." }, { status: 401 });
    if (b.action === "subscribe") {
      if (!validSubscription(b.subscription)) return NextResponse.json({ error: "Bad push subscription." }, { status: 400 });
      return NextResponse.json({ ok: true, devices: await addSubscription(who, b.subscription) });
    }
    if (b.action === "unsubscribe") {
      if (typeof b.endpoint !== "string") return NextResponse.json({ error: "Send the endpoint." }, { status: 400 });
      await removeSubscription(who, b.endpoint);
      return NextResponse.json({ ok: true });
    }
    return NextResponse.json({ error: "action: 'subscribe' or 'unsubscribe'." }, { status: 400 });
  } catch (e) {
    return apiFail("push", e);
  }
}
