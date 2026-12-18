import { NextResponse } from "next/server";
import { apiFail } from "@/lib/server/apiError";
import { keeperTick } from "@/lib/server/dividendKeeper";

// Internal: one auto-payout pass. Driven ONLY by the in-process pinger (lib/server/dividendKeeperBoot.ts)
// via a per-process secret header — never by an outside caller.
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";
export const maxDuration = 180;

export async function POST(req: Request) {
  const secret = process.env.DIVIDEND_TICK_SECRET;
  const got = req.headers.get("x-internal-tick");
  if (!secret || !got || got !== secret) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  try {
    return NextResponse.json({ ok: true, ...(await keeperTick()) });
  } catch (e) {
    return apiFail("dividends:keeper", e);
  }
}
