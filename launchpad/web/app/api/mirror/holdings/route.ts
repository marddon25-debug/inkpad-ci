import { NextResponse } from "next/server";
import { arcHoldings } from "@/lib/server/mirrorHoldings";
import { callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

/** GET ?address=<Arc wallet>[&extra=0x..,0x..] -> { holdings } (lib/server/mirrorHoldings.ts). Read-only. */
export async function GET(req: Request) {
  if (!rateLimit(`mirror:holdings:${callerIp(req)}`, 30, 60_000)) return NextResponse.json({ error: "Too many requests." }, { status: 429 });
  const u = new URL(req.url);
  const address = u.searchParams.get("address") ?? "";
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) return NextResponse.json({ error: "bad address" }, { status: 400 });
  const extra = (u.searchParams.get("extra") ?? "").split(",").filter(Boolean);
  try {
    return NextResponse.json(await arcHoldings(address as `0x${string}`, extra), { headers: { "cache-control": "no-store" } });
  } catch {
    return NextResponse.json({ error: "Couldn't read the wallet on Arc right now." }, { status: 503 });
  }
}
