import { NextResponse } from "next/server";
import { LruMap } from "@/lib/lruMap";
import { getLaunch } from "@/lib/server/starknet/launches";
import { scanHolders } from "@/lib/server/starknet/tokens";
import { callerIp, apiFail } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// GET ?token=0x… -> holders of an UniPad Starknet launch, from its Transfer events (cached 60 s; `status: "partial"`
// while the scan has not reached the head yet, cached 5 s).
const cache = new LruMap<string, { at: number; v: unknown }>(1000); // bounded, LRU (2026-12-07 perf audit)
/** how long a partial (still scanning) answer is served before the next pass runs */
const PARTIAL_MS = 5_000;
const scanning = new Map<string, Promise<unknown>>();
const headersFor = (v: unknown) => ({
  "cache-control": (v as { status?: string })?.status === "partial" ? "no-store" : "public, max-age=0, s-maxage=60, stale-while-revalidate=600",
});
export async function GET(req: Request) {
  if (!rateLimit(`sn:holders:${callerIp(req)}`, 30, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
  try {
    const launch = await getLaunch(new URL(req.url).searchParams.get("token") ?? "");
    if (!launch) return NextResponse.json({ error: "holders are counted for tokens launched on STARKPad" }, { status: 404 });
    const hit = cache.get(launch.token);
    if (hit && Date.now() - hit.at < 60_000) return NextResponse.json(hit.v, { headers: headersFor(hit.v) });
    // A scan is up to 20 pages of events: concurrent asks for one token share it.
    let job = scanning.get(launch.token);
    if (!job) {
      job = scanHolders(launch.token, launch.block)
        .then((s) => {
          // a scan still short of the head (over ~20,000 transfers: read over several passes) is "partial", never a
          // final count, and kept only briefly so the next ask continues it
          const v = { ...s, status: s.complete ? "ok" : "partial", supply: launch.supply };
          cache.set(launch.token, { at: s.complete ? Date.now() : Date.now() - (60_000 - PARTIAL_MS), v });
          return v;
        })
        .finally(() => scanning.delete(launch.token));
      scanning.set(launch.token, job);
    }
    const v = await job;
    return NextResponse.json(v, { headers: headersFor(v) });
  } catch (e) {
    return apiFail("starknet holders", e);
  }
}
