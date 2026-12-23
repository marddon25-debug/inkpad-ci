import { NextResponse } from "next/server";
import { inkBornAt } from "@/lib/inkpad/server/heldBy";
import { inkPublicToken } from "@/lib/inkpad/server/publicToken";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";
export const maxDuration = 30;

/**
 * GET /api/ink-token/<address>/launched: when the token was created, in unix seconds, or null when unread.
 *
 * The token carries the second of its launch itself (read with the rest of it, lib/inkpad/server/launches.ts); when that did
 * not read, the pad's history knows the block it was made in. It never changes, so a read answer is kept by the CDN for a
 * day; an unread one is not kept.
 */
export async function GET(req: Request, ctx: { params: Promise<{ address: string }> }) {
  const { address } = await ctx.params;
  const got = await inkPublicToken(req, address).catch(() => ({ token: null, status: 503 as const, headers: {} }));
  if (!got.token && got.status !== 503) return NextResponse.json({ launchedAt: null }, { status: got.status, headers: got.headers });
  const launchedAt = got.token?.createdAt || (await inkBornAt(address).catch(() => null));
  return NextResponse.json({ launchedAt }, { headers: { "cache-control": launchedAt ? "public, max-age=3600, s-maxage=86400" : "no-store" } });
}
