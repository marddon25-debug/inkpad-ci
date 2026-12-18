import { NextResponse } from "next/server";
import { parseTokenMeta, saveTokenMeta } from "@/lib/server/tokenMeta";
import { siteUrl } from "@/lib/server/tokenInfo";
import { callerIp, readJsonCapped } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

/** POST { name, symbol, description, image } -> { url }: host the metadata JSON a Solana launch
 *  stores as its mint's `uri` (see lib/server/tokenMeta.ts). */
export async function POST(req: Request) {
  if (!rateLimit(`token-meta:${callerIp(req)}`, 20, 10 * 60_000)) {
    return NextResponse.json({ error: "Too many uploads - try again in a few minutes." }, { status: 429 });
  }
  try {
    const body = await readJsonCapped(req, 8 * 1024);
    const { json, id } = parseTokenMeta(body);
    await saveTokenMeta(json, id);
    return NextResponse.json({ url: siteUrl(`/api/token-meta/${id}`), id });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : "Upload failed." }, { status: 400 });
  }
}
