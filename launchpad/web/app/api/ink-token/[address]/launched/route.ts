import { NextResponse } from "next/server";
import { INKPAD } from "@/lib/inkpad/site";
import { CHAINS } from "@/lib/chains";
import { inkLaunchTime } from "@/lib/inkpad/launchTime";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

/**
 * GET /api/ink-token/<address>/launched: when the token was created, in unix seconds, or null when unread.
 *
 * The pad does not keep a launch time, so this is the time of the transaction that created the token contract, as the
 * chain's explorer reports it (two reads). It never changes, so a read answer is kept by the CDN for a day; an unread
 * one is not kept.
 */
export async function GET(_req: Request, ctx: { params: Promise<{ address: string }> }) {
  const { address } = await ctx.params;
  const cfg = CHAINS.find((c) => c.key === INKPAD.chainKey);
  const explorer = (cfg as { blockscout?: string } | undefined)?.blockscout;
  if (!/^0x[0-9a-fA-F]{40}$/.test(address) || !explorer) return NextResponse.json({ launchedAt: null }, { status: 404 });
  // the configured explorer first, then Ink's own public one (the same data; a build may point the first elsewhere)
  const hosts = [...new Set([explorer.replace(/\/+$/, ""), "https://explorer.inkonchain.com"])];
  let launchedAt: number | null = null;
  for (const host of hosts) {
    const get = async (path: string): Promise<unknown> => {
      const r = await fetch(`${host}${path}`, { cache: "no-store", signal: AbortSignal.timeout(6_000), headers: { accept: "application/json" } });
      if (!r.ok) throw new Error(String(r.status));
      return r.json();
    };
    launchedAt = await inkLaunchTime(address, get).catch(() => null);
    if (launchedAt) break;
  }
  return NextResponse.json({ launchedAt }, { headers: { "cache-control": launchedAt ? "public, max-age=3600, s-maxage=86400" : "no-store" } });
}
