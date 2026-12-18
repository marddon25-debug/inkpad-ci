import { NextResponse } from "next/server";
import { sweepOnce } from "@/lib/server/cctpQueue";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";
export const maxDuration = 60;

// The cron entry point for the bridge's auto-finalize queue, as its OWN path rather than
// `/api/cctp?action=sweep`: a Vercel cron `path` is a plain path, and whether a query string
// survives it is not something worth betting an unattended mint on.
//
// Authenticated with CRON_SECRET (Vercel sends `Authorization: Bearer $CRON_SECRET`). Required
// in production - an open sweep endpoint lets anyone drive the relayer's spend and Circle's
// rate limit. Outside production it is open, because the in-process sweeper already runs and a
// manual hit only helps debugging.
export async function GET(req: Request) {
  const secret = (process.env.CRON_SECRET ?? "").trim();
  const authed = !!secret && req.headers.get("authorization") === `Bearer ${secret}`;
  if (!authed && process.env.NODE_ENV === "production") {
    return NextResponse.json({ error: "Not allowed." }, { status: 403, headers: { "Cache-Control": "no-store" } });
  }
  return NextResponse.json(await sweepOnce(), { headers: { "Cache-Control": "no-store" } });
}
