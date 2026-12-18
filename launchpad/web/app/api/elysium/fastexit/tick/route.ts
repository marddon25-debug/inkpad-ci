import { NextResponse } from "next/server";
import { apiFail } from "@/lib/server/apiError";
import { fillerTick } from "@/lib/server/fastExitFiller";

// Internal: one pass of UniPad's fast-exit reserve (pay open orders, cancel expired ones, bring inventory home).
// Driven ONLY by the in-process pinger (lib/server/fastExitFillerBoot.ts) via a per-process secret header.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";
export const maxDuration = 180;

export async function POST(req: Request) {
  const secret = process.env.FASTEXIT_TICK_SECRET;
  const got = req.headers.get("x-internal-tick");
  if (!secret || !got || got !== secret) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  try {
    return NextResponse.json({ ok: true, ...(await fillerTick()) });
  } catch (e) {
    return apiFail("elysium:fastexit:tick", e);
  }
}
