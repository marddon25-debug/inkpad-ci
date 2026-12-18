import { NextResponse } from "next/server";
import { parseImageDataUri, saveTokenImage } from "@/lib/server/tokenImage";
import { siteUrl } from "@/lib/server/tokenInfo";
import { callerIp, readJsonCapped } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

/** POST { dataUri } -> { url }: host a token image for a Move launch (see lib/server/tokenImage.ts). */
export async function POST(req: Request) {
  if (!rateLimit(`token-image:${callerIp(req)}`, 10, 10 * 60_000)) {
    return NextResponse.json({ error: "Too many uploads - try again in a few minutes." }, { status: 429 });
  }
  try {
    const body = await readJsonCapped(req, 140 * 1024);
    const { bytes, type, id } = parseImageDataUri(body?.dataUri);
    await saveTokenImage(bytes, type, id);
    return NextResponse.json({ url: siteUrl(`/api/token-image/${id}`), id, bytes: bytes.length });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : "Upload failed." }, { status: 400 });
  }
}
