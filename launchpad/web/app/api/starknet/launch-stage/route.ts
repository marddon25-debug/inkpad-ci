import { NextResponse } from "next/server";
import { callerIp, readJsonCapped, apiFail } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { holderLaunches, launchStage, setStage, stagedLaunch } from "@/lib/server/starknet/launchStage";
import { stagedOn } from "@/lib/starknet/launchStage";

// STARKPad staged launch access (lib/starknet/launchStage.ts).
// GET ?token=0x… -> { on, stage, creator }   GET ?holder=0x… -> { tokens, launches } (holders-stage launches, holders only)
// POST { token, stage, at, signature } -> the creator opens the launch one stage on (SNIP-12, as profile edits).
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

export async function GET(req: Request) {
  if (!rateLimit(`sn:launch-stage:r:${callerIp(req)}`, 120, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
  try {
    const u = new URL(req.url).searchParams;
    const holder = u.get("holder");
    if (holder) {
      const tokens = await holderLaunches(holder);
      const recs = await Promise.all(tokens.slice(-50).map((t) => stagedLaunch(t).catch(() => null)));
      const launches = recs.filter((l): l is NonNullable<typeof l> => !!l).map((l) => ({ token: l.token, symbol: l.symbol, name: l.name, image: l.profile?.image ?? null, createdAt: l.createdAt })).sort((a, b) => b.createdAt - a.createdAt);
      return NextResponse.json({ on: stagedOn(), tokens, launches }, { headers: { "cache-control": "no-store" } });
    }
    const token = u.get("token");
    const launch = token ? await stagedLaunch(token) : null;
    if (!launch) return NextResponse.json({ on: stagedOn(), stage: null, creator: null });
    return NextResponse.json({ on: stagedOn(), stage: await launchStage(launch.token), creator: launch.creator }, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return apiFail("starknet launch stage", e);
  }
}

export async function POST(req: Request) {
  if (!rateLimit(`sn:launch-stage:w:${callerIp(req)}`, 10, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
  try {
    const body = (await readJsonCapped(req, 8_192)) as { token?: unknown; stage?: unknown; at?: unknown; signature?: unknown } | null;
    const launch = typeof body?.token === "string" ? await stagedLaunch(body.token) : null;
    if (!launch) return NextResponse.json({ error: "not a STARKPad launch" }, { status: 404 });
    const rec = await setStage({ token: launch.token, stage: body?.stage, at: body?.at, signature: body?.signature }, launch.creator);
    return NextResponse.json({ ok: true, stage: rec.stage });
  } catch (e) {
    return apiFail("starknet launch stage", e);
  }
}
