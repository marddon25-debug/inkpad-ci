import { NextResponse } from "next/server";
import { apiFail } from "@/lib/server/apiError";
import { twapKeeperTick } from "@/lib/server/twapOnchain";

// Internal: one tab-closed TWAP keeper pass. Driven ONLY by the in-process pinger (lib/server/twapOnchainBoot.ts) via a
// per-process secret header, never by an outside caller.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";
export const maxDuration = 180;

export async function POST(req: Request) {
  const secret = process.env.TWAP_TICK_SECRET;
  const got = req.headers.get("x-internal-tick");
  if (!secret || !got || got !== secret) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  try { return NextResponse.json({ ok: true, ...(await twapKeeperTick()) }); }
  catch (e) { return apiFail("twap:onchain:tick", e); }
}
