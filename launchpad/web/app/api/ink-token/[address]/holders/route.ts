import { NextResponse } from "next/server";
import { cdnHeaders } from "@/lib/server/cdnCache";
import { inkHeldBy } from "@/lib/inkpad/server/figures";
import { inkPublicToken } from "@/lib/inkpad/server/publicToken";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";
export const maxDuration = 60;

/**
 * GET /api/ink-token/<address>/holders: who holds the token, for the Bundler's data: `rows` of [address, whole tokens],
 * largest first (`cut`: only the largest 2,000 of the `count`), without the pads, the pool and the platform's own wallets, as
 * on the token's page. `n`: how many of its trades had been made by then; the page adds the later ones to these balances
 * itself (lib/inkpad/holderBook.ts), so one reading serves everybody for some seconds.
 */
export async function GET(req: Request, ctx: { params: Promise<{ address: string }> }) {
  const { address } = await ctx.params, not = (status: number, headers: Record<string, string>) => NextResponse.json({ rows: null }, { status, headers });
  try {
    const got = await inkPublicToken(req, address);
    if (!got.token) return not(got.status, got.headers);
    const held = await inkHeldBy(got.token);
    return held ? NextResponse.json(held, { headers: cdnHeaders(12, 30) }) : not(404, cdnHeaders(2, 5));
  } catch {
    return not(503, { "cache-control": "no-store" });
  }
}
