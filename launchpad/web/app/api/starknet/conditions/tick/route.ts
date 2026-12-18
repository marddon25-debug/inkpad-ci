import { NextResponse } from "next/server";
import { apiFail } from "@/lib/server/apiError";
import { tickSnConditions } from "@/lib/server/starknet/conditions";
import { LIVE_ORDERS_ENABLED } from "@/lib/live/flag";

// Internal: one Starknet advanced-order watcher pass. Driven ONLY by the in-process pinger
// (lib/server/starknet/conditionsBoot.ts) via a per-process secret header. It only flags; it never signs.
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

export async function POST(req: Request) {
  if (!LIVE_ORDERS_ENABLED) return NextResponse.json({ error: "not found" }, { status: 404 });
  const secret = process.env.SN_CONDITION_TICK_SECRET;
  const got = req.headers.get("x-internal-tick");
  if (!secret || !got || got !== secret) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  try {
    return NextResponse.json({ ok: true, ...(await tickSnConditions()) });
  } catch (e) {
    return apiFail("starknet-conditions:tick", e);
  }
}
