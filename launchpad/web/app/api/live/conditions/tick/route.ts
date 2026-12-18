import { NextResponse } from "next/server";
import { apiFail } from "@/lib/server/apiError";
import { tickConditions } from "@/lib/server/live/conditions";
import { LIVE_ORDERS_ENABLED } from "@/lib/live/flag";

// Internal: the conditional-order watcher's tick. Driven ONLY by the in-process pinger
// (lib/server/live/conditionsBoot.ts) via a per-process secret header — never by an outside caller.
// One pass re-prices every armed stop/TP-SL/trailing order and flags the crossings. Non-custodial:
// it only ARMS/FLAGS, never signs or executes.
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

function authorized(req: Request): boolean {
  const secret = process.env.CONDITION_TICK_SECRET;
  if (!secret) return false; // the watcher sets this at boot; without it, refuse (fail closed)
  const got = req.headers.get("x-internal-tick");
  return !!got && got === secret;
}

export async function POST(req: Request) {
  if (!LIVE_ORDERS_ENABLED) return NextResponse.json({ error: "not found" }, { status: 404 });
  if (!authorized(req)) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  try {
    const summary = await tickConditions();
    return NextResponse.json({ ok: true, ...summary });
  } catch (e) {
    return apiFail("live-conditions:tick", e);
  }
}
