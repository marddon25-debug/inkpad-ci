import { NextResponse } from "next/server";
import { apiFail } from "@/lib/server/apiError";
import { starknetKeeperTick } from "@/lib/server/starknet/keeper";

// Internal: one Starknet auto-distribute pass. Driven ONLY by the in-process pinger (lib/server/dividendKeeperBoot.ts)
// via the same per-process secret header as Arc's keeper, never by an outside caller.
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";
export const maxDuration = 180;

export async function POST(req: Request) {
  const secret = process.env.DIVIDEND_TICK_SECRET;
  const got = req.headers.get("x-internal-tick");
  if (!secret || !got || got !== secret) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  try {
    return NextResponse.json({ ok: true, ...(await starknetKeeperTick()) });
  } catch (e) {
    return apiFail("starknet:keeper", e);
  }
}
