import { NextResponse } from "next/server";
import { locksOf, locksOnAsset, lpPositions } from "@/lib/server/starknet/vault";
import { apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

const felt = (s: string | null) => !!s && /^0x[0-9a-fA-F]{1,64}$/.test(s);

// A wallet's locks are up to 300 lock reads plus Ekubo's position pages: concurrent asks for the
// same wallet share one read (nothing is kept after it, so a fresh lock shows at once).
const reading = new Map<string, Promise<unknown>>();
function once<T>(key: string, f: () => Promise<T>): Promise<T> {
  let job = reading.get(key) as Promise<T> | undefined;
  if (!job) {
    job = f().finally(() => reading.delete(key));
    reading.set(key, job);
  }
  return job;
}

// GET ?owner=0x.. -> { locks, positions } (a wallet's locks and lockable LP positions)
// GET ?asset=0x.. -> { locks, lockedRaw } (locks on a token)
export async function GET(req: Request) {
  if (!rateLimit(`sn:vault:${callerIp(req)}`, 60, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
  try {
    const u = new URL(req.url);
    const owner = u.searchParams.get("owner");
    const asset = u.searchParams.get("asset");
    if (felt(owner)) {
      // (the expensive read: its own, tighter budget; the page asks once a minute)
      if (!rateLimit(`sn:vault:owner:${callerIp(req)}`, 20, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
      const o = BigInt(owner!).toString(16);
      const v = await once(`o:${o}`, async () => {
        const [locks, positions] = await Promise.all([locksOf(owner!), lpPositions(owner!).catch(() => [])]);
        return { locks, positions };
      });
      return NextResponse.json(v, { headers: { "cache-control": "no-store" } });
    }
    if (felt(asset)) return NextResponse.json(await once(`a:${BigInt(asset!).toString(16)}`, () => locksOnAsset(asset!)), { headers: { "cache-control": "public, max-age=0, s-maxage=20, stale-while-revalidate=300" } });
    return NextResponse.json({ error: "owner or asset" }, { status: 400 });
  } catch (e) {
    return apiFail("starknet vault", e);
  }
}
