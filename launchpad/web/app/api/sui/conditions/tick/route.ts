import { NextResponse } from "next/server";
import { apiFail } from "@/lib/server/apiError";
import { tickSuiConditions } from "@/lib/server/sui/conditions";
import { LIVE_ORDERS_ENABLED } from "@/lib/live/flag";

// Internal: one Sui advanced-order watcher pass. Driven ONLY by the in-process pinger
// (lib/server/sui/conditionsBoot.ts) via a per-process secret header. It only flags; it never signs.
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

export async function POST(req: Request) {
  if (!LIVE_ORDERS_ENABLED) return NextResponse.json({ error: "not found" }, { status: 404 });
  const secret = process.env.SUI_CONDITION_TICK_SECRET;
  const got = req.headers.get("x-internal-tick");
  if (!secret || !got || got !== secret) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  try {
    return NextResponse.json({ ok: true, ...(await tickSuiConditions()) });
  } catch (e) {
    return apiFail("sui-conditions:tick", e);
  }
}
