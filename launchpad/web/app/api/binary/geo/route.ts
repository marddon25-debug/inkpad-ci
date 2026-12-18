import { NextResponse } from "next/server";
import { BINARY_MARKETS_ENABLED } from "@/lib/binary/config";
import { countryFromHeaders, geoConfig, geoDecision } from "@/lib/binary/geo";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// GET -> { allowed, reason, country }: may this visitor see the Up / Down ticket?
// The soft geo gate (lib/binary/geo.ts). Read-only; 404 while the product flag is off.
export async function GET(req: Request) {
  if (!BINARY_MARKETS_ENABLED) return NextResponse.json({ error: "Not found." }, { status: 404 });
  const decision = geoDecision(countryFromHeaders((n) => req.headers.get(n)), geoConfig(process.env));
  return NextResponse.json(decision, { headers: { "cache-control": "private, no-store" } });
}
