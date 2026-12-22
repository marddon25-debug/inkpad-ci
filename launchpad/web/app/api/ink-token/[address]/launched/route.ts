import { NextResponse } from "next/server";
import { INKPAD } from "@/lib/inkpad/site";
import { CHAINS } from "@/lib/chains";
import { inkBornAt } from "@/lib/inkpad/server/heldBy";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";
export const maxDuration = 30;

/**
 * GET /api/ink-token/<address>/launched: when the token was created, in unix seconds, or null when unread.
 *
 * The pad does not keep a launch time, so this is the time of the first block the token contract exists in, found on the
 * chain itself (lib/inkpad/server/heldBy.ts). It never changes, so a read answer is kept by the CDN for a day; an unread
 * one is not kept.
 */
export async function GET(_req: Request, ctx: { params: Promise<{ address: string }> }) {
  const { address } = await ctx.params;
  if (!/^0x[0-9a-fA-F]{40}$/.test(address) || !CHAINS.some((c) => c.key === INKPAD.chainKey)) return NextResponse.json({ launchedAt: null }, { status: 404 });
  const launchedAt = await inkBornAt(address).catch(() => null);
  return NextResponse.json({ launchedAt }, { headers: { "cache-control": launchedAt ? "public, max-age=3600, s-maxage=86400" : "no-store" } });
}
