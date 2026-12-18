import { NextResponse } from "next/server";
import { cachedGET } from "@/lib/server/routeCache";
import { mirrorStatus, mirrorTokens, publicMirrors } from "@/lib/server/starknet/mirrors";

export const dynamic = "force-dynamic";

/** STARKPad mirrors of Arc tokens (lib/server/starknet/mirrors.ts), each checked on Starknet: `{ mirrors }`, or the one
 *  for `?arc=<Arc token>` / `?copy=<Starknet copy>` as `{ mirror }` (null = none that checks out). */
export async function GET(req: Request) {
  const u = new URL(req.url);
  const arc = u.searchParams.get("arc");
  const copy = u.searchParams.get("copy");
  if (arc || copy) {
    const { list, complete } = await mirrorStatus();
    const m = list.find((x) => (arc && /^0x[0-9a-fA-F]{40}$/.test(arc) && x.arcToken.toLowerCase() === arc.toLowerCase()) || (copy && /^0x[0-9a-fA-F]{1,64}$/.test(copy) && BigInt(x.copy) === BigInt(copy))) ?? null;
    // complete false + no mirror = "couldn't check", never "has none"
    return NextResponse.json({ mirror: m, complete: !!m || complete }, { headers: { "cache-control": "public, max-age=0, s-maxage=15" } });
  }
  return cachedGET(req, 15_000, 120_000, async () => NextResponse.json({ mirrors: publicMirrors(await mirrorTokens().catch(() => [])) }));
}
