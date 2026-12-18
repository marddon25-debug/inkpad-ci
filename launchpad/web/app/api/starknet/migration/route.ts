import { NextResponse } from "next/server";
import { apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { migrationAccount, migrationStatus } from "@/lib/server/starknet/migration";
import { snAddress } from "@/lib/starknet/encode";
import { STARKPAD_MIGRATE } from "@/lib/starknet/migration/flag";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// $STARKPAD migration v3 (page /starknet/migrate). DARK: 404 unless NEXT_PUBLIC_STARKPAD_MIGRATE=1. Reads only.
// GET ?address=0x..  -> { live, ready, snapshotBlock, inSnapshot, entitled, proof, claimed, oldBalance }
//                       (the proof comes from the static snapshot file, checked against its root before it is returned)
// GET                -> { live, ready, now, config, snapshot, setup, totals, windows, pendingOld, checks }
export async function GET(req: Request) {
  if (!STARKPAD_MIGRATE) return NextResponse.json({ error: "not found" }, { status: 404 });
  const ip = callerIp(req);
  if (!rateLimit(`sn:migration:${ip}`, 90, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
  try {
    const raw = new URL(req.url).searchParams.get("address");
    if (raw !== null) {
      const address = snAddress(raw);
      // (never echo what was typed)
      if (!address) return NextResponse.json({ error: "bad address" }, { status: 400 });
      // up to two chain reads per call: its own, lower budget
      if (!rateLimit(`sn:migration:addr:${ip}`, 30, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
      return NextResponse.json(await migrationAccount(address), { headers: { "cache-control": "no-store" } });
    }
    return NextResponse.json(await migrationStatus(), { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return apiFail("starknet migration", e);
  }
}
