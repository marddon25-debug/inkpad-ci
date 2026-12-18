import { NextResponse } from "next/server";
import { callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { radar } from "@/lib/server/radar";

export const dynamic = "force-dynamic";

/** GET -> live facts for the Chain Radar (/owner/radar). Read-only, keyless, cached in the server (lib/server/radar.ts). */
export async function GET(req: Request) {
  if (!rateLimit(`radar:${callerIp(req)}`, 40, 60_000)) return NextResponse.json({ error: "Too many requests. Try again in a minute." }, { status: 429 });
  try {
    return NextResponse.json(await radar(), { headers: { "cache-control": "private, max-age=20" } });
  } catch {
    return NextResponse.json({ error: "The radar could not be read just now." }, { status: 502 });
  }
}
